import assert from 'node:assert/strict'
import test from 'node:test'

import { WaMessageDispatchCoordinator } from '@client/coordinators/WaMessageDispatchCoordinator'
import { createGroupMetadataCache } from '@client/messaging/group-metadata'
import { createNoopLogger } from '@infra/log/types'
import { unpadPkcs7 } from '@message/encode/padding'
import { proto, type Proto } from '@proto'
import { parseSignalAddressFromJid } from '@protocol/jid'
import { WaChatMetadataMemoryStore } from '@store/memory/chat-metadata.store'
import { WaGroupMetadataMemoryStore } from '@store/memory/group-metadata.store'
import type { BinaryNode } from '@transport/types'

const ME_JID = '5511000000000:0@s.whatsapp.net'
const PEER_JID = '5511999999999@s.whatsapp.net'
const PEER_DEVICES = ['5511999999999@s.whatsapp.net']
const OWN_DEVICES = ['5511000000000:2@s.whatsapp.net']
const OWN_HOSTED_DEVICE = '5511000000000:99@hosted'
const PEER_HOSTED_DEVICE = '5511999999999:99@hosted'

interface Harness {
    readonly coordinator: WaMessageDispatchCoordinator
    readonly nodes: BinaryNode[]
    readonly fanoutCalls: {
        readonly liveLocation: boolean | undefined
    }[]
    readonly plaintextsByJid: Map<string, Uint8Array>
}

function createHarness(options: {
    readonly hostedPrimary: boolean
    readonly coexAb?: boolean
    readonly message?: Proto.IMessage
    readonly fanout: readonly string[]
}): Harness {
    const nodes: BinaryNode[] = []
    const fanoutCalls: { liveLocation: boolean | undefined }[] = []
    const plaintextsByJid = new Map<string, Uint8Array>()
    const groupMetadataCache = createGroupMetadataCache({
        groupMetadataStore: new WaGroupMetadataMemoryStore(60_000),
        queryGroupMetadata: async () => ({ participants: [] }),
        logger: createNoopLogger()
    })
    const coordinator = new WaMessageDispatchCoordinator({
        logger: createNoopLogger(),
        messageClient: {
            publishNode: async (node: BinaryNode) => {
                nodes.push(node)
                return { id: node.attrs.id, ack: { attrs: {} } }
            },
            publishEncrypted: async () => ({ id: 'peer', ack: { attrs: {} } })
        } as never,
        retryTracker: {
            track: async (_hint: unknown, publish: () => unknown) => publish()
        } as never,
        sessionResolver: {
            ensureSession: async () => undefined,
            ensureSessionsBatch: async (jids: readonly string[]) =>
                jids.map((jid) => ({ jid, address: parseSignalAddressFromJid(jid), session: {} }))
        } as never,
        fanoutResolver: {
            resolveSelfDeviceJidForRecipient: () => ME_JID,
            resolveDirectFanoutDeviceJids: async (
                _recipient: string,
                _self: string,
                directOptions?: { readonly liveLocation?: boolean }
            ) => {
                fanoutCalls.push({ liveLocation: directOptions?.liveLocation })
                return options.fanout
            }
        } as never,
        groupMetadataCache,
        appStateSyncKeyProtocol: {} as never,
        buildMessageContent: async () => ({ message: options.message ?? { conversation: 'hi' } }),
        senderKeyManager: {} as never,
        signalProtocol: {
            encryptMessage: async (
                address: { user: string; device: number },
                plaintext: Uint8Array
            ) => {
                plaintextsByJid.set(`${address.user}:${address.device}`, plaintext)
                return { type: 'msg' as const, ciphertext: plaintext }
            },
            encryptMessagesBatch: async (
                requests: readonly {
                    address: { user: string; device: number }
                    plaintext: Uint8Array
                }[]
            ) =>
                requests.map((request) => {
                    plaintextsByJid.set(
                        `${request.address.user}:${request.address.device}`,
                        request.plaintext
                    )
                    return { type: 'msg' as const, ciphertext: request.plaintext }
                })
        } as never,
        signalStore: { getRegistrationInfo: async () => null } as never,
        sessionStore: {} as never,
        identityStore: { getRemoteIdentities: async () => [new Uint8Array(32).fill(7)] } as never,
        deviceListStore: {
            getUserDevicesBatch: async () => [
                { deviceJids: ['5511000000000:0@s.whatsapp.net'], updatedAtMs: Date.now() }
            ]
        } as never,
        threadStore: { getByJid: async () => null } as never,
        chatMetadataStore: new WaChatMetadataMemoryStore(60_000),
        signalDeviceSync: {
            resolveUserJidPair: async (userJid: string) => ({ lidJid: null, pnJid: userJid })
        } as never,
        messageSecretStore: { set: async () => undefined } as never,
        getCurrentCredentials: () => ({ meJid: ME_JID }) as never,
        resolvePrivacyTokenNode: async () => null,
        onDirectMessageSent: () => undefined,
        isHostedPrimary: () => options.hostedPrimary,
        isCoexSenderIntentEnabled: () => options.coexAb === true,
        serverClock: { nowMs: () => Date.now(), nowSeconds: () => Math.floor(Date.now() / 1000) }
    })
    return { coordinator, nodes, fanoutCalls, plaintextsByJid }
}

function metaNodes(node: BinaryNode): BinaryNode[] {
    return Array.isArray(node.content) ? node.content.filter((child) => child.tag === 'meta') : []
}

