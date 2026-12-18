import { hexSsrc } from '../bytes.js'
import { setBoundedMapEntry } from '../collections.js'
import { toError } from '../errors.js'
import { isLogLevelEnabled, type Logger } from '../logger.js'
import { H264Depacketizer } from '../media/h264.js'
import { findRtpExtensionElement, type RtpHeader } from '../media/rtp.js'
import type { InboundVideoFrame, VideoRotation } from '../types.js'

/** Reassembly buffers kept per inbound video SSRC, at least; the oldest is dropped on overflow. */
export const MAX_H264_DEPACKETIZERS = 8

/** Shortest gap between two key frame requests while no key frame has arrived. */
const KEY_FRAME_REQUEST_INTERVAL_MS = 300

/** Shortest gap between two key frame requests on one stream asked from outside the plane. */
const EXTERNAL_KEY_FRAME_REQUEST_INTERVAL_MS = 500

/** Id of the frame-info extension element; the sender's rotation rides in its first byte. */
const FRAME_INFO_ELEMENT_ID = 3

/** The bits of that byte that carry the rotation. */
const FRAME_INFO_ROTATION_MASK = 0x03

/** The rotation a packet's frame-info element carries, or null when it has none. */
export function videoRotation(header: RtpHeader): VideoRotation | null {
    const at = findRtpExtensionElement(header, FRAME_INFO_ELEMENT_ID)
    if (at < 0) return null
    return (header.extensionData[at] & FRAME_INFO_ROTATION_MASK) as VideoRotation
}

/** Reassembly, rotation and key frame requests of one inbound video SSRC. */
interface InboundVideoStream {
    readonly depacketizer: H264Depacketizer
    rotation: VideoRotation | null
    keyFrameReceived: boolean
    lastKeyFrameRequestAt: number
    /** Last request that left; external requests pace on it, so a failed automatic one holds none. */
    lastKeyFrameSentAt: number
}

export interface WaInboundVideoOptions {
    readonly logger: Logger
    readonly onFrame?: (frame: InboundVideoFrame) => void
    /** Sends the request for `ssrc`; whether a packet left. */
    readonly requestKeyFrame: (ssrc: number) => boolean
}

/** Reassembles each inbound video SSRC into frames, bounded, and paces key frame requests. */
export class WaInboundVideo {
    private readonly logger: Logger
    private readonly traceEnabled: boolean
    private readonly onFrame: ((frame: InboundVideoFrame) => void) | undefined
    private readonly requestKeyFrame: (ssrc: number) => boolean
    private readonly streams = new Map<number, InboundVideoStream>()
    /** Inbound video streams reassembled at once: the default, or two per group sender. */
    private maxStreams = MAX_H264_DEPACKETIZERS
    private lastKeyFrameRequestAt = 0

    constructor(options: WaInboundVideoOptions) {
        this.logger = options.logger
        this.traceEnabled = isLogLevelEnabled(this.logger, 'trace')
        this.onFrame = options.onFrame
        this.requestKeyFrame = options.requestKeyFrame
    }

    /** Feeds one H.264 payload to its stream's reassembly and hands over each frame it closes. */
    push(header: RtpHeader, payload: Uint8Array, now: number, senderId: string | undefined): void {
        let stream = this.streams.get(header.ssrc)
        if (!stream) {
            stream = {
                depacketizer: new H264Depacketizer(),
                rotation: null,
                keyFrameReceived: false,
                lastKeyFrameRequestAt: 0,
                lastKeyFrameSentAt: 0
            }
            setBoundedMapEntry(
                this.streams,
                header.ssrc,
                stream,
                this.maxStreams,
                (_ssrc, evicted) => evicted.depacketizer.reset()
            )
        }
        const rotationBefore = stream.rotation
        const packetRotation = videoRotation(header)
        if (packetRotation !== null) stream.rotation = packetRotation
        const frames = stream.depacketizer.push(
            payload,
            header.timestamp,
            header.marker,
            header.sequenceNumber
        )
        for (const frame of frames) {
            if (frame.keyFrame) stream.keyFrameReceived = true
            // Paced per stream, and across streams so a peer minting SSRCs draws no more requests.
            if (
                !stream.keyFrameReceived &&
                now - stream.lastKeyFrameRequestAt >= KEY_FRAME_REQUEST_INTERVAL_MS &&
                now - this.lastKeyFrameRequestAt >= KEY_FRAME_REQUEST_INTERVAL_MS / this.maxStreams
            ) {
                stream.lastKeyFrameRequestAt = now
                this.lastKeyFrameRequestAt = now
                if (this.requestKeyFrame(header.ssrc)) stream.lastKeyFrameSentAt = now
            }
            if (this.traceEnabled) {
                this.logger.trace('video frame assembled', {
                    timestamp: frame.timestamp,
                    keyFrame: frame.keyFrame,
                    bytes: frame.data.length
                })
            }
            this.onFrame?.({
                codec: 'h264',
                ssrc: header.ssrc,
                timestamp: frame.timestamp,
                keyFrame: frame.keyFrame,
                data: frame.data,
                senderId,
                // A frame flushed by this packet's timestamp change predates the packet.
                rotation: frame.timestamp === header.timestamp ? stream.rotation : rotationBefore
            })
        }
    }

    /**
     * Asks for a key frame on the stream `ssrc`, or on every stream still tracked, for a consumer
     * that joins a flowing stream or lost frames after the first key frame. Paced per stream
     * together with the automatic requests; true when at least one request left.
     */
    requestKeyFrames(now: number, ssrc?: number): boolean {
        if (ssrc !== undefined) {
            const stream = this.streams.get(ssrc)
            return stream !== undefined && this.requestStreamKeyFrame(ssrc, stream, now)
        }
        let sent = false
        for (const [streamSsrc, stream] of this.streams) {
            if (this.requestStreamKeyFrame(streamSsrc, stream, now)) sent = true
        }
        return sent
    }

    /** Stamps the pacing only when the request left, so one that failed can be retried at once. */
    private requestStreamKeyFrame(ssrc: number, stream: InboundVideoStream, now: number): boolean {
        if (now - stream.lastKeyFrameSentAt < EXTERNAL_KEY_FRAME_REQUEST_INTERVAL_MS) {
            return false
        }
        try {
            if (!this.requestKeyFrame(ssrc)) return false
        } catch (err: unknown) {
            this.logger.debug('video key frame request failed', {
                ssrc: hexSsrc(ssrc),
                message: toError(err).message
            })
            return false
        }
        stream.lastKeyFrameRequestAt = now
        stream.lastKeyFrameSentAt = now
        this.lastKeyFrameRequestAt = now
        return true
    }

    /** Bounds the video streams reassembled at once; a lower bound drops the oldest past it. */
    setMaxStreams(max: number): void {
        this.maxStreams = max
        for (const [ssrc, stream] of this.streams) {
            if (this.streams.size <= max) break
            stream.depacketizer.reset()
            this.streams.delete(ssrc)
        }
    }

    drop(ssrc: number): void {
        this.streams.get(ssrc)?.depacketizer.reset()
        this.streams.delete(ssrc)
    }

    clear(): void {
        for (const stream of this.streams.values()) stream.depacketizer.reset()
        this.streams.clear()
    }
}
