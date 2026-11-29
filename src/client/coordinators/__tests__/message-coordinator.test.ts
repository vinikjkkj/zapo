import assert from 'node:assert/strict'
import test from 'node:test'

import { WaMessageCoordinator } from '@client/coordinators/WaMessageCoordinator'
import { createNoopLogger } from '@infra/log/types'
import { encryptAddonPayload } from '@message/crypto/addon-crypto'
import { WA_USE_CASE_SECRET_MODIFICATION_TYPES } from '@message/crypto/use-case-secret'
import type { WaMediaRetryRequest, WaMediaRetryRequester } from '@message/primitives/media-retry'
import type { PeerDataOperationRequester } from '@message/primitives/peer-data-operation'
import { proto, type Proto } from '@proto'

interface RequestCall {
    readonly type: Proto.Message.PeerDataOperationRequestType
    readonly body: Proto.Message.IPeerDataOperationRequestMessage
}

function createFakePdo(): {
    readonly requester: PeerDataOperationRequester
    readonly sendCalls: RequestCall[]
    readonly requestCalls: RequestCall[]
} {
    const sendCalls: RequestCall[] = []
    const requestCalls: RequestCall[] = []
    const requester: PeerDataOperationRequester = {
        send: async (type, body) => {
            sendCalls.push({ type, body })
            return { messageId: `mid-${sendCalls.length}` }
        },
        request: async (type, body) => {
            requestCalls.push({ type, body })
            return []
        }
    }
    return { requester, sendCalls, requestCalls }
}

function createCoordinator(
    peerDataOperation: PeerDataOperationRequester,
    mediaRetry: Partial<WaMediaRetryRequester> = {}
): WaMessageCoordinator {
    return new WaMessageCoordinator({
        messageDispatch: {} as never,
        mediaTransfer: {} as never,
        mediaRetry: mediaRetry as WaMediaRetryRequester,
        mediaUploadOptions: {} as never,
        logger: createNoopLogger(),
        messageStore: {} as never,
        messageSecretStore: {} as never,
        trustedContactToken: {} as never,
        emitAddon: () => undefined,
        mexSocket: { query: async () => ({ tag: 'iq', attrs: { type: 'result' } }) },
        peerDataOperation,
        isGroupHistorySendEnabled: () => true,
        getAbPropNumber: () => 100,
        getOwnJids: () => []
    })
}

test('requestHistorySync sends HISTORY_SYNC_ON_DEMAND PDO with normalized jid and anchor fields', async () => {
    const pdo = createFakePdo()
    const coordinator = createCoordinator(pdo.requester)

    const result = await coordinator.requestHistorySync({
        chatJid: '120363@g.us',
        oldestMsgId: 'msgid-1',
        oldestMsgFromMe: true,
        oldestMsgTimestampMs: 1_700_000_000_000,
        count: 25
    })

    assert.equal(result.messageId, 'mid-1')
    assert.equal(pdo.sendCalls.length, 1)
    const sent = pdo.sendCalls[0]
    assert.equal(sent.type, proto.Message.PeerDataOperationRequestType.HISTORY_SYNC_ON_DEMAND)
    const req = sent.body.historySyncOnDemandRequest
    assert.ok(req)
    assert.equal(req.chatJid, '120363@g.us')
    assert.equal(req.oldestMsgId, 'msgid-1')
    assert.equal(req.oldestMsgFromMe, true)
    assert.equal(req.oldestMsgTimestampMs, 1_700_000_000_000)
    assert.equal(req.onDemandMsgCount, 25)
    assert.equal(req.supportInlineResponse, true)
})

test('requestHistorySync omits optional anchor fields when not provided', async () => {
    const pdo = createFakePdo()
    const coordinator = createCoordinator(pdo.requester)

    await coordinator.requestHistorySync({ chatJid: '5511999999999@s.whatsapp.net' })

    const req = pdo.sendCalls[0].body.historySyncOnDemandRequest
    assert.ok(req)
    assert.equal(req.oldestMsgId, undefined)
    assert.equal(req.oldestMsgFromMe, undefined)
    assert.equal(req.oldestMsgTimestampMs, undefined)
    assert.equal(req.onDemandMsgCount, undefined)
    assert.equal(req.supportInlineResponse, true)
})

