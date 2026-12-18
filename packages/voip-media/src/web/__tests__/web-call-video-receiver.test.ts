import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'

import type { VideoRotation } from '../../types.js'
import { WaWebCallVideoReceiver } from '../WaWebCallVideoReceiver.js'

import {
    FakeVideoDecoder,
    type FakeVideoFrame,
    inbound,
    installFakeWebCodecs,
    KEY_FRAME
} from './_webcodecs-fakes.js'

function startReceiver(
    t: TestContext,
    maxStreams?: number
): {
    receiver: WaWebCallVideoReceiver
    pictures: { picture: FakeVideoFrame; ssrc: number; rotation: VideoRotation | null }[]
    errors: { error: unknown; ssrc: number }[]
} {
    installFakeWebCodecs(t)
    const pictures: { picture: FakeVideoFrame; ssrc: number; rotation: VideoRotation | null }[] = []
    const errors: { error: unknown; ssrc: number }[] = []
    const receiver = new WaWebCallVideoReceiver({
        onFrame: (picture, ssrc, rotation) => {
            pictures.push({ picture: picture as unknown as FakeVideoFrame, ssrc, rotation })
        },
        onError: (error, ssrc) => errors.push({ error, ssrc }),
        maxStreams
    })
    t.after(() => receiver.close())
    return { receiver, pictures, errors }
}

test('deltas before the first key frame are dropped; the key frame configures the decoder from its SPS', (t) => {
    const { receiver } = startReceiver(t)
    receiver.push(inbound(7, 90_000, false))
    assert.equal(FakeVideoDecoder.all.length, 0, 'nothing to decode a delta against')

    receiver.push(inbound(7, 96_000, true))
    receiver.push(inbound(7, 102_000, false))

    const [decoder] = FakeVideoDecoder.all
    assert.deepEqual(decoder.configs, [{ codec: 'avc1.42C01F', optimizeForLatency: true }])
    assert.deepEqual(
        decoder.decodes.map((chunk) => [chunk.type, chunk.timestamp]),
        [
            ['key', 66_667],
            ['delta', 133_333]
        ],
        'timestamps run on the RTP clock from the stream’s first frame'
    )
    assert.deepEqual([...decoder.decodes[0].data], KEY_FRAME)
    assert.deepEqual(receiver.stats, {
        framesReceived: 3,
        framesDecoded: 0,
        framesDropped: 1,
        decodeErrors: 0,
        codec: 'avc1.42C01F'
    })
})

test('timestamps step across the 32-bit RTP wrap', (t) => {
    const { receiver } = startReceiver(t)
    receiver.push(inbound(7, 0xfffff000, true))
    receiver.push(inbound(7, 0x00000fa0, false))

    assert.deepEqual(
        FakeVideoDecoder.all[0].decodes.map((chunk) => chunk.timestamp),
        [0, 89_956]
    )
})

test('a timestamp jump past 10 s, either way, goes on from where the stream stood', (t) => {
    const { receiver } = startReceiver(t)
    receiver.push(inbound(7, 1_000_000, true))
    receiver.push(inbound(7, 1_006_000, false))
    // The peer's encoder restarts on a base 11 s back, then again 22 s ahead.
    receiver.push(inbound(7, 10_000, true))
    receiver.push(inbound(7, 16_000, false))
    receiver.push(inbound(7, 2_000_000, true))
    receiver.push(inbound(7, 2_006_000, false))

    assert.deepEqual(
        FakeVideoDecoder.all[0].decodes.map((chunk) => chunk.timestamp),
        [0, 66_667, 66_678, 133_344, 133_356, 200_022]
    )
})

test('decoded pictures go to onFrame with their SSRC; one that throws is closed and reported', (t) => {
    installFakeWebCodecs(t)
    const errors: unknown[] = []
    let throwNext = false
    const seen: number[] = []
    const receiver = new WaWebCallVideoReceiver({
        onFrame: (_picture, ssrc) => {
            if (throwNext) throw new Error('render failed')
            seen.push(ssrc)
        },
        onError: (error) => errors.push(error)
    })
    t.after(() => receiver.close())
    receiver.push(inbound(9, 0, true))
    const [decoder] = FakeVideoDecoder.all

    decoder.output()
    throwNext = true
    const failed = decoder.output()

    assert.deepEqual(seen, [9])
    assert.equal(failed.closed, true)
    assert.equal(errors.length, 1)
    assert.equal(receiver.stats.framesDecoded, 2)
})

