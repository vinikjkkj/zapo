import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createNoopLogger } from '../../logger.js'
import { RtpHeader, WA_RTP_EXTENSION_PROFILE } from '../../media/rtp.js'
import type { InboundVideoFrame } from '../../types.js'
import { videoRotation, WaInboundVideo } from '../WaInboundVideo.js'

const IDR = new Uint8Array([0x65, 0x88, 0x84])
const DELTA = new Uint8Array([0x41, 0x9a, 0x02])

/** An id3 frame-info element whose first data byte is `byte`, then padding to a word. */
function frameInfo(byte: number): Uint8Array {
    return new Uint8Array([0x30, byte, 0, 0])
}

function header(
    ssrc: number,
    seq: number,
    extensionData?: Uint8Array,
    marker = true,
    profile = WA_RTP_EXTENSION_PROFILE
): RtpHeader {
    const h = new RtpHeader(97, seq, seq * 3000, ssrc)
    h.marker = marker
    if (extensionData) {
        h.extension = true
        h.extensionProfile = profile
        h.extensionData = extensionData
    }
    return h
}

const VIDEO_ROTATION_CASES: readonly {
    readonly name: string
    readonly header: RtpHeader
    readonly rotation: number | null
}[] = [
    { name: 'upright', header: header(1, 1, frameInfo(0x08)), rotation: 0 },
    { name: 'one quarter turn', header: header(1, 1, frameInfo(0x09)), rotation: 1 },
    { name: 'two quarter turns', header: header(1, 1, frameInfo(0x0a)), rotation: 2 },
    { name: 'three quarter turns', header: header(1, 1, frameInfo(0x0b)), rotation: 3 },
    { name: 'the delta frame byte', header: header(1, 1, frameInfo(0x20)), rotation: 0 },
    { name: 'only the low two bits count', header: header(1, 1, frameInfo(0xfe)), rotation: 2 },
    {
        name: 'another element before id3',
        header: header(1, 1, new Uint8Array([0x11, 0xaa, 0xbb, 0x30, 0x07, 0, 0, 0])),
        rotation: 3
    },
    {
        name: 'padding before id3',
        header: header(1, 1, new Uint8Array([0, 0, 0x30, 0x02])),
        rotation: 2
    },
    {
        name: 'id 15 stops the scan',
        header: header(1, 1, new Uint8Array([0xf0, 0x30, 0x01, 0])),
        rotation: null
    },
    {
        name: 'an id3 without its data byte',
        header: header(1, 1, new Uint8Array([0x51, 0, 0, 0x30])),
        rotation: null
    },
    {
        name: 'an extension without id3',
        header: header(1, 1, new Uint8Array([0x51, 0, 0, 0x61, 0, 0, 0, 0])),
        rotation: null
    },
    {
        name: 'the RFC 8285 profile',
        header: header(1, 1, frameInfo(0x0b), true, 0xbede),
        rotation: 3
    },
    {
        name: 'another profile',
        header: header(1, 1, frameInfo(0x0b), true, 0x1000),
        rotation: null
    },
    { name: 'no extension', header: header(1, 1), rotation: null }
]

for (const { name, header: packetHeader, rotation } of VIDEO_ROTATION_CASES) {
    test(`videoRotation: ${name}`, () => {
        assert.equal(videoRotation(packetHeader), rotation)
    })
}

function inboundVideo(): {
    frames: InboundVideoFrame[]
    push: (seq: number, extensionData?: Uint8Array, marker?: boolean, ssrc?: number) => void
} {
    const frames: InboundVideoFrame[] = []
    const video = new WaInboundVideo({
        logger: createNoopLogger(),
        onFrame: (frame) => frames.push(frame),
        requestKeyFrame: () => true
    })
    return {
        frames,
        push: (seq, extensionData, marker = true, ssrc = 0x44) =>
            video.push(header(ssrc, seq, extensionData, marker), IDR, 0, undefined)
    }
}

function timestampsAndRotations(frames: readonly InboundVideoFrame[]): unknown[] {
    return frames.map((frame) => [frame.timestamp, frame.rotation])
}

test('a frame flushed by the next one keeps its own rotation', () => {
    const { frames, push } = inboundVideo()
    push(1, frameInfo(0x08), false)
    push(2, frameInfo(0x09))

    assert.deepEqual(timestampsAndRotations(frames), [
        [3000, 0],
        [6000, 1]
    ])
})

test('a frame flushed by a packet that closes no frame keeps its own rotation', () => {
    const { frames, push } = inboundVideo()
    push(1, frameInfo(0x08), false)
    push(2, frameInfo(0x09), false)

    assert.deepEqual(timestampsAndRotations(frames), [[3000, 0]])
})

