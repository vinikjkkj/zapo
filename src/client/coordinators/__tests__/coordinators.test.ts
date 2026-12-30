import assert from 'node:assert/strict'
import test from 'node:test'

import type { WaAppStateSyncClient } from '@appstate/sync/WaAppStateSyncClient'
import type {
    WaAppStateMutationInput,
    WaAppStateSyncOptions,
    WaAppStateSyncResult
} from '@appstate/types'
import type { WaSuccessPersistAttributes } from '@auth/types'
import { WaAppStateMutationCoordinator } from '@client/coordinators/WaAppStateMutationCoordinator'
import { WaIncomingNodeCoordinator } from '@client/coordinators/WaIncomingNodeCoordinator'
import { WaMessageDispatchCoordinator } from '@client/coordinators/WaMessageDispatchCoordinator'
import { WaPassiveTasksCoordinator } from '@client/coordinators/WaPassiveTasksCoordinator'
import { createStreamControlHandler } from '@client/coordinators/WaStreamControlCoordinator'
import { createGroupMetadataCache } from '@client/messaging/group-metadata'
import {
    buildMediaMessageContent,
    type WaBuildMessageContext,
    type WaMediaMessageOptions
} from '@client/messaging/messages'
import type {
    WaAppStateMutationEvent,
    WaGroupEvent,
    WaGroupEventAction,
    WaIncomingMessageEvent,
    WaIncomingUnhandledStanzaEvent,
    WaOfflineThreadMetadataEvent,
    WaOutgoingMessageEvent
} from '@client/types'
import { aesGcmDecrypt } from '@crypto'
import { toSerializedPubKey } from '@crypto/core/keys'
import { createNoopLogger } from '@infra/log/types'
import type { WaMediaTransferClient } from '@media/transfer/WaMediaTransferClient'
import { getContextInfo } from '@message/context-info'
import { buildReportingTokenArtifacts } from '@message/crypto/reporting-token'
import { unpadPkcs7 } from '@message/encode/padding'
import { handleIncomingMessageAck } from '@message/primitives/incoming'
import type {
    WaMessageBuildResult,
    WaSendBusinessMessage,
    WaSendMessageContent
} from '@message/types'
import { proto, type Proto } from '@proto'
import {
    WA_APP_STATE_COLLECTION_STATES,
    WA_CONNECTION_REASONS,
    WA_DISCONNECT_REASONS,
    WA_IQ_TYPES,
    WA_NODE_TAGS,
    WA_STREAM_SIGNALING
} from '@protocol/constants'
import { parseSignalAddressFromJid } from '@protocol/jid'
import {
    SIGNAL_KEY_DATA_LENGTH,
    SIGNAL_KEY_ID_LENGTH,
    SIGNAL_REGISTRATION_ID_LENGTH,
    SIGNAL_SIGNATURE_LENGTH
} from '@signal/api/constants'
import { SignalSessionSyncApi } from '@signal/api/SignalSessionSyncApi'
import { createSignalSessionResolver } from '@signal/session/resolver'
import type { SignalAddress, SignalSessionRecord } from '@signal/types'
import type { WaStoredThreadRecord, WaThreadStore } from '@store/contracts/thread.store'
import { WaChatMetadataMemoryStore } from '@store/memory/chat-metadata.store'
import { WaGroupMetadataMemoryStore } from '@store/memory/group-metadata.store'
import { WaIdentityMemoryStore } from '@store/memory/identity.store'
import { WaMessageMemoryStore } from '@store/memory/message.store'
import { WaSessionMemoryStore } from '@store/memory/session.store'
import type { BinaryNode } from '@transport/types'
import { delay } from '@util/async'
import { bytesToBase64, intToBytes } from '@util/bytes'
import type { ServerClock } from '@util/clock'

function createStubThreadStore(
    records: ReadonlyMap<string, WaStoredThreadRecord> = new Map()
): WaThreadStore {
    return {
        upsert: async () => undefined,
        upsertBatch: async () => undefined,
        getByJid: async (jid: string) => records.get(jid) ?? null,
        list: async () => [...records.values()],
        deleteByJid: async () => 0,
        clear: async () => undefined
    }
}

function fakeSyncImpl(impl: (options?: WaAppStateSyncOptions) => Promise<WaAppStateSyncResult>) {
    return {
        appStateSync: { sync: impl } as unknown as WaAppStateSyncClient,
        mediaTransfer: {} as unknown as WaMediaTransferClient,
        isConnected: () => true
    } as const
}

function createIncomingRuntime() {
    const unhandled: unknown[] = []
    return {
        runtime: {
            handleStreamControlResult: async () => undefined,
            persistSuccessAttributes: async () => undefined,
            emitSuccessNode: () => undefined,
            updateClockSkewFromSuccess: () => undefined,
            shouldWarmupMediaConn: () => false,
            warmupMediaConn: async () => undefined,
            persistRoutingInfo: async () => undefined,
            tryResolvePendingNode: () => false,
            handleGenericIncomingNode: async () => false,
            handleIncomingIqSetNode: async () => false,
            handleLinkCodeNotificationNode: async () => false,
            handleCompanionRegRefreshNotificationNode: async () => false,
            handleIncomingMessageNode: async () => false,
            sendNode: async () => undefined,
            handleIncomingRetryReceipt: async () => undefined,
            handleMediaRetryNotification: () => undefined,
            trackOutboundReceipt: async () => undefined,
            emitIncomingReceipt: () => undefined,
            emitIncomingPresence: () => undefined,
            emitIncomingChatstate: () => undefined,
            emitIncomingCall: () => undefined,
            getCurrentCredentials: () => null,
            emitIncomingFailure: () => undefined,
            emitIncomingErrorStanza: () => undefined,
            emitIncomingNotification: () => undefined,
            emitOfflineThreadMetadata: () => undefined,
            emitMexNotification: () => undefined,
            emitRegistrationCode: () => undefined,
            emitAccountTakeoverNotice: () => undefined,
            emitGroupEvent: () => undefined,
            emitBusinessEvent: () => undefined,
            emitPictureEvent: () => undefined,
            emitUnhandledIncomingNode: (event: unknown) => {
                unhandled.push(event)
            },
            syncAppState: async () => undefined,
            stopComms: () => undefined,
            disconnect: async () => undefined,
            clearStoredCredentials: async () => undefined,
            parseDirtyBits: () => [],
            handleDirtyBits: async () => undefined
        },
        unhandled
    }
}

function createGroupEvent(input: {
    readonly action: WaGroupEventAction
    readonly groupJid?: string
    readonly contextGroupJid?: string
    readonly authorJid?: string
    readonly participants?: readonly string[]
}): WaGroupEvent {
    return {
        rawNode: {
            tag: 'notification',
            attrs: {}
        },
        rawActionNode: {
            tag: input.action,
            attrs: {}
        },
        action: input.action,
        groupJid: input.groupJid,
        contextGroupJid: input.contextGroupJid,
        authorJid: input.authorJid,
        participants: input.participants?.map((jid) => ({ jid }))
    }
}

function createMessageDispatchCoordinator(
    groupMetadataStore: WaGroupMetadataMemoryStore,
    overrides?: {
        readonly meJid?: string
        readonly meLid?: string
        readonly mobileMessageIdFormat?: () => boolean
        readonly serverClock?: ServerClock
        readonly signalDeviceSync?: {
            readonly resolveUserJidPair: (
                userJid: string
            ) => Promise<{ readonly lidJid: string | null; readonly pnJid: string | null }>
        }
        readonly emitMessageSend?: (event: WaOutgoingMessageEvent) => void
        readonly threadStore?: WaThreadStore
        readonly chatMetadataStore?: WaChatMetadataMemoryStore
        readonly buildMessageContent?: (
            content: WaSendMessageContent,
            ctx?: WaBuildMessageContext
        ) => Promise<WaMessageBuildResult>
        readonly senderKeyManager?: unknown
        readonly messageClient?: unknown
        readonly retryTracker?: unknown
        readonly fanoutResolver?: unknown
        readonly signalStore?: unknown
        readonly identityStore?: unknown
        readonly deviceListStore?: unknown
        readonly sessionResolver?: unknown
        readonly sessionStore?: unknown
        readonly signalProtocol?: unknown
    }
): WaMessageDispatchCoordinator {
    const groupMetadataCache = createGroupMetadataCache({
        groupMetadataStore,
        queryGroupMetadata: async () => ({ participants: [] }),
        logger: createNoopLogger()
    })

    return new WaMessageDispatchCoordinator({
        logger: createNoopLogger(),
        emitMessageSend: overrides?.emitMessageSend,
        messageClient: (overrides?.messageClient ?? {}) as never,
        retryTracker: (overrides?.retryTracker ?? {}) as never,
        sessionResolver: (overrides?.sessionResolver ?? {}) as never,
        fanoutResolver: (overrides?.fanoutResolver ?? {}) as never,
        groupMetadataCache,
        appStateSyncKeyProtocol: {} as never,
        buildMessageContent: overrides?.buildMessageContent ?? (async () => ({ message: {} })),
        senderKeyManager: (overrides?.senderKeyManager ?? {}) as never,
        signalProtocol: (overrides?.signalProtocol ?? {}) as never,
        signalStore: (overrides?.signalStore ?? {}) as never,
        sessionStore: (overrides?.sessionStore ?? {}) as never,
        identityStore: (overrides?.identityStore ?? {}) as never,
        deviceListStore: (overrides?.deviceListStore ?? {}) as never,
        threadStore: overrides?.threadStore ?? createStubThreadStore(),
        chatMetadataStore: overrides?.chatMetadataStore ?? new WaChatMetadataMemoryStore(60_000),
        signalDeviceSync: (overrides?.signalDeviceSync ?? {
            resolveUserJidPair: async (userJid: string) => ({ lidJid: null, pnJid: userJid })
        }) as never,
        messageSecretStore: {
            set: async (_id: string, _entry: { secret: Uint8Array; senderJid: string }) => {}
        } as never,
        getCurrentCredentials: () =>
            overrides?.meJid || overrides?.meLid
                ? ({ meJid: overrides.meJid, meLid: overrides.meLid } as never)
                : null,
        resolvePrivacyTokenNode: async () => null,
        onDirectMessageSent: () => undefined,
        mobileMessageIdFormat: overrides?.mobileMessageIdFormat,
        serverClock: overrides?.serverClock ?? {
            nowMs: () => Date.now(),
            nowSeconds: () => Math.floor(Date.now() / 1000)
        }
    })
}

function buildAppStateSyncResult(
    pendingMutations: readonly WaAppStateMutationInput[],
    state: WaAppStateSyncResult['collections'][number]['state']
): WaAppStateSyncResult {
    const collections = [...new Set(pendingMutations.map((mutation) => mutation.collection))].map(
        (collection) => ({
            collection,
            state
        })
    )
    return { collections }
}

function callResolveOutgoingSecretSenderJid(coordinator: WaMessageDispatchCoordinator): string {
    return (
        coordinator as unknown as {
            resolveOutgoingSecretSenderJid(): string
        }
    ).resolveOutgoingSecretSenderJid()
}

function callResolvePeerRecipientPn(
    coordinator: WaMessageDispatchCoordinator,
    recipientUserJid: string,
    directRecipientJid: string
): Promise<string | undefined> {
    return (
        coordinator as unknown as {
            resolvePeerRecipientPn(a: string, b: string): Promise<string | undefined>
        }
    ).resolvePeerRecipientPn(recipientUserJid, directRecipientJid)
}

test('message dispatch emits message_send with the outbound proto and destination', async () => {
    const events: WaOutgoingMessageEvent[] = []
    const coordinator = createMessageDispatchCoordinator(new WaGroupMetadataMemoryStore(), {
        meJid: '5511000000000@s.whatsapp.net',
        emitMessageSend: (event) => events.push(event)
    })
    // The mocked signal/crypto deps throw after the proto is built; the event
    // fires before encryption, so it lands even though the send itself rejects.
    await coordinator
        .sendMessage('5511999999999@s.whatsapp.net', { text: 'oi' } as never, {})
        .catch(() => undefined)
    assert.equal(events.length, 1)
    assert.equal(events[0]?.to, '5511999999999@s.whatsapp.net')
    assert.ok(events[0]?.message)
})

test('message dispatch keeps a user messageAssociation next to the injected secret and icdc', async () => {
    const messageAssociation: Proto.IMessageAssociation = {
        associationType: proto.MessageAssociation.AssociationType.MEDIA_ALBUM,
        parentMessageKey: {
            remoteJid: '120363000000000000@g.us',
            fromMe: true,
            id: 'ALBUM-PARENT'
        }
    }
    let sentPlaintext: Uint8Array | undefined
    const stop = new Error('stop after encode')
    const coordinator = createMessageDispatchCoordinator(new WaGroupMetadataMemoryStore(), {
        meJid: '5511000000000@s.whatsapp.net',
        buildMessageContent: async () => ({
            message: { messageContextInfo: { messageAssociation }, imageMessage: { caption: 'c' } }
        }),
        signalStore: { getRegistrationInfo: async () => null },
        deviceListStore: {
            getUserDevicesBatch: async () => [
                { deviceJids: ['5511000000000:0@s.whatsapp.net'], updatedAtMs: Date.now() }
            ]
        },
        identityStore: { getRemoteIdentities: async () => [new Uint8Array(32).fill(7)] },
        senderKeyManager: {
            prepareGroupEncryption: async (
                _groupJid: string,
                _sender: unknown,
                plaintext: Uint8Array
            ) => {
                sentPlaintext = plaintext
                throw stop
            }
        }
    })

    await assert.rejects(
        () =>
            coordinator.sendMessage(
                '120363000000000001@g.us',
                { type: 'image', media: new Uint8Array(1) },
                { expirationSeconds: 60 }
            ),
        stop
    )

    const decoded = proto.Message.decode(unpadPkcs7(sentPlaintext!))
    const context = decoded.messageContextInfo
    assert.equal(
        context?.messageAssociation?.associationType,
        proto.MessageAssociation.AssociationType.MEDIA_ALBUM
    )
    assert.equal(context?.messageAssociation?.parentMessageKey?.id, 'ALBUM-PARENT')
    assert.equal(context?.messageSecret?.byteLength, 32)
    assert.ok(context?.deviceListMetadata?.senderKeyHash?.byteLength)
    assert.equal(decoded.imageMessage?.contextInfo?.expiration, 60)
})

test('message dispatch keeps the user messageContextInfo on a quoted typed text send', async () => {
    const messageAssociation: Proto.IMessageAssociation = {
        associationType: proto.MessageAssociation.AssociationType.MEDIA_ALBUM,
        parentMessageKey: { remoteJid: '120363000000000001@g.us', fromMe: true, id: 'PARENT' }
    }
    let sentPlaintext: Uint8Array | undefined
    const stop = new Error('stop after encode')
    const coordinator = createMessageDispatchCoordinator(new WaGroupMetadataMemoryStore(), {
        meJid: '5511000000000@s.whatsapp.net',
        buildMessageContent: (content) =>
            buildMediaMessageContent(
                { logger: createNoopLogger() } as unknown as WaMediaMessageOptions,
                content
            ),
        signalStore: { getRegistrationInfo: async () => null },
        senderKeyManager: {
            prepareGroupEncryption: async (
                _groupJid: string,
                _sender: unknown,
                plaintext: Uint8Array
            ) => {
                sentPlaintext = plaintext
                throw stop
            }
        }
    })

    await assert.rejects(
        () =>
            coordinator.sendMessage(
                '120363000000000001@g.us',
                { type: 'text', text: 'hi', messageContextInfo: { messageAssociation } },
                {
                    expirationSeconds: 60,
                    quote: {
                        remoteJid: '120363000000000001@g.us',
                        id: 'QUOTED',
                        fromMe: false,
                        participant: '5511888888888@s.whatsapp.net'
                    }
                }
            ),
        stop
    )

    const decoded = proto.Message.decode(unpadPkcs7(sentPlaintext!))
    assert.equal(decoded.extendedTextMessage?.text, 'hi')
    assert.equal(decoded.extendedTextMessage?.contextInfo?.stanzaId, 'QUOTED')
    assert.equal(decoded.extendedTextMessage?.contextInfo?.expiration, 60)
    assert.equal(decoded.messageContextInfo?.messageAssociation?.parentMessageKey?.id, 'PARENT')
    assert.equal(decoded.messageContextInfo?.messageSecret?.byteLength, 32)
})

test('message dispatch stamps mediatype=sticker and quotes inside a raw audio sticker wrapper', async () => {
    const sticker: Proto.IMessage = {
        stickerMessage: { mimetype: 'image/webp', isLottie: true, audioMessage: {} }
    }
    const input: Proto.IMessage = { audioStickerMessage: { message: sticker } }
    let published: BinaryNode | undefined
    let sentPlaintext: Uint8Array | undefined
    const stop = new Error('stop after publish')
    const coordinator = createMessageDispatchCoordinator(new WaGroupMetadataMemoryStore(), {
        meJid: '5511000000000@s.whatsapp.net',
        buildMessageContent: (content) =>
            buildMediaMessageContent(
                { logger: createNoopLogger() } as unknown as WaMediaMessageOptions,
                content
            ),
        signalStore: { getRegistrationInfo: async () => null },
        fanoutResolver: { resolveGroupParticipantDeviceJids: async () => [] },
        retryTracker: {
            track: async (_meta: unknown, publish: () => Promise<unknown>) => publish()
        },
        messageClient: {
            publishNode: async (node: BinaryNode) => {
                published = node
                throw stop
            }
        },
        senderKeyManager: {
            prepareGroupEncryption: async (
                _groupJid: string,
                _sender: unknown,
                plaintext: Uint8Array
            ) => {
                sentPlaintext = plaintext
                return {
                    distributionMessage: {},
                    ciphertext: { ciphertext: new Uint8Array(1) },
                    keyId: 1
                }
            }
        }
    })

    await assert.rejects(
        () =>
            coordinator.sendMessage('120363000000000001@g.us', input, {
                expirationSeconds: 60,
                quote: {
                    remoteJid: '120363000000000001@g.us',
                    id: 'QUOTED',
                    fromMe: false,
                    participant: '5511888888888@s.whatsapp.net'
                }
            }),
        stop
    )

    assert.equal(published?.attrs.type, 'media')
    const enc = (published?.content as BinaryNode[]).find((child) => child.tag === 'enc')
    assert.equal(enc?.attrs.mediatype, 'sticker')

    const decoded = proto.Message.decode(unpadPkcs7(sentPlaintext!))
    assert.equal(
        decoded.audioStickerMessage?.message?.stickerMessage?.contextInfo?.stanzaId,
        'QUOTED'
    )
    assert.equal(decoded.audioStickerMessage?.message?.stickerMessage?.contextInfo?.expiration, 60)
    assert.equal(decoded.audioStickerMessage?.message?.stickerMessage?.isLottie, true)
    assert.deepEqual(input, { audioStickerMessage: { message: sticker } })
    assert.equal(sticker.stickerMessage?.contextInfo, undefined)
})

