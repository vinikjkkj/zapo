import assert from 'node:assert/strict'
import { Agent as HttpsAgent } from 'node:https'
import test, { type TestContext } from 'node:test'
import { gzipSync } from 'node:zlib'

import type { WaAbPropName } from '@abprops-spec'
import type { WaAuthCredentials } from '@auth/types'
import { parseDirtyBits } from '@client/events/dirty'
import { processHistorySyncNotification } from '@client/persistence/history-sync'
import type { WaClientOptions, WaLogoutStoreClearOptions } from '@client/types'
import { WaClient } from '@client/WaClient'
import { buildWaClientDependencies, resolveWaClientBase } from '@client/WaClientFactory'
import { createNoopLogger } from '@infra/log/types'
import { proto } from '@proto'
import { createStore } from '@store/createStore'
import { WaAuthMemoryStore } from '@store/memory/auth.store'
import { WaPreKeyMemoryStore } from '@store/memory/pre-key.store'
import { WaPrivacyTokenMemoryStore } from '@store/memory/privacy-token.store'
import { WaSignalMemoryStore } from '@store/memory/signal.store'
import type { WaStoreSession } from '@store/types'
import { buildRegistrationPayload } from '@transport/noise/WaClientPayload'
import type { BinaryNode } from '@transport/types'

test('parseDirtyBits filters invalid entries and preserves protocols', () => {
    const parsed = parseDirtyBits(
        [
            {
                tag: 'dirty',
                attrs: { type: 'account_sync', timestamp: '10' },
                content: [
                    { tag: 'devices', attrs: {} },
                    { tag: 'privacy', attrs: {} }
                ]
            },
            {
                tag: 'dirty',
                attrs: { type: '', timestamp: 'x' }
            }
        ],
        createNoopLogger()
    )

    assert.equal(parsed.length, 1)
    assert.equal(parsed[0].type, 'account_sync')
    assert.deepEqual(parsed[0].protocols, ['devices', 'privacy'])
})

test('history sync processor persists conversations and emits chunk event', async () => {
    const historySyncBytes = proto.HistorySync.encode({
        chunkOrder: 1,
        progress: 50,
        conversations: [
            {
                id: 'thread@s.whatsapp.net',
                name: 'Thread',
                messages: [
                    {
                        message: {
                            key: {
                                id: 'm1',
                                fromMe: false,
                                participant: 'sender@s.whatsapp.net'
                            },
                            messageTimestamp: 100,
                            message: {
                                conversation: 'hello'
                            }
                        }
                    }
                ]
            }
        ],
        pushnames: [{ id: 'sender@s.whatsapp.net', pushname: 'Sender' }]
    }).finish()

    const zipped = gzipSync(historySyncBytes)

    const messages: unknown[] = []
    const threads: unknown[] = []
    const contacts: unknown[] = []
    const emitted: unknown[] = []
    let messageCalls = 0
    let threadCalls = 0
    let contactCalls = 0

    await processHistorySyncNotification(
        {
            logger: createNoopLogger(),
            mediaTransfer: {
                downloadAndDecryptStream: async () => {
                    throw new Error('should not be called for inline payload')
                }
            } as never,
            writeBehind: {
                persistMessageAsync: async (record: unknown) => {
                    messageCalls += 1
                    messages.push(record)
                },
                persistThreadAsync: async (record: unknown) => {
                    threadCalls += 1
                    threads.push(record)
                },
                persistContactAsync: async (record: unknown) => {
                    contactCalls += 1
                    contacts.push(record)
                }
            } as never,
            emitEvent: (_event, payload) => {
                emitted.push(payload)
            }
        },
        {
            syncType: proto.Message.HistorySyncType.RECENT,
            initialHistBootstrapInlinePayload: zipped
        }
    )

    assert.equal(messages.length, 1)
    assert.equal(threads.length, 1)
    assert.equal(contacts.length, 1)
    assert.equal(messageCalls, 1)
    assert.equal(threadCalls, 1)
    assert.equal(contactCalls, 1)
    assert.equal(emitted.length, 1)
    assert.equal((emitted[0] as { messagesCount: number }).messagesCount, 1)
})

test('history sync processor handles ON_DEMAND chunks (peer-data-operation response)', async () => {
    const historySyncBytes = proto.HistorySync.encode({
        chunkOrder: 0,
        progress: 100,
        conversations: [
            {
                id: 'thread@s.whatsapp.net',
                messages: [
                    {
                        message: {
                            key: { id: 'on-demand-msg', fromMe: false },
                            messageTimestamp: 200,
                            message: { conversation: 'older message' }
                        }
                    }
                ]
            }
        ]
    }).finish()
    const zipped = gzipSync(historySyncBytes)

    const emitted: { type: string; payload: unknown }[] = []
    await processHistorySyncNotification(
        {
            logger: createNoopLogger(),
            mediaTransfer: {
                downloadAndDecryptStream: async () => {
                    throw new Error('should not be called for inline payload')
                }
            } as never,
            writeBehind: {
                persistMessageAsync: async () => undefined,
                persistThreadAsync: async () => undefined,
                persistContactAsync: async () => undefined
            } as never,
            emitEvent: (type, payload) => {
                emitted.push({ type, payload })
            }
        },
        {
            syncType: proto.Message.HistorySyncType.ON_DEMAND,
            initialHistBootstrapInlinePayload: zipped
        }
    )

    assert.equal(emitted.length, 1)
    assert.equal(emitted[0].type, 'history_sync_chunk')
    const event = emitted[0].payload as {
        syncType: number
        messagesCount: number
        progress: number
    }
    assert.equal(event.syncType, proto.Message.HistorySyncType.ON_DEMAND)
    assert.equal(event.messagesCount, 1)
    assert.equal(event.progress, 100)
})

test('history sync processor does not emit chunk event when chunk persistence fails', async () => {
    const historySyncBytes = proto.HistorySync.encode({
        chunkOrder: 2,
        progress: 10,
        conversations: [
            {
                id: 'thread@s.whatsapp.net',
                messages: [
                    {
                        message: {
                            key: {
                                id: 'm-error',
                                fromMe: false
                            },
                            message: {
                                conversation: 'hello'
                            }
                        }
                    }
                ]
            }
        ]
    }).finish()
    const zipped = gzipSync(historySyncBytes)
    const emitted: unknown[] = []

    await assert.rejects(
        () =>
            processHistorySyncNotification(
                {
                    logger: createNoopLogger(),
                    mediaTransfer: {
                        downloadAndDecryptStream: async () => {
                            throw new Error('should not be called for inline payload')
                        }
                    } as never,
                    writeBehind: {
                        persistMessageAsync: async () => {
                            throw new Error('persist failed')
                        },
                        persistThreadAsync: async () => undefined,
                        persistContactAsync: async () => undefined
                    } as never,
                    emitEvent: (_event, payload) => {
                        emitted.push(payload)
                    }
                },
                {
                    syncType: proto.Message.HistorySyncType.RECENT,
                    initialHistBootstrapInlinePayload: zipped
                }
            ),
        /persist failed/
    )

    assert.equal(emitted.length, 0)
})