test('requestHistorySync rejects invalid count and timestamp inputs', async () => {
    const pdo = createFakePdo()
    const coordinator = createCoordinator(pdo.requester)

    await assert.rejects(
        () => coordinator.requestHistorySync({ chatJid: 'a@g.us', count: 0 }),
        /count must be a positive safe integer/
    )
    await assert.rejects(
        () => coordinator.requestHistorySync({ chatJid: 'a@g.us', count: 1.5 }),
        /count must be a positive safe integer/
    )
    await assert.rejects(
        () =>
            coordinator.requestHistorySync({
                chatJid: 'a@g.us',
                oldestMsgTimestampMs: -1
            }),
        /invalid oldestMsgTimestampMs/
    )
    assert.equal(pdo.sendCalls.length, 0)
})

test('requestMediaReupload derives the request from an incoming message event', async () => {
    const calls: WaMediaRetryRequest[] = []
    const coordinator = createCoordinator(createFakePdo().requester, {
        request: async (input) => {
            calls.push(input)
            return {
                messageId: input.messageId,
                result: 'success',
                resultCode: 1,
                directPath: '/v/x'
            }
        }
    })
    const mediaKey = new Uint8Array(32).fill(3)

    const result = await coordinator.requestMediaReupload({
        rawNode: { tag: 'message', attrs: {} },
        key: {
            remoteJid: '120363@g.us',
            id: 'MSG1',
            fromMe: false,
            isGroup: true,
            isBroadcast: false,
            isNewsletter: false,
            senderDevice: 0,
            participant: '5511@s.whatsapp.net'
        },
        offline: false,
        message: { imageMessage: { directPath: '/v/old', mediaKey } }
    } as never)

    assert.equal(result.directPath, '/v/x')
    assert.equal(calls.length, 1)
    assert.deepEqual(
        { ...calls[0], mediaKey: undefined },
        {
            messageId: 'MSG1',
            chatJid: '120363@g.us',
            fromMe: false,
            participant: '5511@s.whatsapp.net',
            mediaKey: undefined,
            timeoutMs: undefined
        }
    )
    assert.deepEqual(calls[0].mediaKey, mediaKey)
})

test('requestMediaReupload rejects newsletters and messages without media', () => {
    const coordinator = createCoordinator(createFakePdo().requester)
    const base = {
        rawNode: { tag: 'message', attrs: {} },
        offline: false,
        message: { imageMessage: { directPath: '/v/x', mediaKey: new Uint8Array(32) } }
    }
    const key = {
        remoteJid: '123@newsletter',
        id: 'MSG1',
        fromMe: false,
        isGroup: false,
        isBroadcast: false,
        isNewsletter: true,
        senderDevice: 0
    }

    assert.throws(() => coordinator.requestMediaReupload({ ...base, key } as never), /newsletter/)
    assert.throws(
        () =>
            coordinator.requestMediaReupload({
                ...base,
                key: { ...key, isNewsletter: false },
                message: { conversation: 'hi' }
            } as never),
        /no downloadable media/
    )
})

function createSyncSessionCoordinator(options: { readonly reissueFails?: boolean } = {}) {
    const dispatched: { readonly jid: string; readonly options: unknown }[] = []
    const reissued: string[] = []
    const coordinator = new WaMessageCoordinator({
        messageDispatch: {
            syncSignalSession: async (jid: string, syncOptions?: unknown) => {
                dispatched.push({ jid, options: syncOptions })
            }
        } as never,
        mediaTransfer: {} as never,
        mediaRetry: {} as never,
        mediaUploadOptions: {} as never,
        logger: createNoopLogger(),
        messageStore: {} as never,
        messageSecretStore: {} as never,
        trustedContactToken: {
            reissueOnIdentityChange: async (jid: string) => {
                reissued.push(jid)
                if (options.reissueFails) throw new Error('reissue failed')
            }
        } as never,
        emitAddon: () => undefined,
        mexSocket: { query: async () => ({ tag: 'iq', attrs: { type: 'result' } }) },
        peerDataOperation: createFakePdo().requester,
        isGroupHistorySendEnabled: () => true,
        getAbPropNumber: () => 100,
        getOwnJids: () => []
    })
    return { coordinator, dispatched, reissued }
}

const SYNC_JID = '5511999999999@s.whatsapp.net'

test('syncSignalSession without options ensures only and does not reissue the tc token', async () => {
    const { coordinator, dispatched, reissued } = createSyncSessionCoordinator()

    await coordinator.syncSignalSession(SYNC_JID)

    assert.deepEqual(dispatched, [{ jid: SYNC_JID, options: {} }])
    assert.deepEqual(reissued, [])
})

test('syncSignalSession force does not reissue the tc token', async () => {
    const { coordinator, dispatched, reissued } = createSyncSessionCoordinator()

    await coordinator.syncSignalSession(SYNC_JID, { force: true })

    assert.deepEqual(dispatched, [{ jid: SYNC_JID, options: { force: true } }])
    assert.deepEqual(reissued, [])
})