test('message dispatch publishes a form_message flow with a bare native_flow name', async () => {
    let published: BinaryNode | undefined
    const stop = new Error('stop after publish')
    const coordinator = createMessageDispatchCoordinator(new WaGroupMetadataMemoryStore(), {
        meJid: '5511000000000@s.whatsapp.net',
        buildMessageContent: async () => ({
            message: {
                interactiveMessage: {
                    nativeFlowMessage: {
                        buttons: [{ name: 'form_message', buttonParamsJson: '{}' }]
                    }
                }
            }
        }),
        signalStore: { getRegistrationInfo: async () => null },
        fanoutResolver: { resolveGroupParticipantDeviceJids: async () => [] },
        retryTracker: {
            track: async (_meta: unknown, publish: () => Promise<unknown>) => publish()
        },
        messageClient: {
            publishNode: async (node: BinaryNode) => {
                published = node
                throw stop
            }
        },
        senderKeyManager: {
            prepareGroupEncryption: async () => ({
                distributionMessage: {},
                ciphertext: { ciphertext: new Uint8Array(1) },
                keyId: 1
            })
        }
    })

    await assert.rejects(
        () => coordinator.sendMessage('120363000000000001@g.us', { text: 'x' } as never, {}),
        stop
    )

    assert.equal(published?.attrs.type, 'text')
    const biz = (published?.content as BinaryNode[]).find((child) => child.tag === 'biz')
    const interactive = (biz?.content as BinaryNode[])[0]
    assert.deepEqual(interactive.attrs, { type: 'native_flow', v: '1' })
    assert.deepEqual((interactive.content as BinaryNode[])[0].attrs, { name: 'form_message' })
})

test('outgoing secret sender prefers meLid and recedes to meJid when lid is malformed', () => {
    const store = new WaGroupMetadataMemoryStore()
    const withLid = createMessageDispatchCoordinator(store, {
        meJid: '5511000000000:12@s.whatsapp.net',
        meLid: '123456789:3@lid'
    })
    assert.equal(callResolveOutgoingSecretSenderJid(withLid), '123456789@lid')

    const malformedLid = createMessageDispatchCoordinator(store, {
        meJid: '5511000000000:12@s.whatsapp.net',
        meLid: 'not-a-jid'
    })
    assert.equal(callResolveOutgoingSecretSenderJid(malformedLid), '5511000000000@s.whatsapp.net')

    const malformedLidWithAt = createMessageDispatchCoordinator(store, {
        meJid: '5511000000000@s.whatsapp.net',
        meLid: '@lid'
    })
    assert.equal(
        callResolveOutgoingSecretSenderJid(malformedLidWithAt),
        '5511000000000@s.whatsapp.net'
    )

    const bothMalformed = createMessageDispatchCoordinator(store, {
        meJid: 'not-a-jid',
        meLid: 'also-bad'
    })
    assert.equal(callResolveOutgoingSecretSenderJid(bothMalformed), '')
})

test('resolvePeerRecipientPn: a PN-addressed caller on a LID envelope stamps that PN', async () => {
    const coordinator = createMessageDispatchCoordinator(new WaGroupMetadataMemoryStore())
    const pn = await callResolvePeerRecipientPn(
        coordinator,
        '5511999999999@s.whatsapp.net',
        '88880000@lid'
    )
    assert.equal(pn, '5511999999999@s.whatsapp.net')
})

test('resolvePeerRecipientPn: a LID-addressed caller resolves the PN from the jid pair', async () => {
    const coordinator = createMessageDispatchCoordinator(new WaGroupMetadataMemoryStore(), {
        signalDeviceSync: {
            resolveUserJidPair: async () => ({
                lidJid: '88880000@lid',
                pnJid: '5511999999999@s.whatsapp.net'
            })
        }
    })
    const pn = await callResolvePeerRecipientPn(coordinator, '88880000@lid', '88880000@lid')
    assert.equal(pn, '5511999999999@s.whatsapp.net')
})

test('resolvePeerRecipientPn: a LID-addressed caller with an unresolved PN drops the attribute', async () => {
    const coordinator = createMessageDispatchCoordinator(new WaGroupMetadataMemoryStore(), {
        signalDeviceSync: {
            resolveUserJidPair: async () => ({ lidJid: '88880000@lid', pnJid: null })
        }
    })
    const pn = await callResolvePeerRecipientPn(coordinator, '88880000@lid', '88880000@lid')
    assert.equal(pn, undefined)
})

test('resolvePeerRecipientPn: a PN-addressed envelope stamps nothing', async () => {
    const coordinator = createMessageDispatchCoordinator(new WaGroupMetadataMemoryStore())
    const pn = await callResolvePeerRecipientPn(
        coordinator,
        '5511999999999@s.whatsapp.net',
        '5511999999999@s.whatsapp.net'
    )
    assert.equal(pn, undefined)
})

test('incoming node coordinator supports dynamic handler registration and unregistration', async () => {
    const { runtime, unhandled } = createIncomingRuntime()
    const coordinator = new WaIncomingNodeCoordinator({
        logger: createNoopLogger(),
        runtime,
        offlineResume: {
            trackOfflineStanza() {},
            handleOfflinePreview() {},
            handleOfflineComplete() {},
            reset() {},
            isComplete: false,
            isResuming: false
        } as never
    })

    let handledCount = 0
    const handler = async () => {
        handledCount += 1
        return true
    }

    const unregister = coordinator.registerIncomingHandler({
        tag: 'custom',
        handler
    })

    await coordinator.handleIncomingNode({ tag: 'custom', attrs: {} })
    assert.equal(handledCount, 1)

    unregister()
    await coordinator.handleIncomingNode({ tag: 'custom', attrs: {} })
    assert.equal(handledCount, 1)
    assert.equal(unhandled.length, 1)
})

test('incoming node coordinator runs stanza filters and acks blocked tags', async () => {
    const { runtime: baseRuntime, unhandled } = createIncomingRuntime()
    const sent: BinaryNode[] = []
    let dispatched = 0
    const runtime = {
        ...baseRuntime,
        sendNode: async (node: BinaryNode) => {
            sent.push(node)
        },
        handleGenericIncomingNode: async () => {
            dispatched += 1
            return false
        }
    }
    const coordinator = new WaIncomingNodeCoordinator({
        logger: createNoopLogger(),
        runtime,
        offlineResume: {
            trackOfflineStanza() {},
            handleOfflinePreview() {},
            handleOfflineComplete() {},
            reset() {},
            isComplete: false,
            isResuming: false
        } as never
    })

    const calls: BinaryNode[] = []
    const unregister = coordinator.registerIncomingStanzaFilter((node) => {
        calls.push(node)
        return node.attrs.sender_pn === '5511999990000'
    })

    await coordinator.handleIncomingNode({
        tag: 'message',
        attrs: {
            id: 'MSG1',
            from: '5511999990000@s.whatsapp.net',
            sender_pn: '5511999990000'
        }
    })
    assert.equal(calls.length, 1)
    assert.equal(dispatched, 0)
    assert.equal(unhandled.length, 0)
    assert.equal(sent.length, 1)
    assert.equal(sent[0].tag, 'ack')
    assert.equal(sent[0].attrs.id, 'MSG1')
    assert.equal(sent[0].attrs.to, '5511999990000@s.whatsapp.net')
    assert.equal(sent[0].attrs.class, 'message')

    await coordinator.handleIncomingNode({
        tag: 'message',
        attrs: { id: 'MSG2', from: '5511888880000@s.whatsapp.net' }
    })
    assert.equal(calls.length, 2)
    assert.equal(sent.length, 1)
    assert.equal(unhandled.length, 1)

    unregister()
    await coordinator.handleIncomingNode({
        tag: 'message',
        attrs: { id: 'MSG3', from: '5511999990000@s.whatsapp.net', sender_pn: '5511999990000' }
    })
    assert.equal(calls.length, 2)
    assert.equal(unhandled.length, 2)
})

test('incoming node coordinator stanza filters skip success and failure tags', async () => {
    const { runtime: baseRuntime } = createIncomingRuntime()
    let emittedSuccess = 0
    let failureEmitted = 0
    const runtime = {
        ...baseRuntime,
        emitSuccessNode: () => {
            emittedSuccess += 1
        },
        emitIncomingFailure: () => {
            failureEmitted += 1
        }
    }
    const coordinator = new WaIncomingNodeCoordinator({
        logger: createNoopLogger(),
        runtime,
        offlineResume: {
            trackOfflineStanza() {},
            handleOfflinePreview() {},
            handleOfflineComplete() {},
            reset() {},
            isComplete: false,
            isResuming: false
        } as never
    })

    let filterCalls = 0
    coordinator.registerIncomingStanzaFilter(() => {
        filterCalls += 1
        return true
    })

    await coordinator.handleIncomingNode({ tag: 'success', attrs: {} })
    await coordinator.handleIncomingNode({ tag: 'failure', attrs: {} })

    assert.equal(filterCalls, 0)
    assert.equal(emittedSuccess, 1)
    assert.equal(failureEmitted, 1)
})

test('incoming node coordinator hands the success static_pq_key to the persisted attributes', async () => {
    const { runtime: baseRuntime } = createIncomingRuntime()
    const persisted: WaSuccessPersistAttributes[] = []
    const coordinator = new WaIncomingNodeCoordinator({
        logger: createNoopLogger(),
        runtime: {
            ...baseRuntime,
            persistSuccessAttributes: async (attributes) => {
                persisted.push(attributes)
            }
        },
        offlineResume: {
            trackOfflineStanza() {},
            handleOfflinePreview() {},
            handleOfflineComplete() {},
            reset() {},
            isComplete: false,
            isResuming: false
        } as never
    })

    const key = new Uint8Array(800).map((_, index) => (index * 5 + 1) & 0xff)
    await coordinator.handleIncomingNode({
        tag: 'success',
        attrs: { lid: '100@lid', static_pq_key: bytesToBase64(key) }
    })
    await coordinator.handleIncomingNode({
        tag: 'success',
        attrs: { static_pq_key: bytesToBase64(new Uint8Array(32).fill(4)) }
    })
    await coordinator.handleIncomingNode({ tag: 'success', attrs: { lid: '100@lid' } })

    assert.equal(persisted.length, 3)
    assert.deepEqual(persisted[0].serverStaticPqKey, key)
    assert.equal(persisted[0].meLid, '100@lid')
    assert.equal(persisted[1].serverStaticPqKey, undefined)
    assert.equal(persisted[2].serverStaticPqKey, undefined)
})

const STATUS_POSTER_DEVICE = '5511999990000:7@s.whatsapp.net'
const STATUS_POSTER_USER = '5511999990000@s.whatsapp.net'
const USER_LID = '120000000000001@lid'
const STATUS_GROUP = '120363000000000000@g.us'
const STATUS_NEWSLETTER = '120363111111111111@newsletter'

function paddedConversation(text: string): Uint8Array {
    const encoded = proto.Message.encode({ conversation: text }).finish()
    const out = new Uint8Array(encoded.length + 1)
    out.set(encoded, 0)
    out[encoded.length] = 1
    return out
}

function toTagAndAttrs(nodes: readonly BinaryNode[]) {
    return nodes.map((node) => ({ tag: node.tag, attrs: node.attrs }))
}

function createStatusHarness(
    options: {
        readonly decrypt?: () => Promise<Uint8Array>
        readonly emitUnhandledThrows?: boolean
    } = {}
) {
    const { runtime: baseRuntime } = createIncomingRuntime()
    const sent: BinaryNode[] = []
    const emitted: WaIncomingMessageEvent[] = []
    const unhandled: WaIncomingUnhandledStanzaEvent[] = []
    const order: string[] = []
    const sendNode = async (node: BinaryNode) => {
        order.push('send')
        sent.push(node)
    }
    const emitUnhandled = (event: WaIncomingUnhandledStanzaEvent) => {
        order.push('unhandled')
        unhandled.push(event)
        if (options.emitUnhandledThrows) {
            throw new Error('listener failed')
        }
    }
    const messageOptions: Parameters<typeof handleIncomingMessageAck>[1] = {
        logger: createNoopLogger(),
        sendNode,
        getMeJid: () => '5511000000000@s.whatsapp.net',
        signalProtocol: {
            decryptMessage: options.decrypt ?? (async () => paddedConversation('a status update'))
        } as never,
        senderKeyManager: {
            decryptGroupMessage: async () => paddedConversation('a status update'),
            processSenderKeyDistributionPayload: async () => undefined
        } as never,
        emitIncomingMessage: (event) => {
            emitted.push(event)
        },
        emitUnhandledStanza: emitUnhandled
    }
    const coordinator = new WaIncomingNodeCoordinator({
        logger: createNoopLogger(),
        runtime: {
            ...baseRuntime,
            sendNode,
            handleIncomingMessageNode: (node) => handleIncomingMessageAck(node, messageOptions),
            emitUnhandledIncomingNode: emitUnhandled
        },
        offlineResume: {
            trackOfflineStanza() {},
            handleOfflinePreview() {},
            handleOfflineComplete() {},
            reset() {},
            isComplete: false,
            isResuming: false
        } as never
    })
    return { coordinator, sent, emitted, unhandled, order }
}

test('incoming node coordinator decrypts a <status> stanza and answers with class status', async () => {
    const { coordinator, sent, emitted, unhandled } = createStatusHarness()

    await coordinator.handleIncomingNode({
        tag: 'status',
        attrs: {
            id: 'STATUS1',
            from: 'status@broadcast',
            type: 'media',
            participant: STATUS_POSTER_DEVICE,
            t: '1700000000'
        },
        content: [{ tag: 'enc', attrs: { v: '2', type: 'pkmsg' }, content: new Uint8Array([1]) }]
    })

    assert.equal(emitted.length, 1)
    assert.equal(emitted[0].message?.conversation, 'a status update')
    assert.equal(emitted[0].rawNode.tag, 'status')
    assert.equal(emitted[0].timestampSeconds, 1700000000)
    assert.deepEqual(emitted[0].key, {
        remoteJid: 'status@broadcast',
        id: 'STATUS1',
        fromMe: false,
        isGroup: false,
        isBroadcast: true,
        isNewsletter: false,
        senderDevice: 7,
        participant: STATUS_POSTER_USER
    })
    assert.deepEqual(sent, [
        {
            tag: 'receipt',
            attrs: {
                id: 'STATUS1',
                to: 'status@broadcast',
                participant: STATUS_POSTER_DEVICE,
                class: 'status'
            }
        }
    ])
    assert.equal(unhandled.length, 0)
})

test('incoming node coordinator routes a group <status> through the group path with class status', async () => {
    const { coordinator, sent, emitted, unhandled } = createStatusHarness()

    await coordinator.handleIncomingNode({
        tag: 'status',
        attrs: {
            id: 'GSTATUS1',
            from: STATUS_GROUP,
            type: 'text',
            participant: STATUS_POSTER_DEVICE,
            t: '1700000000'
        },
        content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: new Uint8Array([1]) }]
    })

    assert.equal(emitted.length, 1)
    assert.equal(emitted[0].message?.conversation, 'a status update')
    assert.equal(emitted[0].key.remoteJid, STATUS_GROUP)
    assert.equal(emitted[0].key.isGroup, true)
    assert.equal(emitted[0].key.participant, STATUS_POSTER_USER)
    assert.deepEqual(sent, [
        {
            tag: 'receipt',
            attrs: {
                id: 'GSTATUS1',
                to: STATUS_GROUP,
                participant: STATUS_POSTER_DEVICE,
                class: 'status'
            }
        }
    ])
    assert.equal(unhandled.length, 0)
})

test('a group <message> flagged is_group_status is answered with class status', async () => {
    const { coordinator, sent } = createStatusHarness()

    await coordinator.handleIncomingNode({
        tag: 'message',
        attrs: {
            id: 'GSTATUS2',
            from: STATUS_GROUP,
            type: 'text',
            participant: STATUS_POSTER_DEVICE
        },
        content: [
            { tag: 'meta', attrs: { is_group_status: 'true' } },
            { tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: new Uint8Array([1]) }
        ]
    })

    assert.deepEqual(
        sent.map((node) => node.attrs),
        [{ id: 'GSTATUS2', to: STATUS_GROUP, participant: STATUS_POSTER_DEVICE, class: 'status' }]
    )
})

test('delivery receipt of a <message> from status@broadcast carries class status, a group message does not', async () => {
    const { coordinator, sent } = createStatusHarness()
    const enc = { tag: 'enc', attrs: { v: '2', type: 'pkmsg' }, content: new Uint8Array([1]) }

    await coordinator.handleIncomingNode({
        tag: 'message',
        attrs: {
            id: 'MSTATUS1',
            from: 'status@broadcast',
            type: 'media',
            participant: STATUS_POSTER_DEVICE
        },
        content: [enc]
    })
    await coordinator.handleIncomingNode({
        tag: 'message',
        attrs: { id: 'GMSG1', from: STATUS_GROUP, type: 'text', participant: STATUS_POSTER_DEVICE },
        content: [enc]
    })

    assert.deepEqual(
        sent.map((node) => node.attrs),
        [
            {
                id: 'MSTATUS1',
                to: 'status@broadcast',
                participant: STATUS_POSTER_DEVICE,
                class: 'status'
            },
            { id: 'GMSG1', to: STATUS_GROUP, participant: STATUS_POSTER_DEVICE }
        ]
    )
})

test('retry receipt of an undecryptable <status> carries no class', async () => {
    const { coordinator, sent, unhandled } = createStatusHarness({
        decrypt: async () => {
            throw new Error('decrypt failed')
        }
    })

    await coordinator.handleIncomingNode({
        tag: 'status',
        attrs: {
            id: 'STATUS1',
            from: 'status@broadcast',
            type: 'media',
            participant: STATUS_POSTER_DEVICE,
            t: '1700000000'
        },
        content: [{ tag: 'enc', attrs: { v: '2', type: 'pkmsg' }, content: new Uint8Array([1]) }]
    })

    assert.deepEqual(sent, [
        {
            tag: 'receipt',
            attrs: {
                id: 'STATUS1',
                to: 'status@broadcast',
                type: 'retry',
                participant: STATUS_POSTER_DEVICE
            },
            content: [{ tag: 'retry', attrs: { count: '1', id: 'STATUS1', t: '1700000000' } }]
        }
    ])
    assert.deepEqual(
        unhandled.map((event) => event.reason),
        ['message.decrypt_failed.pkmsg']
    )
})