test('history sync processor forwards privacy token payloads and nct salt hooks', async () => {
    const historySyncBytes = proto.HistorySync.encode({
        chunkOrder: 3,
        progress: 20,
        conversations: [
            {
                id: '551100000000@s.whatsapp.net',
                tcToken: new Uint8Array([7, 8]),
                tcTokenTimestamp: 123,
                tcTokenSenderTimestamp: 456
            },
            {
                id: 'ignored@s.whatsapp.net'
            }
        ],
        nctSalt: new Uint8Array([9, 9, 9])
    }).finish()
    const zipped = gzipSync(historySyncBytes)

    const privacyTokenPayloads: unknown[] = []
    const nctSalts: Uint8Array[] = []

    await processHistorySyncNotification(
        {
            logger: createNoopLogger(),
            mediaTransfer: {
                downloadAndDecryptStream: async () => {
                    throw new Error('should not be called for inline payload')
                }
            } as never,
            writeBehind: {
                persistMessageAsync: async () => undefined,
                persistThreadAsync: async () => undefined,
                persistContactAsync: async () => undefined
            } as never,
            emitEvent: () => undefined,
            onPrivacyTokens: async (conversations) => {
                privacyTokenPayloads.push(conversations)
            },
            onNctSalt: async (salt) => {
                nctSalts.push(salt)
            }
        },
        {
            syncType: proto.Message.HistorySyncType.RECENT,
            initialHistBootstrapInlinePayload: zipped
        }
    )

    assert.equal(privacyTokenPayloads.length, 1)
    assert.deepEqual(privacyTokenPayloads[0], [
        {
            jid: '551100000000@s.whatsapp.net',
            tcToken: new Uint8Array([7, 8]),
            tcTokenTimestamp: 123,
            tcTokenSenderTimestamp: 456
        }
    ])
    assert.deepEqual(nctSalts, [new Uint8Array([9, 9, 9])])
})

test('history sync processor skips stub messages (system events)', async () => {
    const historySyncBytes = proto.HistorySync.encode({
        conversations: [
            {
                id: '120363000000000000@g.us',
                messages: [
                    {
                        message: {
                            key: { id: 'real-msg', fromMe: false },
                            messageTimestamp: 100,
                            message: { conversation: 'hello' }
                        }
                    },
                    {
                        message: {
                            key: { id: '3672884721', fromMe: true },
                            messageTimestamp: 101,
                            messageStubType: proto.WebMessageInfo.StubType.GROUP_PARTICIPANT_LEAVE,
                            messageStubParameters: ['someone@lid']
                        }
                    },
                    {
                        message: {
                            key: { id: 'real-msg-2', fromMe: false },
                            messageTimestamp: 102,
                            message: { conversation: 'world' }
                        }
                    }
                ]
            }
        ]
    }).finish()
    const zipped = gzipSync(historySyncBytes)

    const persistedIds: string[] = []
    const emitted: { type: string; payload: unknown }[] = []
    await processHistorySyncNotification(
        {
            logger: createNoopLogger(),
            mediaTransfer: {
                downloadAndDecryptStream: async () => {
                    throw new Error('should not be called for inline payload')
                }
            } as never,
            writeBehind: {
                persistMessageAsync: async (record: { id: string }) => {
                    persistedIds.push(record.id)
                },
                persistThreadAsync: async () => undefined,
                persistContactAsync: async () => undefined
            } as never,
            emitEvent: (type, payload) => {
                emitted.push({ type, payload })
            }
        },
        {
            syncType: proto.Message.HistorySyncType.RECENT,
            initialHistBootstrapInlinePayload: zipped
        }
    )

    assert.deepEqual(persistedIds, ['real-msg', 'real-msg-2'])
    assert.equal(emitted.length, 1)
    assert.equal((emitted[0].payload as { messagesCount: number }).messagesCount, 2)
})

test('history sync processor persists phoneNumberToLidMappings as a single LID-canonical row per pair', async () => {
    const historySyncBytes = proto.HistorySync.encode({
        phoneNumberToLidMappings: [
            { pnJid: '5511999999999@s.whatsapp.net', lidJid: '111111111111111@lid' },
            { pnJid: '5511888888888@s.whatsapp.net', lidJid: '222222222222222@lid' },
            // invalid entries should be skipped
            { pnJid: '', lidJid: '333333333333333@lid' },
            { pnJid: '5511777777777@s.whatsapp.net', lidJid: '' }
        ]
    }).finish()
    const zipped = gzipSync(historySyncBytes)

    const contactWrites: Array<{ jid: string; lid?: string; phoneNumber?: string }> = []
    await processHistorySyncNotification(
        {
            logger: createNoopLogger(),
            mediaTransfer: {
                downloadAndDecryptStream: async () => {
                    throw new Error('should not be called for inline payload')
                }
            } as never,
            writeBehind: {
                persistMessageAsync: async () => undefined,
                persistThreadAsync: async () => undefined,
                persistContactAsync: async (record: {
                    jid: string
                    lid?: string
                    phoneNumber?: string
                }) => {
                    contactWrites.push(record)
                }
            } as never,
            emitEvent: () => undefined
        },
        {
            syncType: proto.Message.HistorySyncType.NON_BLOCKING_DATA,
            initialHistBootstrapInlinePayload: zipped
        }
    )

    const mapped = contactWrites.map((w) => ({
        jid: w.jid,
        lid: w.lid,
        phoneNumber: w.phoneNumber
    }))
    assert.deepEqual(mapped, [
        { jid: '111111111111111@lid', lid: undefined, phoneNumber: '5511999999999@s.whatsapp.net' },
        { jid: '222222222222222@lid', lid: undefined, phoneNumber: '5511888888888@s.whatsapp.net' }
    ])
})

test('history sync processor coalesces pushname onto the LID-canonical row when a mapping is in the same chunk', async () => {
    const historySyncBytes = proto.HistorySync.encode({
        phoneNumberToLidMappings: [
            { pnJid: '5511999999999@s.whatsapp.net', lidJid: '111111111111111@lid' }
        ],
        pushnames: [
            { id: '5511999999999@s.whatsapp.net', pushname: 'Vinicius' },
            // pushname without matching mapping: keeps PN-form jid
            { id: '5511888888888@s.whatsapp.net', pushname: 'Other' }
        ]
    }).finish()
    const zipped = gzipSync(historySyncBytes)

    const contactWrites: Array<{
        jid: string
        pushName?: string
        phoneNumber?: string
        lid?: string
    }> = []
    await processHistorySyncNotification(
        {
            logger: createNoopLogger(),
            mediaTransfer: {
                downloadAndDecryptStream: async () => {
                    throw new Error('should not be called for inline payload')
                }
            } as never,
            writeBehind: {
                persistMessageAsync: async () => undefined,
                persistThreadAsync: async () => undefined,
                persistContactAsync: async (record: {
                    jid: string
                    pushName?: string
                    phoneNumber?: string
                    lid?: string
                }) => {
                    contactWrites.push(record)
                }
            } as never,
            emitEvent: () => undefined
        },
        {
            syncType: proto.Message.HistorySyncType.PUSH_NAME,
            initialHistBootstrapInlinePayload: zipped
        }
    )

    const mappedPushname = contactWrites.find(
        (w) => w.jid === '111111111111111@lid' && w.pushName === 'Vinicius'
    )
    assert.ok(mappedPushname, 'pushname for the mapped PN should land on the LID-canonical row')
    assert.equal(mappedPushname.phoneNumber, '5511999999999@s.whatsapp.net')

    const unmappedPushname = contactWrites.find(
        (w) => w.jid === '5511888888888@s.whatsapp.net' && w.pushName === 'Other'
    )
    assert.ok(unmappedPushname, 'pushname without a mapping should fall back to the PN-form jid')
    assert.equal(unmappedPushname.phoneNumber, undefined)

    // No PN-form row is written for the mapped pair (would create the duplicate we are fixing).
    const pnFormDuplicate = contactWrites.find((w) => w.jid === '5511999999999@s.whatsapp.net')
    assert.equal(pnFormDuplicate, undefined)
})

