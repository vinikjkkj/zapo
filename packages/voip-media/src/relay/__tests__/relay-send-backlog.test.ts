import assert from 'node:assert/strict'
import { test } from 'node:test'

import { dialWebRtcLeg, MEDIA } from './_relay-harness.js'

test('the relay data channel is unordered and never retransmits, as WhatsApp Web opens it', async (t) => {
    const { dialled } = await dialWebRtcLeg(t)

    assert.equal(dialled[0].channelInit?.ordered, false)
    assert.equal(dialled[0].channelInit?.maxRetransmits, 0)
})

test('the send backlog is what the media leg holds unsent, and nothing before media went out', async (t) => {
    const { relay, dialled } = await dialWebRtcLeg(t)
    dialled[0].setBufferedAmount(40_000)

    assert.equal(relay.sendBacklog(), 0, 'no leg carries media yet')

    assert.equal(relay.sendMedia(MEDIA.slice().buffer), true)
    assert.equal(relay.sendBacklog(), 40_000)

    dialled[0].setBufferedAmount(1_200)
    assert.equal(relay.sendBacklog(), 1_200)
})
