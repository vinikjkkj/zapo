import assert from 'node:assert/strict'
import test from 'node:test'

import {
    WaMessageCoordinator,
    type WaMessageCoordinatorDeps
} from '@client/coordinators/WaMessageCoordinator'
import type { WaIncomingMessageEvent } from '@client/types'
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
    mediaRetry: Partial<WaMediaRetryRequester> = {},
    overrides: Partial<WaMessageCoordinatorDeps> = {}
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
        getOwnJids: () => [],
        sendNewsletterMessage: async () => {
            throw new Error('sendNewsletterMessage not stubbed')
        },
        uploadNewsletterMedia: async () => {
            throw new Error('uploadNewsletterMedia not stubbed')
        },
        ...overrides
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
        getOwnJids: () => [],
        sendNewsletterMessage: async () => {
            throw new Error('sendNewsletterMessage not stubbed')
        },
        uploadNewsletterMedia: async () => {
            throw new Error('uploadNewsletterMedia not stubbed')
        }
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
const OWN_PN = '5511999999999@s.whatsapp.net'
const PEER_LID = '222222222222222@lid'
const PEER_PN = '5511888888888@s.whatsapp.net'
const GROUP_JID = '120363000000000000@g.us'

function createAddonCoordinator(options: {
    readonly messageSecret: Uint8Array
    readonly storedAuthor: string
    readonly ownJids: readonly (string | undefined)[]
}): {
    readonly coordinator: WaMessageCoordinator
    readonly emitted: { readonly kind: string; readonly targetMessageId: string }[]
} {
    const emitted: { readonly kind: string; readonly targetMessageId: string }[] = []
    const coordinator = createCoordinator(
        createFakePdo().requester,
        {},
        {
            messageStore: { getById: async () => null } as never,
            messageSecretStore: {
                get: async () => ({
                    secret: options.messageSecret,
                    senderJid: options.storedAuthor
                })
            } as never,
            emitAddon: (event) => {
                emitted.push({ kind: event.kind, targetMessageId: event.targetMessageId })
            },
            getOwnJids: () => options.ownJids
        }
    )
    return { coordinator, emitted }
}

function addonEvent(
    key: Partial<WaIncomingMessageEvent['key']> &
        Pick<WaIncomingMessageEvent['key'], 'remoteJid' | 'fromMe'>,
    attrs: Record<string, string>,
    message: Proto.IMessage
): WaIncomingMessageEvent {
    return {
        key: {
            id: 'addon-1',
            isGroup: false,
            isBroadcast: false,
            isNewsletter: false,
            senderDevice: 0,
            ...key
        },
        rawNode: { tag: 'message', attrs },
        message
    }
}

function editAddon(
    targetMessageKey: Proto.IMessageKey,
    encPayload: Uint8Array,
    encIv: Uint8Array
): Proto.IMessage {
    return {
        secretEncryptedMessage: {
            targetMessageKey,
            encPayload,
            encIv,
            secretEncType: proto.Message.SecretEncryptedMessage.SecretEncType.MESSAGE_EDIT
        }
    }
}

function encryptEdit(input: {
    readonly messageSecret: Uint8Array
    readonly stanzaId: string
    readonly parent: string
    readonly modifier: string
    readonly iv: Uint8Array
}): Promise<Uint8Array> {
    return encryptAddonPayload({
        messageSecret: input.messageSecret,
        stanzaId: input.stanzaId,
        parentMsgOriginalSender: input.parent,
        modificationSender: input.modifier,
        modificationType: WA_USE_CASE_SECRET_MODIFICATION_TYPES.MESSAGE_EDIT,
        payload: proto.Message.encode({ conversation: 'edited' }).finish(),
        iv: input.iv
    })
}

function encryptVote(input: {
    readonly messageSecret: Uint8Array
    readonly stanzaId: string
    readonly parent: string
    readonly modifier: string
    readonly iv: Uint8Array
}): Promise<Uint8Array> {
    return encryptAddonPayload({
        messageSecret: input.messageSecret,
        stanzaId: input.stanzaId,
        parentMsgOriginalSender: input.parent,
        modificationSender: input.modifier,
        modificationType: WA_USE_CASE_SECRET_MODIFICATION_TYPES.POLL_VOTE,
        payload: proto.Message.PollVoteMessage.encode({
            selectedOptions: [new Uint8Array(32).fill(1)]
        }).finish(),
        iv: input.iv
    })
}

test('tryDecryptAddon decrypts an edit of our own 1:1 message even when the parent was stored with the peer as author', async () => {
    const messageSecret = new Uint8Array(32).fill(5)
    const iv = new Uint8Array(12).fill(9)
    const encPayload = await encryptEdit({
        messageSecret,
        stanzaId: 'parent-1',
        parent: OWN_LID,
        modifier: OWN_LID,
        iv
    })
    const { coordinator, emitted } = createAddonCoordinator({
        messageSecret,
        storedAuthor: PEER_LID,
        ownJids: [OWN_LID, undefined]
    })

    await coordinator.tryDecryptAddon(
        addonEvent(
            { remoteJid: PEER_LID, fromMe: true },
            { from: OWN_LID, recipient: PEER_LID },
            editAddon({ remoteJid: PEER_LID, fromMe: true, id: 'parent-1' }, encPayload, iv)
        )
    )

    assert.deepEqual(emitted, [{ kind: 'message_edit', targetMessageId: 'parent-1' }])
})