test('fallback acks of a <status> use class status, those of a <message> keep class message even in a status context', async () => {
    const { coordinator, sent, emitted } = createStatusHarness()

    await coordinator.handleIncomingNode({
        tag: 'status',
        attrs: {
            id: 'STATUS1',
            from: 'status@broadcast',
            type: 'medianotify',
            participant: STATUS_POSTER_DEVICE
        }
    })
    await coordinator.handleIncomingNode({
        tag: 'status',
        attrs: {
            id: 'STATUS2',
            from: 'status@broadcast',
            type: 'media',
            participant: STATUS_POSTER_DEVICE
        },
        content: [{ tag: 'unavailable', attrs: { type: 'view_once' } }]
    })
    await coordinator.handleIncomingNode({
        tag: 'message',
        attrs: { id: 'MSG1', from: '5511888880000@s.whatsapp.net', type: 'medianotify' }
    })
    await coordinator.handleIncomingNode({
        tag: 'message',
        attrs: {
            id: 'MSTATUS1',
            from: 'status@broadcast',
            type: 'medianotify',
            participant: STATUS_POSTER_DEVICE
        }
    })
    await coordinator.handleIncomingNode({
        tag: 'message',
        attrs: {
            id: 'GSTATUS3',
            from: STATUS_GROUP,
            type: 'text',
            participant: STATUS_POSTER_DEVICE
        },
        content: [
            { tag: 'meta', attrs: { is_group_status: 'true' } },
            { tag: 'unavailable', attrs: { type: 'view_once' } }
        ]
    })

    assert.deepEqual(sent, [
        {
            tag: 'ack',
            attrs: {
                id: 'STATUS1',
                to: 'status@broadcast',
                class: 'status',
                type: 'medianotify',
                participant: STATUS_POSTER_DEVICE
            }
        },
        {
            tag: 'ack',
            attrs: {
                id: 'STATUS2',
                to: 'status@broadcast',
                class: 'status',
                type: 'media',
                participant: STATUS_POSTER_DEVICE
            }
        },
        {
            tag: 'ack',
            attrs: {
                id: 'MSG1',
                to: '5511888880000@s.whatsapp.net',
                class: 'message',
                type: 'medianotify',
                from: '5511000000000@s.whatsapp.net'
            }
        },
        {
            tag: 'ack',
            attrs: {
                id: 'MSTATUS1',
                to: 'status@broadcast',
                class: 'message',
                type: 'medianotify',
                participant: STATUS_POSTER_DEVICE,
                from: '5511000000000@s.whatsapp.net'
            }
        },
        {
            tag: 'ack',
            attrs: {
                id: 'GSTATUS3',
                to: STATUS_GROUP,
                class: 'message',
                type: 'text',
                participant: STATUS_POSTER_DEVICE,
                from: '5511000000000@s.whatsapp.net'
            }
        }
    ])
    assert.equal(emitted.length, 0)
})

test('incoming node coordinator acks a newsletter <status> without participant before reporting it', async () => {
    const { coordinator, sent, emitted, unhandled, order } = createStatusHarness({
        emitUnhandledThrows: true
    })

    await assert.rejects(
        coordinator.handleIncomingNode({
            tag: 'status',
            attrs: {
                id: 'STATUS2',
                from: STATUS_NEWSLETTER,
                type: 'text',
                participant: STATUS_POSTER_DEVICE
            }
        }),
        /listener failed/
    )

    assert.deepEqual(sent, [
        {
            tag: 'ack',
            attrs: { id: 'STATUS2', to: STATUS_NEWSLETTER, class: 'status', type: 'text' }
        }
    ])
    assert.deepEqual(order, ['send', 'unhandled'])
    assert.equal(unhandled[0].reason, 'unhandled.status')
    assert.equal(emitted.length, 0)
})

test('incoming node coordinator cannot answer a <status> without id or from', async () => {
    const { coordinator, sent, emitted, unhandled } = createStatusHarness()

    await coordinator.handleIncomingNode({
        tag: 'status',
        attrs: { from: 'status@broadcast', type: 'media' }
    })
    await coordinator.handleIncomingNode({
        tag: 'status',
        attrs: { id: 'STATUS1', type: 'media' }
    })

    assert.equal(sent.length, 0)
    assert.equal(emitted.length, 0)
    assert.deepEqual(
        unhandled.map((event) => event.reason),
        ['unhandled.status', 'unhandled.status']
    )
})

test('incoming node coordinator nacks a <status> without type as an unrecognized type, a newsletter one as unhandled', async () => {
    const { coordinator, sent, emitted } = createStatusHarness()

    await coordinator.handleIncomingNode({
        tag: 'status',
        attrs: { id: 'STATUS2', from: 'status@broadcast', participant: STATUS_POSTER_DEVICE }
    })
    await coordinator.handleIncomingNode({
        tag: 'status',
        attrs: { id: 'STATUS3', from: STATUS_POSTER_USER }
    })
    await coordinator.handleIncomingNode({
        tag: 'status',
        attrs: { id: 'STATUS4', from: STATUS_NEWSLETTER }
    })
    await coordinator.handleIncomingNode({
        tag: 'status',
        attrs: { id: 'STATUS5', from: STATUS_NEWSLETTER, participant: STATUS_POSTER_DEVICE }
    })

    assert.deepEqual(toTagAndAttrs(sent), [
        {
            tag: 'ack',
            attrs: {
                id: 'STATUS2',
                to: 'status@broadcast',
                class: 'status',
                error: '490',
                participant: STATUS_POSTER_DEVICE
            }
        },
        {
            tag: 'ack',
            attrs: { id: 'STATUS3', to: STATUS_POSTER_USER, class: 'status', error: '490' }
        },
        {
            tag: 'ack',
            attrs: { id: 'STATUS4', to: STATUS_NEWSLETTER, class: 'status', error: '500' }
        },
        {
            tag: 'ack',
            attrs: {
                id: 'STATUS5',
                to: STATUS_NEWSLETTER,
                class: 'status',
                error: '500',
                participant: STATUS_POSTER_DEVICE
            }
        }
    ])
    assert.equal(emitted.length, 0)
})

test('a <status> from a user JID gets a receipt without class and fallback acks with class status', async () => {
    const { coordinator, sent } = createStatusHarness()

    await coordinator.handleIncomingNode({
        tag: 'status',
        attrs: { id: 'USTATUS1', from: USER_LID, type: 'text' },
        content: [{ tag: 'enc', attrs: { v: '2', type: 'pkmsg' }, content: new Uint8Array([1]) }]
    })
    await coordinator.handleIncomingNode({
        tag: 'status',
        attrs: { id: 'USTATUS2', from: USER_LID, type: 'medianotify' }
    })
    await coordinator.handleIncomingNode({
        tag: 'status',
        attrs: { id: 'USTATUS3', from: USER_LID, type: 'text' },
        content: [{ tag: 'unavailable', attrs: { type: 'view_once' } }]
    })

    assert.deepEqual(sent, [
        { tag: 'receipt', attrs: { id: 'USTATUS1', to: USER_LID } },
        {
            tag: 'ack',
            attrs: { id: 'USTATUS2', to: USER_LID, class: 'status', type: 'medianotify' }
        },
        { tag: 'ack', attrs: { id: 'USTATUS3', to: USER_LID, class: 'status', type: 'text' } }
    ])
})

test('a <status> dropped by a stanza filter is acked with class status, a <message> from status@broadcast with class message', async () => {
    const { coordinator, sent, emitted, unhandled } = createStatusHarness()
    coordinator.registerIncomingStanzaFilter(() => true)

    await coordinator.handleIncomingNode({
        tag: 'status',
        attrs: {
            id: 'STATUS4',
            from: 'status@broadcast',
            type: 'media',
            participant: STATUS_POSTER_DEVICE
        }
    })
    await coordinator.handleIncomingNode({
        tag: 'message',
        attrs: {
            id: 'MSTATUS4',
            from: 'status@broadcast',
            type: 'media',
            participant: STATUS_POSTER_DEVICE
        }
    })

    assert.deepEqual(
        sent.map((node) => node.attrs),
        [
            {
                id: 'STATUS4',
                to: 'status@broadcast',
                class: 'status',
                type: 'media',
                participant: STATUS_POSTER_DEVICE
            },
            {
                id: 'MSTATUS4',
                to: 'status@broadcast',
                class: 'message',
                type: 'media',
                participant: STATUS_POSTER_DEVICE
            }
        ]
    )
    assert.equal(emitted.length, 0)
    assert.equal(unhandled.length, 0)
})

test('a group <message> flagged is_group_status dropped by a stanza filter is acked with class message', async () => {
    const { coordinator, sent } = createStatusHarness()
    coordinator.registerIncomingStanzaFilter(() => true)

    await coordinator.handleIncomingNode({
        tag: 'message',
        attrs: {
            id: 'GSTATUS5',
            from: STATUS_GROUP,
            type: 'text',
            participant: STATUS_POSTER_DEVICE
        },
        content: [{ tag: 'meta', attrs: { is_group_status: 'true' } }]
    })
    await coordinator.handleIncomingNode({
        tag: 'message',
        attrs: { id: 'GMSG5', from: STATUS_GROUP, type: 'text', participant: STATUS_POSTER_DEVICE }
    })

    assert.deepEqual(
        sent.map((node) => node.attrs),
        [
            {
                id: 'GSTATUS5',
                to: STATUS_GROUP,
                class: 'message',
                type: 'text',
                participant: STATUS_POSTER_DEVICE
            },
            {
                id: 'GMSG5',
                to: STATUS_GROUP,
                class: 'message',
                type: 'text',
                participant: STATUS_POSTER_DEVICE
            }
        ]
    )
})

test('a prepended <status> handler that takes the stanza owns its ack', async () => {
    const { coordinator, sent, emitted, unhandled } = createStatusHarness()
    coordinator.registerIncomingHandler({
        tag: 'status',
        prepend: true,
        handler: async () => true
    })

    await coordinator.handleIncomingNode({
        tag: 'status',
        attrs: { id: 'STATUS3', from: 'status@broadcast', type: 'media' }
    })

    assert.equal(sent.length, 0)
    assert.equal(emitted.length, 0)
    assert.equal(unhandled.length, 0)
})

test('incoming node coordinator tracks offline stanzas before dispatching handlers', async () => {
    const { runtime, unhandled } = createIncomingRuntime()
    let trackedStanzas = 0
    const coordinator = new WaIncomingNodeCoordinator({
        logger: createNoopLogger(),
        runtime,
        offlineResume: {
            trackOfflineStanza() {
                trackedStanzas += 1
            },
            handleOfflinePreview() {},
            handleOfflineComplete() {},
            reset() {},
            isComplete: false,
            isResuming: false
        } as never
    })

    await coordinator.handleIncomingNode({
        tag: 'custom',
        attrs: { offline: '1' }
    })

    assert.equal(trackedStanzas, 1)
    assert.equal(unhandled.length, 1)
})

test('incoming node coordinator emits info bulletin notifications and forwards offline resume hooks', async () => {
    const notifications: unknown[] = []
    const { runtime: baseRuntime } = createIncomingRuntime()
    const runtime = {
        ...baseRuntime,
        emitIncomingNotification: (event: unknown) => {
            notifications.push(event)
        }
    }

    const previewCounts: number[] = []
    let offlineCompleteCalls = 0
    const coordinator = new WaIncomingNodeCoordinator({
        logger: createNoopLogger(),
        runtime,
        offlineResume: {
            trackOfflineStanza() {},
            handleOfflinePreview(stanzaCount: number) {
                previewCounts.push(stanzaCount)
            },
            handleOfflineComplete() {
                offlineCompleteCalls += 1
            },
            reset() {},
            isComplete: false,
            isResuming: false
        } as never
    })

    await coordinator.handleIncomingNode({
        tag: 'ib',
        attrs: {
            id: 'ib-1',
            from: 's.whatsapp.net'
        },
        content: [
            {
                tag: 'offline_preview',
                attrs: {
                    count: '5',
                    message: '3',
                    t: '123'
                }
            },
            {
                tag: 'offline',
                attrs: {
                    count: '5'
                }
            }
        ]
    })

    assert.deepEqual(previewCounts, [5])
    assert.equal(offlineCompleteCalls, 1)
    assert.equal(notifications.length, 2)
    assert.deepEqual(notifications[0], {
        rawNode: {
            tag: 'ib',
            attrs: {
                id: 'ib-1',
                from: 's.whatsapp.net'
            },
            content: [
                {
                    tag: 'offline_preview',
                    attrs: {
                        count: '5',
                        message: '3',
                        t: '123'
                    }
                },
                {
                    tag: 'offline',
                    attrs: {
                        count: '5'
                    }
                }
            ]
        },
        stanzaId: 'ib-1',
        chatJid: 's.whatsapp.net',
        stanzaType: undefined,
        offline: false,
        notificationType: 'ib.offline_preview',
        classification: 'info_bulletin',
        details: {
            count: 5,
            message: 3,
            receipt: undefined,
            notification: undefined,
            t: 123
        }
    })
    assert.deepEqual(notifications[1], {
        rawNode: {
            tag: 'ib',
            attrs: {
                id: 'ib-1',
                from: 's.whatsapp.net'
            },
            content: [
                {
                    tag: 'offline_preview',
                    attrs: {
                        count: '5',
                        message: '3',
                        t: '123'
                    }
                },
                {
                    tag: 'offline',
                    attrs: {
                        count: '5'
                    }
                }
            ]
        },
        stanzaId: 'ib-1',
        chatJid: 's.whatsapp.net',
        stanzaType: undefined,
        offline: false,
        notificationType: 'ib.offline',
        classification: 'info_bulletin',
        details: {
            count: 5,
            message: undefined,
            receipt: undefined,
            notification: undefined,
            t: undefined
        }
    })
})

test('stream control handler runs force-login and resume flows', async () => {
    const calls: string[] = []
    const disconnectCalls: Array<{
        readonly reason: string
        readonly isLogout: boolean
        readonly code: number | null
    }> = []
    const connectCalls: string[] = []
    const handler = createStreamControlHandler({
        logger: createNoopLogger(),
        getComms: () =>
            ({
                stopComms: async () => {
                    calls.push('stopComms')
                },
                closeSocketAndResume: async () => {
                    calls.push('resume')
                }
            }) as never,
        clearPendingQueries: () => {
            calls.push('clear_pending')
        },
        clearMediaConnCache: () => {
            calls.push('clear_media')
        },
        disconnect: async (reason, isLogout, code) => {
            calls.push('disconnect')
            disconnectCalls.push({ reason, isLogout, code })
        },
        clearStoredCredentials: async () => {
            calls.push('clear_credentials')
        },
        connect: async (reason) => {
            calls.push('connect')
            connectCalls.push(reason)
        },
        handlePairingRestart: () => false
    })

    await handler.handleStreamControlResult({
        kind: 'stream_error_code',
        code: WA_STREAM_SIGNALING.FORCE_LOGIN_CODE
    })

    assert.deepEqual(calls, ['stopComms', 'disconnect', 'connect'])
    assert.deepEqual(disconnectCalls, [
        {
            reason: WA_DISCONNECT_REASONS.STREAM_ERROR_FORCE_LOGIN,
            isLogout: false,
            code: WA_STREAM_SIGNALING.FORCE_LOGIN_CODE
        }
    ])
    assert.deepEqual(connectCalls, [WA_CONNECTION_REASONS.RECONNECTED])

    calls.length = 0
    disconnectCalls.length = 0
    connectCalls.length = 0
    await handler.handleStreamControlResult({
        kind: 'stream_error_code',
        code: 500
    })

    assert.deepEqual(calls, ['clear_pending', 'clear_media', 'resume'])
    assert.deepEqual(disconnectCalls, [])
    assert.deepEqual(connectCalls, [])
})

test('stream control handler leaves the force-login stream error to a pairing restart that claims it', async () => {
    const calls: string[] = []
    let claim = true
    const handler = createStreamControlHandler({
        logger: createNoopLogger(),
        getComms: () =>
            ({
                stopComms: async () => {
                    calls.push('stopComms')
                },
                closeSocketAndResume: async () => {
                    calls.push('resume')
                }
            }) as never,
        clearPendingQueries: () => {
            calls.push('clear_pending')
        },
        clearMediaConnCache: () => {
            calls.push('clear_media')
        },
        disconnect: async () => {
            calls.push('disconnect')
        },
        clearStoredCredentials: async () => {
            calls.push('clear_credentials')
        },
        connect: async () => {
            calls.push('connect')
        },
        handlePairingRestart: () => {
            calls.push('pairing_restart')
            return claim
        }
    })

    await handler.handleStreamControlResult({
        kind: 'stream_error_code',
        code: WA_STREAM_SIGNALING.FORCE_LOGIN_CODE
    })
    assert.deepEqual(calls, ['pairing_restart'])

    calls.length = 0
    await handler.handleStreamControlResult({ kind: 'stream_error_code', code: 500 })
    assert.deepEqual(calls, ['clear_pending', 'clear_media', 'resume'])

    calls.length = 0
    claim = false
    await handler.handleStreamControlResult({
        kind: 'stream_error_code',
        code: WA_STREAM_SIGNALING.FORCE_LOGIN_CODE
    })
    assert.deepEqual(calls, ['pairing_restart', 'stopComms', 'disconnect', 'connect'])
})

