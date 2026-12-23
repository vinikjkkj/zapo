import assert from 'node:assert/strict'
import test from 'node:test'

import { WaMessageDispatchCoordinator } from '@client/coordinators/WaMessageDispatchCoordinator'
import { WaRetryCoordinator } from '@client/coordinators/WaRetryCoordinator'
import { createGroupMetadataCache } from '@client/messaging/group-metadata'
import type { WaIncomingMessageEvent } from '@client/types'
import { createNoopLogger } from '@infra/log/types'
import { computeDeviceKeyHash } from '@message/crypto/icdc'
import { writeRandomPadMax16 } from '@message/encode/padding'
import { handleIncomingMessageAck } from '@message/primitives/incoming'
import type { WaMessageClient } from '@message/WaMessageClient'
import { proto } from '@proto'
import { WA_MESSAGE_TYPES } from '@protocol/constants'
import { canonicalizeOwnHostedJid, parseJidFull } from '@protocol/jid'
import { encodeRetryReplayPayload } from '@retry/codec'
import { WaRetryReplayService } from '@retry/replay'
import type { WaParsedRetryRequest, WaRetryOutboundMessageRecord } from '@retry/types'
import { SenderKeyManager } from '@signal/group/SenderKeyManager'
import {
    generatePreKeyPair,
    generateRegistrationInfo,
    generateSignedPreKey
} from '@signal/registration/keygen'
import { createSignalSessionResolver } from '@signal/session/resolver'
import { SignalProtocol } from '@signal/session/SignalProtocol'
import type { SignalAddress, SignalPreKeyBundle } from '@signal/types'
import { WaChatMetadataMemoryStore } from '@store/memory/chat-metadata.store'
import { WaGroupMetadataMemoryStore } from '@store/memory/group-metadata.store'
import { WaIdentityMemoryStore } from '@store/memory/identity.store'
import { WaPreKeyMemoryStore } from '@store/memory/pre-key.store'
import { SenderKeyMemoryStore } from '@store/memory/sender-key.store'
import { WaSessionMemoryStore } from '@store/memory/session.store'
import { WaSignalMemoryStore } from '@store/memory/signal.store'
import type { BinaryNode } from '@transport/types'

const ME_JID = '5511000000000:0@s.whatsapp.net'
const ME_LID = '111122223333444@lid'
const PEER_JID = '5511999999999@s.whatsapp.net'
const OWN_HOSTED_PN = '5511000000000:99@hosted'
const OWN_HOSTED_LID = '111122223333444:99@hosted.lid'
const HOSTED_LID_ADDRESS: SignalAddress = {
    user: '111122223333444',
    server: 'hosted.lid',
    device: 99
}
const HOSTED_PN_ADDRESS: SignalAddress = { user: '5511000000000', server: 'hosted', device: 99 }
// How the hosted device addresses this account in its own session store.
const US_AT_HOSTED: SignalAddress = { user: '111122223333444', server: 'lid', device: 0 }

async function createDevice() {
    const stores = {
        signal: new WaSignalMemoryStore(),
        preKey: new WaPreKeyMemoryStore(),
        session: new WaSessionMemoryStore(),
        identity: new WaIdentityMemoryStore()
    }
    const registration = await generateRegistrationInfo()
    await stores.signal.setRegistrationInfo(registration)
    const signed = await generateSignedPreKey(1, registration.identityKeyPair.privKey)
    const oneTime = await generatePreKeyPair(9)
    await stores.signal.setSignedPreKey(signed)
    await stores.preKey.putPreKey(oneTime)
    const bundle: SignalPreKeyBundle = {
        regId: registration.registrationId,
        identity: registration.identityKeyPair.pubKey,
        signedKey: {
            id: signed.keyId,
            publicKey: signed.keyPair.pubKey,
            signature: signed.signature
        },
        oneTimeKey: { id: oneTime.keyId, publicKey: oneTime.keyPair.pubKey }
    }
    return {
        stores,
        registration,
        bundle,
        protocol: new SignalProtocol(stores, createNoopLogger())
    }
}

