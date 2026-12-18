import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inflateSync } from 'node:zlib'

import {
    chunkCoexHistory,
    collectCoexHistory,
    computeCoexHistoryWindow,
    createStoreCoexHistorySource,
    decideFullHistoryOnDemand,
    resolveCoexEntrypoint,
    sendCoexHistoryChunks,
    type WaCoexHistorySource
} from '@client/messaging/coex-history'
import {
    buildFullHistorySyncOnDemandResponse,
    buildNoHistorySyncNotification
} from '@client/messaging/companion-host'
import type { CoexProductState } from '@client/persistence/companion-host'
import { createNoopLogger } from '@infra/log/types'
import { isViewOnceMessage } from '@message/encode/content'
import { proto, type Proto } from '@proto'
import { WaMessageMemoryStore } from '@store/memory/message.store'
import { WaThreadMemoryStore } from '@store/memory/thread.store'

const DAY = 86_400_000
const CODES =
    proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult
        .FullHistorySyncOnDemandResponseCode
const PEER = '5511888888888@s.whatsapp.net'
const NOW = 1_800_000_000_000

function consent(ageMs: number, entrypoint = 1): readonly CoexProductState[] {
    return [
        {
            entrypoint,
            productId: 'default',
            onboardingTs: 1,
            chatHistorySharedTs: NOW - ageMs
        }
    ]
}

const BASE_DECISION = {
    isBusinessPrimary: true,
    hasHostedDevice: true,
    businessProduct: 'business_platform',
    products: consent(DAY),
    nowMs: NOW
}

test('resolveCoexEntrypoint maps the product names and rejects anything else', () => {
    assert.equal(resolveCoexEntrypoint('business_platform'), 1)
    assert.equal(resolveCoexEntrypoint('ai_from_meta'), 3)
    assert.equal(resolveCoexEntrypoint('automation'), 6)
    assert.equal(resolveCoexEntrypoint('authorized_agent'), 8)
    assert.equal(resolveCoexEntrypoint('bb_pro'), 9)
    assert.equal(resolveCoexEntrypoint('toString'), null)
    assert.equal(resolveCoexEntrypoint(''), null)
    assert.equal(resolveCoexEntrypoint(undefined), null)
})

test('decideFullHistoryOnDemand accepts a consented request inside the 20 day limit', () => {
    assert.deepEqual(decideFullHistoryOnDemand(BASE_DECISION), {
        code: CODES.REQUEST_SUCCESS,
        consentTs: NOW - DAY
    })
    assert.equal(
        decideFullHistoryOnDemand({ ...BASE_DECISION, products: consent(20 * DAY) }).code,
        CODES.REQUEST_SUCCESS
    )
})

test('decideFullHistoryOnDemand checks business primary, hosted device, product, consent, then age', () => {
    const nothing = { products: [], businessProduct: 'nope', hasHostedDevice: false }
    assert.equal(
        decideFullHistoryOnDemand({ ...BASE_DECISION, ...nothing, isBusinessPrimary: false }).code,
        CODES.ERROR_REQUEST_ON_NON_SMB_PRIMARY
    )
    assert.equal(
        decideFullHistoryOnDemand({ ...BASE_DECISION, ...nothing }).code,
        CODES.ERROR_HOSTED_DEVICE_NOT_CONNECTED
    )
    assert.equal(
        decideFullHistoryOnDemand({ ...BASE_DECISION, products: [], businessProduct: 'nope' }).code,
        CODES.ERROR_MULTI_PROVIDER_NOT_CONFIGURED
    )
    assert.equal(
        decideFullHistoryOnDemand({ ...BASE_DECISION, products: [] }).code,
        CODES.DECLINED_SHARING_HISTORY
    )
    assert.equal(
        decideFullHistoryOnDemand({ ...BASE_DECISION, products: consent(21 * DAY) }).code,
        CODES.REQUEST_TIME_EXPIRED
    )
})