test('a decoder failure waits for the next key frame and opens a new decoder', (t) => {
    const { receiver, errors } = startReceiver(t)
    receiver.push(inbound(7, 0, true))
    const failure = new Error('corrupt')
    FakeVideoDecoder.all[0].fail(failure)
    assert.deepEqual(errors, [{ error: failure, ssrc: 7 }])

    receiver.push(inbound(7, 6_000, false))
    assert.equal(FakeVideoDecoder.all.length, 1, 'a delta does not reopen the stream')
    receiver.push(inbound(7, 12_000, true))

    assert.equal(FakeVideoDecoder.all.length, 2)
    assert.deepEqual(
        FakeVideoDecoder.all[1].decodes.map((chunk) => chunk.type),
        ['key']
    )
    assert.equal(receiver.stats.decodeErrors, 1)
    assert.equal(receiver.stats.framesDropped, 1)
})

test('a decoder that refuses the configuration drops the key frame and waits for the next', (t) => {
    const { receiver, errors } = startReceiver(t)
    const original = FakeVideoDecoder.prototype.configure
    FakeVideoDecoder.prototype.configure = function () {
        throw new Error('unsupported')
    }
    receiver.push(inbound(7, 0, true))
    FakeVideoDecoder.prototype.configure = original
    receiver.push(inbound(7, 6_000, false))
    receiver.push(inbound(7, 12_000, true))

    assert.equal(errors.length, 1)
    assert.equal(FakeVideoDecoder.all[0].state, 'closed')
    assert.deepEqual(
        FakeVideoDecoder.all[1].decodes.map((chunk) => chunk.type),
        ['key']
    )
    assert.equal(receiver.stats.framesDropped, 2)
})

test('a decoder backlog cuts the stream back to its next key frame', (t) => {
    const { receiver } = startReceiver(t)
    receiver.push(inbound(7, 0, true))
    const [decoder] = FakeVideoDecoder.all
    decoder.decodeQueueSize = 31
    receiver.push(inbound(7, 6_000, false))
    decoder.decodeQueueSize = 0
    receiver.push(inbound(7, 12_000, false))
    receiver.push(inbound(7, 18_000, true))

    assert.deepEqual(
        decoder.decodes.map((chunk) => chunk.type),
        ['key', 'key'],
        'the deltas after the shed one are dropped too'
    )
    assert.equal(receiver.stats.framesDropped, 2)
})

test('each SSRC gets its own decoder, at most four, the oldest closed for a fifth', (t) => {
    const { receiver } = startReceiver(t)
    for (const ssrc of [1, 2, 3, 4, 5]) receiver.push(inbound(ssrc, 0, true))

    assert.equal(FakeVideoDecoder.all.length, 5)
    assert.deepEqual(
        FakeVideoDecoder.all.map((decoder) => decoder.state),
        ['closed', 'configured', 'configured', 'configured', 'configured']
    )
})

test('a group call raises the decoders held at once with maxStreams', (t) => {
    const { receiver } = startReceiver(t, 6)
    for (const ssrc of [1, 2, 3, 4, 5, 6, 7]) receiver.push(inbound(ssrc, 0, true))

    assert.deepEqual(
        FakeVideoDecoder.all.map((decoder) => decoder.state),
        [
            'closed',
            'configured',
            'configured',
            'configured',
            'configured',
            'configured',
            'configured'
        ]
    )
})

test('a maxStreams that is not a number keeps the default of four', (t) => {
    const { receiver } = startReceiver(t, Number.NaN)
    for (const ssrc of [1, 2, 3, 4, 5]) receiver.push(inbound(ssrc, 0, true))

    assert.deepEqual(
        FakeVideoDecoder.all.map((decoder) => decoder.state),
        ['closed', 'configured', 'configured', 'configured', 'configured']
    )
})