test('stream control handler handles force-logout, replaced and device-removed flows', async () => {
    const calls: string[] = []
    const disconnectCalls: Array<{
        readonly reason: string
        readonly isLogout: boolean
        readonly code: number | null
    }> = []
    const connectCalls: string[] = []
    let clearCredentialsCalls = 0
    const handler = createStreamControlHandler({
        logger: createNoopLogger(),
        getComms: () =>
            ({
                stopComms: async () => {
                    calls.push('stopComms')
                },
                closeSocketAndResume: async () => {
                    calls.push('resume')
                }
            }) as never,
        clearPendingQueries: () => {
            calls.push('clear_pending')
        },
        clearMediaConnCache: () => {
            calls.push('clear_media')
        },
        disconnect: async (reason, isLogout, code) => {
            calls.push('disconnect')
            disconnectCalls.push({ reason, isLogout, code })
        },
        clearStoredCredentials: async () => {
            calls.push('clear_credentials')
            clearCredentialsCalls += 1
        },
        connect: async (reason) => {
            calls.push('connect')
            connectCalls.push(reason)
        },
        handlePairingRestart: () => false
    })

    await handler.handleStreamControlResult({
        kind: 'stream_error_code',
        code: WA_STREAM_SIGNALING.FORCE_LOGOUT_CODE
    })
    assert.deepEqual(calls, ['stopComms', 'disconnect', 'clear_credentials', 'connect'])
    assert.deepEqual(disconnectCalls, [
        {
            reason: WA_DISCONNECT_REASONS.STREAM_ERROR_FORCE_LOGOUT,
            isLogout: true,
            code: WA_STREAM_SIGNALING.FORCE_LOGOUT_CODE
        }
    ])
    assert.deepEqual(connectCalls, [WA_CONNECTION_REASONS.RECONNECTED])
    assert.equal(clearCredentialsCalls, 1)

    calls.length = 0
    disconnectCalls.length = 0
    connectCalls.length = 0
    clearCredentialsCalls = 0
    await handler.handleStreamControlResult({
        kind: 'stream_error_replaced'
    })
    assert.deepEqual(calls, ['stopComms', 'disconnect'])
    assert.deepEqual(disconnectCalls, [
        {
            reason: WA_DISCONNECT_REASONS.STREAM_ERROR_REPLACED,
            isLogout: false,
            code: null
        }
    ])
    assert.deepEqual(connectCalls, [])
    assert.equal(clearCredentialsCalls, 0)

    calls.length = 0
    disconnectCalls.length = 0
    connectCalls.length = 0
    clearCredentialsCalls = 0
    await handler.handleStreamControlResult({
        kind: 'stream_error_device_removed'
    })
    assert.deepEqual(calls, ['stopComms', 'disconnect', 'clear_credentials'])
    assert.deepEqual(disconnectCalls, [
        {
            reason: WA_DISCONNECT_REASONS.STREAM_ERROR_DEVICE_REMOVED,
            isLogout: true,
            code: null
        }
    ])
    assert.deepEqual(connectCalls, [])
    assert.equal(clearCredentialsCalls, 1)
})

test('message dispatch coordinator mutates participants cache from group events', async () => {
    const groupMetadataStore = new WaGroupMetadataMemoryStore(60_000)
    const coordinator = createMessageDispatchCoordinator(groupMetadataStore)

    await coordinator.mutateGroupMetadataCacheFromGroupEvent(
        createGroupEvent({
            action: 'create',
            groupJid: '120@g.us',
            participants: ['551100000000@s.whatsapp.net', '551199999999:3@s.whatsapp.net']
        })
    )

    const created = await groupMetadataStore.getGroupMetadata('120@g.us')
    assert.ok(created)
    assert.deepEqual(created?.participants, [
        '551100000000@s.whatsapp.net',
        '551199999999@s.whatsapp.net'
    ])

    await coordinator.mutateGroupMetadataCacheFromGroupEvent(
        createGroupEvent({
            action: 'add',
            groupJid: '120@g.us',
            participants: ['552200000000@s.whatsapp.net']
        })
    )
    const added = await groupMetadataStore.getGroupMetadata('120@g.us')
    assert.deepEqual(added?.participants, [
        '551100000000@s.whatsapp.net',
        '551199999999@s.whatsapp.net',
        '552200000000@s.whatsapp.net'
    ])

    await coordinator.mutateGroupMetadataCacheFromGroupEvent(
        createGroupEvent({
            action: 'remove',
            groupJid: '120@g.us',
            participants: ['551199999999@s.whatsapp.net']
        })
    )
    const removed = await groupMetadataStore.getGroupMetadata('120@g.us')
    assert.deepEqual(removed?.participants, [
        '551100000000@s.whatsapp.net',
        '552200000000@s.whatsapp.net'
    ])

    await coordinator.mutateGroupMetadataCacheFromGroupEvent(
        createGroupEvent({
            action: 'delete',
            groupJid: '120@g.us'
        })
    )
    assert.equal(await groupMetadataStore.getGroupMetadata('120@g.us'), null)

    await groupMetadataStore.destroy()
})

test('message dispatch coordinator handles linked and modify participant cache events', async () => {
    const groupMetadataStore = new WaGroupMetadataMemoryStore(60_000)
    const coordinator = createMessageDispatchCoordinator(groupMetadataStore)

    await groupMetadataStore.upsertGroupMetadata({
        groupJid: 'child@g.us',
        participants: ['old@s.whatsapp.net', 'keep@s.whatsapp.net'],
        updatedAtMs: Date.now()
    })

    await coordinator.mutateGroupMetadataCacheFromGroupEvent(
        createGroupEvent({
            action: 'linked_group_promote',
            groupJid: 'parent@g.us',
            contextGroupJid: 'child@g.us',
            participants: ['linked@s.whatsapp.net']
        })
    )

    const linked = await groupMetadataStore.getGroupMetadata('child@g.us')
    assert.deepEqual(linked?.participants, [
        'old@s.whatsapp.net',
        'keep@s.whatsapp.net',
        'linked@s.whatsapp.net'
    ])
    assert.equal(await groupMetadataStore.getGroupMetadata('parent@g.us'), null)

    await coordinator.mutateGroupMetadataCacheFromGroupEvent(
        createGroupEvent({
            action: 'modify',
            groupJid: 'child@g.us',
            authorJid: 'old@s.whatsapp.net',
            participants: ['new@s.whatsapp.net']
        })
    )

    const modified = await groupMetadataStore.getGroupMetadata('child@g.us')
    assert.deepEqual(modified?.participants, [
        'keep@s.whatsapp.net',
        'linked@s.whatsapp.net',
        'new@s.whatsapp.net'
    ])

    await coordinator.mutateGroupMetadataCacheFromGroupEvent(
        createGroupEvent({
            action: 'add',
            groupJid: 'uncached@g.us',
            participants: ['5511@s.whatsapp.net']
        })
    )
    assert.equal(await groupMetadataStore.getGroupMetadata('uncached@g.us'), null)

    await groupMetadataStore.destroy()
})

test('mobile message id format: AC + 30 hex chars uppercase', async () => {
    const groupMetadataStore = new WaGroupMetadataMemoryStore(60_000)
    const coordinator = createMessageDispatchCoordinator(groupMetadataStore, {
        meJid: '5596965746475@s.whatsapp.net',
        mobileMessageIdFormat: () => true
    })
    const gen = coordinator as unknown as {
        generateOutgoingMessageId(): Promise<string>
    }
    const seen = new Set<string>()
    for (let i = 0; i < 5; i += 1) {
        const id = await gen.generateOutgoingMessageId()
        assert.match(id, /^AC[0-9A-F]{30}$/, `id '${id}' does not match mobile format`)
        seen.add(id)
    }
    assert.equal(seen.size, 5)
    await groupMetadataStore.destroy()
})

test('web message id format stays 3EB0 + 18 hex chars when mobile flag unset', async () => {
    const groupMetadataStore = new WaGroupMetadataMemoryStore(60_000)
    const coordinator = createMessageDispatchCoordinator(groupMetadataStore, {
        meJid: '5596965746475@s.whatsapp.net'
    })
    const gen = coordinator as unknown as {
        generateOutgoingMessageId(): Promise<string>
    }
    const id = await gen.generateOutgoingMessageId()
    assert.match(id, /^3EB0[0-9A-F]{18}$/, `id '${id}' does not match web format`)
    await groupMetadataStore.destroy()
})

test('encoded signed device identity returns undefined on primary (no blob stored)', async () => {
    const groupMetadataStore = new WaGroupMetadataMemoryStore(60_000)
    const coordinator = createMessageDispatchCoordinator(groupMetadataStore)
    const accessor = coordinator as unknown as {
        getEncodedSignedDeviceIdentity(): Uint8Array | undefined
    }
    assert.equal(accessor.getEncodedSignedDeviceIdentity(), undefined)
    await groupMetadataStore.destroy()
})

test('app-state mutation coordinator flushes queued mutations while sync is in-flight', async () => {
    const messageStore = new WaMessageMemoryStore()
    const syncCalls: (readonly WaAppStateMutationInput[])[] = []
    let releaseFirstSync!: () => void
    let firstSyncStartedResolve: (() => void) | null = null
    const firstSyncStarted = new Promise<void>((resolve) => {
        firstSyncStartedResolve = resolve
    })

    const coordinator = new WaAppStateMutationCoordinator({
        serverClock: { nowMs: () => Date.now(), nowSeconds: () => Math.floor(Date.now() / 1000) },
        logger: createNoopLogger(),
        messageStore,
        ...fakeSyncImpl(async (options = {}) => {
            const pendingMutations = options.pendingMutations ?? []
            syncCalls.push(pendingMutations)
            if (syncCalls.length === 1) {
                firstSyncStartedResolve?.()
                await new Promise<void>((resolve) => {
                    releaseFirstSync = () => {
                        resolve()
                    }
                })
            }
            return buildAppStateSyncResult(pendingMutations, WA_APP_STATE_COLLECTION_STATES.SUCCESS)
        })
    })

    const firstMutation = coordinator.setChatMute('551100000000@s.whatsapp.net', false)
    await firstSyncStarted
    const secondMutation = coordinator.setChatPin('551100000000@s.whatsapp.net', false)
    releaseFirstSync()
    await Promise.all([firstMutation, secondMutation])

    assert.equal(syncCalls.length, 2)
    assert.equal(syncCalls[0].length, 1)
    assert.equal(syncCalls[1].length, 1)
    assert.equal(JSON.parse(syncCalls[0][0].index)[0], 'mute')
    assert.equal(JSON.parse(syncCalls[1][0].index)[0], 'pin_v1')
})

test('app-state mutation coordinator accepts the legacy index arg name of a renamed one', async () => {
    const syncCalls: (readonly WaAppStateMutationInput[])[] = []
    const coordinator = new WaAppStateMutationCoordinator({
        serverClock: { nowMs: () => 1_000, nowSeconds: () => 1 },
        logger: createNoopLogger(),
        messageStore: new WaMessageMemoryStore(),
        ...fakeSyncImpl(async (options = {}) => {
            const pendingMutations = options.pendingMutations ?? []
            syncCalls.push(pendingMutations)
            return buildAppStateSyncResult(pendingMutations, WA_APP_STATE_COLLECTION_STATES.SUCCESS)
        })
    })

    const legacyFirst = { schema: 'LabelEdit', id: '7', labelId: undefined, name: 'a' } as const
    const legacyLast = { schema: 'LabelEdit', labelId: undefined, id: '7', name: 'a' } as const

    await coordinator.set({ schema: 'LabelEdit', labelId: '7', name: 'a' })
    await coordinator.set({ schema: 'LabelEdit', id: '7', name: 'a' })
    await coordinator.set(legacyFirst)
    await coordinator.set(legacyLast)
    await coordinator.set({ schema: 'LabelEdit', labelId: '7', id: '9', name: 'a' } as never)
    await coordinator.remove({ schema: 'BusinessBroadcastCampaign', campaign: 'c1' })

    assert.equal(syncCalls.length, 6)
    assert.equal(syncCalls[0][0].index, JSON.stringify(['label_edit', '7']))
    for (let i = 1; i < 5; i += 1) {
        assert.deepEqual(syncCalls[i][0], syncCalls[0][0])
    }
    assert.equal(syncCalls[5][0].index, JSON.stringify(['business_broadcast_campaign', 'c1']))
})

test('app-state mutation coordinator emits pin + archive mutations when pinning chat', async () => {
    const messageStore = new WaMessageMemoryStore()
    await messageStore.upsert({
        id: 'm1',
        threadJid: '551100000000@s.whatsapp.net',
        fromMe: true,
        timestampMs: 1_000
    })

    const syncCalls: (readonly WaAppStateMutationInput[])[] = []
    const coordinator = new WaAppStateMutationCoordinator({
        serverClock: { nowMs: () => Date.now(), nowSeconds: () => Math.floor(Date.now() / 1000) },
        logger: createNoopLogger(),
        messageStore,
        ...fakeSyncImpl(async (options = {}) => {
            const pendingMutations = options.pendingMutations ?? []
            syncCalls.push(pendingMutations)
            return buildAppStateSyncResult(pendingMutations, WA_APP_STATE_COLLECTION_STATES.SUCCESS)
        })
    })

    await coordinator.setChatPin('551100000000@s.whatsapp.net', true)

    assert.equal(syncCalls.length, 1)
    assert.equal(syncCalls[0].length, 2)
    const indexActions = syncCalls[0].map((mutation) => JSON.parse(mutation.index)[0])
    assert.deepEqual(indexActions, ['pin_v1', 'archive'])
    const archiveMutation = syncCalls[0][1]
    if (archiveMutation.operation !== 'set') {
        throw new Error('archive mutation should be set')
    }
    assert.equal(archiveMutation.value.archiveChatAction?.archived, false)
    assert.equal(archiveMutation.value.archiveChatAction?.messageRange?.messages?.length, 1)
    if (syncCalls[0][0].operation !== 'set' || syncCalls[0][1].operation !== 'set') {
        throw new Error('pin and archive mutations should be set')
    }
    assert.equal(typeof syncCalls[0][0].value.timestamp, 'number')
    assert.equal(typeof syncCalls[0][1].value.timestamp, 'number')
})

test('app-state mutation coordinator emits mutation_send for a local action, not the inbound mutation event', async () => {
    const messageStore = new WaMessageMemoryStore()
    const sent: WaAppStateMutationEvent[] = []
    const inbound: WaAppStateMutationEvent[] = []
    const coordinator = new WaAppStateMutationCoordinator({
        serverClock: { nowMs: () => 1_000_000, nowSeconds: () => 1_000 },
        logger: createNoopLogger(),
        messageStore,
        emitMutation: (event) => inbound.push(event),
        emitMutationSend: (event) => sent.push(event),
        ...fakeSyncImpl(async (options = {}) =>
            buildAppStateSyncResult(
                options.pendingMutations ?? [],
                WA_APP_STATE_COLLECTION_STATES.SUCCESS
            )
        )
    })

    await coordinator.setChatMute('551100000000@s.whatsapp.net', true, 2_000_000)

    const send = sent.find((e) => e.schema === 'Mute')
    assert.ok(send)
    assert.equal(send?.source, 'local')
    if (send?.schema === 'Mute' && send.operation === 'set') {
        assert.equal(send.chatJid, '551100000000@s.whatsapp.net')
        assert.equal(send.muted, true)
    }
    // Local actions surface only on `mutation_send`, never on the inbound `mutation` stream.
    assert.equal(inbound.length, 0)
})

test('app-state mutation coordinator flushes only targeted collections for queued mutation batch', async () => {
    const messageStore = new WaMessageMemoryStore()
    await messageStore.upsert({
        id: 'm1',
        threadJid: '551100000000@s.whatsapp.net',
        fromMe: true,
        timestampMs: 1_000
    })

    const syncCalls: { readonly collections: readonly string[]; readonly pending: number }[] = []
    const coordinator = new WaAppStateMutationCoordinator({
        serverClock: { nowMs: () => Date.now(), nowSeconds: () => Math.floor(Date.now() / 1000) },
        logger: createNoopLogger(),
        messageStore,
        ...fakeSyncImpl(async (options = {}) => {
            syncCalls.push({
                collections: options.collections ?? [],
                pending: options.pendingMutations?.length ?? 0
            })
            return buildAppStateSyncResult(
                options.pendingMutations ?? [],
                WA_APP_STATE_COLLECTION_STATES.SUCCESS
            )
        })
    })

    await coordinator.setChatPin('551100000000@s.whatsapp.net', true)

    assert.equal(syncCalls.length, 1)
    assert.equal(syncCalls[0].pending, 2)
    assert.deepEqual(syncCalls[0].collections, ['regular_low'])
})

test('app-state mutation coordinator includes message range and auto-unpin on archive', async () => {
    const messageStore = new WaMessageMemoryStore()
    await messageStore.upsert({
        id: 'gm1',
        threadJid: '120@g.us',
        fromMe: false,
        participantJid: '551199999999@s.whatsapp.net',
        timestampMs: 2_000
    })
    await messageStore.upsert({
        id: 'gm2',
        threadJid: '120@g.us',
        fromMe: true,
        timestampMs: 3_000
    })

    const syncCalls: (readonly WaAppStateMutationInput[])[] = []
    const coordinator = new WaAppStateMutationCoordinator({
        serverClock: { nowMs: () => Date.now(), nowSeconds: () => Math.floor(Date.now() / 1000) },
        logger: createNoopLogger(),
        messageStore,
        ...fakeSyncImpl(async (options = {}) => {
            const pendingMutations = options.pendingMutations ?? []
            syncCalls.push(pendingMutations)
            return buildAppStateSyncResult(pendingMutations, WA_APP_STATE_COLLECTION_STATES.SUCCESS)
        })
    })

    await coordinator.setChatArchive('120@g.us', true)

    assert.equal(syncCalls.length, 1)
    assert.equal(syncCalls[0].length, 2)
    const archiveMutation = syncCalls[0][0]
    if (archiveMutation.operation !== 'set') {
        throw new Error('archive mutation should be set')
    }
    const messageRange = archiveMutation.value.archiveChatAction?.messageRange
    assert.equal(messageRange?.messages?.length, 2)
    const incomingGroupMessage = messageRange?.messages?.find(
        (message) => message.key?.id === 'gm1'
    )
    assert.equal(incomingGroupMessage?.key?.remoteJid, '120@g.us')
    assert.equal(incomingGroupMessage?.key?.participant, '551199999999@s.whatsapp.net')
    assert.equal(messageRange?.lastMessageTimestamp, 3)

    const pinMutation = syncCalls[0][1]
    if (pinMutation.operation !== 'set') {
        throw new Error('pin mutation should be set')
    }
    assert.equal(pinMutation.value.pinAction?.pinned, false)
})

test('app-state mutation coordinator preserves device participant jid in archive message range', async () => {
    const messageStore = new WaMessageMemoryStore()
    await messageStore.upsert({
        id: 'gm1',
        threadJid: '120@g.us',
        fromMe: false,
        participantJid: '551199999999:1@lid',
        timestampMs: 2_000
    })

    const syncCalls: (readonly WaAppStateMutationInput[])[] = []
    const coordinator = new WaAppStateMutationCoordinator({
        serverClock: { nowMs: () => Date.now(), nowSeconds: () => Math.floor(Date.now() / 1000) },
        logger: createNoopLogger(),
        messageStore,
        ...fakeSyncImpl(async (options = {}) => {
            const pendingMutations = options.pendingMutations ?? []
            syncCalls.push(pendingMutations)
            return buildAppStateSyncResult(pendingMutations, WA_APP_STATE_COLLECTION_STATES.SUCCESS)
        })
    })

    await coordinator.setChatArchive('120@g.us', false)

    assert.equal(syncCalls.length, 1)
    assert.equal(syncCalls[0].length, 1)
    const archiveMutation = syncCalls[0][0]
    if (archiveMutation.operation !== 'set') {
        throw new Error('archive mutation should be set')
    }
    const messageRange = archiveMutation.value.archiveChatAction?.messageRange
    assert.equal(messageRange?.messages?.length, 1)
    assert.equal(messageRange?.messages?.[0]?.key?.participant, '551199999999:1@lid')
})