test('decideFullHistoryOnDemand answers GENERIC_ERROR when consent is not in the past', () => {
    assert.equal(
        decideFullHistoryOnDemand({ ...BASE_DECISION, products: consent(0) }).code,
        CODES.GENERIC_ERROR
    )
    assert.equal(
        decideFullHistoryOnDemand({ ...BASE_DECISION, products: consent(-DAY) }).code,
        CODES.GENERIC_ERROR
    )
})

test('decideFullHistoryOnDemand reports an unusable consent time', () => {
    const corrupt: readonly CoexProductState[] = [
        {
            entrypoint: 1,
            productId: 'default',
            onboardingTs: 1,
            chatHistorySharedTs: Number.POSITIVE_INFINITY
        }
    ]

    assert.equal(
        decideFullHistoryOnDemand({ ...BASE_DECISION, products: corrupt }).code,
        CODES.ERROR_HOSTED_DEVICE_LOGIN_TIME_NOT_SET
    )
})

test('computeCoexHistoryWindow ends at consent and reaches back at most 180 days', () => {
    assert.deepEqual(computeCoexHistoryWindow(10 * DAY), { fromMs: -170 * DAY, toMs: 10 * DAY })
    assert.deepEqual(computeCoexHistoryWindow(200 * DAY, 30), {
        fromMs: 170 * DAY,
        toMs: 200 * DAY
    })
    assert.deepEqual(computeCoexHistoryWindow(200 * DAY, 400), {
        fromMs: 20 * DAY,
        toMs: 200 * DAY
    })
    assert.deepEqual(computeCoexHistoryWindow(200 * DAY, 0), { fromMs: 20 * DAY, toMs: 200 * DAY })
})

function historyMessage(id: string, atMs: number, message: Proto.IMessage = { conversation: id }) {
    return {
        message: {
            key: { id, remoteJid: PEER, fromMe: false },
            messageTimestamp: Math.floor(atMs / 1_000),
            message
        }
    }
}

const WINDOW = { fromMs: NOW - 10 * DAY, toMs: NOW }

test('collectCoexHistory keeps only in-window, non-ephemeral, non-view-once chat messages in 1:1 chats', async () => {
    const source: WaCoexHistorySource = () => [
        {
            id: PEER,
            messages: [
                historyMessage('B', NOW - 2 * DAY),
                historyMessage('A', NOW - 3 * DAY),
                historyMessage('EDGE-FROM', WINDOW.fromMs),
                historyMessage('EDGE-TO', WINDOW.toMs),
                historyMessage('BEFORE', WINDOW.fromMs - 1_000),
                historyMessage('AFTER', WINDOW.toMs + 1_000),
                historyMessage('EPHEMERAL-WRAPPER', NOW - DAY, {
                    ephemeralMessage: { message: { conversation: 'x' } }
                }),
                historyMessage('EPHEMERAL-TTL', NOW - DAY, {
                    extendedTextMessage: { text: 'x', contextInfo: { expiration: 604_800 } }
                }),
                historyMessage('VIEW-ONCE-WRAPPER', NOW - DAY, {
                    viewOnceMessage: { message: { imageMessage: {} } }
                }),
                historyMessage('VIEW-ONCE-FLAG', NOW - DAY, { videoMessage: { viewOnce: true } }),
                historyMessage('NESTED-VIEW-ONCE', NOW - DAY, {
                    deviceSentMessage: {
                        destinationJid: PEER,
                        message: { viewOnceMessageV2: { message: { imageMessage: {} } } }
                    }
                }),
                historyMessage('NESTED-EPHEMERAL', NOW - DAY, {
                    deviceSentMessage: {
                        destinationJid: PEER,
                        message: { ephemeralMessage: { message: { conversation: 'x' } } }
                    }
                }),
                historyMessage('NESTED-PLAIN', NOW - 4 * DAY, {
                    deviceSentMessage: {
                        destinationJid: PEER,
                        message: { imageMessage: {} }
                    }
                }),
                historyMessage('PROTOCOL', NOW - DAY, {
                    protocolMessage: {
                        type: proto.Message.ProtocolMessage.Type.EPHEMERAL_SETTING
                    }
                }),
                { message: { key: { id: 'NO-TIMESTAMP' }, message: { conversation: 'x' } } },
                { message: { key: { id: 'NO-CONTENT' }, messageTimestamp: NOW / 1_000 } }
            ]
        },
        { id: '120363000000000000@g.us', messages: [historyMessage('G', NOW - DAY)] },
        { id: 'status@broadcast', messages: [historyMessage('S', NOW - DAY)] },
        { id: '5511777777777@lid', messages: [historyMessage('L', NOW - DAY)] },
        { id: '5511666666666@s.whatsapp.net', messages: [historyMessage('OLD', NOW - 50 * DAY)] }
    ]

    const conversations = await collectCoexHistory(source, WINDOW)

    assert.deepEqual(
        conversations.map((conversation) => [
            conversation.id,
            conversation.messages?.map((entry) => entry.message?.key?.id)
        ]),
        [
            [PEER, ['EDGE-FROM', 'NESTED-PLAIN', 'A', 'B', 'EDGE-TO']],
            ['5511777777777@lid', ['L']]
        ]
    )
})