test('syncSignalSession reasonIdentity reissues the tc token', async () => {
    const { coordinator, dispatched, reissued } = createSyncSessionCoordinator()

    await coordinator.syncSignalSession(SYNC_JID, { reasonIdentity: true })

    assert.deepEqual(dispatched, [{ jid: SYNC_JID, options: { reasonIdentity: true } }])
    assert.deepEqual(reissued, [SYNC_JID])
})

test('syncSignalSession(jid, true) behaves like reasonIdentity', async () => {
    const { coordinator, dispatched, reissued } = createSyncSessionCoordinator()

    await coordinator.syncSignalSession(SYNC_JID, true)

    assert.deepEqual(dispatched, [{ jid: SYNC_JID, options: { reasonIdentity: true } }])
    assert.deepEqual(reissued, [SYNC_JID])
})

test('syncSignalSession(jid, false) behaves like no options', async () => {
    const { coordinator, dispatched, reissued } = createSyncSessionCoordinator()

    await coordinator.syncSignalSession(SYNC_JID, false)

    assert.deepEqual(dispatched, [{ jid: SYNC_JID, options: { reasonIdentity: false } }])
    assert.deepEqual(reissued, [])
})

test('syncSignalSession with force and reasonIdentity takes the identity path', async () => {
    const { coordinator, dispatched, reissued } = createSyncSessionCoordinator()

    await coordinator.syncSignalSession(SYNC_JID, { force: true, reasonIdentity: true })

    assert.deepEqual(dispatched, [
        { jid: SYNC_JID, options: { force: true, reasonIdentity: true } }
    ])
    assert.deepEqual(reissued, [SYNC_JID])
})

test('syncSignalSession does not fail when the tc token reissue fails', async () => {
    const { coordinator } = createSyncSessionCoordinator({ reissueFails: true })

    await coordinator.syncSignalSession(SYNC_JID, { reasonIdentity: true })
})

const OWN_LID = '111111111111111@lid'
const PEER_LID = '222222222222222@lid'
const PEER_PN = '5511888888888@s.whatsapp.net'
const OWN_PN = '5511999999999@s.whatsapp.net'

test('tryDecryptAddon decrypts an edit of our own 1:1 message even when the parent was stored with the peer as author', async () => {
    const messageSecret = new Uint8Array(32).fill(5)
    const iv = new Uint8Array(12).fill(9)
    const encPayload = await encryptAddonPayload({
        messageSecret,
        stanzaId: 'parent-1',
        parentMsgOriginalSender: OWN_LID,
        modificationSender: OWN_LID,
        modificationType: WA_USE_CASE_SECRET_MODIFICATION_TYPES.MESSAGE_EDIT,
        payload: proto.Message.encode({ conversation: 'edited' }).finish(),
        iv
    })

    const emitted: { readonly kind: string; readonly targetMessageId: string }[] = []
    const coordinator = new WaMessageCoordinator({
        messageDispatch: {} as never,
        mediaTransfer: {} as never,
        mediaRetry: {} as never,
        mediaUploadOptions: {} as never,
        logger: createNoopLogger(),
        messageStore: {} as never,
        // Stored the way older versions persisted it: the chat peer as author
        messageSecretStore: {
            get: async () => ({ secret: messageSecret, senderJid: PEER_LID })
        } as never,
        trustedContactToken: {} as never,
        emitAddon: (event) => {
            emitted.push({ kind: event.kind, targetMessageId: event.targetMessageId })
        },
        mexSocket: { query: async () => ({ tag: 'iq', attrs: { type: 'result' } }) },
        peerDataOperation: createFakePdo().requester,
        isGroupHistorySendEnabled: () => true,
        getAbPropNumber: () => 100,
        getOwnJids: () => [OWN_LID, undefined]
    })

    await coordinator.tryDecryptAddon({
        key: {
            remoteJid: PEER_LID,
            id: 'edit-1',
            fromMe: true,
            isGroup: false,
            isBroadcast: false,
            isNewsletter: false,
            senderDevice: 0
        },
        rawNode: { tag: 'message', attrs: { from: OWN_LID, recipient: PEER_LID } },
        message: {
            secretEncryptedMessage: {
                targetMessageKey: { remoteJid: PEER_LID, fromMe: true, id: 'parent-1' },
                encPayload,
                encIv: iv,
                secretEncType: proto.Message.SecretEncryptedMessage.SecretEncType.MESSAGE_EDIT
            }
        }
    })

    assert.deepEqual(emitted, [{ kind: 'message_edit', targetMessageId: 'parent-1' }])
})

