import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { BinaryNode } from 'zapo-js/transport'

import { routeCallStanza } from '../../signaling/bridge.js'
import { CallState, EndCallReason } from '../../types.js'
import { WaCallManager } from '../WaCallManager.js'

import {
    buildAcceptNode,
    buildOfferNode,
    createMockDeps,
    findByInnerTag
} from './_call-manager-fixtures.js'

const PRIMARY = '2222222222@lid'
const COMPANION = '2222222222:79@lid'
const HOSTED = '2222222222:99@hosted.lid'
const SELF = '1111111111@lid'
const SELF_COMPANION = '1111111111:9@lid'
const SELF_HOSTED = '1111111111:99@hosted.lid'

function rejectNode(callId: string, from: string, reason?: string): BinaryNode {
    const attrs = { 'call-id': callId, 'call-creator': SELF, count: '0' }
    return {
        tag: 'call',
        attrs: { from, id: 'REJECTMSGID' },
        content: [{ tag: 'reject', attrs: reason ? { ...attrs, reason } : attrs }]
    }
}

function setup(maxConcurrentCalls = 1) {
    const mock = createMockDeps()
    const manager = new WaCallManager({ ...mock, maxConcurrentCalls, mediaMode: 'remote' })
    const ended: [string, EndCallReason | undefined][] = []
    manager.on('call_ended', (call) => ended.push([call.callId, call.stateData.endReason]))
    const reject = (callId: string, from: string, reason?: string) =>
        routeCallStanza(manager, mock.deps, rejectNode(callId, from, reason))
    const dismissed = () =>
        findByInnerTag(mock.sent, 'terminate').map((node) => [
            node.attrs.to,
            (node.content as BinaryNode[])[0].attrs.reason
        ])
    return { ...mock, manager, ended, reject, dismissed }
}

async function placeCall(maxConcurrentCalls?: number) {
    const call = setup(maxConcurrentCalls)
    const callId = await call.manager.startCall({ peerJid: PRIMARY })
    const info = call.manager.getCall(callId)
    assert.ok(info)
    info.relayData = { endpoints: [], participantJids: [PRIMARY, COMPANION, SELF_COMPANION] }
    call.sent.length = 0
    return { ...call, callId }
}

async function receiveCall() {
    const call = setup()
    await call.manager.handleCallOffer(buildOfferNode('IN1'), '2222222222:0@lid')
    call.sent.length = 0
    return call
}

test('a decline from any device of the callee ends the call for all of them', async () => {
    for (const [from, other] of [
        [COMPANION, PRIMARY],
        [PRIMARY, COMPANION]
    ]) {
        const { manager, callId, ended, reject, dismissed } = await placeCall()

        await reject(callId, from)

        assert.deepEqual(ended, [[callId, EndCallReason.Declined]], from)
        assert.deepEqual(dismissed(), [[other, 'rejected_elsewhere']], from)
        assert.equal(manager.getCall(callId), null, from)
    }
})

test('a companion that cannot take the call leaves it ringing', async () => {
    for (const [from, reason] of [
        [COMPANION, 'busy'],
        [COMPANION, 'unavailable'],
        [HOSTED, 'uncallable']
    ]) {
        const { manager, callId, ended, reject, dismissed } = await placeCall()

        await reject(callId, from, reason)

        assert.equal(manager.getCall(callId)?.stateData.state, CallState.Ringing, reason)
        assert.deepEqual(ended, [], reason)
        assert.deepEqual(dismissed(), [], reason)
    }
})

test('a primary that cannot take the call ends it and frees the slot', async () => {
    for (const [reason, endReason] of [
        ['busy', EndCallReason.Busy],
        ['uncallable', EndCallReason.Failed]
    ] as const) {
        const { manager, callId, ended, reject, dismissed } = await placeCall()

        await reject(callId, PRIMARY, reason)

        assert.deepEqual(ended, [[callId, endReason]], reason)
        assert.deepEqual(dismissed(), [[COMPANION, 'rejected_elsewhere']], reason)
        await manager.startCall({ peerJid: PRIMARY })
    }
})

test('a device that failed to decrypt the offer does not end the call', async () => {
    for (const from of [PRIMARY, COMPANION]) {
        const { manager, callId, ended, reject } = await placeCall()

        await reject(callId, from, 'enc')

        assert.equal(manager.getCall(callId)?.stateData.state, CallState.Ringing, from)
        assert.deepEqual(ended, [], from)
    }
})

test('a decline before the offer is acked still ends the call', async () => {
    const { manager, ended, reject } = setup()
    const callId = await manager.startCall({ peerJid: PRIMARY })

    await reject(callId, PRIMARY)

    assert.deepEqual(ended, [[callId, EndCallReason.Declined]])
})

test('a reject after another device answered is ignored', async () => {
    const { deps, manager, callId, ended, reject, dismissed } = await placeCall()
    await routeCallStanza(manager, deps, buildAcceptNode(callId, PRIMARY, SELF))
    const dismissedOnAccept = dismissed()

    await reject(callId, COMPANION)

    assert.deepEqual(dismissedOnAccept, [[COMPANION, 'accepted_elsewhere']])
    assert.deepEqual(dismissed(), dismissedOnAccept)
    assert.equal(manager.getCall(callId)?.stateData.state, CallState.Connecting)
    assert.deepEqual(ended, [])
})

test('a decline ends only the call it names, once', async () => {
    const { manager, callId, ended, reject } = await placeCall(2)
    const otherCallId = await manager.startCall({ peerJid: PRIMARY })

    await reject('UNKNOWN', PRIMARY)
    await reject(callId, PRIMARY)
    await reject(callId, PRIMARY)

    assert.deepEqual(ended, [[callId, EndCallReason.Declined]])
    assert.equal(manager.getCall(otherCallId)?.stateData.state, CallState.Ringing)
})

test('another device of this account declining ends the incoming call', async () => {
    for (const from of [SELF, SELF_COMPANION, SELF_HOSTED]) {
        const { manager, ended, reject, dismissed } = await receiveCall()

        await reject('IN1', from)

        assert.deepEqual(ended, [['IN1', EndCallReason.RejectedElsewhere]], from)
        assert.deepEqual(dismissed(), [], from)
        assert.equal(manager.getCall('IN1'), null, from)
    }
})

test('a reject that does not decline for this account leaves the incoming call ringing', async () => {
    for (const [from, reason] of [
        [SELF_COMPANION, 'busy'],
        [SELF, 'enc'],
        [COMPANION, undefined]
    ] as const) {
        const { manager, ended, reject } = await receiveCall()

        await reject('IN1', from, reason)

        assert.equal(manager.getCall('IN1')?.stateData.state, CallState.IncomingRinging, from)
        assert.deepEqual(ended, [], from)
    }
})

test('a group participant declining leaves the call to the others', async () => {
    const { manager, ended, reject } = setup()
    const callId = await manager.startCall({
        groupJid: '120363000000000000@g.us',
        participants: [{ jid: PRIMARY }, { jid: '3333333333@lid' }]
    })

    await reject(callId, PRIMARY)

    assert.equal(manager.getCall(callId)?.stateData.state, CallState.Ringing)
    assert.deepEqual(ended, [])
})