async function createWorld(options: { readonly meLid?: string } = {}) {
    const meLid = 'meLid' in options ? options.meLid : ME_LID
    const [us, hosted, peer] = await Promise.all([createDevice(), createDevice(), createDevice()])
    const logger = createNoopLogger()
    const fetched: string[] = []
    const bundleFor = (jid: string): SignalPreKeyBundle =>
        jid.includes(':99@') ? hosted.bundle : peer.bundle
    const credentials = { meJid: ME_JID, ...(meLid ? { meLid } : {}) } as never
    const getCurrentCredentials = () => credentials
    const sessionResolver = createSignalSessionResolver({
        signalProtocol: us.protocol,
        sessionStore: us.stores.session,
        identityStore: us.stores.identity,
        signalIdentitySync: { syncIdentityKeys: async () => undefined } as never,
        signalSessionSync: {
            fetchKeyBundles: async (targets: readonly { readonly jid: string }[]) => {
                fetched.push(...targets.map((target) => target.jid))
                return targets.map((target) => ({
                    jid: target.jid,
                    bundle: bundleFor(target.jid)
                }))
            },
            fetchKeyBundle: async (target: { readonly jid: string }) => {
                fetched.push(target.jid)
                return { jid: target.jid, bundle: bundleFor(target.jid) }
            }
        } as never,
        logger,
        toSessionJid: (jid) => canonicalizeOwnHostedJid(jid, ME_JID, meLid)
    })
    return {
        us,
        hosted,
        peer,
        fetched,
        sessionResolver,
        getCurrentCredentials,
        logger,
        sessionKeys: async () => ({
            lid: await us.stores.session.hasSession(HOSTED_LID_ADDRESS),
            pn: await us.stores.session.hasSession(HOSTED_PN_ADDRESS)
        })
    }
}

type World = Awaited<ReturnType<typeof createWorld>>

function createCoordinator(
    world: World,
    fanout: readonly string[],
    groupParticipants: readonly string[] = []
) {
    const nodes: BinaryNode[] = []
    const replays: { readonly payload: unknown; readonly eligible?: readonly string[] }[] = []
    const coordinator = new WaMessageDispatchCoordinator({
        logger: world.logger,
        messageClient: {
            publishNode: async (node: BinaryNode) => {
                nodes.push(node)
                return { id: node.attrs.id, ack: { attrs: {} } }
            }
        } as never,
        retryTracker: {
            track: async (
                hint: {
                    readonly replayPayload: unknown
                    readonly eligibleRequesterDeviceJids?: readonly string[]
                },
                publish: () => unknown
            ) => {
                replays.push({
                    payload: hint.replayPayload,
                    eligible: hint.eligibleRequesterDeviceJids
                })
                return publish()
            }
        } as never,
        sessionResolver: world.sessionResolver,
        fanoutResolver: {
            resolveSelfDeviceJidForRecipient: () => ME_JID,
            resolveDirectFanoutDeviceJids: async () => fanout,
            resolveGroupParticipantDeviceJids: async () => fanout
        } as never,
        groupMetadataCache: createGroupMetadataCache({
            groupMetadataStore: new WaGroupMetadataMemoryStore(60_000),
            queryGroupMetadata: async () => ({ participants: groupParticipants }),
            logger: world.logger
        }),
        appStateSyncKeyProtocol: {} as never,
        buildMessageContent: async () => ({ message: { conversation: 'hi' } }),
        senderKeyManager: new SenderKeyManager(new SenderKeyMemoryStore()),
        signalProtocol: world.us.protocol,
        signalStore: world.us.stores.signal,
        sessionStore: world.us.stores.session,
        identityStore: world.us.stores.identity,
        deviceListStore: {
            getUserDevicesBatch: async ([userJid]: readonly string[]) => [
                {
                    deviceJids: userJid.startsWith('5511000000000') ? [OWN_HOSTED_PN] : [PEER_JID],
                    updatedAtMs: Date.now()
                }
            ]
        } as never,
        threadStore: { getByJid: async () => null } as never,
        contactStore: { getByJid: async () => null },
        isUsernameDisplayEnabled: () => true,
        chatMetadataStore: new WaChatMetadataMemoryStore(60_000),
        signalDeviceSync: {
            resolveUserJidPair: async (userJid: string) => ({ lidJid: null, pnJid: userJid })
        } as never,
        messageSecretStore: { set: async () => undefined } as never,
        getCurrentCredentials: world.getCurrentCredentials,
        resolvePrivacyTokenNode: async () => null,
        onDirectMessageSent: () => undefined,
        isHostedPrimary: () => true,
        isCoexSenderIntentEnabled: () => false,
        serverClock: { nowMs: () => Date.now(), nowSeconds: () => Math.floor(Date.now() / 1000) }
    })
    return { coordinator, nodes, replays }
}