test('a frame flushed before the stream carried a rotation has none', () => {
    const { frames, push } = inboundVideo()
    push(1, undefined, false)
    push(2, frameInfo(0x0b))

    assert.deepEqual(timestampsAndRotations(frames), [
        [3000, null],
        [6000, 3]
    ])
})

test('a packet without id3 keeps the rotation the stream last carried', () => {
    const { frames, push } = inboundVideo()
    push(1, frameInfo(0x0a))
    push(2)
    push(3, frameInfo(0x0b))
    push(4, new Uint8Array([0x51, 0, 0, 0]))

    assert.deepEqual(
        frames.map((frame) => frame.rotation),
        [2, 2, 3, 3]
    )
})

test('a flush by a packet without id3 leaves both frames on the last rotation', () => {
    const { frames, push } = inboundVideo()
    push(1, frameInfo(0x0a), false)
    push(2)

    assert.deepEqual(timestampsAndRotations(frames), [
        [3000, 2],
        [6000, 2]
    ])
})

test('the rotation is null until the stream carries one, and streams do not share it', () => {
    const { frames, push } = inboundVideo()
    push(1, undefined, true, 0x44)
    push(2, frameInfo(0x09), true, 0x55)
    push(3, undefined, true, 0x44)
    push(4, undefined, true, 0x55)

    assert.deepEqual(
        frames.map((frame) => [frame.ssrc, frame.rotation]),
        [
            [0x44, null],
            [0x55, 1],
            [0x44, null],
            [0x55, 1]
        ]
    )
})

const FIRST = 0x44
const SECOND = 0x55

interface KeyFrameRequests {
    readonly video: WaInboundVideo
    /** The ssrcs the send path was asked to request since `drain` last took them. */
    readonly asked: number[]
    /** What the send path reports for a request: whether a packet left. */
    sends: boolean
    /** The ssrcs whose send path throws. */
    readonly failing: Set<number>
}

/** An inbound video over a send path that records each request and can fail it. */
function keyFrameRequests(): KeyFrameRequests {
    const asked: number[] = []
    const state: KeyFrameRequests = {
        asked,
        sends: true,
        failing: new Set<number>(),
        video: new WaInboundVideo({
            logger: createNoopLogger(),
            requestKeyFrame: (ssrc) => {
                asked.push(ssrc)
                if (state.failing.has(ssrc)) throw new Error('relay down')
                return state.sends
            }
        })
    }
    return state
}

/** The ssrcs asked since the last call, lowest first: a request over every stream sets no order. */
function drain(requests: KeyFrameRequests): number[] {
    return requests.asked.splice(0).sort((a, b) => a - b)
}

/** Opens each stream on a key frame, which asks for nothing. */
function openStreams(requests: KeyFrameRequests, ...ssrcs: number[]): void {
    for (const ssrc of ssrcs) requests.video.push(header(ssrc, 1), IDR, 0, undefined)
}

/** Opens each stream on a delta frame at time zero, early enough that nothing is asked yet. */
function openStreamsWithoutKeyFrame(requests: KeyFrameRequests, ...ssrcs: number[]): void {
    for (const ssrc of ssrcs) requests.video.push(header(ssrc, 1), DELTA, 0, undefined)
}

test('requestKeyFrames is false before any stream was seen', () => {
    const requests = keyFrameRequests()

    assert.equal(requests.video.requestKeyFrames(1000), false)
    assert.equal(requests.video.requestKeyFrames(1000, FIRST), false)
    assert.deepEqual(drain(requests), [])
})

test('requestKeyFrames asks every seen stream, paced at 500 ms', () => {
    const requests = keyFrameRequests()
    openStreams(requests, FIRST, SECOND)

    assert.equal(requests.video.requestKeyFrames(1000), true)
    assert.deepEqual(drain(requests), [FIRST, SECOND])
    assert.equal(requests.video.requestKeyFrames(1499), false)
    assert.deepEqual(drain(requests), [])
    assert.equal(requests.video.requestKeyFrames(1500), true)
    assert.deepEqual(drain(requests), [FIRST, SECOND])
})

test('requestKeyFrames with an ssrc asks that stream only', () => {
    const requests = keyFrameRequests()
    openStreams(requests, FIRST, SECOND)

    assert.equal(requests.video.requestKeyFrames(1000, SECOND), true)
    assert.deepEqual(drain(requests), [SECOND])
    assert.equal(requests.video.requestKeyFrames(1000, FIRST), true)
    assert.deepEqual(drain(requests), [FIRST])
})

test('requestKeyFrames with an ssrc that is no inbound stream asks nothing', () => {
    const requests = keyFrameRequests()
    openStreams(requests, FIRST)

    assert.equal(requests.video.requestKeyFrames(1000, 0x66), false)
    assert.equal(requests.video.requestKeyFrames(1000, 0), false)
    assert.deepEqual(drain(requests), [])
    assert.equal(requests.video.requestKeyFrames(1000, FIRST), true, 'the known stream is intact')
})