test('app-state mutation coordinator skips incoming group messages without participant in archive range', async () => {
    const messageStore = new WaMessageMemoryStore()
    await messageStore.upsert({
        id: 'gm_missing',
        threadJid: '120@g.us',
        fromMe: false,
        timestampMs: 5_000
    })
    await messageStore.upsert({
        id: 'gm_valid',
        threadJid: '120@g.us',
        fromMe: false,
        participantJid: '551199999999:2@lid',
        timestampMs: 4_000
    })

    const syncCalls: (readonly WaAppStateMutationInput[])[] = []
    const coordinator = new WaAppStateMutationCoordinator({
        serverClock: { nowMs: () => Date.now(), nowSeconds: () => Math.floor(Date.now() / 1000) },
        logger: createNoopLogger(),
        messageStore,
        ...fakeSyncImpl(async (options = {}) => {
            const pendingMutations = options.pendingMutations ?? []
            syncCalls.push(pendingMutations)
            return buildAppStateSyncResult(pendingMutations, WA_APP_STATE_COLLECTION_STATES.SUCCESS)
        })
    })

    await coordinator.setChatArchive('120@g.us', false)

    assert.equal(syncCalls.length, 1)
    assert.equal(syncCalls[0].length, 1)
    const archiveMutation = syncCalls[0][0]
    if (archiveMutation.operation !== 'set') {
        throw new Error('archive mutation should be set')
    }
    const messageRange = archiveMutation.value.archiveChatAction?.messageRange
    assert.equal(messageRange?.messages?.length, 1)
    assert.equal(messageRange?.messages?.[0]?.key?.id, 'gm_valid')
    assert.equal(messageRange?.messages?.[0]?.key?.participant, '551199999999:2@lid')
    assert.equal(messageRange?.lastMessageTimestamp, 4)
})

test('app-state mutation coordinator keeps pending mutations after blocked flush', async () => {
    const messageStore = new WaMessageMemoryStore()
    const syncCalls: (readonly WaAppStateMutationInput[])[] = []
    let flushAttempt = 0

    const coordinator = new WaAppStateMutationCoordinator({
        serverClock: { nowMs: () => Date.now(), nowSeconds: () => Math.floor(Date.now() / 1000) },
        logger: createNoopLogger(),
        messageStore,
        ...fakeSyncImpl(async (options = {}) => {
            flushAttempt += 1
            const pendingMutations = options.pendingMutations ?? []
            syncCalls.push(pendingMutations)
            return buildAppStateSyncResult(
                pendingMutations,
                flushAttempt === 1
                    ? WA_APP_STATE_COLLECTION_STATES.BLOCKED
                    : WA_APP_STATE_COLLECTION_STATES.SUCCESS
            )
        })
    })

    await assert.rejects(coordinator.setChatMute('551100000000@s.whatsapp.net', false))
    await coordinator.flushMutations()

    assert.equal(syncCalls.length, 2)
    assert.equal(syncCalls[0].length, 1)
    assert.equal(syncCalls[1].length, 1)
    assert.equal(syncCalls[0][0].index, syncCalls[1][0].index)
})

test('app-state mutation coordinator emits read/clear/delete mutations with expected indexes', async () => {
    const messageStore = new WaMessageMemoryStore()
    await messageStore.upsert({
        id: 'm1',
        threadJid: '551100000000@s.whatsapp.net',
        fromMe: true,
        timestampMs: 1_000
    })

    const syncCalls: (readonly WaAppStateMutationInput[])[] = []
    const coordinator = new WaAppStateMutationCoordinator({
        serverClock: { nowMs: () => Date.now(), nowSeconds: () => Math.floor(Date.now() / 1000) },
        logger: createNoopLogger(),
        messageStore,
        ...fakeSyncImpl(async (options = {}) => {
            const pendingMutations = options.pendingMutations ?? []
            syncCalls.push(pendingMutations)
            return buildAppStateSyncResult(pendingMutations, WA_APP_STATE_COLLECTION_STATES.SUCCESS)
        })
    })

    await coordinator.setChatRead('551100000000@s.whatsapp.net', true)
    await coordinator.clearChat('551100000000@s.whatsapp.net', {
        deleteStarred: true,
        deleteMedia: false
    })
    await coordinator.deleteChat('551100000000@s.whatsapp.net', {
        deleteMedia: true
    })

    assert.equal(syncCalls.length, 3)
    assert.equal(JSON.parse(syncCalls[0][0].index)[0], 'markChatAsRead')
    assert.deepEqual(JSON.parse(syncCalls[1][0].index), [
        'clearChat',
        '551100000000@s.whatsapp.net',
        '1',
        '0'
    ])
    assert.deepEqual(JSON.parse(syncCalls[2][0].index), [
        'deleteChat',
        '551100000000@s.whatsapp.net',
        '1'
    ])
})

test('app-state mutation coordinator emits archive and unpin before lock mutation', async () => {
    const messageStore = new WaMessageMemoryStore()
    await messageStore.upsert({
        id: 'm1',
        threadJid: '551100000000@s.whatsapp.net',
        fromMe: true,
        timestampMs: 1_000
    })

    const syncCalls: (readonly WaAppStateMutationInput[])[] = []
    const coordinator = new WaAppStateMutationCoordinator({
        serverClock: { nowMs: () => Date.now(), nowSeconds: () => Math.floor(Date.now() / 1000) },
        logger: createNoopLogger(),
        messageStore,
        ...fakeSyncImpl(async (options = {}) => {
            const pendingMutations = options.pendingMutations ?? []
            syncCalls.push(pendingMutations)
            return buildAppStateSyncResult(pendingMutations, WA_APP_STATE_COLLECTION_STATES.SUCCESS)
        })
    })

    await coordinator.setChatLock('551100000000@s.whatsapp.net', true)

    assert.equal(syncCalls.length, 1)
    assert.equal(syncCalls[0].length, 3)
    const indexActions = syncCalls[0].map((mutation) => JSON.parse(mutation.index)[0])
    assert.deepEqual(indexActions, ['archive', 'pin_v1', 'lock'])
    const lockMutation = syncCalls[0][2]
    if (lockMutation.operation !== 'set') {
        throw new Error('lock mutation should be set')
    }
    assert.equal(lockMutation.value.lockChatAction?.locked, true)
})

test('app-state mutation coordinator emits star mutation with message-key index', async () => {
    const messageStore = new WaMessageMemoryStore()
    const syncCalls: (readonly WaAppStateMutationInput[])[] = []
    const coordinator = new WaAppStateMutationCoordinator({
        serverClock: { nowMs: () => Date.now(), nowSeconds: () => Math.floor(Date.now() / 1000) },
        logger: createNoopLogger(),
        messageStore,
        ...fakeSyncImpl(async (options = {}) => {
            const pendingMutations = options.pendingMutations ?? []
            syncCalls.push(pendingMutations)
            return buildAppStateSyncResult(pendingMutations, WA_APP_STATE_COLLECTION_STATES.SUCCESS)
        })
    })

    await coordinator.setMessageStar(
        {
            chatJid: '120@g.us',
            id: 'gm1',
            fromMe: false,
            participantJid: '551199999999:3@s.whatsapp.net'
        },
        true
    )

    assert.equal(syncCalls.length, 1)
    assert.equal(syncCalls[0].length, 1)
    assert.deepEqual(JSON.parse(syncCalls[0][0].index), [
        'star',
        '120@g.us',
        'gm1',
        '0',
        '551199999999:3@s.whatsapp.net'
    ])
    const starMutation = syncCalls[0][0]
    if (starMutation.operation !== 'set') {
        throw new Error('star mutation should be set')
    }
    assert.equal(starMutation.value.starAction?.starred, true)
})

test('app-state mutation coordinator emits delete-message-for-me mutation and validates group participant', async () => {
    const messageStore = new WaMessageMemoryStore()
    const syncCalls: (readonly WaAppStateMutationInput[])[] = []
    const coordinator = new WaAppStateMutationCoordinator({
        serverClock: { nowMs: () => Date.now(), nowSeconds: () => Math.floor(Date.now() / 1000) },
        logger: createNoopLogger(),
        messageStore,
        ...fakeSyncImpl(async (options = {}) => {
            const pendingMutations = options.pendingMutations ?? []
            syncCalls.push(pendingMutations)
            return buildAppStateSyncResult(pendingMutations, WA_APP_STATE_COLLECTION_STATES.SUCCESS)
        })
    })

    await coordinator.deleteMessageForMe(
        {
            chatJid: '551100000000:9@s.whatsapp.net',
            id: 'm1',
            fromMe: true
        },
        {
            deleteMedia: true,
            messageTimestampMs: 1_500
        }
    )

    assert.equal(syncCalls.length, 1)
    assert.equal(syncCalls[0].length, 1)
    assert.deepEqual(JSON.parse(syncCalls[0][0].index), [
        'deleteMessageForMe',
        '551100000000@s.whatsapp.net',
        'm1',
        '1',
        '0'
    ])
    const deleteForMeMutation = syncCalls[0][0]
    if (deleteForMeMutation.operation !== 'set') {
        throw new Error('delete-message-for-me mutation should be set')
    }
    assert.equal(deleteForMeMutation.value.deleteMessageForMeAction?.deleteMedia, true)
    assert.equal(deleteForMeMutation.value.deleteMessageForMeAction?.messageTimestamp, 1)

    await assert.rejects(
        coordinator.setMessageStar(
            {
                chatJid: '120@g.us',
                id: 'missing-participant',
                fromMe: false
            },
            false
        ),
        /participantJid is required/
    )
})

test('app-state mutation coordinator emits status_privacy account mutation', async () => {
    const messageStore = new WaMessageMemoryStore()
    const syncCalls: (readonly WaAppStateMutationInput[])[] = []
    const coordinator = new WaAppStateMutationCoordinator({
        serverClock: { nowMs: () => Date.now(), nowSeconds: () => Math.floor(Date.now() / 1000) },
        logger: createNoopLogger(),
        messageStore,
        ...fakeSyncImpl(async (options = {}) => {
            const pendingMutations = options.pendingMutations ?? []
            syncCalls.push(pendingMutations)
            return buildAppStateSyncResult(pendingMutations, WA_APP_STATE_COLLECTION_STATES.SUCCESS)
        })
    })

    await coordinator.setStatusPrivacy({
        mode: 'CONTACTS',
        shareToFB: true
    })

    assert.equal(syncCalls.length, 1)
    assert.equal(syncCalls[0].length, 1)
    const mutation = syncCalls[0][0]
    assert.equal(mutation.collection, 'regular_high')
    assert.equal(mutation.operation, 'set')
    assert.deepEqual(JSON.parse(mutation.index), ['status_privacy'])
    if (mutation.operation !== 'set') throw new Error('status_privacy must be set')
    assert.equal(typeof mutation.value.statusPrivacy?.mode, 'number')
    assert.equal(mutation.value.statusPrivacy?.shareToFb, true)
    assert.deepEqual(mutation.value.statusPrivacy?.userJid, [])
})

test('app-state mutation coordinator emits userStatusMute mutation with target jid', async () => {
    const messageStore = new WaMessageMemoryStore()
    const syncCalls: (readonly WaAppStateMutationInput[])[] = []
    const coordinator = new WaAppStateMutationCoordinator({
        serverClock: { nowMs: () => Date.now(), nowSeconds: () => Math.floor(Date.now() / 1000) },
        logger: createNoopLogger(),
        messageStore,
        ...fakeSyncImpl(async (options = {}) => {
            const pendingMutations = options.pendingMutations ?? []
            syncCalls.push(pendingMutations)
            return buildAppStateSyncResult(pendingMutations, WA_APP_STATE_COLLECTION_STATES.SUCCESS)
        })
    })

    await coordinator.setUserStatusMute('5511000000000:3@s.whatsapp.net', true)

    assert.equal(syncCalls.length, 1)
    const mutation = syncCalls[0][0]
    assert.equal(mutation.collection, 'regular_high')
    assert.deepEqual(JSON.parse(mutation.index), ['userStatusMute', '5511000000000@s.whatsapp.net'])
    if (mutation.operation !== 'set') throw new Error('userStatusMute must be set')
    assert.equal(mutation.value.userStatusMuteAction?.muted, true)
})

test('app-state mutation coordinator emits business_broadcast_list set/remove pair', async () => {
    const messageStore = new WaMessageMemoryStore()
    const syncCalls: (readonly WaAppStateMutationInput[])[] = []
    const coordinator = new WaAppStateMutationCoordinator({
        serverClock: { nowMs: () => Date.now(), nowSeconds: () => Math.floor(Date.now() / 1000) },
        logger: createNoopLogger(),
        messageStore,
        ...fakeSyncImpl(async (options = {}) => {
            const pendingMutations = options.pendingMutations ?? []
            syncCalls.push(pendingMutations)
            return buildAppStateSyncResult(pendingMutations, WA_APP_STATE_COLLECTION_STATES.SUCCESS)
        })
    })

    await coordinator.setBroadcastList({
        id: 'list-1',
        listName: 'Friends',
        participants: [{ lidJid: 'a@lid', pnJid: 'a@s.whatsapp.net' }, { lidJid: 'b@lid' }],
        labelIds: ['L1']
    })

    assert.equal(syncCalls.length, 1)
    const setMutation = syncCalls[0][0]
    assert.equal(setMutation.collection, 'regular')
    assert.deepEqual(JSON.parse(setMutation.index), ['business_broadcast_list', 'list-1'])
    if (setMutation.operation !== 'set') {
        throw new Error('business_broadcast_list must be set on create')
    }
    const action = setMutation.value.businessBroadcastListAction
    assert.equal(action?.listName, 'Friends')
    assert.equal(action?.participants?.length, 2)
    assert.equal(action?.participants?.[0]?.lidJid, 'a@lid')
    assert.equal(action?.participants?.[0]?.pnJid, 'a@s.whatsapp.net')
    assert.equal(action?.participants?.[1]?.lidJid, 'b@lid')
    assert.equal(action?.participants?.[1]?.pnJid, undefined)
    assert.deepEqual(action?.labelIds, ['L1'])

    await coordinator.removeBroadcastList('list-1')

    assert.equal(syncCalls.length, 2)
    const removeMutation = syncCalls[1][0]
    assert.equal(removeMutation.operation, 'remove')
    assert.deepEqual(JSON.parse(removeMutation.index), ['business_broadcast_list', 'list-1'])
})

test('app-state mutation coordinator routes applied SettingPushName to pushNameSink', () => {
    const names: string[] = []
    const coordinator = new WaAppStateMutationCoordinator({
        serverClock: { nowMs: () => Date.now(), nowSeconds: () => Math.floor(Date.now() / 1000) },
        logger: createNoopLogger(),
        messageStore: new WaMessageMemoryStore(),
        ...fakeSyncImpl(async () => ({ collections: [] })),
        pushNameSink: (name) => {
            names.push(name)
        }
    })

    // Snapshot-source mutations still route to the sink (pair-time bootstrap).
    coordinator.emitEventsFromSyncResult({
        collections: [
            {
                collection: 'critical_block',
                state: WA_APP_STATE_COLLECTION_STATES.SUCCESS,
                mutations: [
                    {
                        collection: 'critical_block',
                        operation: 'set',
                        source: 'snapshot',
                        index: JSON.stringify(['setting_pushName']),
                        value: { pushNameSetting: { name: 'Maria' } },
                        version: 1,
                        indexMac: new Uint8Array(),
                        valueMac: new Uint8Array(),
                        keyId: new Uint8Array(),
                        timestamp: 1_000
                    }
                ]
            }
        ]
    })

    assert.deepEqual(names, ['Maria'])
})

interface WaPassiveTasksHarness {
    readonly coordinator: WaPassiveTasksCoordinator
    /**
     * True once the coordinator has sent its closing `passive.active` IQ – the
     * last step of the post-connect run, so the receipt flush is finished.
     * Waiting on the pipeline's own end marker keeps assertions off a fixed
     * sleep a loaded machine can outrun.
     */
    isSettled(): boolean
}

function createPassiveTasksCoordinator(overrides: {
    readonly takeDanglingReceipts: () => BinaryNode[]
    readonly sendNodeDirect: (node: BinaryNode) => Promise<void>
    readonly shouldQueueDanglingReceipt?: (node: BinaryNode, error: Error) => boolean
    readonly requeueDanglingReceipt?: (node: BinaryNode) => void
}): WaPassiveTasksHarness {
    const requeued: BinaryNode[] = []
    let settled = false
    const coordinator = new WaPassiveTasksCoordinator({
        logger: createNoopLogger(),
        signalStore: {
            getSignedPreKeyRotationTs: async () => Date.now(),
            setSignedPreKeyRotationTs: async () => undefined,
            getRegistrationInfo: async () => null,
            getSignedPreKey: async () => null,
            setRegistrationInfo: async () => undefined,
            setSignedPreKey: async () => undefined,
            getSignedPreKeyById: async () => null,
            clear: async () => undefined
        },
        preKeyStore: {
            getServerHasPreKeys: async () => true,
            setServerHasPreKeys: async () => undefined,
            getPreKeyById: async () => null,
            getPreKeysById: async () => [],
            putPreKey: async () => undefined,
            getOrGenPreKeys: async () => [],
            getOrGenSinglePreKey: async () => ({}) as never,
            consumePreKeyById: async () => null,
            markKeyAsUploaded: async () => undefined,
            putKyberPreKeys: async () => undefined,
            getKyberPreKeyById: async () => null,
            consumeKyberPreKeyById: async () => null,
            removeKyberPreKeys: async () => undefined,
            getLatestKyberLastResortKey: async () => null,
            reserveKyberPreKeyIds: async () => 1,
            getPqMigrated: async () => false,
            setPqMigrated: async () => undefined,
            clear: async () => undefined
        },
        signalDigestSync: {
            validateLocalKeyBundle: async () => ({ valid: true, preKeyCount: 10 })
        } as never,
        signalRotateKey: {
            rotateSignedPreKey: async () => undefined
        } as never,
        runtime: {
            queryWithContext: async (context: string) => {
                if (context === 'passive.active') {
                    settled = true
                }
                return { tag: 'iq', attrs: {} }
            },
            getCurrentCredentials: () => ({ meJid: '551100000000@s.whatsapp.net' }) as never,
            persistServerHasPreKeys: async () => undefined,
            sendNodeDirect: overrides.sendNodeDirect,
            takeDanglingReceipts: overrides.takeDanglingReceipts,
            requeueDanglingReceipt:
                overrides.requeueDanglingReceipt ?? ((node) => requeued.push(node)),
            shouldQueueDanglingReceipt: overrides.shouldQueueDanglingReceipt ?? (() => true),
            syncAbProps: () => undefined,
            waitForAbPropsSync: async () => undefined,
            getAbPropNumber: () => 0,
            waitForOfflineDeliveryEnd: async () => undefined,
            sendInitialPresence: async () => undefined
        }
    })
    return { coordinator, isSettled: () => settled }
}