function sorted(values: readonly (string | undefined)[]): (string | undefined)[] {
    return [...values].sort()
}

function participantsOf(node: BinaryNode): readonly BinaryNode[] {
    const participants = (node.content as BinaryNode[]).find(
        (child) => child.tag === 'participants'
    )
    return ((participants?.content as BinaryNode[] | undefined) ?? []).filter(
        (child) => child.tag === 'to'
    )
}

function encOf(participant: BinaryNode): { type: 'msg' | 'pkmsg'; ciphertext: Uint8Array } {
    const enc = (participant.content as BinaryNode[])[0]
    return { type: enc.attrs.type as 'msg' | 'pkmsg', ciphertext: enc.content as Uint8Array }
}

/** The hosted device decrypts what it got and answers on the wire from its LID spelling. */
async function hostedAnswersFromLid(
    world: World,
    received: { type: 'msg' | 'pkmsg'; ciphertext: Uint8Array }
): Promise<{ events: WaIncomingMessageEvent[]; failures: unknown[] }> {
    await world.hosted.protocol.decryptMessage(US_AT_HOSTED, received)
    const reply = await world.hosted.protocol.encryptMessage(
        US_AT_HOSTED,
        await writeRandomPadMax16(proto.Message.encode({ conversation: 'back' }).finish())
    )
    const events: WaIncomingMessageEvent[] = []
    const failures: unknown[] = []
    await handleIncomingMessageAck(
        {
            tag: 'message',
            attrs: { id: 'from-hosted', from: OWN_HOSTED_LID, t: '123' },
            content: [
                { tag: 'enc', attrs: { type: reply.type, v: '2' }, content: reply.ciphertext }
            ]
        },
        {
            logger: world.logger,
            sendNode: async () => undefined,
            getMeJid: () => ME_JID,
            getMeLid: () => ME_LID,
            signalProtocol: world.us.protocol,
            emitIncomingMessage: (event: WaIncomingMessageEvent) => {
                events.push(event)
            },
            onDecryptFailure: async (_context, error) => {
                failures.push(error)
                return true
            }
        }
    )
    return { events, failures }
}

test('a 1:1 send to a PN contact keeps the own hosted session under its LID key', async () => {
    const world = await createWorld()
    const { coordinator, nodes } = createCoordinator(world, [PEER_JID, OWN_HOSTED_PN])

    await coordinator.sendMessage(PEER_JID, { text: 'oi' } as never, {})

    assert.deepEqual(await world.sessionKeys(), { lid: true, pn: false })
    assert.deepEqual(sorted(world.fetched), [OWN_HOSTED_PN, PEER_JID])
    const participants = participantsOf(nodes[0])
    assert.deepEqual(sorted(participants.map((participant) => participant.attrs.jid)), [
        OWN_HOSTED_PN,
        PEER_JID
    ])
    assert.equal(nodes[0].attrs.to, PEER_JID)

    const hostedEnc = encOf(participants.find((p) => p.attrs.jid === OWN_HOSTED_PN)!)
    const answered = await hostedAnswersFromLid(world, hostedEnc)
    assert.deepEqual(answered.failures, [])
    assert.equal(answered.events.length, 1)
    assert.equal(answered.events[0].message?.conversation, 'back')
})

test('a second send reuses the hosted session instead of keying a new one', async () => {
    const world = await createWorld()
    const { coordinator, nodes } = createCoordinator(world, [PEER_JID, OWN_HOSTED_PN])

    await coordinator.sendMessage(PEER_JID, { text: 'oi' } as never, {})
    await coordinator.sendMessage(PEER_JID, { text: 'de novo' } as never, {})

    assert.deepEqual(sorted(world.fetched), [OWN_HOSTED_PN, PEER_JID])
    assert.deepEqual(
        participantsOf(nodes[1]).map((participant) => participant.attrs.jid),
        [PEER_JID, OWN_HOSTED_PN]
    )
})