test('history sync processor invokes onProcessed after handled chunk (for hist_sync receipt)', async () => {
    const historySyncBytes = proto.HistorySync.encode({
        conversations: [{ id: 'thread@s.whatsapp.net' }]
    }).finish()
    const zipped = gzipSync(historySyncBytes)

    const ackedSyncTypes: number[] = []
    await processHistorySyncNotification(
        {
            logger: createNoopLogger(),
            mediaTransfer: {
                downloadAndDecryptStream: async () => {
                    throw new Error('should not be called for inline payload')
                }
            } as never,
            writeBehind: {
                persistMessageAsync: async () => undefined,
                persistThreadAsync: async () => undefined,
                persistContactAsync: async () => undefined
            } as never,
            emitEvent: () => undefined,
            onProcessed: async (syncType) => {
                ackedSyncTypes.push(syncType)
            }
        },
        {
            syncType: proto.Message.HistorySyncType.RECENT,
            initialHistBootstrapInlinePayload: zipped
        }
    )

    assert.deepEqual(ackedSyncTypes, [proto.Message.HistorySyncType.RECENT])
})

test('history sync processor invokes onProcessed for INITIAL_STATUS_V3 (recognized but unhandled)', async () => {
    const ackedSyncTypes: number[] = []
    await processHistorySyncNotification(
        {
            logger: createNoopLogger(),
            mediaTransfer: {
                downloadAndDecryptStream: async () => {
                    throw new Error('should not be called - status_v3 is skipped before download')
                }
            } as never,
            writeBehind: {
                persistMessageAsync: async () => undefined,
                persistThreadAsync: async () => undefined,
                persistContactAsync: async () => undefined
            } as never,
            emitEvent: () => undefined,
            onProcessed: async (syncType) => {
                ackedSyncTypes.push(syncType)
            }
        },
        {
            syncType: proto.Message.HistorySyncType.INITIAL_STATUS_V3
        }
    )

    assert.deepEqual(ackedSyncTypes, [proto.Message.HistorySyncType.INITIAL_STATUS_V3])
})

test('history sync processor does NOT invoke onProcessed when syncType is null', async () => {
    const ackedSyncTypes: number[] = []
    await processHistorySyncNotification(
        {
            logger: createNoopLogger(),
            mediaTransfer: { downloadAndDecryptStream: async () => new Uint8Array() } as never,
            writeBehind: {
                persistMessageAsync: async () => undefined,
                persistThreadAsync: async () => undefined,
                persistContactAsync: async () => undefined
            } as never,
            emitEvent: () => undefined,
            onProcessed: async (syncType) => {
                ackedSyncTypes.push(syncType)
            }
        },
        {}
    )
    assert.deepEqual(ackedSyncTypes, [])
})

test('history sync processor handles NON_BLOCKING_DATA syncType (previously skipped)', async () => {
    const historySyncBytes = proto.HistorySync.encode({
        conversations: [
            {
                id: '120363000000000000@g.us',
                name: 'Past Group'
            }
        ],
        phoneNumberToLidMappings: [
            { pnJid: '5511999999999@s.whatsapp.net', lidJid: '111111111111111@lid' }
        ]
    }).finish()
    const zipped = gzipSync(historySyncBytes)

    const threadWrites: Array<{ jid: string }> = []
    const contactWrites: Array<{ jid: string }> = []
    const emitted: { type: string; payload: unknown }[] = []
    await processHistorySyncNotification(
        {
            logger: createNoopLogger(),
            mediaTransfer: {
                downloadAndDecryptStream: async () => {
                    throw new Error('should not be called for inline payload')
                }
            } as never,
            writeBehind: {
                persistMessageAsync: async () => undefined,
                persistThreadAsync: async (record: { jid: string }) => {
                    threadWrites.push(record)
                },
                persistContactAsync: async (record: { jid: string }) => {
                    contactWrites.push(record)
                }
            } as never,
            emitEvent: (type, payload) => {
                emitted.push({ type, payload })
            }
        },
        {
            syncType: proto.Message.HistorySyncType.NON_BLOCKING_DATA,
            initialHistBootstrapInlinePayload: zipped
        }
    )

    assert.equal(threadWrites.length, 1)
    assert.equal(threadWrites[0].jid, '120363000000000000@g.us')
    // One canonical (LID-form) contact row per mapping, not the legacy pair of mirror rows.
    assert.equal(contactWrites.length, 1)
    assert.equal(contactWrites[0].jid, '111111111111111@lid')
    assert.equal(emitted.length, 1)
    assert.equal(emitted[0].type, 'history_sync_chunk')
    assert.equal(
        (emitted[0].payload as { syncType: number }).syncType,
        proto.Message.HistorySyncType.NON_BLOCKING_DATA
    )
})

test('resolveWaClientBase rejects invalid proxy transport shapes', () => {
    const minimalStore = {
        session: () => ({})
    }
    const invalidWs = {
        store: minimalStore,
        sessionId: 'session',
        proxy: {
            ws: {} as never
        }
    } as unknown as WaClientOptions
    const invalidMediaUpload = {
        store: minimalStore,
        sessionId: 'session',
        proxy: {
            mediaUpload: {} as never
        }
    } as unknown as WaClientOptions

    assert.throws(() => resolveWaClientBase(invalidWs, createNoopLogger()), /proxy\.ws/)
    assert.throws(
        () => resolveWaClientBase(invalidMediaUpload, createNoopLogger()),
        /proxy\.mediaUpload/
    )
})

test('resolveWaClientBase rejects invalid proxy root shapes', () => {
    const minimalStore = {
        session: () => ({})
    }
    const invalidProxyPrimitive = {
        store: minimalStore,
        sessionId: 'session',
        proxy: true as never
    } as unknown as WaClientOptions
    const invalidProxyArray = {
        store: minimalStore,
        sessionId: 'session',
        proxy: ['http://proxy'] as never
    } as unknown as WaClientOptions

    assert.throws(
        () => resolveWaClientBase(invalidProxyPrimitive, createNoopLogger()),
        /proxy must be an object/
    )
    assert.throws(
        () => resolveWaClientBase(invalidProxyArray, createNoopLogger()),
        /proxy must be an object/
    )
})

test('resolveWaClientBase accepts proxy agent shapes', () => {
    const minimalStore = {
        session: () => ({})
    }
    const options = {
        store: minimalStore,
        sessionId: 'session',
        proxy: {
            ws: {
                addRequest: () => undefined
            },
            mediaUpload: {
                addRequest: () => undefined
            },
            mediaDownload: {
                addRequest: () => undefined
            }
        }
    } as unknown as WaClientOptions

    assert.doesNotThrow(() => resolveWaClientBase(options, createNoopLogger()))
})