function recipientMessage(harness: Harness): Proto.IMessage {
    const plaintext = harness.plaintextsByJid.get('5511999999999:0')
    assert.ok(plaintext, 'the peer device was encrypted for')
    return proto.Message.decode(unpadPkcs7(plaintext))
}

test('hosted primary tags a 1:1 send that reaches its hosted device with sender_intent=hosted', async () => {
    const harness = createHarness({
        hostedPrimary: true,
        fanout: [...PEER_DEVICES, ...OWN_DEVICES, OWN_HOSTED_DEVICE]
    })
    await harness.coordinator.sendMessage(PEER_JID, { text: 'oi' } as never, {})

    assert.equal(harness.nodes.length, 1)
    const metas = metaNodes(harness.nodes[0])
    assert.equal(metas.length, 1)
    assert.deepEqual(metas[0].attrs, { sender_intent: 'hosted' })
    assert.deepEqual(harness.fanoutCalls, [{ liveLocation: false }])
})

test('hosted primary stamps senderAccountType=HOSTED and leaves receiverAccountType unset', async () => {
    const harness = createHarness({
        hostedPrimary: true,
        fanout: [...PEER_DEVICES, OWN_HOSTED_DEVICE]
    })
    await harness.coordinator.sendMessage(PEER_JID, { text: 'oi' } as never, {})

    const metadata = recipientMessage(harness).messageContextInfo?.deviceListMetadata
    assert.equal(metadata?.senderAccountType, proto.ADVEncryptionType.HOSTED)
    assert.equal(metadata?.receiverAccountType ?? undefined, undefined)
})

test('a session that is not a hosted primary sends no sender_intent and no account type', async () => {
    const harness = createHarness({
        hostedPrimary: false,
        coexAb: true,
        fanout: [...PEER_DEVICES, OWN_HOSTED_DEVICE]
    })
    await harness.coordinator.sendMessage(PEER_JID, { text: 'oi' } as never, {})

    assert.equal(metaNodes(harness.nodes[0]).length, 0)
    assert.equal(
        recipientMessage(harness).messageContextInfo?.deviceListMetadata?.senderAccountType ??
            undefined,
        undefined
    )
    assert.deepEqual(harness.fanoutCalls, [{ liveLocation: false }])
})

test('hosted primary sends no sender_intent when no hosted device is in the fanout and the AB is off', async () => {
    const harness = createHarness({
        hostedPrimary: true,
        fanout: [...PEER_DEVICES, ...OWN_DEVICES]
    })
    await harness.coordinator.sendMessage(PEER_JID, { text: 'oi' } as never, {})

    assert.equal(metaNodes(harness.nodes[0]).length, 0)
})

test('hosted primary tags a 1:1 send without a hosted target when the coex AB is on', async () => {
    const harness = createHarness({
        hostedPrimary: true,
        coexAb: true,
        fanout: [...PEER_DEVICES, ...OWN_DEVICES]
    })
    await harness.coordinator.sendMessage(PEER_JID, { text: 'oi' } as never, {})

    assert.deepEqual(
        metaNodes(harness.nodes[0]).map((meta) => meta.attrs),
        [{ sender_intent: 'hosted' }]
    )
})

test('hosted primary also tags a send that only reaches the peer hosted device', async () => {
    const harness = createHarness({
        hostedPrimary: true,
        fanout: [...PEER_DEVICES, PEER_HOSTED_DEVICE]
    })
    await harness.coordinator.sendMessage(PEER_JID, { text: 'oi' } as never, {})

    assert.deepEqual(
        metaNodes(harness.nodes[0]).map((meta) => meta.attrs),
        [{ sender_intent: 'hosted' }]
    )
})

test('sender_intent shares the single meta node with the message meta attributes', async () => {
    const harness = createHarness({
        hostedPrimary: true,
        fanout: [...PEER_DEVICES, OWN_HOSTED_DEVICE],
        message: {
            pollCreationMessage: {
                name: 'q',
                options: [{ optionName: 'a' }, { optionName: 'b' }],
                selectableOptionsCount: 1
            }
        }
    })
    await harness.coordinator.sendMessage(PEER_JID, { text: 'oi' } as never, {})

    const metas = metaNodes(harness.nodes[0])
    assert.equal(metas.length, 1)
    assert.deepEqual(metas[0].attrs, { polltype: 'creation', sender_intent: 'hosted' })
})

test('hosted primary asks the fanout to keep its hosted device out of a live location send', async () => {
    const harness = createHarness({
        hostedPrimary: true,
        fanout: [...PEER_DEVICES, ...OWN_DEVICES],
        message: { liveLocationMessage: { degreesLatitude: 1, degreesLongitude: 2 } }
    })
    await harness.coordinator.sendMessage(PEER_JID, { text: 'oi' } as never, {})

    assert.deepEqual(harness.fanoutCalls, [{ liveLocation: true }])
    assert.equal(metaNodes(harness.nodes[0]).length, 0)
})

test('hosted primary stamps senderAccountType=HOSTED on a peer protocol message too', async () => {
    const harness = createHarness({ hostedPrimary: true, fanout: [] })
    await harness.coordinator.publishProtocolMessageToDevice(OWN_HOSTED_DEVICE, {
        type: proto.Message.ProtocolMessage.Type.APP_STATE_SYNC_KEY_REQUEST
    })

    const plaintext = harness.plaintextsByJid.get('5511000000000:99')
    assert.ok(plaintext)
    const decoded = proto.Message.decode(unpadPkcs7(plaintext))
    assert.equal(
        decoded.messageContextInfo?.deviceListMetadata?.senderAccountType,
        proto.ADVEncryptionType.HOSTED
    )
})