test('the icdc of the own account counts the hosted device identity kept under its LID key', async () => {
    const world = await createWorld()
    const { coordinator } = createCoordinator(world, [PEER_JID, OWN_HOSTED_PN])
    await coordinator.sendMessage(PEER_JID, { text: 'oi' } as never, {})

    const icdc = await coordinator.resolveUserIcdc('5511000000000@s.whatsapp.net')

    assert.deepEqual(
        icdc?.keyHash,
        computeDeviceKeyHash([world.hosted.registration.identityKeyPair.pubKey])
    )
})

test('without the account LID the own hosted session stays under its PN key', async () => {
    const world = await createWorld({ meLid: undefined })
    const { coordinator } = createCoordinator(world, [PEER_JID, OWN_HOSTED_PN])

    await coordinator.sendMessage(PEER_JID, { text: 'oi' } as never, {})

    assert.deepEqual(await world.sessionKeys(), { lid: false, pn: true })
})

test('an account with no hosted device keeps the session keys of its fanout', async () => {
    const world = await createWorld()
    const ownCompanion = '5511000000000:2@s.whatsapp.net'
    const { coordinator, nodes } = createCoordinator(world, [PEER_JID, ownCompanion])

    await coordinator.sendMessage(PEER_JID, { text: 'oi' } as never, {})

    assert.deepEqual(await world.sessionKeys(), { lid: false, pn: false })
    assert.equal(
        await world.us.stores.session.hasSession({
            user: '5511000000000',
            server: 's.whatsapp.net',
            device: 2
        }),
        true
    )
    assert.deepEqual(sorted(participantsOf(nodes[0]).map((participant) => participant.attrs.jid)), [
        ownCompanion,
        PEER_JID
    ])
})

test('a group send hands the sender key to the own hosted device once, not on every send', async () => {
    const world = await createWorld()
    const groupJid = '120363000000000000@g.us'
    const { coordinator, nodes } = createCoordinator(
        world,
        [PEER_JID, OWN_HOSTED_PN],
        [PEER_JID, '5511000000000@s.whatsapp.net']
    )

    await coordinator.sendMessage(groupJid, { text: 'oi' } as never, {})
    await coordinator.sendMessage(groupJid, { text: 'de novo' } as never, {})

    assert.deepEqual(await world.sessionKeys(), { lid: true, pn: false })
    assert.deepEqual(sorted(participantsOf(nodes[0]).map((participant) => participant.attrs.jid)), [
        OWN_HOSTED_PN,
        PEER_JID
    ])
    assert.deepEqual(participantsOf(nodes[1]), [])
})

function createReplayService(world: World) {
    const resent: {
        readonly to: string
        readonly encType: 'msg' | 'pkmsg'
        ciphertext: Uint8Array
    }[] = []
    const service = new WaRetryReplayService({
        logger: world.logger,
        messageClient: {
            sendEncrypted: async (input: {
                readonly to: string
                readonly encType: 'msg' | 'pkmsg'
                readonly ciphertext: Uint8Array
            }) => {
                resent.push(input)
            }
        } as unknown as WaMessageClient,
        signalProtocol: world.us.protocol,
        sessionResolver: world.sessionResolver,
        getCurrentCredentials: world.getCurrentCredentials,
        isHostedPrimary: () => true
    })
    return { service, resent }
}

async function outboundFor(to: string): Promise<WaRetryOutboundMessageRecord> {
    const now = Date.now()
    return {
        messageId: 'm1',
        toJid: to,
        replayMode: 'plaintext',
        replayPayload: encodeRetryReplayPayload({
            mode: 'plaintext',
            to,
            type: 'text',
            plaintext: await writeRandomPadMax16(
                proto.Message.encode({ conversation: 'hi' }).finish()
            )
        }),
        state: 'pending',
        updatedAtMs: now,
        expiresAtMs: now + 60_000
    }
}

for (const requester of [OWN_HOSTED_PN, OWN_HOSTED_LID]) {
    test(`a retry from ${requester} resends on the LID-keyed session and the hosted answer decrypts`, async () => {
        const world = await createWorld()
        const { service, resent } = createReplayService(world)

        const result = await service.resendOutboundMessage(
            await outboundFor(PEER_JID),
            requester,
            1
        )

        assert.equal(result, 'resent')
        assert.equal(resent[0].to, requester, 'the stanza keeps the way the device wrote')
        assert.deepEqual(await world.sessionKeys(), { lid: true, pn: false })
        const answered = await hostedAnswersFromLid(world, {
            type: resent[0].encType,
            ciphertext: resent[0].ciphertext
        })
        assert.deepEqual(answered.failures, [])
        assert.equal(answered.events.length, 1)
    })
}