/**
 * Waits for a fire-and-forget pipeline to reach a checkpoint. Polling beats a
 * fixed sleep: the sleep either flakes when a loaded machine misses the window
 * or pads every run to cover the worst case.
 */
async function waitFor(
    predicate: () => boolean,
    message: string,
    timeoutMs = 5_000
): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
        if (Date.now() > deadline) {
            throw new Error(message)
        }
        await delay(1)
    }
}

function makeReceiptNode(id: string): BinaryNode {
    return { tag: 'receipt', attrs: { id, to: `${id}@s.whatsapp.net` } }
}

test('passive tasks coordinator flushes dangling receipts concurrently in batches', async () => {
    let concurrency = 0
    let maxConcurrency = 0
    const sent: string[] = []

    const nodes = Array.from({ length: 6 }, (_, i) => makeReceiptNode(`r${i}`))

    const passiveTasks = createPassiveTasksCoordinator({
        takeDanglingReceipts: () => nodes,
        sendNodeDirect: async (node) => {
            concurrency += 1
            maxConcurrency = Math.max(maxConcurrency, concurrency)
            await new Promise<void>((resolve) => setImmediate(resolve))
            sent.push(node.attrs.id)
            concurrency -= 1
        }
    })

    passiveTasks.coordinator.startPassiveTasksAfterConnect()
    await waitFor(() => passiveTasks.isSettled(), 'passive tasks never finished')

    assert.equal(sent.length, 6)
    assert.ok(
        maxConcurrency > 1,
        `expected concurrent sends but maxConcurrency was ${maxConcurrency}`
    )
    assert.ok(maxConcurrency <= 4, `expected at most 4 concurrent sends but got ${maxConcurrency}`)
})

test('passive tasks coordinator requeues remaining receipts on transient error', async () => {
    const requeued: BinaryNode[] = []
    const nodes = Array.from({ length: 6 }, (_, i) => makeReceiptNode(`r${i}`))

    const passiveTasks = createPassiveTasksCoordinator({
        takeDanglingReceipts: () => nodes,
        sendNodeDirect: async (node) => {
            if (node.attrs.id === 'r1') {
                throw new Error('transient')
            }
        },
        shouldQueueDanglingReceipt: () => true,
        requeueDanglingReceipt: (node) => requeued.push(node)
    })

    passiveTasks.coordinator.startPassiveTasksAfterConnect()
    await waitFor(() => passiveTasks.isSettled(), 'passive tasks never finished')

    const requeuedIds = requeued.map((node) => node.attrs.id)
    assert.ok(requeuedIds.includes('r1'), 'transient-failed receipt should be requeued')
    assert.ok(requeuedIds.includes('r4'), 'unsent receipts from next batch should be requeued')
    assert.ok(requeuedIds.includes('r5'), 'unsent receipts from next batch should be requeued')
})

test('message dispatch injects ephemeral expiration + timestamp for 1:1 chats', async () => {
    const events: WaOutgoingMessageEvent[] = []
    const threadStore = createStubThreadStore(
        new Map<string, WaStoredThreadRecord>([
            [
                '5511999999999@s.whatsapp.net',
                {
                    jid: '5511999999999@s.whatsapp.net',
                    ephemeralExpiration: 86_400,
                    ephemeralSettingTimestamp: 1_751_808_692
                }
            ]
        ])
    )
    const coordinator = createMessageDispatchCoordinator(new WaGroupMetadataMemoryStore(), {
        meJid: '5511000000000@s.whatsapp.net',
        emitMessageSend: (event) => events.push(event),
        threadStore
    })
    await coordinator
        .sendMessage('5511999999999@s.whatsapp.net', { text: 'oi' } as never, {})
        .catch(() => undefined)
    assert.equal(events.length, 1)
    const ctx = getContextInfo(events[0].message)
    assert.ok(ctx)
    assert.equal(ctx.expiration, 86_400)
    assert.equal(ctx.ephemeralSettingTimestamp, 1_751_808_692)
    assert.deepEqual(ctx.disappearingMode, { initiator: 0, trigger: 1 })
})

test('disableDirectEphemeralAutoInject suppresses the 1:1 auto-inject', async () => {
    const events: WaOutgoingMessageEvent[] = []
    const coordinator = createMessageDispatchCoordinator(new WaGroupMetadataMemoryStore(), {
        meJid: '5511000000000@s.whatsapp.net',
        emitMessageSend: (event) => events.push(event),
        threadStore: createStubThreadStore(
            new Map<string, WaStoredThreadRecord>([
                [
                    '5511999999999@s.whatsapp.net',
                    {
                        jid: '5511999999999@s.whatsapp.net',
                        ephemeralExpiration: 86_400,
                        ephemeralSettingTimestamp: 1_751_808_692
                    }
                ]
            ])
        )
    })
    await coordinator
        .sendMessage('5511999999999@s.whatsapp.net', { text: 'oi' } as never, {
            disableDirectEphemeralAutoInject: true
        })
        .catch(() => undefined)
    assert.equal(events.length, 1)
    assert.equal(getContextInfo(events[0].message), null)
})

test('disableGroupEphemeralAutoInject does not suppress the 1:1 auto-inject', async () => {
    const events: WaOutgoingMessageEvent[] = []
    const coordinator = createMessageDispatchCoordinator(new WaGroupMetadataMemoryStore(), {
        meJid: '5511000000000@s.whatsapp.net',
        emitMessageSend: (event) => events.push(event),
        threadStore: createStubThreadStore(
            new Map<string, WaStoredThreadRecord>([
                [
                    '5511999999999@s.whatsapp.net',
                    {
                        jid: '5511999999999@s.whatsapp.net',
                        ephemeralExpiration: 86_400,
                        ephemeralSettingTimestamp: 1_751_808_692
                    }
                ]
            ])
        )
    })
    await coordinator
        .sendMessage('5511999999999@s.whatsapp.net', { text: 'oi' } as never, {
            disableGroupEphemeralAutoInject: true
        })
        .catch(() => undefined)
    assert.equal(events.length, 1)
    const ctx = getContextInfo(events[0].message)
    assert.ok(ctx, 'the group flag must not reach the 1:1 path')
    assert.equal(ctx.expiration, 86_400)
    assert.equal(ctx.ephemeralSettingTimestamp, 1_751_808_692)
})

test('disableGroupEphemeralAutoInject suppresses the group auto-inject', async () => {
    const events: WaOutgoingMessageEvent[] = []
    const groupMetadataStore = new WaGroupMetadataMemoryStore(60_000)
    const coordinator = createMessageDispatchCoordinator(groupMetadataStore, {
        meJid: '5511000000000@s.whatsapp.net',
        emitMessageSend: (event) => events.push(event)
    })
    await groupMetadataStore.upsertGroupMetadata({
        groupJid: '120@g.us',
        participants: [],
        updatedAtMs: Date.now(),
        ephemeral: 60_480,
        ephemeralTrigger: 1
    })
    await coordinator
        .sendMessage('120@g.us', { text: 'oi' } as never, {
            disableGroupEphemeralAutoInject: true
        })
        .catch(() => undefined)
    assert.equal(events.length, 1)
    assert.equal(getContextInfo(events[0].message), null)
    await groupMetadataStore.destroy()
})

test('message dispatch prefers the chat metadata cache over the thread archive', async () => {
    const events: WaOutgoingMessageEvent[] = []
    const chatMetadataStore = new WaChatMetadataMemoryStore(60_000)
    await chatMetadataStore.upsertChatMetadata({
        chatJid: '5511999999999@s.whatsapp.net',
        ephemeralExpiration: 604_800,
        ephemeralSettingTimestamp: 1_700_000_000,
        updatedAtMs: Date.now()
    })
    const coordinator = createMessageDispatchCoordinator(new WaGroupMetadataMemoryStore(), {
        meJid: '5511000000000@s.whatsapp.net',
        emitMessageSend: (event) => events.push(event),
        chatMetadataStore,
        threadStore: createStubThreadStore(
            new Map<string, WaStoredThreadRecord>([
                [
                    '5511999999999@s.whatsapp.net',
                    {
                        jid: '5511999999999@s.whatsapp.net',
                        ephemeralExpiration: 86_400,
                        ephemeralSettingTimestamp: 1_751_808_692
                    }
                ]
            ])
        )
    })
    await coordinator
        .sendMessage('5511999999999@s.whatsapp.net', { text: 'oi' } as never, {})
        .catch(() => undefined)
    const ctx = getContextInfo(events[0].message)
    assert.ok(ctx)
    assert.equal(ctx.expiration, 604_800)
    assert.equal(ctx.ephemeralSettingTimestamp, 1_700_000_000)
    await chatMetadataStore.destroy()
})

test('message dispatch warms the chat metadata cache from the thread archive', async () => {
    const events: WaOutgoingMessageEvent[] = []
    const chatMetadataStore = new WaChatMetadataMemoryStore(60_000)
    const coordinator = createMessageDispatchCoordinator(new WaGroupMetadataMemoryStore(), {
        meJid: '5511000000000@s.whatsapp.net',
        emitMessageSend: (event) => events.push(event),
        chatMetadataStore,
        threadStore: createStubThreadStore(
            new Map<string, WaStoredThreadRecord>([
                [
                    '5511999999999@s.whatsapp.net',
                    {
                        jid: '5511999999999@s.whatsapp.net',
                        ephemeralExpiration: 86_400,
                        ephemeralSettingTimestamp: 1_751_808_692
                    }
                ]
            ])
        )
    })
    await coordinator
        .sendMessage('5511999999999@s.whatsapp.net', { text: 'oi' } as never, {})
        .catch(() => undefined)
    const ctx = getContextInfo(events[0].message)
    assert.ok(ctx)
    assert.equal(ctx.ephemeralSettingTimestamp, 1_751_808_692)

    const warmed = await chatMetadataStore.getChatMetadata('5511999999999@s.whatsapp.net')
    assert.ok(warmed, 'the cold-miss fallback must populate the cache')
    assert.equal(warmed.ephemeralExpiration, 86_400)
    await chatMetadataStore.destroy()
})

test('message dispatch still sends when the archive lookup throws', async () => {
    const events: WaOutgoingMessageEvent[] = []
    const chatMetadataStore = new WaChatMetadataMemoryStore(60_000)
    const coordinator = createMessageDispatchCoordinator(new WaGroupMetadataMemoryStore(), {
        meJid: '5511000000000@s.whatsapp.net',
        emitMessageSend: (event) => events.push(event),
        chatMetadataStore,
        threadStore: {
            upsert: async () => undefined,
            upsertBatch: async () => undefined,
            getByJid: async () => {
                throw new Error('archive unreachable')
            },
            list: async () => [],
            deleteByJid: async () => 0,
            clear: async () => undefined
        }
    })
    await coordinator
        .sendMessage('5511999999999@s.whatsapp.net', { text: 'oi' } as never, {})
        .catch(() => undefined)
    assert.equal(events.length, 1, 'a failing archive must not reject the send')
    const ctx = getContextInfo(events[0].message)
    assert.equal(ctx?.expiration, undefined)
    await chatMetadataStore.destroy()
})

test('message dispatch resolves a PN recipient to its LID thread row', async () => {
    const events: WaOutgoingMessageEvent[] = []
    const threadStore = createStubThreadStore(
        new Map<string, WaStoredThreadRecord>([
            [
                '88880000@lid',
                {
                    jid: '88880000@lid',
                    ephemeralExpiration: 86_400,
                    ephemeralSettingTimestamp: 1_751_808_692
                }
            ]
        ])
    )
    const coordinator = createMessageDispatchCoordinator(new WaGroupMetadataMemoryStore(), {
        meJid: '5511000000000@s.whatsapp.net',
        emitMessageSend: (event) => events.push(event),
        threadStore,
        signalDeviceSync: {
            resolveUserJidPair: async () => ({
                lidJid: '88880000@lid',
                pnJid: '5511999999999@s.whatsapp.net'
            })
        }
    })
    await coordinator
        .sendMessage('5511999999999@s.whatsapp.net', { text: 'oi' } as never, {})
        .catch(() => undefined)
    assert.equal(events.length, 1)
    const ctx = getContextInfo(events[0].message)
    assert.ok(ctx, 'a PN recipient must reach the LID-keyed thread row')
    assert.equal(ctx.expiration, 86_400)
    assert.equal(ctx.ephemeralSettingTimestamp, 1_751_808_692)
    assert.deepEqual(ctx.disappearingMode, { initiator: 0, trigger: 1 })
})

test('message dispatch leaves a PN recipient alone when no LID is known', async () => {
    const events: WaOutgoingMessageEvent[] = []
    const threadStore = createStubThreadStore(
        new Map<string, WaStoredThreadRecord>([
            [
                '5511999999999@s.whatsapp.net',
                {
                    jid: '5511999999999@s.whatsapp.net',
                    ephemeralExpiration: 86_400,
                    ephemeralSettingTimestamp: 1_751_808_692
                }
            ]
        ])
    )
    const coordinator = createMessageDispatchCoordinator(new WaGroupMetadataMemoryStore(), {
        meJid: '5511000000000@s.whatsapp.net',
        emitMessageSend: (event) => events.push(event),
        threadStore,
        signalDeviceSync: {
            resolveUserJidPair: async (userJid: string) => ({ lidJid: null, pnJid: userJid })
        }
    })
    await coordinator
        .sendMessage('5511999999999@s.whatsapp.net', { text: 'oi' } as never, {})
        .catch(() => undefined)
    assert.equal(events.length, 1)
    const ctx = getContextInfo(events[0].message)
    assert.ok(ctx, 'an unresolvable PN must fall back to the PN-keyed row')
    assert.equal(ctx.expiration, 86_400)
    assert.equal(ctx.ephemeralSettingTimestamp, 1_751_808_692)
})

test('message dispatch injects ephemeral expiration only for group chats', async () => {
    const events: WaOutgoingMessageEvent[] = []
    const groupMetadataStore = new WaGroupMetadataMemoryStore(60_000)
    const coordinator = createMessageDispatchCoordinator(groupMetadataStore, {
        meJid: '5511000000000@s.whatsapp.net',
        emitMessageSend: (event) => events.push(event),
        threadStore: createStubThreadStore(
            new Map<string, WaStoredThreadRecord>([
                [
                    '120@g.us',
                    {
                        jid: '120@g.us',
                        ephemeralSettingTimestamp: 1_751_808_692
                    }
                ]
            ])
        )
    })
    await groupMetadataStore.upsertGroupMetadata({
        groupJid: '120@g.us',
        participants: [],
        updatedAtMs: Date.now(),
        ephemeral: 60_480
    })
    await coordinator.sendMessage('120@g.us', { text: 'oi' } as never, {}).catch(() => undefined)
    assert.equal(events.length, 1)
    const ctx = getContextInfo(events[0].message)
    assert.ok(ctx)
    assert.equal(ctx.expiration, 60_480)
    assert.equal(ctx.ephemeralSettingTimestamp, undefined)
    // No trigger in the group metadata: the field is omitted, not defaulted.
    assert.deepEqual(ctx.disappearingMode, { initiator: 0 })
    await groupMetadataStore.destroy()
})

test('message dispatch carries the group disappearing-mode trigger when known', async () => {
    const events: WaOutgoingMessageEvent[] = []
    const groupMetadataStore = new WaGroupMetadataMemoryStore(60_000)
    const coordinator = createMessageDispatchCoordinator(groupMetadataStore, {
        meJid: '5511000000000@s.whatsapp.net',
        emitMessageSend: (event) => events.push(event)
    })
    await groupMetadataStore.upsertGroupMetadata({
        groupJid: '120@g.us',
        participants: [],
        updatedAtMs: Date.now(),
        ephemeral: 60_480,
        ephemeralTrigger: 5
    })
    await coordinator.sendMessage('120@g.us', { text: 'oi' } as never, {}).catch(() => undefined)
    assert.equal(events.length, 1)
    const ctx = getContextInfo(events[0].message)
    assert.ok(ctx)
    assert.equal(ctx.expiration, 60_480)
    assert.deepEqual(ctx.disappearingMode, { initiator: 0, trigger: 5 })
    await groupMetadataStore.destroy()
})

test('message dispatch honors explicit options.disappearingModeTrigger override', async () => {
    const events: WaOutgoingMessageEvent[] = []
    const threadStore = createStubThreadStore(
        new Map<string, WaStoredThreadRecord>([
            [
                '5511999999999@s.whatsapp.net',
                {
                    jid: '5511999999999@s.whatsapp.net',
                    ephemeralExpiration: 86_400,
                    ephemeralSettingTimestamp: 1_751_808_692
                }
            ]
        ])
    )
    const coordinator = createMessageDispatchCoordinator(new WaGroupMetadataMemoryStore(), {
        meJid: '5511000000000@s.whatsapp.net',
        emitMessageSend: (event) => events.push(event),
        threadStore
    })
    await coordinator
        .sendMessage('5511999999999@s.whatsapp.net', { text: 'oi' } as never, {
            disappearingModeTrigger: 2
        })
        .catch(() => undefined)
    assert.equal(events.length, 1)
    const ctx = getContextInfo(events[0].message)
    assert.ok(ctx)
    assert.deepEqual(ctx.disappearingMode, { initiator: 0, trigger: 2 })
})

test('message dispatch honors explicit options.ephemeralSettingTimestamp override', async () => {
    const events: WaOutgoingMessageEvent[] = []
    const threadStore = createStubThreadStore(
        new Map<string, WaStoredThreadRecord>([
            [
                '5511999999999@s.whatsapp.net',
                {
                    jid: '5511999999999@s.whatsapp.net',
                    ephemeralExpiration: 86_400,
                    ephemeralSettingTimestamp: 1_751_808_692
                }
            ]
        ])
    )
    const coordinator = createMessageDispatchCoordinator(new WaGroupMetadataMemoryStore(), {
        meJid: '5511000000000@s.whatsapp.net',
        emitMessageSend: (event) => events.push(event),
        threadStore
    })
    await coordinator
        .sendMessage('5511999999999@s.whatsapp.net', { text: 'oi' } as never, {
            expirationSeconds: 604_800,
            ephemeralSettingTimestamp: 1_700_000_000
        })
        .catch(() => undefined)
    assert.equal(events.length, 1)
    const ctx = getContextInfo(events[0].message)
    assert.ok(ctx)
    assert.equal(ctx.expiration, 604_800)
    assert.equal(ctx.ephemeralSettingTimestamp, 1_700_000_000)
})