test('a key frame with another profile reconfigures the stream', (t) => {
    const { receiver } = startReceiver(t)
    receiver.push(inbound(7, 0, true))
    const high = [0, 0, 0, 1, 0x67, 0x64, 0x00, 0x28, 0, 0, 1, 0x65, 0x88]
    receiver.push(inbound(7, 6_000, true, high))

    assert.equal(FakeVideoDecoder.all[0].state, 'closed')
    assert.deepEqual(FakeVideoDecoder.all[1].configs, [
        { codec: 'avc1.640028', optimizeForLatency: true }
    ])
})

test('close closes every decoder and ignores frames after', (t) => {
    const { receiver } = startReceiver(t)
    receiver.push(inbound(1, 0, true))
    receiver.push(inbound(2, 0, true))
    receiver.close()
    receiver.push(inbound(1, 6_000, true))

    assert.deepEqual(
        FakeVideoDecoder.all.map((decoder) => decoder.state),
        ['closed', 'closed']
    )
    assert.equal(receiver.stats.framesReceived, 2)
})

test('each picture reaches onFrame with the rotation of its own chunk, paired by timestamp', (t) => {
    const { receiver, pictures } = startReceiver(t)
    receiver.push(inbound(7, 90_000, true, undefined, 1))
    receiver.push(inbound(7, 96_000, false, undefined, 3))
    receiver.push(inbound(7, 102_000, false, undefined, 0))
    const [decoder] = FakeVideoDecoder.all

    const third = decoder.output(133_333)
    const first = decoder.output(0)
    const second = decoder.output(66_667)

    assert.deepEqual(
        pictures.map(({ picture, ssrc, rotation }) => [picture, ssrc, rotation]),
        [
            [third, 7, 0],
            [first, 7, 1],
            [second, 7, 3]
        ]
    )
})

test('a rotation is handed over once, and a picture nothing was queued for gets null', (t) => {
    const { receiver, pictures } = startReceiver(t)
    receiver.push(inbound(7, 0, true, undefined, 2))
    const [decoder] = FakeVideoDecoder.all

    decoder.output(0)
    decoder.output(0)
    decoder.output(5)

    assert.deepEqual(
        pictures.map(({ rotation }) => rotation),
        [2, null, null]
    )
})

test('a chunk the sender sent without a rotation comes back with null', (t) => {
    const { receiver, pictures } = startReceiver(t)
    receiver.push(inbound(7, 0, true))
    FakeVideoDecoder.all[0].output(0)

    assert.equal(pictures[0].rotation, null)
})

test('the rotations of two streams are kept apart, even on the same chunk timestamp', (t) => {
    const { receiver, pictures } = startReceiver(t)
    receiver.push(inbound(7, 0, true, undefined, 1))
    receiver.push(inbound(8, 0, true, undefined, 2))

    FakeVideoDecoder.all[1].output(0)
    FakeVideoDecoder.all[0].output(0)

    assert.deepEqual(
        pictures.map(({ ssrc, rotation }) => [ssrc, rotation]),
        [
            [8, 2],
            [7, 1]
        ]
    )
})

test('a decoder restart forgets the rotations of the chunks the old decoder held', (t) => {
    const { receiver, pictures } = startReceiver(t)
    receiver.push(inbound(7, 0, true, undefined, 1))
    FakeVideoDecoder.all[0].fail(new Error('corrupt'))
    receiver.push(inbound(7, 6_000, true, undefined, 2))

    const [, restarted] = FakeVideoDecoder.all
    restarted.output(0)
    restarted.output(66_667)

    assert.deepEqual(
        pictures.map(({ rotation }) => rotation),
        [null, 2]
    )
})

test('the pairing is bounded: a chunk far behind the newest is forgotten', (t) => {
    const { receiver, pictures } = startReceiver(t)
    receiver.push(inbound(7, 0, true, undefined, 1))
    for (let i = 1; i < 100; i++) receiver.push(inbound(7, i * 3000, false, undefined, 2))
    const [decoder] = FakeVideoDecoder.all

    decoder.output(0)
    decoder.output(3_300_000)

    assert.deepEqual(
        pictures.map(({ rotation }) => rotation),
        [null, 2]
    )
})