test('buildWaClientDependencies wires privacy coordinator', () => {
    const sessionStore = {
        auth: {} as never,
        signal: {} as never,
        senderKey: {} as never,
        appState: {} as never,
        messages: {} as never,
        threads: {} as never,
        contacts: {} as never,
        retry: {} as never,
        groupMetadata: {} as never,
        deviceList: {} as never,
        privacyToken: {} as never
    }
    const options = {
        store: {
            session: () => sessionStore
        },
        sessionId: 'session'
    } as unknown as WaClientOptions

    const base = resolveWaClientBase(options, createNoopLogger())
    const runtime = {
        sendNode: async (_node: BinaryNode) => undefined,
        query: async (_node: BinaryNode) =>
            ({ tag: 'iq', attrs: { type: 'result' } }) as BinaryNode,
        queryWithContext: async (_context: string, _node: BinaryNode) =>
            ({ tag: 'iq', attrs: { type: 'result' } }) as BinaryNode,
        syncAppState: async () => undefined,
        syncAppStateWithOptions: async () => ({ collections: [] }) as never,
        emitEvent: (() => undefined) as never,
        handleIncomingMessageEvent: async () => undefined,
        handleError: (_error: Error) => undefined,
        handleIncomingFrame: async (_frame: Uint8Array) => undefined,
        clearStoredState: async () => undefined,
        resumeIncomingEvents: () => undefined,
        subscribeProtocolMessage: () => () => undefined,
        hasEventListener: () => false,
        persistContact: () => undefined
    }

    const dependencies = buildWaClientDependencies({ base, runtime })
    assert.equal(typeof dependencies.privacyCoordinator.getPrivacySettings, 'function')
})

test('proxy.graph carries the catalog and the coexistence requests, with the other proxies as fallback', async () => {
    const recorder = (name: string, seen: string[]) =>
        Object.assign(new HttpsAgent(), {
            addRequest: (
                request: { emit: (event: 'error', error: Error) => boolean },
                { host }: { readonly host?: string }
            ) => {
                seen.push(`${name} ${host}`)
                process.nextTick(() => request.emit('error', new Error('proxy reached')))
            }
        })
    for (const [names, expected] of [
        [['ws', 'graph'], 'graph'],
        [['mediaUpload', 'ws'], 'ws'],
        [['mediaDownload'], 'mediaDownload']
    ] as const) {
        const seen: string[] = []
        const proxy = Object.fromEntries(names.map((name) => [name, recorder(name, seen)]))

        const sessionStore = {
            auth: {} as never,
            signal: {} as never,
            senderKey: {} as never,
            appState: {} as never,
            messages: {} as never,
            threads: {} as never,
            contacts: {} as never,
            retry: {} as never,
            groupMetadata: {} as never,
            deviceList: {} as never,
            privacyToken: {} as never
        }
        const options = {
            store: {
                session: () => sessionStore
            },
            sessionId: 'session',
            proxy
        } as unknown as WaClientOptions

        const base = resolveWaClientBase(options, createNoopLogger())
        const runtime = {
            sendNode: async (_node: BinaryNode) => undefined,
            query: async (_node: BinaryNode) =>
                ({ tag: 'iq', attrs: { type: 'result' } }) as BinaryNode,
            queryWithContext: async (_context: string, _node: BinaryNode) =>
                ({ tag: 'iq', attrs: { type: 'result' } }) as BinaryNode,
            syncAppState: async () => undefined,
            syncAppStateWithOptions: async () => ({ collections: [] }) as never,
            emitEvent: (() => undefined) as never,
            handleIncomingMessageEvent: async () => undefined,
            handleError: (_error: Error) => undefined,
            handleIncomingFrame: async (_frame: Uint8Array) => undefined,
            clearStoredState: async () => undefined,
            resumeIncomingEvents: () => undefined,
            subscribeProtocolMessage: () => () => undefined,
            hasEventListener: () => false,
            persistContact: () => undefined
        }

        const dependencies = buildWaClientDependencies({ base, runtime })
        dependencies.connectionManager.isConnected = () => true
        dependencies.smbSessionCoordinator.getSession = async () => ({
            businessPersonId: '1',
            accessToken: 'test-token'
        })
        dependencies.authClient.getCurrentCredentials = () =>
            ({ meJid: '5511999999999@s.whatsapp.net' }) as WaAuthCredentials
        await assert.rejects(
            dependencies.businessCoordinator.getCatalog('5511888888888@s.whatsapp.net')
        )
        await assert.rejects(dependencies.coexGraphCoordinator.callGraph('1', {}))
        assert.deepEqual(seen, [`${expected} graph.whatsapp.com`, `${expected} graph.facebook.com`])
    }
})

test('buildWaClientDependencies wires trusted contact token AB prop overrides', () => {
    const sessionStore = {
        auth: {} as never,
        signal: {} as never,
        senderKey: {} as never,
        appState: {} as never,
        messages: {} as never,
        threads: {} as never,
        contacts: {} as never,
        retry: {} as never,
        groupMetadata: {} as never,
        deviceList: {} as never,
        privacyToken: new WaPrivacyTokenMemoryStore()
    }
    const options = {
        store: {
            session: () => sessionStore
        },
        sessionId: 'session'
    } as unknown as WaClientOptions

    const base = resolveWaClientBase(options, createNoopLogger())
    const runtime = {
        sendNode: async (_node: BinaryNode) => undefined,
        query: async (_node: BinaryNode) =>
            ({ tag: 'iq', attrs: { type: 'result' } }) as BinaryNode,
        queryWithContext: async (_context: string, _node: BinaryNode) =>
            ({ tag: 'iq', attrs: { type: 'result' } }) as BinaryNode,
        syncAppState: async () => undefined,
        syncAppStateWithOptions: async () => ({ collections: [] }) as never,
        emitEvent: (() => undefined) as never,
        handleIncomingMessageEvent: async () => undefined,
        handleError: (_error: Error) => undefined,
        handleIncomingFrame: async (_frame: Uint8Array) => undefined,
        clearStoredState: async () => undefined,
        resumeIncomingEvents: () => undefined,
        subscribeProtocolMessage: () => () => undefined,
        hasEventListener: () => false,
        persistContact: () => undefined
    }

    const dependencies = buildWaClientDependencies({ base, runtime })
    const originalGetConfigValue = dependencies.abPropsCoordinator.getConfigValue.bind(
        dependencies.abPropsCoordinator
    )
    dependencies.abPropsCoordinator.getConfigValue = ((name: WaAbPropName) => {
        switch (name) {
            case 'tctoken_duration':
                return 60 as never
            case 'tctoken_num_buckets':
                return 2 as never
            case 'tctoken_duration_sender':
                return 120 as never
            case 'tctoken_num_buckets_sender':
                return 4 as never
            default:
                return originalGetConfigValue(name as never)
        }
    }) as never

    const config = (
        dependencies.trustedContactToken as unknown as {
            resolveConfig(): {
                readonly durationS: number
                readonly numBuckets: number
                readonly senderDurationS: number
                readonly senderNumBuckets: number
            }
        }
    ).resolveConfig()

    assert.equal(config.durationS, 60)
    assert.equal(config.numBuckets, 2)
    assert.equal(config.senderDurationS, 120)
    assert.equal(config.senderNumBuckets, 4)
})