test('message dispatch skips ephemeral fields when chat has no disappearing mode', async () => {
    const events: WaOutgoingMessageEvent[] = []
    const coordinator = createMessageDispatchCoordinator(new WaGroupMetadataMemoryStore(), {
        meJid: '5511000000000@s.whatsapp.net',
        emitMessageSend: (event) => events.push(event),
        threadStore: createStubThreadStore()
    })
    await coordinator
        .sendMessage('5511999999999@s.whatsapp.net', { text: 'oi' } as never, {})
        .catch(() => undefined)
    assert.equal(events.length, 1)
    const ctx = getContextInfo(events[0].message)
    assert.equal(ctx?.expiration, undefined)
    assert.equal(ctx?.ephemeralSettingTimestamp, undefined)
})

test('passive tasks coordinator drops non-retryable receipt errors without stopping', async () => {
    const sent: string[] = []
    const nodes = Array.from({ length: 3 }, (_, i) => makeReceiptNode(`r${i}`))

    const passiveTasks = createPassiveTasksCoordinator({
        takeDanglingReceipts: () => nodes,
        sendNodeDirect: async (node) => {
            if (node.attrs.id === 'r1') {
                throw new Error('permanent')
            }
            sent.push(node.attrs.id)
        },
        shouldQueueDanglingReceipt: () => false
    })

    passiveTasks.coordinator.startPassiveTasksAfterConnect()
    await waitFor(() => passiveTasks.isSettled(), 'passive tasks never finished')

    assert.deepEqual(sent, ['r0', 'r2'])
})

test('incoming node coordinator emits the offline thread manifest alongside the bulletin mirror', async () => {
    const notifications: unknown[] = []
    const manifests: WaOfflineThreadMetadataEvent[] = []
    const { runtime: baseRuntime } = createIncomingRuntime()
    const runtime = {
        ...baseRuntime,
        emitIncomingNotification: (event: unknown) => {
            notifications.push(event)
        },
        emitOfflineThreadMetadata: (event: WaOfflineThreadMetadataEvent) => {
            manifests.push(event)
        }
    }

    const coordinator = new WaIncomingNodeCoordinator({
        logger: createNoopLogger(),
        runtime,
        offlineResume: {
            trackOfflineStanza() {},
            handleOfflinePreview() {},
            handleOfflineComplete() {},
            reset() {},
            isComplete: false,
            isResuming: false
        } as never
    })

    await coordinator.handleIncomingNode({
        tag: 'ib',
        attrs: { from: 's.whatsapp.net' },
        content: [
            {
                tag: 'thread_metadata',
                attrs: {},
                content: [
                    { tag: 'item', attrs: { from: '104888100999263@lid', t: '1784605462' } },
                    { tag: 'item', attrs: { from: '120363078720039631@g.us', t: '1784595546' } }
                ]
            }
        ]
    })

    assert.equal(manifests.length, 1)
    assert.deepEqual(manifests[0].threads, [
        { jid: '104888100999263@lid', timestampSeconds: 1_784_605_462 },
        { jid: '120363078720039631@g.us', timestampSeconds: 1_784_595_546 }
    ])
    assert.equal(notifications.length, 1)
})

const SYNC_SESSION_JID = '5511999999999@s.whatsapp.net'

function createSyncSessionHarness() {
    const address = parseSignalAddressFromJid(SYNC_SESSION_JID)
    const oldIdentity = toSerializedPubKey(new Uint8Array(SIGNAL_KEY_DATA_LENGTH).fill(1))
    const serverIdentity = new Uint8Array(SIGNAL_KEY_DATA_LENGTH).fill(1)
    const oldSession = { remote: { pubKey: oldIdentity } } as unknown as SignalSessionRecord
    const calls: string[] = []
    const requests: BinaryNode[] = []
    const sessions = new WaSessionMemoryStore()
    const identities = new WaIdentityMemoryStore()
    const state = { failFetch: false }

    const sessionStore = Object.assign(Object.create(sessions) as WaSessionMemoryStore, {
        deleteSession: async (target: SignalAddress) => {
            calls.push('delete')
            await sessions.deleteSession(target)
        }
    })
    const signalSessionSync = new SignalSessionSyncApi({
        logger: createNoopLogger(),
        query: async (node) => {
            calls.push('fetch')
            requests.push(node)
            const userContent: BinaryNode[] = state.failFetch
                ? [{ tag: WA_NODE_TAGS.ERROR, attrs: { code: '500', text: 'boom' } }]
                : [
                      {
                          tag: WA_NODE_TAGS.REGISTRATION,
                          attrs: {},
                          content: intToBytes(SIGNAL_REGISTRATION_ID_LENGTH, 7)
                      },
                      { tag: WA_NODE_TAGS.IDENTITY, attrs: {}, content: serverIdentity },
                      {
                          tag: WA_NODE_TAGS.SKEY,
                          attrs: {},
                          content: [
                              {
                                  tag: WA_NODE_TAGS.ID,
                                  attrs: {},
                                  content: intToBytes(SIGNAL_KEY_ID_LENGTH, 8)
                              },
                              {
                                  tag: WA_NODE_TAGS.VALUE,
                                  attrs: {},
                                  content: new Uint8Array(SIGNAL_KEY_DATA_LENGTH).fill(2)
                              },
                              {
                                  tag: WA_NODE_TAGS.SIGNATURE,
                                  attrs: {},
                                  content: new Uint8Array(SIGNAL_SIGNATURE_LENGTH).fill(3)
                              }
                          ]
                      }
                  ]
            return {
                tag: WA_NODE_TAGS.IQ,
                attrs: { type: WA_IQ_TYPES.RESULT },
                content: [
                    {
                        tag: WA_NODE_TAGS.LIST,
                        attrs: {},
                        content: [
                            {
                                tag: WA_NODE_TAGS.USER,
                                attrs: { jid: SYNC_SESSION_JID },
                                content: userContent
                            }
                        ]
                    }
                ]
            }
        }
    })
    const sessionResolver = createSignalSessionResolver({
        signalProtocol: {
            establishOutgoingSession: async (target: SignalAddress) => {
                calls.push('establish')
                const session = {
                    remote: { pubKey: toSerializedPubKey(serverIdentity) }
                } as unknown as SignalSessionRecord
                await identities.setRemoteIdentity(target, session.remote.pubKey)
                await sessions.setSession(target, session)
                return session
            }
        } as never,
        sessionStore,
        identityStore: identities,
        signalIdentitySync: {
            syncIdentityKeys: async () => {
                calls.push('identity-sync')
            }
        } as never,
        signalSessionSync,
        logger: createNoopLogger()
    })
    const coordinator = createMessageDispatchCoordinator(new WaGroupMetadataMemoryStore(), {
        sessionResolver,
        sessionStore
    })

    return {
        address,
        oldIdentity,
        oldSession,
        calls,
        sessions,
        identities,
        state,
        coordinator,
        async seed(): Promise<void> {
            await sessions.setSession(address, oldSession)
            await identities.setRemoteIdentity(address, oldIdentity)
        },
        requestedUsers(): readonly Record<string, string>[] {
            return requests.flatMap((request) =>
                ((request.content as BinaryNode[])[0].content as BinaryNode[]).map(
                    (user) => user.attrs
                )
            )
        }
    }
}

test('syncSignalSession with only a jid keeps an existing session and fetches nothing', async () => {
    const harness = createSyncSessionHarness()
    await harness.seed()

    await harness.coordinator.syncSignalSession(SYNC_SESSION_JID)

    assert.deepEqual(harness.calls, [])
    assert.equal(await harness.sessions.getSession(harness.address), harness.oldSession)
})

test('syncSignalSession with no session fetches a bundle without a reason', async () => {
    const harness = createSyncSessionHarness()

    await harness.coordinator.syncSignalSession(SYNC_SESSION_JID)

    assert.deepEqual(harness.calls, ['fetch', 'establish'])
    assert.deepEqual(harness.requestedUsers(), [{ jid: SYNC_SESSION_JID }])
    assert.ok(await harness.sessions.getSession(harness.address))
})

test('syncSignalSession force drops the session, then fetches without a reason', async () => {
    const harness = createSyncSessionHarness()
    await harness.seed()

    await harness.coordinator.syncSignalSession(SYNC_SESSION_JID, { force: true })

    assert.deepEqual(harness.calls, ['delete', 'fetch', 'establish'])
    assert.deepEqual(harness.requestedUsers(), [{ jid: SYNC_SESSION_JID }])
    const session = await harness.sessions.getSession(harness.address)
    assert.ok(session)
    assert.notEqual(session, harness.oldSession)
    assert.deepEqual(
        await harness.identities.getRemoteIdentity(harness.address),
        harness.oldIdentity
    )
})

test('syncSignalSession reasonIdentity drops the session, syncs the identity and fetches with reason identity', async () => {
    const harness = createSyncSessionHarness()
    await harness.seed()

    await harness.coordinator.syncSignalSession(SYNC_SESSION_JID, { reasonIdentity: true })

    assert.deepEqual(harness.calls, ['delete', 'identity-sync', 'fetch', 'establish'])
    assert.deepEqual(harness.requestedUsers(), [{ jid: SYNC_SESSION_JID, reason: 'identity' }])
    const session = await harness.sessions.getSession(harness.address)
    assert.ok(session)
    assert.notEqual(session, harness.oldSession)
})

test('syncSignalSession with force and reasonIdentity takes the identity path', async () => {
    const harness = createSyncSessionHarness()
    await harness.seed()

    await harness.coordinator.syncSignalSession(SYNC_SESSION_JID, {
        force: true,
        reasonIdentity: true
    })

    assert.deepEqual(harness.calls, ['delete', 'identity-sync', 'fetch', 'establish'])
    assert.deepEqual(harness.requestedUsers(), [{ jid: SYNC_SESSION_JID, reason: 'identity' }])
})

test('syncSignalSession force propagates a failed fetch after the session was dropped', async () => {
    const harness = createSyncSessionHarness()
    await harness.seed()
    harness.state.failFetch = true

    await assert.rejects(
        harness.coordinator.syncSignalSession(SYNC_SESSION_JID, { force: true }),
        /key bundle user error/
    )

    assert.deepEqual(harness.calls, ['delete', 'fetch'])
    assert.equal(await harness.sessions.hasSession(harness.address), false)
})

test('syncSignalSession rejects group jids before touching the session', async () => {
    const harness = createSyncSessionHarness()
    await harness.seed()

    await assert.rejects(
        harness.coordinator.syncSignalSession('120363000000000001@g.us', { force: true }),
        /supports only direct chats/
    )

    assert.deepEqual(harness.calls, [])
})

test('app-state contact sink stores a non-empty contact handle and never deletes one', () => {
    const sunk: Array<{ readonly jid: string; readonly username?: string | null }> = []
    const coordinator = new WaAppStateMutationCoordinator({
        serverClock: { nowMs: () => 1_000, nowSeconds: () => 1 },
        logger: createNoopLogger(),
        messageStore: new WaMessageMemoryStore(),
        contactSink: (record) => sunk.push(record),
        ...fakeSyncImpl(async () => ({ collections: [] }))
    })
    const contactMutation = (
        jid: string,
        username: string | undefined,
        operation: 'set' | 'remove' = 'set'
    ) => ({
        collection: 'critical_unblock_low' as const,
        operation,
        source: 'patch' as const,
        index: JSON.stringify(['contact', jid]),
        value: { contactAction: { fullName: 'Alice', ...(username ? { username } : {}) } },
        version: 1,
        indexMac: new Uint8Array(0),
        valueMac: new Uint8Array(0),
        keyId: new Uint8Array(0),
        timestamp: 1_000
    })

    coordinator.emitEventsFromSyncResult({
        collections: [
            {
                collection: 'critical_unblock_low',
                state: WA_APP_STATE_COLLECTION_STATES.SUCCESS,
                mutations: [
                    contactMutation('5511@s.whatsapp.net', '@alice'),
                    contactMutation('5522@s.whatsapp.net', undefined),
                    contactMutation('5533@s.whatsapp.net', ''),
                    contactMutation('5544@s.whatsapp.net', '@'),
                    contactMutation('5555@s.whatsapp.net', 'eve', 'remove')
                ]
            }
        ]
    })

    assert.deepEqual(
        sunk.map((record) => [record.jid, record.username]),
        [
            ['5511@s.whatsapp.net', 'alice'],
            ['5522@s.whatsapp.net', undefined],
            ['5533@s.whatsapp.net', undefined],
            ['5544@s.whatsapp.net', undefined]
        ]
    )
    // A missing or empty handle leaves the stored one, and a remove writes nothing.
    assert.deepEqual(
        sunk.map((record) => 'username' in record),
        [true, false, false, false]
    )
})

for (const [content, expectedFlow] of [
    [{ type: 'native-form', text: 'Details', flowId: '123', flowCta: 'Fill form' }, 'mixed'],
    [{ type: 'catalog', text: 'Browse' }, 'catalog_message'],
    [{ type: 'buttons', text: 'Choose', buttons: [{ id: 'yes', text: 'Yes' }] }, 'mixed']
] satisfies readonly [WaSendBusinessMessage, string][]) {
    test(`message dispatch sends typed ${content.type} with secret and correct biz node`, async () => {
        let published: BinaryNode | undefined
        let plaintext: Uint8Array | undefined
        let buildContext: WaBuildMessageContext | undefined
        const groupMetadataStore = new WaGroupMetadataMemoryStore()
        await groupMetadataStore.upsertGroupMetadata({
            groupJid: '120363000000000001@g.us',
            participants: [],
            updatedAtMs: Date.now(),
            ephemeral: 86_400
        })
        const coordinator = createMessageDispatchCoordinator(groupMetadataStore, {
            meJid: '15551234567:8@s.whatsapp.net',
            meLid: '9999999@lid',
            buildMessageContent: (input, ctx) => {
                buildContext = ctx
                return buildMediaMessageContent(
                    { logger: createNoopLogger() } as WaMediaMessageOptions,
                    input,
                    ctx
                )
            },
            signalStore: { getRegistrationInfo: async () => null },
            fanoutResolver: { resolveGroupParticipantDeviceJids: async () => [] },
            retryTracker: {
                track: async (_meta: unknown, publish: () => Promise<unknown>) => publish()
            },
            messageClient: {
                publishNode: async (node: BinaryNode) => {
                    published = node
                    return {
                        id: node.attrs.id,
                        attempts: 1,
                        ackNode: { tag: 'ack', attrs: { id: node.attrs.id } },
                        ack: { refreshLid: false }
                    }
                }
            },
            senderKeyManager: {
                prepareGroupEncryption: async (
                    _jid: string,
                    _sender: unknown,
                    bytes: Uint8Array
                ) => {
                    plaintext = bytes
                    return {
                        distributionMessage: {},
                        ciphertext: { ciphertext: new Uint8Array(1) },
                        keyId: 1
                    }
                }
            }
        })
        const contextualContent = {
            ...content,
            contextInfo: {
                expirationSeconds: 120,
                mentionedJids: ['123@lid'],
                quotedMessageId: 'CONTENT-QUOTE'
            }
        }
        await coordinator.sendMessage('120363000000000001@g.us', contextualContent, {
            id: 'CONTENT-ONLY'
        })
        const contentDecoded = proto.Message.decode(unpadPkcs7(plaintext!))
        assert.equal(getContextInfo(contentDecoded)?.expiration, 120)
        assert.equal(getContextInfo(contentDecoded)?.stanzaId, 'CONTENT-QUOTE')
        assert.deepEqual(getContextInfo(contentDecoded)?.mentionedJid, ['123@lid'])
        const result = await coordinator.sendMessage('120363000000000001@g.us', contextualContent, {
            id: 'BUSINESS-1',
            expirationSeconds: 60,
            contextInfo: { quotedMessageId: 'OPTIONS-QUOTE' }
        })
        assert.equal(result.id, 'BUSINESS-1')
        assert.equal(buildContext?.meJid, '15551234567:8@s.whatsapp.net')
        const decoded = proto.Message.decode(unpadPkcs7(plaintext!))
        assert.equal(getContextInfo(decoded)?.expiration, 60)
        assert.equal(getContextInfo(decoded)?.stanzaId, 'OPTIONS-QUOTE')
        assert.deepEqual(getContextInfo(decoded)?.mentionedJid, ['123@lid'])
        assert.equal(decoded.messageContextInfo?.messageSecret?.byteLength, 32)
        const biz = (published!.content as BinaryNode[]).find((node) => node.tag === 'biz')!
        assert.ok(biz)
        const interactive = (biz.content as BinaryNode[])[0]
        assert.deepEqual(interactive.attrs, { type: 'native_flow', v: '1' })
        assert.deepEqual(
            (interactive.content as BinaryNode[])[0].attrs,
            expectedFlow === 'mixed' ? { v: '9', name: 'mixed' } : { name: expectedFlow }
        )
        if (content.type === 'native-form') {
            const flow = decoded.interactiveMessage!.nativeFlowMessage!
            assert.equal(flow.buttons![0].name, 'galaxy_message')
            assert.deepEqual((interactive.content as BinaryNode[])[0].content, [
                {
                    tag: 'extensions_metadata',
                    attrs: { well_version: '', flow_message_version: '4' },
                    content: undefined
                }
            ])
            assert.equal(
                JSON.parse(flow.buttons![0].buttonParamsJson!).flow_token,
                result.flowToken
            )
            assert.ok(result.flowToken)
        } else {
            assert.equal(result.flowToken, undefined)
        }
        if (content.type === 'catalog') {
            const params = JSON.parse(
                decoded.interactiveMessage!.nativeFlowMessage!.buttons![0].buttonParamsJson!
            )
            assert.equal(params.business_phone_number, '15551234567')
        }
        if (content.type === 'buttons') {
            const buttons = decoded.documentWithCaptionMessage!.message!.buttonsMessage!
            assert.equal(buttons.buttons![0].buttonId, 'yes')
            assert.equal(buttons.contextInfo?.expiration, 60)
        }
    })
}

const SCHEDULE_NOW = 1_800_000_000
const SCHEDULE_AT = SCHEDULE_NOW + 600
const SCHEDULE_ME = '5511000000000@s.whatsapp.net'
const SCHEDULE_PEER = '5511999999999@s.whatsapp.net'
const SCHEDULE_GROUP = '120363000000000001@g.us'

