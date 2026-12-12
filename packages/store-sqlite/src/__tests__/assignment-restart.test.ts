import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { WaAppStateMutationCoordinator } from '@client/coordinators/WaAppStateMutationCoordinator'
import type { WaMediaTransferClient } from '@media/transfer/WaMediaTransferClient'
import { WaMessageMemoryStore } from '@store/memory/message.store'
import { createNoopLogger } from 'zapo-js'
import { APP_STATE_EMPTY_LT_HASH, WaAppStateCrypto, WaAppStateSyncClient } from 'zapo-js/appstate'
import { proto } from 'zapo-js/proto'
import { WaAppStateMemoryStore, type WaAppStateStore } from 'zapo-js/store'

import { WaAppStateSqliteStore } from '../appstate.store'

import { TEST_SQLITE_DRIVER } from './_helpers'

test('regular sync restores the roster and chat after closing and reopening SQLite', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zapo-assignment-'))
    const open = () =>
        new WaAppStateSqliteStore({
            path: join(dir, 'state.sqlite'),
            sessionId: 'test',
            driver: TEST_SQLITE_DRIVER
        })
    let store = open()
    let requests = 0
    const create = (provider: WaAppStateStore = store) => {
        const logger = createNoopLogger()
        const serverClock = { nowMs: () => 1, nowSeconds: () => 0 }
        const appStateSync = new WaAppStateSyncClient({
            logger,
            store: provider,
            serverClock,
            query: async () => {
                requests++
                return {
                    tag: 'iq',
                    attrs: { type: 'result' },
                    content: [
                        {
                            tag: 'sync',
                            attrs: {},
                            content: [
                                {
                                    tag: 'collection',
                                    attrs: { name: 'regular', version: '1' },
                                    content: [
                                        {
                                            tag: 'snapshot',
                                            attrs: {},
                                            content: proto.ExternalBlobReference.encode({
                                                directPath: '/test'
                                            }).finish()
                                        }
                                    ]
                                }
                            ]
                        }
                    ]
                }
            }
        })
        const options = {
            logger,
            appStateSync,
            serverClock,
            messageStore: new WaMessageMemoryStore(),
            isConnected: () => true,
            loadAssignmentState: () => provider.getCollectionState('regular'),
            mediaTransfer: {} as WaMediaTransferClient
        }
        return new WaAppStateMutationCoordinator(options)
    }
    try {
        const key = {
            keyId: new Uint8Array(6).fill(1),
            keyData: new Uint8Array(32).fill(2),
            timestamp: 1
        }
        await store.upsertSyncKeys([key])
        const crypto = new WaAppStateCrypto()
        const input = [
            {
                index: JSON.stringify(['deviceAgent', 'desk']),
                value: { timestamp: 1, agentAction: { name: 'Desk', deviceId: 2 } }
            },
            {
                index: JSON.stringify(['agentChatAssignment', 'peer@lid']),
                value: { timestamp: 1, chatAssignment: { deviceAgentId: 'desk' } }
            }
        ]
        const records = await Promise.all(
            input.map((change) =>
                crypto.encryptMutation({
                    ...change,
                    ...key,
                    version: 7,
                    operation: proto.SyncdMutation.SyncdOperation.SET
                })
            )
        )
        const hash = await crypto.ltHashAdd(
            APP_STATE_EMPTY_LT_HASH,
            records.map((record) => record.valueMac)
        )
        const bytes = proto.SyncdSnapshot.encode({
            version: { version: 1 },
            keyId: { id: key.keyId },
            records: records.map((record) => ({
                index: { blob: record.indexMac },
                value: { blob: record.valueBlob },
                keyId: { id: key.keyId }
            })),
            mac: await crypto.generateSnapshotMac(key.keyData, hash, 1, 'regular')
        }).finish()
        const first = create()
        await first.sync({ collections: ['regular'], downloadExternalBlob: async () => bytes })
        assert.equal((await first.getChatAssignment('peer@lid'))?.id, 'desk')
        await store.destroy()
        store = open()
        const restored = create()
        assert.equal((await store.getCollectionState('regular')).version, 1)
        assert.deepEqual(await restored.getAgents(), await first.getAgents())
        assert.equal((await restored.getChatAssignment('peer@lid'))?.name, 'Desk')
        assert.deepEqual(await restored.getAssignedChats('desk'), ['peer@lid'])
        const memory = new WaAppStateMemoryStore(await store.exportData())
        const imported = create(new WaAppStateMemoryStore(await memory.exportData()))
        assert.deepEqual(await imported.getAssignedChats('desk'), ['peer@lid'])
        assert.equal(requests, 1)
    } finally {
        await store.destroy()
        await rm(dir, { recursive: true, force: true })
    }
})