async function loadTestAuthClient(
    options: Pick<WaClientOptions, 'requireFullSync' | 'history' | 'noisePq'>,
    credentials?: WaAuthCredentials
) {
    const authStore = new WaAuthMemoryStore()
    if (credentials) {
        await authStore.save(credentials)
    }
    const sessionStore = {
        auth: authStore,
        signal: new WaSignalMemoryStore(),
        preKey: new WaPreKeyMemoryStore(),
        senderKey: {} as never,
        appState: {} as never,
        messages: {} as never,
        threads: {} as never,
        contacts: {} as never,
        retry: {} as never,
        groupMetadata: {} as never,
        deviceList: {} as never,
        privacyToken: {} as never
    }
    const base = resolveWaClientBase(
        {
            ...options,
            store: { session: () => sessionStore },
            sessionId: 'session'
        } as unknown as WaClientOptions,
        createNoopLogger()
    )
    const runtime = {
        sendNode: async (_node: BinaryNode) => undefined,
        query: async (_node: BinaryNode) =>
            ({ tag: 'iq', attrs: { type: 'result' } }) as BinaryNode,
        queryWithContext: async (_context: string, _node: BinaryNode) =>
            ({ tag: 'iq', attrs: { type: 'result' } }) as BinaryNode,
        syncAppState: async () => undefined,
        syncAppStateWithOptions: async () => ({ collections: [] }) as never,
        emitEvent: (() => undefined) as never,
        handleIncomingMessageEvent: async () => undefined,
        handleError: (_error: Error) => undefined,
        handleIncomingFrame: async (_frame: Uint8Array) => undefined,
        clearStoredState: async () => undefined,
        resumeIncomingEvents: () => undefined,
        subscribeProtocolMessage: () => () => undefined,
        hasEventListener: () => false,
        persistContact: () => undefined
    }
    const { authClient } = buildWaClientDependencies({ base, runtime })
    await authClient.loadOrCreateCredentials()
    return authClient
}

async function pairingDeviceProps(
    options: Pick<WaClientOptions, 'requireFullSync' | 'history'>
): Promise<proto.IDeviceProps> {
    const authClient = await loadTestAuthClient(options)
    const config = await authClient.buildCommsConfig({ url: 'wss://web.whatsapp.com/ws/chat' })
    const registration = config.noise.registrationPayloadConfig
    assert.ok(registration)
    const payload = proto.ClientPayload.decode(buildRegistrationPayload(registration))
    return proto.DeviceProps.decode(payload.devicePairingData!.deviceProps!)
}

test('pairing requests a full history sync when history.requireFullSync is set', async () => {
    const deviceProps = await pairingDeviceProps({ history: { requireFullSync: true } })
    assert.equal(deviceProps.requireFullSync, true)
})

test('history.requireFullSync overrides the top-level requireFullSync in both directions', async () => {
    const optedOut = await pairingDeviceProps({
        requireFullSync: true,
        history: { requireFullSync: false }
    })
    assert.equal(optedOut.requireFullSync, false)

    const optedIn = await pairingDeviceProps({
        requireFullSync: false,
        history: { requireFullSync: true }
    })
    assert.equal(optedIn.requireFullSync, true)
})

test('pairing falls back to the top-level requireFullSync when history sets none', async () => {
    const deviceProps = await pairingDeviceProps({ requireFullSync: true, history: {} })
    assert.equal(deviceProps.requireFullSync, true)
})

function registeredCredentials(mobile: boolean): WaAuthCredentials {
    return {
        noiseKeyPair: {
            pubKey: new Uint8Array(32).fill(1),
            privKey: new Uint8Array(32).fill(2)
        },
        registrationInfo: {
            registrationId: 10,
            identityKeyPair: {
                pubKey: new Uint8Array(33).fill(3),
                privKey: new Uint8Array(32).fill(4)
            }
        },
        signedPreKey: {
            keyId: 5,
            keyPair: {
                pubKey: new Uint8Array(33).fill(6),
                privKey: new Uint8Array(32).fill(7)
            },
            signature: new Uint8Array(64).fill(8),
            uploaded: false
        },
        advSecretKey: new Uint8Array(32).fill(9),
        meJid: '5511999999999:2@s.whatsapp.net',
        serverHasPreKeys: false,
        serverStaticKey: new Uint8Array(32).fill(10),
        serverStaticPqKey: new Uint8Array(800).fill(11),
        ...(mobile
            ? {
                  deviceInfo: {
                      manufacturer: 'Google',
                      device: 'panther',
                      osVersion: '14',
                      osBuildNumber: 'AP3A',
                      appVersion: '2.26.15.11'
                  }
              }
            : {})
    }
}

test('noisePq reaches the noise config of a mobile primary and of a companion', async () => {
    const socket = { url: 'wss://web.whatsapp.com/ws/chat' }

    const mobile = await loadTestAuthClient({ noisePq: 'enforce' }, registeredCredentials(true))
    const mobileNoise = (await mobile.buildCommsConfig(socket)).noise
    assert.equal(mobileNoise.pqMode, 'enforce')
    assert.deepEqual(mobileNoise.serverStaticPqKey, new Uint8Array(800).fill(11))

    const mobileOff = await loadTestAuthClient({}, registeredCredentials(true))
    assert.equal((await mobileOff.buildCommsConfig(socket)).noise.pqMode, undefined)

    const companion = await loadTestAuthClient({ noisePq: 'enable' }, registeredCredentials(false))
    const companionNoise = (await companion.buildCommsConfig(socket)).noise
    assert.equal(companionNoise.pqMode, 'enable')
    assert.deepEqual(companionNoise.serverStaticPqKey, new Uint8Array(800).fill(11))

    const companionOff = await loadTestAuthClient({}, registeredCredentials(false))
    assert.equal((await companionOff.buildCommsConfig(socket)).noise.pqMode, undefined)
})

test('default option resolution: autoDecrypt on, history on, markOnlineOnConnect off', () => {
    const opts: WaClientOptions = { store: {} as never, sessionId: 's' }

    assert.equal(opts.addons?.autoDecrypt !== false, true)
    assert.equal(opts.history?.enabled !== false, true)
    assert.equal(opts.markOnlineOnConnect ?? false, false)

    const optedOut: WaClientOptions = {
        store: {} as never,
        sessionId: 's',
        addons: { autoDecrypt: false },
        history: { enabled: false },
        markOnlineOnConnect: true
    }
    assert.equal(optedOut.addons?.autoDecrypt !== false, false)
    assert.equal(optedOut.history?.enabled !== false, false)
    assert.equal(optedOut.markOnlineOnConnect ?? false, true)
})

function getClearStoredStateMethod() {
    return (
        WaClient.prototype as unknown as {
            readonly clearStoredState: (this: unknown) => Promise<void>
        }
    ).clearStoredState
}

function getCoordinatorGetterMethod(name: 'chat' | 'group' | 'privacy') {
    const descriptor = Object.getOwnPropertyDescriptor(WaClient.prototype, name)
    if (!descriptor?.get) {
        throw new Error(`expected WaClient.${name} getter`)
    }
    return descriptor.get as (this: unknown) => unknown
}

// Every member of the session bundle that exposes `clear()`; a new domain shows up here by itself.
type StoreDomain = {
    [K in keyof WaStoreSession]: WaStoreSession[K] extends { clear(): Promise<void> } ? K : never
}[keyof WaStoreSession]