test('collectCoexHistory accepts an async source and orders chats newest first', async () => {
    const source: WaCoexHistorySource = async function* () {
        yield { id: 'old@s.whatsapp.net', messages: [historyMessage('o', NOW - 5 * DAY)] }
        yield { id: 'new@s.whatsapp.net', messages: [historyMessage('n', NOW - DAY)] }
        yield { id: 'empty@s.whatsapp.net', messages: [] }
    }

    const conversations = await collectCoexHistory(source, WINDOW)

    assert.deepEqual(
        conversations.map((conversation) => conversation.id),
        ['new@s.whatsapp.net', 'old@s.whatsapp.net']
    )
})

test('chunkCoexHistory splits at the message cap, continues a chat across chunks, never returns none', () => {
    const chat = (id: string, count: number): Proto.IConversation => ({
        id,
        messages: Array.from({ length: count }, (_, index) =>
            historyMessage(`${id}-${index}`, NOW - index * 1_000)
        )
    })

    const chunks = chunkCoexHistory([chat('a', 3), chat('b', 4), chat('c', 1)], 5)

    assert.deepEqual(
        chunks.map((chunk) =>
            chunk.map((conversation) => [conversation.id, conversation.messages?.length])
        ),
        [
            [
                ['a', 3],
                ['b', 2]
            ],
            [
                ['b', 2],
                ['c', 1]
            ]
        ]
    )
    for (const size of [0, -3, Number.NaN, 2.5, Number.POSITIVE_INFINITY]) {
        assert.throws(() => chunkCoexHistory([chat('a', 1)], size), RangeError, String(size))
    }
    assert.equal(chunkCoexHistory([], 5).length, 1)
    assert.deepEqual(chunkCoexHistory([], 5)[0], [])
    assert.equal(chunkCoexHistory([chat('x', 5)], 5).length, 1)
})

test('the default store source reads 1:1 threads, pages back to the window and decodes messages', async () => {
    const threads = new WaThreadMemoryStore()
    const messages = new WaMessageMemoryStore()
    await threads.upsert({ jid: PEER, name: 'Ana', unreadCount: 2 })
    await threads.upsert({ jid: '120363000000000000@g.us' })
    const encode = (text: string) => proto.Message.encode({ conversation: text }).finish()
    const total = 1_250
    for (let index = 0; index < total; index += 1) {
        await messages.upsert({
            id: `M${index}`,
            threadJid: PEER,
            fromMe: index % 2 === 0,
            timestampMs: WINDOW.toMs - index,
            messageBytes: encode(`m${index}`)
        })
    }
    await messages.upsert({
        id: 'OLD',
        threadJid: PEER,
        fromMe: false,
        timestampMs: WINDOW.fromMs - 1,
        messageBytes: encode('old')
    })
    await messages.upsert({ id: 'NO-BYTES', threadJid: PEER, fromMe: false, timestampMs: NOW })
    await messages.upsert({
        id: 'GROUP-MSG',
        threadJid: '120363000000000000@g.us',
        fromMe: false,
        timestampMs: NOW - 1,
        messageBytes: encode('g')
    })

    const yielded: Proto.IConversation[] = []
    for await (const conversation of createStoreCoexHistorySource({ threads, messages })(WINDOW)) {
        yielded.push(conversation)
    }

    assert.equal(yielded.length, 1)
    assert.equal(yielded[0].id, PEER)
    assert.equal(yielded[0].name, 'Ana')
    assert.equal(yielded[0].unreadCount, 2)
    const ids = new Set(yielded[0].messages?.map((entry) => entry.message?.key?.id))
    assert.equal(ids.size, total, 'every in-window message is read once')
    assert.equal(ids.has('OLD'), false)
    assert.equal(ids.has('NO-BYTES'), false)
    const first = yielded[0].messages?.find((entry) => entry.message?.key?.id === 'M0')
    assert.equal(first?.message?.key?.fromMe, true)
    assert.equal(first?.message?.key?.remoteJid, PEER)
    assert.equal(first?.message?.message?.conversation, 'm0')
})