test('tryDecryptAddon keeps the stored parent author pair when own jids are added', async () => {
    const messageSecret = new Uint8Array(32).fill(6)
    const iv = new Uint8Array(12).fill(4)
    const encPayload = await encryptAddonPayload({
        messageSecret,
        stanzaId: 'parent-2',
        parentMsgOriginalSender: OWN_PN,
        modificationSender: PEER_LID,
        modificationType: WA_USE_CASE_SECRET_MODIFICATION_TYPES.MESSAGE_EDIT,
        payload: proto.Message.encode({ conversation: 'edited' }).finish(),
        iv
    })

    const emitted: string[] = []
    const coordinator = new WaMessageCoordinator({
        messageDispatch: {} as never,
        mediaTransfer: {} as never,
        mediaRetry: {} as never,
        mediaUploadOptions: {} as never,
        logger: createNoopLogger(),
        messageStore: {} as never,
        messageSecretStore: {
            get: async () => ({ secret: messageSecret, senderJid: OWN_PN })
        } as never,
        trustedContactToken: {} as never,
        emitAddon: (event) => {
            emitted.push(event.targetMessageId)
        },
        mexSocket: { query: async () => ({ tag: 'iq', attrs: { type: 'result' } }) },
        peerDataOperation: createFakePdo().requester,
        isGroupHistorySendEnabled: () => true,
        getAbPropNumber: () => 100,
        getOwnJids: () => [OWN_LID, OWN_PN]
    })

    await coordinator.tryDecryptAddon({
        key: {
            remoteJid: PEER_LID,
            id: 'edit-2',
            fromMe: false,
            isGroup: false,
            isBroadcast: false,
            isNewsletter: false,
            senderDevice: 0
        },
        rawNode: { tag: 'message', attrs: { from: PEER_LID } },
        message: {
            secretEncryptedMessage: {
                targetMessageKey: { remoteJid: PEER_LID, fromMe: true, id: 'parent-2' },
                encPayload,
                encIv: iv,
                secretEncType: proto.Message.SecretEncryptedMessage.SecretEncType.MESSAGE_EDIT
            }
        }
    })

    assert.deepEqual(emitted, ['parent-2'])
})

test('tryDecryptAddon resolves a PN-addressed edit of our own message through our own jids when the stored author is wrong', async () => {
    const messageSecret = new Uint8Array(32).fill(8)
    const iv = new Uint8Array(12).fill(2)
    const encPayload = await encryptAddonPayload({
        messageSecret,
        stanzaId: 'parent-3',
        parentMsgOriginalSender: OWN_PN,
        modificationSender: OWN_PN,
        modificationType: WA_USE_CASE_SECRET_MODIFICATION_TYPES.MESSAGE_EDIT,
        payload: proto.Message.encode({ conversation: 'edited' }).finish(),
        iv
    })

    const emitted: string[] = []
    const coordinator = new WaMessageCoordinator({
        messageDispatch: {} as never,
        mediaTransfer: {} as never,
        mediaRetry: {} as never,
        mediaUploadOptions: {} as never,
        logger: createNoopLogger(),
        messageStore: {} as never,
        // Stored with the peer as author, so only a pair built from our own
        // jids can authenticate
        messageSecretStore: {
            get: async () => ({ secret: messageSecret, senderJid: PEER_PN })
        } as never,
        trustedContactToken: {} as never,
        emitAddon: (event) => {
            emitted.push(event.targetMessageId)
        },
        mexSocket: { query: async () => ({ tag: 'iq', attrs: { type: 'result' } }) },
        peerDataOperation: createFakePdo().requester,
        isGroupHistorySendEnabled: () => true,
        getAbPropNumber: () => 100,
        getOwnJids: () => [OWN_LID, OWN_PN]
    })

    await coordinator.tryDecryptAddon({
        key: {
            remoteJid: PEER_PN,
            id: 'edit-3',
            fromMe: true,
            isGroup: false,
            isBroadcast: false,
            isNewsletter: false,
            senderDevice: 0
        },
        rawNode: { tag: 'message', attrs: { from: OWN_PN, recipient: PEER_PN } },
        message: {
            secretEncryptedMessage: {
                targetMessageKey: { remoteJid: PEER_PN, fromMe: true, id: 'parent-3' },
                encPayload,
                encIv: iv,
                secretEncType: proto.Message.SecretEncryptedMessage.SecretEncType.MESSAGE_EDIT
            }
        }
    })

    assert.deepEqual(emitted, ['parent-3'])
})