// A new domain without an entry here fails to compile. `mailbox` domains are kept on logout unless
// their `logoutStoreClear` toggle is on; every other domain must be wiped.
const CLEAR_DECISIONS: Record<StoreDomain, 'cleared' | 'mailbox'> = {
    auth: 'cleared',
    signal: 'cleared',
    preKey: 'cleared',
    session: 'cleared',
    identity: 'cleared',
    senderKey: 'cleared',
    appState: 'cleared',
    retry: 'cleared',
    groupMetadata: 'cleared',
    chatMetadata: 'cleared',
    deviceList: 'cleared',
    messageSecret: 'cleared',
    privacyToken: 'cleared',
    messages: 'mailbox',
    threads: 'mailbox',
    contacts: 'mailbox'
}

// A domain without a `logoutStoreClear` toggle fails to compile here.
const toToggle = (domain: StoreDomain): keyof WaLogoutStoreClearOptions => domain

function mailboxToggles(): WaLogoutStoreClearOptions {
    const toggles: Record<string, boolean> = {}
    for (const [domain, decision] of Object.entries(CLEAR_DECISIONS)) {
        if (decision === 'mailbox') toggles[toToggle(domain as StoreDomain)] = true
    }
    return toggles
}

function listStoreDomains(session: WaStoreSession): StoreDomain[] {
    const members = session as unknown as Record<string, { clear?: unknown } | undefined>
    return Object.keys(members).filter(
        (key) => typeof members[key]?.clear === 'function'
    ) as StoreDomain[]
}

function assertEveryDomainHasADecision(domains: readonly StoreDomain[]): void {
    const decided = Object.keys(CLEAR_DECISIONS)
    const undecided = domains.filter((domain) => !decided.includes(domain))
    assert.deepEqual(
        undecided,
        [],
        `store domains with no entry in CLEAR_DECISIONS: ${undecided.join(', ')}`
    )
    const gone = decided.filter((domain) => !domains.includes(domain as StoreDomain))
    assert.deepEqual(gone, [], `CLEAR_DECISIONS lists domains the store lacks: ${gone.join(', ')}`)
}

/** Runs the real `clearStoredState` against a real memory session and reports what it cleared. */
async function runClearStoredState(
    t: TestContext,
    logoutStoreClear?: WaLogoutStoreClearOptions
): Promise<{
    readonly domains: StoreDomain[]
    readonly cleared: Set<string>
    /** Calls to the auth client's `clearStoredCredentials`, the way credentials must be wiped. */
    readonly credentialsClears: number
    /** Calls to the auth store's own `clear()`, whoever made them. */
    readonly authStoreClears: number
}> {
    const store = createStore({})
    t.after(() => store.destroy())
    const session = store.session('clear-stored-state')
    const domains = listStoreDomains(session)
    const cleared = new Set<string>()
    let authStoreClears = 0
    let credentialsClears = 0
    for (const domain of domains) {
        t.mock.method(session[domain] as { clear(): Promise<void> }, 'clear', async () => {
            cleared.add(domain)
            if (domain === 'auth') authStoreClears += 1
        })
    }
    const fakeClient = {
        options: { logoutStoreClear },
        pauseIncomingEventsAndWaitDrain: async () => undefined,
        writeBehind: { destroy: async () => ({ remaining: 0 }) },
        logger: createNoopLogger(),
        deps: {
            receiptQueue: { take: () => [] },
            chatCoordinator: { resetAssignments: () => undefined },
            // the real client also drops the credentials it holds in memory, then clears the store
            authClient: {
                clearStoredCredentials: async () => {
                    credentialsClears += 1
                    await session.auth.clear()
                }
            }
        },
        stores: session
    }
    await getClearStoredStateMethod().call(fakeClient)
    return { domains, cleared, credentialsClears, authStoreClears }
}

/** A direct `stores.auth.clear()` would leave the credentials and auth state in memory. */
function assertCredentialsWipedThroughTheAuthClient(
    run: { readonly credentialsClears: number; readonly authStoreClears: number },
    expectedCalls: 0 | 1
): void {
    assert.equal(run.credentialsClears, expectedCalls, 'calls to clearStoredCredentials')
    assert.equal(
        run.authStoreClears,
        run.credentialsClears,
        'stores.auth.clear() ran outside AuthClient.clearStoredCredentials'
    )
}

test('clearStoredState clears every store domain except the mailbox archive by default', async (t) => {
    const run = await runClearStoredState(t)
    const { domains, cleared } = run

    assertEveryDomainHasADecision(domains)
    assertCredentialsWipedThroughTheAuthClient(run, 1)
    for (const domain of domains) {
        const expected = CLEAR_DECISIONS[domain] === 'cleared'
        assert.equal(
            cleared.has(domain),
            expected,
            expected
                ? `${domain} was not cleared by clearStoredState`
                : `${domain} is mailbox and must be preserved by default`
        )
    }
})

test('clearStoredState clears every store domain once the mailbox toggles are on', async (t) => {
    const run = await runClearStoredState(t, mailboxToggles())
    const { domains, cleared } = run

    assertEveryDomainHasADecision(domains)
    assertCredentialsWipedThroughTheAuthClient(run, 1)
    const missed = domains.filter((domain) => !cleared.has(domain))
    assert.deepEqual(missed, [], `clearStoredState did not clear: ${missed.join(', ')}`)
})

test('clearStoredState skips exactly the domain whose logoutStoreClear toggle is false', async (t) => {
    for (const skipped of Object.keys(CLEAR_DECISIONS) as StoreDomain[]) {
        const run = await runClearStoredState(t, {
            ...mailboxToggles(),
            [toToggle(skipped)]: false
        })
        const { domains, cleared } = run

        assertEveryDomainHasADecision(domains)
        assertCredentialsWipedThroughTheAuthClient(run, skipped === 'auth' ? 0 : 1)
        assert.equal(
            cleared.has(skipped),
            false,
            `${skipped} was cleared although logoutStoreClear.${skipped} is false`
        )
        const missed = domains.filter((domain) => domain !== skipped && !cleared.has(domain))
        assert.deepEqual(missed, [], `opting out of ${skipped} also skipped: ${missed.join(', ')}`)
    }
})

test('WaClient exposes chat/group/privacy coordinator getters', () => {
    const chatCoordinator = { flushMutations: async () => undefined }
    const groupCoordinator = { queryGroupMetadata: async () => ({}) }
    const privacyCoordinator = { getPrivacySettings: async () => ({}) }
    const fakeClient = {
        deps: {
            chatCoordinator,
            groupCoordinator,
            privacyCoordinator
        }
    }

    assert.equal(getCoordinatorGetterMethod('chat').call(fakeClient), chatCoordinator)
    assert.equal(getCoordinatorGetterMethod('group').call(fakeClient), groupCoordinator)
    assert.equal(getCoordinatorGetterMethod('privacy').call(fakeClient), privacyCoordinator)
})