test('a stream that is paced does not hold another one back', () => {
    const requests = keyFrameRequests()
    openStreams(requests, FIRST, SECOND)

    assert.equal(requests.video.requestKeyFrames(1000, FIRST), true)
    assert.equal(requests.video.requestKeyFrames(1200, FIRST), false)
    assert.equal(requests.video.requestKeyFrames(1200, SECOND), true)
    assert.deepEqual(drain(requests), [FIRST, SECOND])

    assert.equal(requests.video.requestKeyFrames(1300), false, 'both are paced now')
    assert.deepEqual(drain(requests), [])
    assert.equal(requests.video.requestKeyFrames(1500), true, 'only the first left its gap')
    assert.deepEqual(drain(requests), [FIRST])
})

test('a request that did not leave is false, is not stamped, and can be retried at once', () => {
    const requests = keyFrameRequests()
    openStreams(requests, FIRST, SECOND)

    requests.sends = false
    assert.equal(requests.video.requestKeyFrames(1000), false)
    assert.deepEqual(drain(requests), [FIRST, SECOND], 'both were tried')
    assert.equal(requests.video.requestKeyFrames(1000, FIRST), false)
    assert.deepEqual(drain(requests), [FIRST])

    requests.sends = true
    assert.equal(requests.video.requestKeyFrames(1001, FIRST), true)
    assert.deepEqual(drain(requests), [FIRST])
    assert.equal(requests.video.requestKeyFrames(1001), true)
    assert.deepEqual(drain(requests), [SECOND], 'the first is paced, the second was never stamped')
})

test('a send path that throws fails that stream only, and its retry can go at once', () => {
    const requests = keyFrameRequests()
    openStreams(requests, FIRST, SECOND)
    requests.failing.add(FIRST)

    assert.equal(requests.video.requestKeyFrames(1000), true, 'the second stream went out')
    assert.deepEqual(drain(requests), [FIRST, SECOND])
    assert.equal(requests.video.requestKeyFrames(1000, FIRST), false, 'a throw is a false')
    assert.deepEqual(drain(requests), [FIRST])
    assert.equal(requests.video.requestKeyFrames(1000, SECOND), false, 'the second is paced')
    assert.deepEqual(drain(requests), [])

    requests.failing.clear()
    assert.equal(requests.video.requestKeyFrames(1001), true)
    assert.deepEqual(drain(requests), [FIRST], 'the failed one was never stamped')
})

test('a key frame asked from outside defers the automatic request of its stream', () => {
    const requests = keyFrameRequests()
    openStreamsWithoutKeyFrame(requests, FIRST)

    assert.equal(requests.video.requestKeyFrames(1000, FIRST), true)
    assert.deepEqual(drain(requests), [FIRST])
    requests.video.push(header(FIRST, 2), DELTA, 1299, undefined)
    assert.deepEqual(drain(requests), [], 'the automatic one waits 300 ms behind it')

    requests.video.push(header(FIRST, 3), DELTA, 1300, undefined)
    assert.deepEqual(drain(requests), [FIRST])
})

test('a key frame asked automatically defers the external request of its stream', () => {
    const requests = keyFrameRequests()
    requests.video.push(header(FIRST, 1), DELTA, 1000, undefined)
    assert.deepEqual(drain(requests), [FIRST])

    assert.equal(requests.video.requestKeyFrames(1499, FIRST), false)
    assert.deepEqual(drain(requests), [])
    assert.equal(requests.video.requestKeyFrames(1500, FIRST), true)
    assert.deepEqual(drain(requests), [FIRST])
})

test('an automatic request that did not leave does not defer the external one', () => {
    const requests = keyFrameRequests()
    requests.sends = false
    requests.video.push(header(FIRST, 1), DELTA, 1000, undefined)
    assert.deepEqual(drain(requests), [FIRST])

    requests.sends = true
    assert.equal(requests.video.requestKeyFrames(1001, FIRST), true)
    assert.deepEqual(drain(requests), [FIRST])
})

test('a key frame asked from outside holds the automatic requests of other streams for the gap', () => {
    const requests = keyFrameRequests()
    openStreamsWithoutKeyFrame(requests, FIRST, SECOND)

    assert.equal(requests.video.requestKeyFrames(1000, FIRST), true)
    assert.deepEqual(drain(requests), [FIRST])
    requests.video.push(header(SECOND, 2), DELTA, 1037, undefined)
    assert.deepEqual(drain(requests), [], 'the gap across streams is 37.5 ms with 8 of them')

    requests.video.push(header(SECOND, 3), DELTA, 1038, undefined)
    assert.deepEqual(drain(requests), [SECOND])
})
