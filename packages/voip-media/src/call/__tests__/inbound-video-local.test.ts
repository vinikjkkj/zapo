import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createNoopLogger } from '../../logger.js'
import { RtpHeader, WA_RTP_EXTENSION_PROFILE } from '../../media/rtp.js'
import type { InboundVideoFrame } from '../../types.js'
import { videoRotation, WaInboundVideo } from '../WaInboundVideo.js'

const IDR = new Uint8Array([0x65, 0x88, 0x84])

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
        requestKeyFrame: () => {}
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

test('requestKeyFrames asks every seen stream, paced at 500 ms, false before any stream', () => {
    const asked: number[] = []
    const video = new WaInboundVideo({
        logger: createNoopLogger(),
        requestKeyFrame: (ssrc) => asked.push(ssrc)
    })
    assert.equal(video.requestKeyFrames(1000), false)
    video.push(header(0x44, 1), IDR, 0, undefined)
    video.push(header(0x55, 1), IDR, 0, undefined)
    asked.length = 0
    assert.equal(video.requestKeyFrames(1000), true)
    assert.deepEqual(asked.sort(), [0x44, 0x55])
    assert.equal(video.requestKeyFrames(1400), false)
    assert.equal(video.requestKeyFrames(1500), true)
})