test('uploadNewsletterMedia builds plaintext URL and parses response', async () => {
    const { uploadNewsletterMedia } = await import('@client/newsletter/content')
    const captured: { url?: string; method?: string; body?: Uint8Array } = {}
    const responseBody = new TextEncoder().encode(
        JSON.stringify({
            url: 'https://media.example/blob',
            direct_path: '/v/abc/def',
            handle: 'HANDLE-1',
            metadata_url: 'https://meta.example/m'
        })
    )
    const mediaTransfer = {
        uploadStream: async (request: { url: string; method?: string; body: Uint8Array }) => {
            captured.url = request.url
            captured.method = request.method
            captured.body = request.body
            return {
                url: request.url,
                status: 200,
                ok: true,
                headers: {},
                body: null
            }
        },
        readResponseBytes: async () => responseBody
    } as unknown as Parameters<typeof uploadNewsletterMedia>[0]['mediaTransfer']

    const result = await uploadNewsletterMedia(
        { mediaTransfer, logger: createNoopLogger() },
        {
            mediaKind: 'image',
            media: new Uint8Array([1, 2, 3, 4]),
            mimetype: 'image/jpeg',
            mediaConn: {
                auth: 'AUTH-TOKEN',
                expiresAtMs: Date.now() + 60_000,
                hosts: [{ hostname: 'mmg.whatsapp.net', isFallback: false }]
            }
        }
    )

    assert.ok(captured.url)
    assert.match(
        captured.url ?? '',
        /^https:\/\/mmg\.whatsapp\.net\/newsletter\/newsletter-image\//
    )
    assert.match(captured.url ?? '', /\?auth=AUTH-TOKEN&token=/)
    assert.equal(captured.method, 'POST')
    assert.deepEqual(captured.body, new Uint8Array([1, 2, 3, 4]))
    assert.equal(result.url, 'https://media.example/blob')
    assert.equal(result.directPath, '/v/abc/def')
    assert.equal(result.handle, 'HANDLE-1')
    assert.equal(result.metadataUrl, 'https://meta.example/m')
    assert.equal(result.fileLength, 4)
    assert.equal(result.fileSha256.byteLength, 32)
})

test('buildNewsletterMessageContent resolves the plaintext mediatype for raw payloads', async () => {
    const { buildNewsletterMessageContent } = await import('@client/newsletter/content')
    const options = { logger: createNoopLogger() }

    const linkPreview = await buildNewsletterMessageContent(options, {
        extendedTextMessage: {
            text: 'look at https://example.com',
            matchedText: 'https://example.com',
            title: 'Example',
            previewType: proto.Message.ExtendedTextMessage.PreviewType.NONE
        }
    })
    assert.equal(linkPreview.kind, 'media')
    assert.equal(linkPreview.mediaType, 'url')

    const vcard = await buildNewsletterMessageContent(options, {
        contactMessage: { displayName: 'Ada', vcard: 'BEGIN:VCARD\nEND:VCARD' }
    })
    assert.equal(vcard.kind, 'media')
    assert.equal(vcard.mediaType, 'vcard')

    const plain = await buildNewsletterMessageContent(options, {
        extendedTextMessage: { text: 'no link here' }
    })
    assert.equal(plain.kind, 'text')
    assert.equal(plain.mediaType, null)

    const location = await buildNewsletterMessageContent(options, {
        locationMessage: { degreesLatitude: 1, degreesLongitude: 2 }
    })
    assert.equal(location.kind, 'text')
    assert.equal(location.mediaType, null)
})

test('buildNewsletterMessageContent applies the resolved link preview to a text send', async () => {
    const { buildNewsletterMessageContent } = await import('@client/newsletter/content')
    const built = await buildNewsletterMessageContent(
        {
            logger: createNoopLogger(),
            linkPreviewResolver: async () => ({
                resolved: {
                    matchedText: 'https://example.com',
                    previewType: proto.Message.ExtendedTextMessage.PreviewType.NONE,
                    title: 'Example'
                },
                thumbnailFields: {
                    thumbnailDirectPath: '/v/newsletter/thumb',
                    thumbnailSha256: new Uint8Array(32).fill(7)
                }
            })
        },
        { type: 'text', text: 'see https://example.com', linkPreview: true }
    )

    assert.equal(built.kind, 'media')
    assert.equal(built.mediaType, 'url')
    const decoded = proto.Message.decode(built.plaintext)
    assert.equal(decoded.extendedTextMessage?.matchedText, 'https://example.com')
    assert.equal(decoded.extendedTextMessage?.title, 'Example')
    assert.equal(decoded.extendedTextMessage?.thumbnailDirectPath, '/v/newsletter/thumb')
    assert.deepEqual(
        Uint8Array.from(decoded.extendedTextMessage?.thumbnailSha256 ?? []),
        new Uint8Array(32).fill(7)
    )
    assert.equal(decoded.extendedTextMessage?.mediaKey?.length ?? 0, 0)
    assert.equal(decoded.extendedTextMessage?.thumbnailEncSha256?.length ?? 0, 0)
})

test('buildNewsletterMessageContent falls back to plain text when the resolver throws', async () => {
    const { buildNewsletterMessageContent } = await import('@client/newsletter/content')
    const built = await buildNewsletterMessageContent(
        {
            logger: createNoopLogger(),
            linkPreviewResolver: async () => {
                throw new Error('fetch exploded')
            }
        },
        { type: 'text', text: 'see https://example.com' }
    )

    assert.equal(built.kind, 'text')
    assert.equal(built.mediaType, null)
    const decoded = proto.Message.decode(built.plaintext)
    assert.equal(decoded.extendedTextMessage?.text, 'see https://example.com')
    assert.equal(decoded.extendedTextMessage?.matchedText ?? '', '')
})

test('newsletter send publishes a link preview as type=media with mediatype=url', async () => {
    const { createMessagingOps } = await import('@client/newsletter/messaging')
    const published: BinaryNode[] = []
    const ops = createMessagingOps({
        logger: createNoopLogger(),
        mexSocket: { query: async () => ({ tag: 'iq', attrs: {} }) },
        sendNode: async () => undefined,
        publishMessageNode: async (node: BinaryNode) => {
            published.push(node)
            return { id: node.attrs.id ?? '', ack: 0 }
        },
        generateStanzaId: async () => 'STANZA-1'
    } as unknown as Parameters<typeof createMessagingOps>[0])

    await ops.send('123@newsletter', {
        extendedTextMessage: {
            text: 'look at https://example.com',
            matchedText: 'https://example.com'
        }
    })

    const node = published[0]
    assert.equal(node.tag, 'message')
    assert.equal(node.attrs.to, '123@newsletter')
    assert.equal(node.attrs.id, 'STANZA-1')
    assert.equal(node.attrs.type, 'media')
    assert.equal(node.attrs.media_id, undefined)
    const plaintext = (node.content as BinaryNode[])[0]
    assert.equal(plaintext.tag, 'plaintext')
    assert.equal(plaintext.attrs.mediatype, 'url')
    assert.ok(plaintext.content instanceof Uint8Array)
})