/** Runs a real send up to a stubbed publish and keeps what would leave the client. */
function createScheduleHarness(overrides?: {
    readonly acks?: readonly Record<string, string>[]
    readonly meLid?: string
    readonly groupParticipants?: readonly string[]
}) {
    const published: BinaryNode[] = []
    const encrypted: Uint8Array[] = []
    const replayPlaintexts: Uint8Array[] = []
    const builtContents: WaSendMessageContent[] = []
    const groupMetadataStore = new WaGroupMetadataMemoryStore()
    if (overrides?.groupParticipants) {
        void groupMetadataStore.upsertGroupMetadata({
            groupJid: SCHEDULE_GROUP,
            participants: [...overrides.groupParticipants],
            updatedAtMs: Date.now()
        })
    }
    const coordinator = createMessageDispatchCoordinator(groupMetadataStore, {
        meJid: SCHEDULE_ME,
        meLid: overrides?.meLid,
        serverClock: { nowMs: () => SCHEDULE_NOW * 1000, nowSeconds: () => SCHEDULE_NOW },
        buildMessageContent: (content, ctx) => {
            builtContents.push(content)
            return buildMediaMessageContent(
                { logger: createNoopLogger() } as unknown as WaMediaMessageOptions,
                content,
                ctx
            )
        },
        signalStore: { getRegistrationInfo: async () => null },
        deviceListStore: {
            getUserDevicesBatch: async (userJids: readonly string[]) =>
                userJids.map(() => ({ deviceJids: [SCHEDULE_ME], updatedAtMs: Date.now() }))
        },
        identityStore: { getRemoteIdentities: async () => [new Uint8Array(32).fill(7)] },
        fanoutResolver: {
            resolveGroupParticipantDeviceJids: async () => ['111111111111111:3@lid'],
            resolveSelfDeviceJidForRecipient: () => SCHEDULE_ME,
            resolveDirectFanoutDeviceJids: async () => [
                SCHEDULE_PEER,
                '5511000000000:2@s.whatsapp.net'
            ]
        },
        sessionResolver: {
            ensureSessionsBatch: async (jids: readonly string[]) =>
                jids.map((jid) => ({ jid, address: parseSignalAddressFromJid(jid), session: {} }))
        },
        signalProtocol: {
            encryptMessagesBatch: async (requests: readonly { plaintext: Uint8Array }[]) =>
                requests.map((request) => {
                    // Keeps only the message plaintexts, not the group key hand-out.
                    if (!decodeSent(request.plaintext).senderKeyDistributionMessage) {
                        encrypted.push(request.plaintext)
                    }
                    return { type: 'msg', ciphertext: new Uint8Array(1) }
                })
        },
        senderKeyManager: {
            prepareGroupEncryption: async (
                _groupJid: string,
                _sender: unknown,
                plaintext: Uint8Array
            ) => {
                encrypted.push(plaintext)
                return {
                    distributionMessage: {},
                    ciphertext: { ciphertext: new Uint8Array(1) },
                    keyId: 1
                }
            },
            filterParticipantsNeedingDistribution: async (
                _groupJid: string,
                _keyId: number,
                addresses: readonly unknown[]
            ) => addresses,
            markSenderKeyDistributed: async () => undefined
        },
        retryTracker: {
            track: async (
                meta: { readonly replayPayload: { readonly plaintext: Uint8Array } },
                publish: () => Promise<unknown>
            ) => {
                replayPlaintexts.push(meta.replayPayload.plaintext)
                return publish()
            }
        },
        messageClient: {
            publishNode: async (node: BinaryNode) => {
                const ack = overrides?.acks?.[published.length] ?? {}
                published.push(node)
                return { id: node.attrs.id, attempts: 1, ackNode: node, ack }
            }
        }
    })
    return { coordinator, published, encrypted, replayPlaintexts, builtContents }
}

function findNodes(node: BinaryNode, tag: string): BinaryNode[] {
    if (!Array.isArray(node.content)) return []
    return node.content.flatMap((child) => (child.tag === tag ? [child] : findNodes(child, tag)))
}

function decodeSent(plaintext: Uint8Array): Proto.IMessage {
    return proto.Message.decode(unpadPkcs7(plaintext))
}

/** Opens what was sent the way the server does at the send time. */
function revealSent(published: BinaryNode, plaintext: Uint8Array): Uint8Array {
    const [meta] = findNodes(published, 'meta')
    const [key] = findNodes(meta, 'key')
    const sealed = decodeSent(plaintext).conditionalRevealMessage!
    return aesGcmDecrypt(key.content as Uint8Array, sealed.encIv!, sealed.encPayload!)
}

function assertSealed(plaintext: Uint8Array): void {
    assert.deepEqual(Object.keys(decodeSent(plaintext)).sort(), [
        'conditionalRevealMessage',
        'messageContextInfo'
    ])
}

test('scheduled group send seals the message and keeps the inner stanza shape', async () => {
    const harness = createScheduleHarness()

    await harness.coordinator.sendMessage(
        SCHEDULE_GROUP,
        { imageMessage: { caption: 'later' } },
        { scheduleAt: SCHEDULE_AT }
    )

    const [node] = harness.published
    assert.equal(node.attrs.type, 'media')
    assert.equal(node.attrs.edit, undefined)
    // The member's device gets the group key and the group gets the message.
    const encs = findNodes(node, 'enc')
    assert.deepEqual(
        encs.map((enc) => enc.attrs.type),
        ['msg', 'skmsg']
    )
    for (const enc of encs) {
        assert.equal(enc.attrs.mediatype, 'image')
        assert.equal(enc.attrs['decrypt-fail'], 'hide')
    }
    const metas = findNodes(node, 'meta')
    assert.equal(metas.length, 1)
    assert.deepEqual(metas[0].attrs, { type: 'scheduled_message', st: String(SCHEDULE_AT) })
    assertSealed(harness.encrypted[0])
    const inner = proto.Message.decode(revealSent(node, harness.encrypted[0]))
    assert.equal(inner.imageMessage?.caption, 'later')
    assert.deepEqual(
        inner.messageContextInfo?.messageSecret,
        decodeSent(harness.encrypted[0]).messageContextInfo?.messageSecret
    )
})

test('scheduled direct send seals the message for every device', async () => {
    const harness = createScheduleHarness()

    await harness.coordinator.sendMessage(SCHEDULE_PEER, 'later', { scheduleAt: SCHEDULE_AT })

    const [node] = harness.published
    assert.equal(node.attrs.type, 'text')
    const encs = findNodes(node, 'enc')
    assert.equal(encs.length, 2)
    for (const enc of encs) {
        assert.equal(enc.attrs.mediatype, undefined)
        assert.equal(enc.attrs['decrypt-fail'], 'hide')
    }
    assert.equal(findNodes(node, 'meta').length, 1)
    assert.equal(harness.encrypted.length, 2)
    const [toPeer, toSelf] = harness.encrypted.map(decodeSent)
    assert.ok(toPeer.conditionalRevealMessage)
    assert.ok(toSelf.deviceSentMessage?.message?.conditionalRevealMessage)
    for (const sent of [toPeer, toSelf.deviceSentMessage.message]) {
        assert.equal(sent.conversation ?? '', '')
        assert.ok(!sent.extendedTextMessage)
    }
})

test('scheduled link preview keeps type=media and mediatype=url', async () => {
    const harness = createScheduleHarness()

    await harness.coordinator.sendMessage(
        SCHEDULE_PEER,
        {
            extendedTextMessage: {
                text: 'see https://example.com',
                matchedText: 'https://example.com'
            }
        },
        { scheduleAt: SCHEDULE_AT }
    )

    assertSealed(harness.encrypted[0])
    assert.equal(harness.published[0].attrs.type, 'media')
    assert.equal(findNodes(harness.published[0], 'enc')[0].attrs.mediatype, 'url')
})

test('scheduled send keeps quote and expiration inside the seal', async () => {
    const harness = createScheduleHarness()

    await harness.coordinator.sendMessage(SCHEDULE_GROUP, 'later', {
        scheduleAt: SCHEDULE_AT,
        expirationSeconds: 86_400,
        quote: {
            remoteJid: SCHEDULE_GROUP,
            id: 'QUOTED',
            fromMe: false,
            participant: SCHEDULE_PEER
        }
    })

    assertSealed(harness.encrypted[0])
    const inner = proto.Message.decode(revealSent(harness.published[0], harness.encrypted[0]))
    assert.equal(inner.extendedTextMessage?.contextInfo?.stanzaId, 'QUOTED')
    assert.equal(inner.extendedTextMessage?.contextInfo?.expiration, 86_400)
})

test('scheduled send computes the reporting token from the inner message', async () => {
    for (const [chat, plaintextIndex] of [
        [SCHEDULE_GROUP, 0],
        [SCHEDULE_PEER, 0]
    ] as const) {
        const harness = createScheduleHarness()

        await harness.coordinator.sendMessage(chat, 'later', {
            id: 'SCHEDULED1',
            scheduleAt: SCHEDULE_AT
        })

        const [node] = harness.published
        const innerBytes = revealSent(node, harness.encrypted[plaintextIndex])
        const expected = buildReportingTokenArtifacts({
            message: proto.Message.decode(innerBytes),
            messageBytes: innerBytes,
            stanzaId: 'SCHEDULED1',
            senderUserJid: SCHEDULE_ME,
            remoteJid: chat
        })
        assert.deepEqual(findNodes(node, 'reporting'), [expected?.node])
    }
})

test('scheduled send reports the reveal key id, generated or passed by the caller', async () => {
    const generated = createScheduleHarness()
    const passed = createScheduleHarness()

    const first = await generated.coordinator.sendMessage(SCHEDULE_PEER, 'later', {
        scheduleAt: SCHEDULE_AT
    })
    const second = await passed.coordinator.sendMessage(SCHEDULE_PEER, 'later', {
        scheduleAt: SCHEDULE_AT,
        revealKeyId: 'rk-mine'
    })

    assert.match(first.schedule!.revealKeyId, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
    assert.equal(first.schedule?.scheduleAt, SCHEDULE_AT)
    assert.equal(
        findNodes(generated.published[0], 'key')[0].attrs.rkid,
        first.schedule?.revealKeyId
    )
    assert.deepEqual(second.schedule, { revealKeyId: 'rk-mine', scheduleAt: SCHEDULE_AT })
    assert.equal(findNodes(passed.published[0], 'key')[0].attrs.rkid, 'rk-mine')
    assert.equal(decodeSent(passed.encrypted[0]).conditionalRevealMessage?.revealKeyId, 'rk-mine')
})

test('scheduled send keeps only the sealed plaintext for retries', async () => {
    for (const chat of [SCHEDULE_PEER, SCHEDULE_GROUP]) {
        const harness = createScheduleHarness()

        await harness.coordinator.sendMessage(chat, 'later', { scheduleAt: SCHEDULE_AT })

        assert.equal(harness.replayPlaintexts.length, 1)
        assertSealed(harness.replayPlaintexts[0])
    }
})

test('scheduled send rejects before building content', async () => {
    const harness = createScheduleHarness()

    await assert.rejects(
        () =>
            harness.coordinator.sendMessage(
                SCHEDULE_PEER,
                { type: 'poll', name: 'p', options: ['a', 'b'] },
                { scheduleAt: SCHEDULE_AT }
            ),
        /text, image and video/
    )
    await assert.rejects(
        () =>
            harness.coordinator.sendMessage('120363000000000000@newsletter', 'later', {
                scheduleAt: SCHEDULE_AT
            }),
        /not available for this chat/
    )
    // A bare number becomes the phone-number JID before the guard sees it.
    await assert.rejects(
        () => harness.coordinator.sendMessage('13135550002', 'later', { scheduleAt: SCHEDULE_AT }),
        /not available for this chat/
    )
    await assert.rejects(
        () => harness.coordinator.sendMessage(SCHEDULE_PEER, 'later', { scheduleAt: SCHEDULE_NOW }),
        /future/
    )
    await assert.rejects(
        () => harness.coordinator.sendMessage(SCHEDULE_PEER, 'later', { revealKeyId: 'rk' }),
        /requires scheduleAt/
    )
    await assert.rejects(
        () =>
            harness.coordinator.sendMessage(SCHEDULE_PEER, 'later', {
                scheduleAt: SCHEDULE_AT,
                editKey: { id: 'ORIGINAL' }
            }),
        /edit/
    )
    await assert.rejects(
        () =>
            harness.coordinator.sendMessage(
                SCHEDULE_PEER,
                { imageMessage: { caption: 'later' } },
                { scheduleAt: SCHEDULE_AT, viewOnce: true }
            ),
        /view once/
    )

    assert.equal(harness.builtContents.length, 0)
    assert.equal(harness.published.length, 0)
})

test('a send without scheduleAt is not sealed', async () => {
    const harness = createScheduleHarness()

    const result = await harness.coordinator.sendMessage(SCHEDULE_PEER, 'now')

    assert.equal('schedule' in result, false)
    assert.equal(findNodes(harness.published[0], 'meta').length, 0)
    assert.equal(findNodes(harness.published[0], 'enc')[0].attrs['decrypt-fail'], undefined)
    assert.equal(decodeSent(harness.encrypted[0]).conversation, 'now')
})

function unscheduleContent(chat: string, participant?: string): WaSendMessageContent {
    return {
        type: 'unschedule',
        target: { remoteJid: chat, id: 'SCHEDULED1', fromMe: true, participant },
        revealKeyId: 'rk-1'
    }
}

test('unschedule sends edit=7, decrypt-fail=hide and the reveal key id only', async () => {
    const harness = createScheduleHarness()

    const result = await harness.coordinator.sendMessage(
        SCHEDULE_PEER,
        unscheduleContent(SCHEDULE_PEER)
    )

    const [node] = harness.published
    assert.equal(node.attrs.type, 'text')
    assert.equal(node.attrs.edit, '7')
    assert.equal(findNodes(node, 'enc')[0].attrs['decrypt-fail'], 'hide')
    const metas = findNodes(node, 'meta')
    assert.equal(metas.length, 1)
    assert.deepEqual(metas[0].attrs, { type: 'scheduled_message' })
    assert.deepEqual(findNodes(metas[0], 'key'), [
        { tag: 'key', attrs: { rkid: 'rk-1' }, content: undefined }
    ])
    assert.equal(findNodes(node, 'reporting').length, 0)
    const sent = decodeSent(harness.encrypted[0]).protocolMessage
    assert.equal(sent?.type, proto.Message.ProtocolMessage.Type.MESSAGE_UNSCHEDULE)
    assert.equal(sent?.key?.id, 'SCHEDULED1')
    assert.ok(!sent?.key?.participant)
    assert.equal('schedule' in result, false)
})

test('group unschedule fills the own participant in the group addressing mode', async () => {
    for (const { participants, expected } of [
        { participants: ['111111111111111@lid'], expected: '999999999999999@lid' },
        { participants: [SCHEDULE_PEER], expected: SCHEDULE_ME }
    ]) {
        const harness = createScheduleHarness({
            meLid: '999999999999999:3@lid',
            groupParticipants: participants
        })

        await harness.coordinator.sendMessage(SCHEDULE_GROUP, unscheduleContent(SCHEDULE_GROUP))

        const sent = decodeSent(harness.encrypted[0]).protocolMessage
        assert.equal(sent?.key?.participant, expected)
    }
})

test('group unschedule keeps a participant the caller passed', async () => {
    const harness = createScheduleHarness({ groupParticipants: ['111111111111111@lid'] })

    await harness.coordinator.sendMessage(
        SCHEDULE_GROUP,
        unscheduleContent(SCHEDULE_GROUP, SCHEDULE_PEER)
    )

    const sent = decodeSent(harness.encrypted[0]).protocolMessage
    assert.equal(sent?.key?.participant, SCHEDULE_PEER)
})

test('group republish drops the scheduled meta and keeps mediatype and decrypt-fail', async () => {
    const harness = createScheduleHarness({ acks: [{ phash: '2:mismatch' }] })

    const result = await harness.coordinator.sendMessage(
        SCHEDULE_GROUP,
        { imageMessage: { caption: 'later' } },
        { scheduleAt: SCHEDULE_AT }
    )

    assert.equal(harness.published.length, 2)
    const [first, second] = harness.published
    assert.equal(findNodes(first, 'meta').length, 1)
    assert.equal(findNodes(second, 'meta').length, 0)
    assert.equal(second.attrs.id, first.attrs.id)
    for (const enc of findNodes(second, 'enc')) {
        assert.equal(enc.attrs.mediatype, 'image')
        assert.equal(enc.attrs['decrypt-fail'], 'hide')
    }
    assert.equal(findNodes(second, 'reporting').length, 1)
    // The server holds the key of the first seal: a second one could never be opened.
    assert.deepEqual(harness.encrypted[1], harness.encrypted[0])
    assert.equal(result.schedule?.scheduleAt, SCHEDULE_AT)
})

test('group republish drops the unschedule meta and keeps the edit attribute', async () => {
    const harness = createScheduleHarness({ acks: [{ phash: '2:mismatch' }] })

    await harness.coordinator.sendMessage(SCHEDULE_GROUP, unscheduleContent(SCHEDULE_GROUP))

    assert.equal(harness.published.length, 2)
    assert.equal(findNodes(harness.published[0], 'meta').length, 1)
    assert.equal(findNodes(harness.published[1], 'meta').length, 0)
    assert.equal(harness.published[1].attrs.edit, '7')
})

test('group republish keeps a scheduled_message meta passed by the caller', async () => {
    const harness = createScheduleHarness({ acks: [{ phash: '2:mismatch' }] })

    await harness.coordinator.sendMessage(SCHEDULE_GROUP, 'now', {
        customNodes: [{ tag: 'meta', attrs: { type: 'scheduled_message' } }]
    })

    assert.equal(harness.published.length, 2)
    assert.equal(findNodes(harness.published[1], 'meta').length, 1)
})

test('status and broadcast list sends refuse the scheduling options', async () => {
    const harness = createScheduleHarness({ meLid: '999999999999999@lid' })
    const message = { extendedTextMessage: { text: 'later' } }

    await assert.rejects(
        () =>
            harness.coordinator.publishStatusMessage({
                message,
                recipients: [SCHEDULE_PEER],
                options: { scheduleAt: SCHEDULE_AT }
            }),
        /not available for this chat/
    )
    await assert.rejects(
        () =>
            harness.coordinator.publishBroadcastListMessage({
                listJid: '1800000000@broadcast',
                message,
                recipients: [SCHEDULE_PEER],
                options: { revealKeyId: 'rk' }
            }),
        /not available for this chat/
    )
    assert.equal(harness.published.length, 0)
})

test('scheduled send carries the device list metadata on the envelope only', async () => {
    const harness = createScheduleHarness()

    await harness.coordinator.sendMessage(SCHEDULE_PEER, 'later', { scheduleAt: SCHEDULE_AT })

    const [node] = harness.published
    const envelope = decodeSent(harness.encrypted[0])
    const inner = proto.Message.decode(revealSent(node, harness.encrypted[0]))
    assert.ok(envelope.messageContextInfo?.deviceListMetadata)
    assert.ok(!inner.messageContextInfo?.deviceListMetadata)
})