test('tryDecryptAddon decrypts a peer vote on our poll through our own jids when the parent was stored with the peer as author', async () => {
    const messageSecret = new Uint8Array(32).fill(6)
    const iv = new Uint8Array(12).fill(4)
    const encPayload = await encryptVote({
        messageSecret,
        stanzaId: 'poll-1',
        parent: OWN_LID,
        modifier: PEER_LID,
        iv
    })
    const { coordinator, emitted } = createAddonCoordinator({
        messageSecret,
        storedAuthor: PEER_LID,
        ownJids: [OWN_LID, OWN_PN]
    })

    await coordinator.tryDecryptAddon(
        addonEvent(
            { remoteJid: PEER_LID, fromMe: false },
            { from: PEER_LID },
            {
                pollUpdateMessage: {
                    pollCreationMessageKey: { remoteJid: OWN_PN, fromMe: false, id: 'poll-1' },
                    vote: { encPayload, encIv: iv }
                }
            }
        )
    )

    assert.deepEqual(emitted, [{ kind: 'poll_vote', targetMessageId: 'poll-1' }])
})

test('tryDecryptAddon resolves a PN-addressed edit of our own message through our own jids when the stored author is wrong', async () => {
    const messageSecret = new Uint8Array(32).fill(8)
    const iv = new Uint8Array(12).fill(2)
    const encPayload = await encryptEdit({
        messageSecret,
        stanzaId: 'parent-3',
        parent: OWN_PN,
        modifier: OWN_PN,
        iv
    })
    const { coordinator, emitted } = createAddonCoordinator({
        messageSecret,
        storedAuthor: PEER_PN,
        ownJids: [OWN_LID, OWN_PN]
    })

    await coordinator.tryDecryptAddon(
        addonEvent(
            { remoteJid: PEER_PN, fromMe: true },
            { from: OWN_PN, recipient: PEER_PN },
            editAddon({ remoteJid: PEER_PN, fromMe: true, id: 'parent-3' }, encPayload, iv)
        )
    )

    assert.deepEqual(emitted, [{ kind: 'message_edit', targetMessageId: 'parent-3' }])
})

test('tryDecryptAddon does not try our own jids as the parent author for a peer edit of the peer message', async () => {
    const messageSecret = new Uint8Array(32).fill(7)
    const iv = new Uint8Array(12).fill(3)
    // Only a parent pair led by our own jid authenticates this payload
    const encPayload = await encryptEdit({
        messageSecret,
        stanzaId: 'peer-parent',
        parent: OWN_LID,
        modifier: PEER_LID,
        iv
    })
    const { coordinator, emitted } = createAddonCoordinator({
        messageSecret,
        storedAuthor: PEER_LID,
        ownJids: [OWN_LID, OWN_PN]
    })

    await assert.rejects(
        coordinator.tryDecryptAddon(
            addonEvent(
                { remoteJid: PEER_LID, fromMe: false },
                { from: PEER_LID },
                editAddon({ remoteJid: OWN_LID, fromMe: true, id: 'peer-parent' }, encPayload, iv)
            )
        ),
        /unable to authenticate data/
    )

    assert.deepEqual(emitted, [])
})

test('tryDecryptAddon tries our own jids as the parent author when the target participant of a group addon is us', async () => {
    const messageSecret = new Uint8Array(32).fill(10)
    const iv = new Uint8Array(12).fill(6)
    const encPayload = await encryptVote({
        messageSecret,
        stanzaId: 'group-poll',
        parent: OWN_PN,
        modifier: PEER_PN,
        iv
    })
    const { coordinator, emitted } = createAddonCoordinator({
        messageSecret,
        storedAuthor: PEER_LID,
        ownJids: [OWN_LID, OWN_PN]
    })

    await coordinator.tryDecryptAddon(
        addonEvent(
            {
                remoteJid: GROUP_JID,
                fromMe: false,
                isGroup: true,
                participant: PEER_LID,
                participantAlt: PEER_PN
            },
            { from: GROUP_JID, participant: PEER_LID },
            {
                pollUpdateMessage: {
                    pollCreationMessageKey: {
                        remoteJid: GROUP_JID,
                        fromMe: false,
                        id: 'group-poll',
                        participant: OWN_LID
                    },
                    vote: { encPayload, encIv: iv }
                }
            }
        )
    )

    assert.deepEqual(emitted, [{ kind: 'poll_vote', targetMessageId: 'group-poll' }])
})