test('the default store source reads past more equal-timestamp messages than a page holds', async () => {
    const messages = new WaMessageMemoryStore()
    const threads = new WaThreadMemoryStore()
    await threads.upsert({ jid: PEER })
    const encode = (text: string) => proto.Message.encode({ conversation: text }).finish()
    const total = 2_600
    for (let index = 0; index < total; index += 1) {
        await messages.upsert({
            id: `T${index}`,
            threadJid: PEER,
            fromMe: false,
            timestampMs: WINDOW.toMs - 5,
            messageBytes: encode(`t${index}`)
        })
    }

    const yielded: Proto.IConversation[] = []
    for await (const conversation of createStoreCoexHistorySource({ threads, messages })(WINDOW)) {
        yielded.push(conversation)
    }

    assert.equal(yielded[0]?.messages?.length, total)
})

test('the default store source keeps a message a millisecond inside a window that starts mid-second', async () => {
    const threads = new WaThreadMemoryStore()
    const messages = new WaMessageMemoryStore()
    await threads.upsert({ jid: PEER })
    const window = { fromMs: WINDOW.fromMs + 500, toMs: WINDOW.toMs + 500 }
    const encode = (text: string) => proto.Message.encode({ conversation: text }).finish()
    await messages.upsert({
        id: 'EDGE-START',
        threadJid: PEER,
        fromMe: false,
        timestampMs: window.fromMs + 1,
        messageBytes: encode('start')
    })
    await messages.upsert({
        id: 'EDGE-END',
        threadJid: PEER,
        fromMe: false,
        timestampMs: window.toMs,
        messageBytes: encode('end')
    })
    await messages.upsert({
        id: 'BEFORE',
        threadJid: PEER,
        fromMe: false,
        timestampMs: window.fromMs - 1_000,
        messageBytes: encode('before')
    })

    const conversations = await collectCoexHistory(
        createStoreCoexHistorySource({ threads, messages }),
        window
    )

    const ids = conversations[0]?.messages?.map((entry) => entry.message?.key?.id)
    assert.deepEqual([...(ids ?? [])].sort(), ['EDGE-END', 'EDGE-START'])
})

test('the default store source fails a chat it cannot read past one timestamp instead of returning part of it', async () => {
    const threads = new WaThreadMemoryStore()
    await threads.upsert({ jid: PEER })
    const encode = proto.Message.encode({ conversation: 'x' }).finish()
    const messages = {
        listByThread: async (_thread: string, limit = 1_000) =>
            Array.from({ length: limit }, (_, index) => ({
                id: `S${index}`,
                threadJid: PEER,
                fromMe: false,
                timestampMs: WINDOW.toMs - 5,
                messageBytes: encode
            }))
    } as unknown as WaMessageMemoryStore

    await assert.rejects(
        collectCoexHistory(createStoreCoexHistorySource({ threads, messages }), WINDOW),
        /more than 64000 messages at one timestamp/
    )
})

test('the default store source yields nothing for empty stores', async () => {
    const source = createStoreCoexHistorySource({
        threads: new WaThreadMemoryStore(),
        messages: new WaMessageMemoryStore()
    })

    const conversations = await collectCoexHistory(source, WINDOW)

    assert.deepEqual(conversations, [])
})