async function deliverHistoryNotification(options: WaClientOptions['history']) {
    const timeline: string[] = []
    const emitted: { readonly name: string; readonly payload: unknown }[] = []
    const receipts: { readonly to: string; readonly id: string }[] = []
    const noop = async () => undefined
    const fakeClient = {
        options: { addons: { autoDecrypt: false }, history: options },
        logger: createNoopLogger(),
        stores: { messageSecret: {} },
        writeBehind: {
            persistMessage: () => undefined,
            persistContact: () => undefined,
            persistMessageAsync: noop,
            persistThreadAsync: noop,
            persistContactAsync: noop
        },
        mediaTransfer: {},
        message: {
            sendReceipt: async (to: string, id: string) => {
                timeline.push('receipt')
                receipts.push({ to, id })
            }
        },
        deps: {
            botCoordinator: { tryDecryptChunk: noop },
            messageCoordinator: { tryDecryptAddon: noop },
            trustedContactToken: {
                hydrateFromHistorySync: noop,
                hydrateNctSaltFromHistorySync: noop
            },
            authClient: { getCurrentCredentials: () => null }
        },
        tryEnterIncomingHandler: () => true,
        leaveIncomingHandler: () => undefined,
        observeEphemeralSetting: () => undefined,
        emit: (name: string, payload: unknown) => {
            if (name === 'history_sync_chunk') {
                timeline.push('event')
            }
            emitted.push({ name, payload })
            return true
        }
    }
    const handleIncomingMessageEvent = (
        WaClient.prototype as unknown as {
            readonly handleIncomingMessageEvent: (this: unknown, event: unknown) => Promise<void>
        }
    ).handleIncomingMessageEvent
    await handleIncomingMessageEvent.call(fakeClient, {
        key: { remoteJid: '5511888888888@s.whatsapp.net', id: 'CARRIER-77', fromMe: false },
        rawNode: { tag: 'message', attrs: {} },
        message: {
            protocolMessage: {
                type: proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION,
                historySyncNotification: {
                    syncType: proto.Message.HistorySyncType.RECENT,
                    initialHistBootstrapInlinePayload: gzipSync(
                        proto.HistorySync.encode({
                            pushnames: [{ id: '5511777777777@s.whatsapp.net', pushname: 'Friend' }]
                        }).finish()
                    )
                }
            }
        }
    })
    return { timeline, emitted, receipts }
}

test('history.sink receives the chunk id of the carrier message and commits before the receipt', async () => {
    const items: { readonly kind: string; readonly chunk: unknown }[] = []
    const commits: unknown[] = []
    const result = await deliverHistoryNotification({
        sink: {
            item: (item, chunk) => {
                items.push({ kind: item.kind, chunk })
            },
            commit: (chunk) => {
                commits.push(chunk)
            }
        }
    })

    assert.deepEqual(items, [
        {
            kind: 'pushnames',
            chunk: { id: 'CARRIER-77', syncType: proto.Message.HistorySyncType.RECENT }
        }
    ])
    assert.equal((commits[0] as { id: string }).id, 'CARRIER-77')
    const chunkEvent = result.emitted.find((entry) => entry.name === 'history_sync_chunk')
    assert.equal((chunkEvent?.payload as { id: string }).id, 'CARRIER-77')
    assert.deepEqual(result.receipts, [{ to: '5511888888888@s.whatsapp.net', id: 'CARRIER-77' }])
    assert.deepEqual(result.timeline, ['event', 'receipt'])
})

test('history.sink is skipped when history.enabled is false, and the primary is still acked', async () => {
    let calls = 0
    const bump = () => {
        calls += 1
    }
    const result = await deliverHistoryNotification({
        enabled: false,
        sink: { item: bump, commit: bump, abort: bump }
    })

    assert.equal(calls, 0)
    assert.deepEqual(result.timeline, ['receipt'])
})

interface ConnectFake {
    connectPromise: Promise<void> | null
    disconnects: number
    readonly events: string[]
    readonly [key: string]: unknown
}

function createConnectFake(input: {
    readonly recoverBeforeOpen: () => Promise<void> | null
    readonly registered?: boolean
}): ConnectFake {
    const events: string[] = []
    const prototype = WaClient.prototype as unknown as Record<string, unknown>
    return {
        connectPromise: null,
        disconnects: 0,
        events,
        disposePlugins: () => undefined,
        writeBehind: { restart: () => undefined },
        acceptingIncomingEvents: false,
        logger: createNoopLogger(),
        handleIncomingFrame: () => Promise.resolve(),
        emit: (name: string, payload: { status: string }) =>
            events.push(`${name}:${payload.status}`),
        emitConnected: prototype.emitConnected,
        deps: {
            connectionManager: {
                connect: () => {
                    events.push('socket')
                    return Promise.resolve()
                },
                disconnect: () => {
                    events.push('socket closed')
                    return Promise.resolve()
                }
            },
            authClient: {
                getCurrentCredentials: () => (input.registered === false ? null : { meJid: 'me' })
            },
            mobileCoordinator: { recoverBeforeOpen: input.recoverBeforeOpen }
        }
    }
}

function runConnect(fake: ConnectFake): Promise<void> {
    const connect = (WaClient.prototype as unknown as { connect: (this: unknown) => Promise<void> })
        .connect
    return connect.call(fake)
}

test('connect opens the client at once when nothing needs recovering', async () => {
    const fake = createConnectFake({ recoverBeforeOpen: () => null })

    await runConnect(fake)

    assert.deepEqual(fake.events, ['socket', 'connection:open'])
})

test('connect waits for the recovery and opens only after it', async () => {
    let finish!: () => void
    const fake = createConnectFake({
        recoverBeforeOpen: () =>
            new Promise<void>((resolve) => {
                finish = resolve
            })
    })

    const connecting = runConnect(fake)
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(fake.events, ['socket'])
    finish()
    await connecting

    assert.deepEqual(fake.events, ['socket', 'connection:open'])
})

test('connect closes the socket and fails when the recovery fails, without opening', async () => {
    const fake = createConnectFake({
        recoverBeforeOpen: () => Promise.reject(new Error('identity diverged'))
    })

    await assert.rejects(() => runConnect(fake), /identity diverged/)

    assert.deepEqual(fake.events, ['socket', 'socket closed'])
    assert.equal(fake.connectPromise, null)
})

test('connect does not open a client that was disconnected while its recovery ran', async () => {
    let finish!: () => void
    const fake = createConnectFake({
        recoverBeforeOpen: () =>
            new Promise<void>((resolve) => {
                finish = resolve
            })
    })

    const connecting = runConnect(fake)
    const rejected = assert.rejects(connecting, /superseded by disconnect/)
    await new Promise((resolve) => setImmediate(resolve))
    fake.disconnects += 1
    finish()
    await rejected

    assert.deepEqual(fake.events, ['socket'])
})

test('buildNewsletterMessageContent rejects unschedule content', async () => {
    const { buildNewsletterMessageContent } = await import('@client/newsletter/content')
    await assert.rejects(
        () =>
            buildNewsletterMessageContent(
                { logger: createNoopLogger() },
                {
                    type: 'unschedule',
                    target: {
                        remoteJid: '120363000000000000@newsletter',
                        id: 'SCHEDULED1',
                        fromMe: true
                    },
                    revealKeyId: 'rk-1'
                }
            ),
        /do not accept 'unschedule'/
    )
})

test('buildNewsletterMessageContent rejects a raw unschedule payload, wrapped or not', async () => {
    const { buildNewsletterMessageContent } = await import('@client/newsletter/content')
    const unschedule = {
        protocolMessage: { type: proto.Message.ProtocolMessage.Type.MESSAGE_UNSCHEDULE }
    }
    for (const content of [unschedule, { ephemeralMessage: { message: unschedule } }]) {
        await assert.rejects(
            () => buildNewsletterMessageContent({ logger: createNoopLogger() }, content),
            /do not accept addon\/update/
        )
    }
})