test('a retry from the LID spelling reuses the session a PN fanout keyed', async () => {
    const world = await createWorld()
    const { coordinator } = createCoordinator(world, [PEER_JID, OWN_HOSTED_PN])
    await coordinator.sendMessage(PEER_JID, { text: 'oi' } as never, {})
    const fetchedBefore = world.fetched.length
    const { service, resent } = createReplayService(world)

    await service.resendOutboundMessage(await outboundFor(PEER_JID), OWN_HOSTED_LID, 1)

    assert.equal(world.fetched.length, fetchedBefore)
    assert.deepEqual(await world.sessionKeys(), { lid: true, pn: false })
    const answered = await hostedAnswersFromLid(world, {
        type: resent[0].encType,
        ciphertext: resent[0].ciphertext
    })
    assert.deepEqual(answered.failures, [])
    assert.equal(answered.events.length, 1)
})

type RetrySessionInternals = {
    updateLocalSessionFromRetryRequest: (
        request: WaParsedRetryRequest,
        requesterJid: string,
        requesterAddress: ReturnType<typeof parseJidFull>['address'],
        requesterNormalizedDeviceJid: string
    ) => Promise<boolean>
}

function createRetryCoordinator(world: World) {
    return new WaRetryCoordinator({
        logger: world.logger,
        retryStore: { getTtlMs: () => 60_000 } as never,
        signalStore: world.us.stores.signal,
        preKeyStore: world.us.stores.preKey,
        sessionStore: world.us.stores.session,
        senderKeyStore: {} as never,
        signalProtocol: world.us.protocol,
        sessionResolver: world.sessionResolver,
        signalDeviceSync: {} as never,
        signalMissingPreKeysSync: {
            fetchMissingPreKeys: async () => {
                throw new Error('the session was expected to exist')
            }
        } as never,
        messageClient: {} as never,
        sendNode: async () => undefined,
        getCurrentCredentials: world.getCurrentCredentials
    })
}

function retryRequest(world: World, requesterJid: string, withKeys: boolean): WaParsedRetryRequest {
    const bundle = world.hosted.bundle
    return {
        type: WA_MESSAGE_TYPES.RECEIPT_TYPE_RETRY,
        stanzaId: 'retry-1',
        from: requesterJid,
        offline: false,
        isLid: requesterJid.endsWith('hosted.lid'),
        originalMsgId: 'm1',
        retryCount: 1,
        regId: bundle.regId,
        ...(withKeys
            ? {
                  keyBundle: {
                      identity: bundle.identity,
                      key: bundle.oneTimeKey,
                      skey: {
                          id: bundle.signedKey.id,
                          publicKey: bundle.signedKey.publicKey,
                          signature: bundle.signedKey.signature
                      }
                  }
              }
            : {})
    }
}

for (const requester of [OWN_HOSTED_PN, OWN_HOSTED_LID]) {
    test(`a retry receipt with keys from ${requester} rebuilds the session under the LID key`, async () => {
        const world = await createWorld()
        const coordinator = createRetryCoordinator(world) as unknown as RetrySessionInternals
        const parsed = parseJidFull(requester)

        const ready = await coordinator.updateLocalSessionFromRetryRequest(
            retryRequest(world, requester, true),
            requester,
            parsed.address,
            parsed.normalizedJid
        )

        assert.equal(ready, true)
        assert.deepEqual(await world.sessionKeys(), { lid: true, pn: false })
    })
}

test('a retry receipt without keys finds the session a PN fanout keyed', async () => {
    const world = await createWorld()
    const { coordinator: dispatch } = createCoordinator(world, [PEER_JID, OWN_HOSTED_PN])
    await dispatch.sendMessage(PEER_JID, { text: 'oi' } as never, {})
    const coordinator = createRetryCoordinator(world) as unknown as RetrySessionInternals
    const parsed = parseJidFull(OWN_HOSTED_LID)

    const ready = await coordinator.updateLocalSessionFromRetryRequest(
        retryRequest(world, OWN_HOSTED_LID, false),
        OWN_HOSTED_LID,
        parsed.address,
        parsed.normalizedJid
    )

    assert.equal(ready, true)
    assert.deepEqual(await world.sessionKeys(), { lid: true, pn: false })
})