test('sendCoexHistoryChunks sends ordered FULL chunks with progress, metadata and session id', async () => {
    const published: Proto.Message.IProtocolMessage[] = []
    const conversations: Proto.IConversation[] = [
        {
            id: PEER,
            messages: Array.from({ length: 5 }, (_, index) =>
                historyMessage(`m${index}`, NOW - index * 1_000)
            )
        }
    ]

    const result = await sendCoexHistoryChunks(
        {
            logger: createNoopLogger(),
            publish: (message) => {
                published.push(message)
                return Promise.resolve()
            }
        },
        {
            conversations,
            chunkMessages: 2,
            requestMetadata: { requestId: 'REQ', businessProduct: 'bb_pro' },
            sessionId: 'SESSION'
        }
    )

    assert.deepEqual(result, { chunks: 3, messages: 5 })
    const notifications = published.map((message) => message.historySyncNotification)
    assert.deepEqual(
        notifications.map((notification) => [notification?.chunkOrder, notification?.progress]),
        [
            [0, 33],
            [1, 66],
            [2, 100]
        ]
    )
    for (const notification of notifications) {
        assert.equal(notification?.syncType, proto.Message.HistorySyncType.FULL)
        assert.equal(notification?.peerDataRequestSessionId, 'SESSION')
        assert.equal(notification?.fullHistorySyncOnDemandRequestMetadata?.requestId, 'REQ')
        assert.equal(
            notification?.fullHistorySyncOnDemandRequestMetadata?.businessProduct,
            'bb_pro'
        )
    }
    const decoded = proto.HistorySync.decode(
        inflateSync(notifications[1]?.initialHistBootstrapInlinePayload as Uint8Array)
    )
    assert.equal(decoded.chunkOrder, 1)
    assert.equal(decoded.progress, 66)
    assert.deepEqual(
        decoded.conversations[0].messages?.map((entry) => entry.message?.key?.id),
        ['m2', 'm3']
    )
})

test('sendCoexHistoryChunks fails a chunk that cannot ride inline when no upload is available', async () => {
    await assert.rejects(
        () =>
            sendCoexHistoryChunks(
                { logger: createNoopLogger(), publish: () => Promise.resolve() },
                {
                    conversations: [{ id: PEER, messages: [historyMessage('m', NOW)] }],
                    inlineMaxBytes: 1,
                    requestMetadata: { requestId: 'REQ' },
                    sessionId: 'S'
                }
            ),
        /no upload is available/
    )
})

test('NO_HISTORY and full-history response builders produce the documented shapes', () => {
    assert.deepEqual(buildNoHistorySyncNotification(), {
        type: proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION,
        historySyncNotification: { syncType: proto.Message.HistorySyncType.NO_HISTORY }
    })
    assert.deepEqual(
        buildFullHistorySyncOnDemandResponse({
            stanzaId: 'S1',
            requestId: 'R1',
            responseCode: CODES.DECLINED_SHARING_HISTORY
        }),
        {
            type: proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE,
            peerDataOperationRequestResponseMessage: {
                peerDataOperationRequestType:
                    proto.Message.PeerDataOperationRequestType.FULL_HISTORY_SYNC_ON_DEMAND,
                stanzaId: 'S1',
                peerDataOperationResult: [
                    {
                        fullHistorySyncOnDemandRequestResponse: {
                            requestMetadata: { requestId: 'R1' },
                            responseCode: CODES.DECLINED_SHARING_HISTORY
                        }
                    }
                ]
            }
        }
    )
})

test('isViewOnceMessage recognizes wrapped and flagged view-once media only', () => {
    assert.equal(isViewOnceMessage({ viewOnceMessage: { message: { imageMessage: {} } } }), true)
    assert.equal(isViewOnceMessage({ viewOnceMessageV2: { message: {} } }), true)
    assert.equal(isViewOnceMessage({ viewOnceMessageV2Extension: { message: {} } }), true)
    assert.equal(isViewOnceMessage({ audioMessage: { viewOnce: true } }), true)
    assert.equal(isViewOnceMessage({ imageMessage: { viewOnce: false } }), false)
    assert.equal(isViewOnceMessage({ conversation: 'hi' }), false)
})
