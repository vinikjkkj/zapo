import assert from 'node:assert/strict'
import { test } from 'node:test'

import { dialWebRtcLeg, MEDIA } from './_relay-harness.js'

/** Nothing else recovers a lost video packet, so the channel has to. */
test('the relay data channel is unordered and keeps retransmitting', async (t) => {
    const { dialled } = await dialWebRtcLeg(t)

    assert.equal(dialled[0].channelInit?.ordered, false)
    assert.equal(dialled[0].channelInit?.maxRetransmits, undefined)
    assert.equal(dialled[0].channelInit?.maxPacketLifeTime, undefined)
})

test('the send backlog is what the leg media leaves on holds unsent', async (t) => {
    const { relay, dialled } = await dialWebRtcLeg(t)
    dialled[0].setBufferedAmount(40_000)
    assert.equal(relay.sendBacklog(), 40_000, 'known before the first packet goes out')

    assert.equal(relay.sendMedia(MEDIA.slice().buffer), true)
    assert.equal(relay.sendBacklog(), 40_000)

    dialled[0].setBufferedAmount(1_200)
    assert.equal(relay.sendBacklog(), 1_200)
})
