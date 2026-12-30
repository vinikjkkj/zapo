import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { BinaryNode } from 'zapo-js/transport'

import { CallState } from '../../types.js'
import { WaCallManager } from '../WaCallManager.js'

import {
    buildOfferAckNode,
    buildOfferNode,
    callIdOf,
    createMockDeps,
    findByInnerTag,
    holdSend,
    tagsSentFor
} from './_call-manager-fixtures.js'
import { CALL_KEY, createSession, PEER } from './_group-session.js'

const INCOMING_ID = 'CA11CA110000000000000000000000AA'

/** The ack to the offer of `callId`: one relay at `10.0.0.<lastOctet>`, or the refusal `error`. */
function offerAck(
    sent: readonly BinaryNode[],
    callId: string,
    lastOctet: number,
    error?: string
): BinaryNode {
    const offer = findByInnerTag(sent, 'offer').find((node) => callIdOf(node) === callId)
    assert.ok(offer)
    const ack = buildOfferAckNode(
        offer,
        ['2222222222:0@lid'],
        [{ name: `relay${lastOctet}`, ip: [10, 0, 0, lastOctet] }]
    )
    return error ? { tag: 'ack', attrs: { ...ack.attrs, error } } : ack
}

function createManager(maxConcurrentCalls: number) {
    const mock = createMockDeps()
    const manager = new WaCallManager({ ...mock, maxConcurrentCalls, mediaMode: 'remote' })
    const relayIpsOf = (callId: string): string[] =>
        manager.getMediaSnapshot(callId)?.plan.relays?.endpoints.map(({ ip }) => ip) ?? []
    return { ...mock, manager, relayIpsOf }
}

test('two outgoing calls still connecting each take the relays of their own offer ack', async () => {
    const { sent, manager, relayIpsOf } = createManager(2)
    const first = await manager.startCall({ peerJid: '2222222222@lid' })
    const second = await manager.startCall({ peerJid: '3333333333@lid' })

    await manager.handleCallAck(offerAck(sent, second, 2))
    await manager.handleCallAck(offerAck(sent, first, 1))

    assert.deepEqual(relayIpsOf(first), ['10.0.0.1'])
    assert.deepEqual(relayIpsOf(second), ['10.0.0.2'])
})

test('an offer ack finds its call with an incoming one ringing, at capacity or not', async () => {
    for (const limit of [1, 2]) {
        const { sent, manager, relayIpsOf } = createManager(limit)
        const callId = await manager.startCall({ peerJid: '3333333333@lid' })
        await manager.handleCallOffer(buildOfferNode(INCOMING_ID), '2222222222:0@lid')

        await manager.handleCallAck(offerAck(sent, callId, 1))

        assert.deepEqual(relayIpsOf(callId), ['10.0.0.1'], `limit ${limit}`)
        assert.deepEqual(relayIpsOf(INCOMING_ID), [], `limit ${limit}`)
    }
})

test('the ack or the refusal of a call already ended here leaves the next one to that peer alone', async () => {
    for (const error of [undefined, '403']) {
        const { sent, manager, relayIpsOf } = createManager(1)
        const ended = await manager.startCall({ peerJid: '2222222222@lid' })
        await manager.endCall(ended)
        const current = await manager.startCall({ peerJid: '2222222222@lid' })

        await manager.handleCallAck(offerAck(sent, ended, 9, error))

        assert.equal(manager.getCall(current)?.stateData.state, CallState.Ringing, error)
        assert.deepEqual(relayIpsOf(current), [], error)
        assert.deepEqual(tagsSentFor(sent, current), ['offer'], error)
    }
})

test('a refused offer ends its own call while another one connects', async () => {
    const { sent, manager } = createManager(2)
    const kept = await manager.startCall({ peerJid: '2222222222@lid' })
    const refused = await manager.startCall({ peerJid: '3333333333@lid' })

    await manager.handleCallAck(offerAck(sent, refused, 9, '403'))

    assert.equal(manager.getCall(refused), null)
    assert.equal(manager.getCall(kept)?.stateData.state, CallState.Ringing)
})

test('an offer ack that lands before the send resolves is matched', async () => {
    const { deps, sent, manager, relayIpsOf } = createManager(2)
    await manager.startCall({ peerJid: '2222222222@lid' })
    const { reached, release } = holdSend(deps, sent, 'offer')

    const starting = manager.startCall({ peerJid: '3333333333@lid' })
    await reached
    const callId = callIdOf(findByInnerTag(sent, 'offer')[1])
    assert.ok(callId)
    await manager.handleCallAck(offerAck(sent, callId, 2))
    release()
    await starting

    assert.deepEqual(relayIpsOf(callId), ['10.0.0.2'])
})

test('an offer ack that lands while the terminate of its call leaves sends nothing', async () => {
    const { deps, sent, manager } = createManager(1)
    const callId = await manager.startCall({ peerJid: '2222222222@lid' })
    const { reached, release } = holdSend(deps, sent, 'terminate')

    const ending = manager.endCall(callId)
    await reached
    await manager.handleCallAck(offerAck(sent, callId, 1))
    release()
    await ending

    assert.deepEqual(tagsSentFor(sent, callId), ['offer', 'terminate'])
})

test('a call that ends while its offer ack is being applied sends no preaccept', async () => {
    const { session, call, link, sent } = await createSession({
        group: false,
        direction: 'outgoing'
    })
    call.encryptionKey = CALL_KEY
    call.applyTransition({ type: 'offer_sent' })
    const apply = link.apply.bind(link)
    link.apply = async (plan) => {
        link.apply = apply
        await session.endCall()
        await apply(plan)
    }

    await session.handleCallAck(
        buildOfferAckNode({ tag: 'call', attrs: { id: 'OFFERMSGID', to: PEER } }, [PEER])
    )

    assert.deepEqual(tagsSentFor(sent, call.callId), ['terminate'])
})
