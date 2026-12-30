import assert from 'node:assert/strict'
import test from 'node:test'

import { APP_STATE_EMPTY_LT_HASH } from '@appstate/constants'
import { WaAppStateCrypto } from '@appstate/crypto/WaAppStateCrypto'
import { WaAppStateSyncClient } from '@appstate/sync/WaAppStateSyncClient'
import type { WaAppStateSyncResult } from '@appstate/types'
import { keyEpoch } from '@appstate/utils'
import { createNoopLogger, type Logger } from '@infra/log/types'
import { type Proto, proto } from '@proto'
import {
    WA_APP_STATE_COLLECTION_STATES,
    WA_APP_STATE_COLLECTIONS,
    WA_IQ_TYPES,
    WA_NODE_TAGS
} from '@protocol/constants'
import { WaAppStateMemoryStore } from '@store/memory/appstate.store'
import type { BinaryNode } from '@transport/types'
import { bytesToHex } from '@util/bytes'

test('appstate sync client builds outgoing patch without inline version field', async () => {
    const store = new WaAppStateMemoryStore()
    const key = {
        keyId: new Uint8Array([0, 1, 0, 0, 0, 2]),
        keyData: new Uint8Array(32).fill(9),
        timestamp: 2
    }
    await store.upsertSyncKeys([key])
    await store.setCollectionStates([
        {
            collection: WA_APP_STATE_COLLECTIONS.REGULAR_LOW,
            version: 10,
            hash: APP_STATE_EMPTY_LT_HASH,
            indexValueMap: new Map()
        }
    ])

    let capturedPatch: Proto.ISyncdPatch | null = null
    const query = async (node: BinaryNode): Promise<BinaryNode> => {
        const syncNode = (node.content as readonly BinaryNode[])[0]
        const collectionNode = (syncNode.content as readonly BinaryNode[])[0]
        const patchNode = (collectionNode.content as readonly BinaryNode[])[0]
        capturedPatch = proto.SyncdPatch.decode(patchNode.content as Uint8Array)
        return {
            tag: WA_NODE_TAGS.IQ,
            attrs: { type: WA_IQ_TYPES.RESULT },
            content: [
                {
                    tag: WA_NODE_TAGS.SYNC,
                    attrs: {},
                    content: [
                        {
                            tag: WA_NODE_TAGS.COLLECTION,
                            attrs: {
                                name: WA_APP_STATE_COLLECTIONS.REGULAR_LOW,
                                version: '11'
                            }
                        }
                    ]
                }
            ]
        }
    }

    const logger = createNoopLogger()

    const client = new WaAppStateSyncClient({
        serverClock: { nowMs: () => Date.now(), nowSeconds: () => Math.floor(Date.now() / 1000) },
        logger,
        query,
        store,
        getCurrentMeJid: () => '5511999999999:3@s.whatsapp.net'
    })

    await client.sync({
        collections: [WA_APP_STATE_COLLECTIONS.REGULAR_LOW],
        pendingMutations: [
            {
                collection: WA_APP_STATE_COLLECTIONS.REGULAR_LOW,
                operation: 'set',
                index: JSON.stringify(['pin_v1', '120363078720039631@g.us']),
                value: {
                    timestamp: 3_000,
                    pinAction: { pinned: true }
                },
                version: 5,
                timestamp: 3_000
            }
        ]
    })

    assert.ok(capturedPatch !== null)
    const patch = capturedPatch as Proto.ISyncdPatch
    assert.equal(patch.version, null)
    assert.equal(patch.mutations?.length ?? 0, 1)
    assert.equal(
        bytesToHex((patch.keyId?.id as Uint8Array) ?? new Uint8Array()),
        bytesToHex(key.keyId)
    )
    assert.equal(patch.deviceIndex, 3)
    assert.equal(patch.clientDebugData ?? null, null)
})

test('appstate sync client uploads mutation for persisted empty version zero state', async () => {
    const store = new WaAppStateMemoryStore()
    const key = {
        keyId: new Uint8Array([0, 1, 0, 0, 0, 3]),
        keyData: new Uint8Array(32).fill(9),
        timestamp: 3
    }
    await store.upsertSyncKeys([key])
    await store.setCollectionStates([
        {
            collection: WA_APP_STATE_COLLECTIONS.REGULAR_LOW,
            version: 0,
            hash: APP_STATE_EMPTY_LT_HASH,
            indexValueMap: new Map()
        }
    ])

    let queryCalls = 0
    let sawOutgoingPatch = false
    const query = async (node: BinaryNode): Promise<BinaryNode> => {
        queryCalls += 1
        const syncNode = (node.content as readonly BinaryNode[])[0]
        const collectionNode = (syncNode.content as readonly BinaryNode[])[0]
        const content = collectionNode.content as readonly BinaryNode[] | undefined
        sawOutgoingPatch = content?.some((child) => child.tag === WA_NODE_TAGS.PATCH) ?? false
        return {
            tag: WA_NODE_TAGS.IQ,
            attrs: { type: WA_IQ_TYPES.RESULT },
            content: [
                {
                    tag: WA_NODE_TAGS.SYNC,
                    attrs: {},
                    content: [
                        {
                            tag: WA_NODE_TAGS.COLLECTION,
                            attrs: {
                                name: WA_APP_STATE_COLLECTIONS.REGULAR_LOW,
                                version: '1'
                            }
                        }
                    ]
                }
            ]
        }
    }

    const logger = createNoopLogger()

    const client = new WaAppStateSyncClient({
        serverClock: { nowMs: () => Date.now(), nowSeconds: () => Math.floor(Date.now() / 1000) },
        logger,
        query,
        store,
        getCurrentMeJid: () => '5511999999999:3@s.whatsapp.net'
    })

    await client.sync({
        collections: [WA_APP_STATE_COLLECTIONS.REGULAR_LOW],
        pendingMutations: [
            {
                collection: WA_APP_STATE_COLLECTIONS.REGULAR_LOW,
                operation: 'set',
                index: JSON.stringify(['pin_v1', '120363078720039631@g.us']),
                value: {
                    timestamp: 3_000,
                    pinAction: { pinned: true }
                },
                version: 5,
                timestamp: 3_000
            }
        ]
    })

    assert.equal(queryCalls, 1)
    assert.equal(sawOutgoingPatch, true)
})

test('appstate sync client marks empty successful bootstrap as initialized for next round upload', async () => {
    const store = new WaAppStateMemoryStore()
    const key = {
        keyId: new Uint8Array([0, 1, 0, 0, 0, 4]),
        keyData: new Uint8Array(32).fill(9),
        timestamp: 4
    }
    await store.upsertSyncKeys([key])

    let queryCalls = 0
    const patchByCall: boolean[] = []
    const returnSnapshotByCall: string[] = []
    const versionByCall: string[] = []
    const query = async (node: BinaryNode): Promise<BinaryNode> => {
        queryCalls += 1
        const syncNode = (node.content as readonly BinaryNode[])[0]
        const collectionNode = (syncNode.content as readonly BinaryNode[])[0]
        const content = collectionNode.content as readonly BinaryNode[] | undefined
        patchByCall.push(content?.some((child) => child.tag === WA_NODE_TAGS.PATCH) ?? false)
        returnSnapshotByCall.push(collectionNode.attrs.return_snapshot)
        versionByCall.push(collectionNode.attrs.version)

        return {
            tag: WA_NODE_TAGS.IQ,
            attrs: { type: WA_IQ_TYPES.RESULT },
            content: [
                {
                    tag: WA_NODE_TAGS.SYNC,
                    attrs: {},
                    content: [
                        {
                            tag: WA_NODE_TAGS.COLLECTION,
                            attrs: {
                                name: WA_APP_STATE_COLLECTIONS.REGULAR_LOW,
                                version: queryCalls === 1 ? '0' : '1'
                            }
                        }
                    ]
                }
            ]
        }
    }

    const logger = createNoopLogger()

    const client = new WaAppStateSyncClient({
        serverClock: { nowMs: () => Date.now(), nowSeconds: () => Math.floor(Date.now() / 1000) },
        logger,
        query,
        store,
        getCurrentMeJid: () => '5511999999999:3@s.whatsapp.net'
    })

    await client.sync({
        collections: [WA_APP_STATE_COLLECTIONS.REGULAR_LOW],
        pendingMutations: [
            {
                collection: WA_APP_STATE_COLLECTIONS.REGULAR_LOW,
                operation: 'set',
                index: JSON.stringify(['pin_v1', '120363078720039631@g.us']),
                value: {
                    timestamp: 4_000,
                    pinAction: { pinned: false }
                },
                version: 5,
                timestamp: 4_000
            }
        ]
    })

    assert.equal(queryCalls, 2)
    assert.deepEqual(patchByCall, [false, true])
    assert.deepEqual(returnSnapshotByCall, ['true', 'false'])
    assert.deepEqual(versionByCall, ['0', '0'])
})

test('appstate sync client inlines external mutations and clears the external reference for validatePatch', async () => {
    const store = new WaAppStateMemoryStore()
    const key = {
        keyId: new Uint8Array([0, 1, 0, 0, 0, 5]),
        keyData: new Uint8Array(32).fill(7),
        timestamp: 5
    }
    await store.upsertSyncKeys([key])

    const externalSyncdMutations = proto.SyncdMutations.encode({ mutations: [] }).finish()

    const patchBytes = proto.SyncdPatch.encode({
        version: { version: 1 },
        externalMutations: {
            directPath: '/external/patch/blob',
            mediaKey: new Uint8Array(32).fill(1),
            fileSha256: new Uint8Array(32).fill(2),
            fileEncSha256: new Uint8Array(32).fill(3)
        },
        keyId: { id: key.keyId }
    }).finish()

    const query = async (): Promise<BinaryNode> => ({
        tag: WA_NODE_TAGS.IQ,
        attrs: { type: WA_IQ_TYPES.RESULT },
        content: [
            {
                tag: WA_NODE_TAGS.SYNC,
                attrs: {},
                content: [
                    {
                        tag: WA_NODE_TAGS.COLLECTION,
                        attrs: {
                            name: WA_APP_STATE_COLLECTIONS.REGULAR_LOW,
                            version: '1'
                        },
                        content: [
                            {
                                tag: WA_NODE_TAGS.PATCHES,
                                attrs: {},
                                content: [
                                    {
                                        tag: WA_NODE_TAGS.PATCH,
                                        attrs: {},
                                        content: patchBytes
                                    }
                                ]
                            }
                        ]
                    }
                ]
            }
        ]
    })

    const client = new WaAppStateSyncClient({
        serverClock: { nowMs: () => Date.now(), nowSeconds: () => Math.floor(Date.now() / 1000) },
        logger: createNoopLogger(),
        query,
        store,
        skipMacVerification: true
    })

    let downloadCalls = 0
    let observedKind: string | null = null
    let observedRef: Proto.IExternalBlobReference | null = null
    const result = await client.sync({
        collections: [WA_APP_STATE_COLLECTIONS.REGULAR_LOW],
        downloadExternalBlob: async (_collection, kind, ref) => {
            downloadCalls += 1
            observedKind = kind
            observedRef = ref
            return externalSyncdMutations
        }
    })

    assert.equal(downloadCalls, 1)
    assert.equal(observedKind, 'patch')
    assert.equal(
        bytesToHex((observedRef!.mediaKey as Uint8Array) ?? new Uint8Array()),
        bytesToHex(new Uint8Array(32).fill(1))
    )
    assert.equal(result.collections.length, 1)
    assert.equal(result.collections[0].collection, WA_APP_STATE_COLLECTIONS.REGULAR_LOW)
    assert.equal(result.collections[0].state, WA_APP_STATE_COLLECTION_STATES.SUCCESS)
    const persisted = await store.getCollectionState(WA_APP_STATE_COLLECTIONS.REGULAR_LOW)
    assert.equal(persisted.version, 1)
})

test('ensureInitialSyncKey mints a 32-byte key with fingerprint when store is empty', async () => {
    const store = new WaAppStateMemoryStore()
    const client = new WaAppStateSyncClient({
        serverClock: { nowMs: () => Date.now(), nowSeconds: () => Math.floor(Date.now() / 1000) },
        logger: createNoopLogger(),
        query: async () => ({ tag: 'iq', attrs: {} }),
        store
    })

    assert.equal(await store.getActiveSyncKey(), null)
    const first = await client.ensureInitialSyncKey()
    assert.equal(first.keyId.length, 6)
    assert.equal(first.keyId[0], 0)
    assert.equal(first.keyId[1], 0)
    assert.ok(keyEpoch(first.keyId) >= 1)
    assert.equal(first.keyData.length, 32)
    assert.ok(first.fingerprint)
    assert.equal(first.fingerprint?.currentIndex, 0)
    assert.deepEqual(first.fingerprint?.deviceIndexes, [0])
    assert.ok(typeof first.fingerprint?.rawId === 'number')

    const second = await client.ensureInitialSyncKey()
    assert.deepEqual(second.keyId, first.keyId)
    assert.deepEqual(second.keyData, first.keyData)
})

test('appstate sync applies catch-up patches on 409 conflict and re-uploads the pending mutation', async () => {
    const store = new WaAppStateMemoryStore()
    const key = {
        keyId: new Uint8Array([0, 0, 0, 0, 0, 8]),
        keyData: new Uint8Array(32).fill(9),
        timestamp: 4
    }
    await store.upsertSyncKeys([key])

    const conflictPatches = [
        {
            tag: WA_NODE_TAGS.PATCH,
            attrs: {},
            content: proto.SyncdPatch.encode({ version: { version: 1 } }).finish()
        },
        {
            tag: WA_NODE_TAGS.PATCH,
            attrs: {},
            content: proto.SyncdPatch.encode({ version: { version: 2 } }).finish()
        }
    ]

    let call = 0
    const patchByCall: boolean[] = []
    const query = async (node: BinaryNode): Promise<BinaryNode> => {
        call += 1
        const syncNode = (node.content as readonly BinaryNode[])[0]
        const collectionNode = (syncNode.content as readonly BinaryNode[])[0]
        const content = collectionNode.content as readonly BinaryNode[] | undefined
        patchByCall.push(content?.some((child) => child.tag === WA_NODE_TAGS.PATCH) ?? false)
        const collection: BinaryNode =
            call === 1
                ? {
                      tag: WA_NODE_TAGS.COLLECTION,
                      attrs: { type: 'error', name: WA_APP_STATE_COLLECTIONS.CRITICAL_BLOCK },
                      content: [
                          {
                              tag: WA_NODE_TAGS.ERROR,
                              attrs: { code: '409', text: 'conflict' }
                          },
                          { tag: WA_NODE_TAGS.PATCHES, attrs: {}, content: conflictPatches }
                      ]
                  }
                : {
                      tag: WA_NODE_TAGS.COLLECTION,
                      attrs: { name: WA_APP_STATE_COLLECTIONS.CRITICAL_BLOCK, version: '3' }
                  }
        return {
            tag: WA_NODE_TAGS.IQ,
            attrs: { type: WA_IQ_TYPES.RESULT },
            content: [{ tag: WA_NODE_TAGS.SYNC, attrs: {}, content: [collection] }]
        }
    }

    const client = new WaAppStateSyncClient({
        serverClock: { nowMs: () => Date.now(), nowSeconds: () => Math.floor(Date.now() / 1000) },
        logger: createNoopLogger(),
        query,
        store,
        mobilePrimary: () => true,
        skipMacVerification: true
    })

    const result = await client.sync({
        collections: [WA_APP_STATE_COLLECTIONS.CRITICAL_BLOCK],
        pendingMutations: [
            {
                collection: WA_APP_STATE_COLLECTIONS.CRITICAL_BLOCK,
                operation: 'set',
                index: JSON.stringify(['setting_pushName']),
                value: { timestamp: 4_000, pushNameSetting: { name: 'Maria' } },
                version: 1,
                timestamp: 4_000
            }
        ]
    })

    assert.equal(call, 2)
    assert.deepEqual(patchByCall, [true, true])
    assert.equal(result.collections[0].state, WA_APP_STATE_COLLECTION_STATES.SUCCESS)
    const persisted = await store.getCollectionState(WA_APP_STATE_COLLECTIONS.CRITICAL_BLOCK)
    assert.equal(persisted.version, 3)
})

test('mobile primary uploads patch from fresh state without requesting a snapshot', async () => {
    const store = new WaAppStateMemoryStore()
    const key = {
        keyId: new Uint8Array([0, 0, 0, 0, 0, 7]),
        keyData: new Uint8Array(32).fill(9),
        timestamp: 4
    }
    await store.upsertSyncKeys([key])

    const returnSnapshotByCall: string[] = []
    const patchByCall: boolean[] = []
    const query = async (node: BinaryNode): Promise<BinaryNode> => {
        const syncNode = (node.content as readonly BinaryNode[])[0]
        const collectionNode = (syncNode.content as readonly BinaryNode[])[0]
        const content = collectionNode.content as readonly BinaryNode[] | undefined
        returnSnapshotByCall.push(collectionNode.attrs.return_snapshot)
        patchByCall.push(content?.some((child) => child.tag === WA_NODE_TAGS.PATCH) ?? false)
        return {
            tag: WA_NODE_TAGS.IQ,
            attrs: { type: WA_IQ_TYPES.RESULT },
            content: [
                {
                    tag: WA_NODE_TAGS.SYNC,
                    attrs: {},
                    content: [
                        {
                            tag: WA_NODE_TAGS.COLLECTION,
                            attrs: { name: WA_APP_STATE_COLLECTIONS.CRITICAL_BLOCK, version: '1' }
                        }
                    ]
                }
            ]
        }
    }

    const client = new WaAppStateSyncClient({
        serverClock: { nowMs: () => Date.now(), nowSeconds: () => Math.floor(Date.now() / 1000) },
        logger: createNoopLogger(),
        query,
        store,
        mobilePrimary: () => true,
        skipMacVerification: true
    })

    const result = await client.sync({
        collections: [WA_APP_STATE_COLLECTIONS.CRITICAL_BLOCK],
        pendingMutations: [
            {
                collection: WA_APP_STATE_COLLECTIONS.CRITICAL_BLOCK,
                operation: 'set',
                index: JSON.stringify(['setting_pushName']),
                value: { timestamp: 4_000, pushNameSetting: { name: 'Maria' } },
                version: 1,
                timestamp: 4_000
            }
        ]
    })

    assert.deepEqual(returnSnapshotByCall, ['false'])
    assert.deepEqual(patchByCall, [true])
    assert.equal(result.collections[0].state, WA_APP_STATE_COLLECTION_STATES.SUCCESS)
})

test('appstate sync tolerates a poisoned snapshot MAC and persists partial state', async () => {
    const store = new WaAppStateMemoryStore()
    const key = {
        keyId: new Uint8Array([0, 0, 0, 0, 0, 9]),
        keyData: new Uint8Array(32).fill(11),
        timestamp: 9
    }
    await store.upsertSyncKeys([key])

    // Build a real, fully decryptable snapshot, then corrupt only its aggregate
    // MAC - exactly the server-side LT-hash inconsistency observed in production.
    const snapshotCrypto = new WaAppStateCrypto()
    const record = await snapshotCrypto.encryptMutation({
        operation: proto.SyncdMutation.SyncdOperation.SET,
        keyId: key.keyId,
        keyData: key.keyData,
        index: JSON.stringify(['mute', '120363078720039631@g.us']),
        value: { timestamp: 1_000, muteAction: { muted: true } },
        version: 1
    })
    const version = 7
    const ltHash = await snapshotCrypto.ltHashAdd(APP_STATE_EMPTY_LT_HASH, [record.valueMac])
    const validMac = await snapshotCrypto.generateSnapshotMac(
        key.keyData,
        ltHash,
        version,
        WA_APP_STATE_COLLECTIONS.REGULAR_HIGH
    )
    const poisonedMac = Uint8Array.from(validMac)
    poisonedMac[0] ^= 0xff

    const snapshotBytes = proto.SyncdSnapshot.encode({
        version: { version },
        records: [
            {
                index: { blob: record.indexMac },
                value: { blob: record.valueBlob },
                keyId: { id: key.keyId }
            }
        ],
        keyId: { id: key.keyId },
        mac: poisonedMac
    }).finish()

    const snapshotRef = proto.ExternalBlobReference.encode({
        directPath: '/snapshot/blob',
        mediaKey: new Uint8Array(32).fill(1),
        fileSha256: new Uint8Array(32).fill(2),
        fileEncSha256: new Uint8Array(32).fill(3)
    }).finish()

    const query = async (): Promise<BinaryNode> => ({
        tag: WA_NODE_TAGS.IQ,
        attrs: { type: WA_IQ_TYPES.RESULT },
        content: [
            {
                tag: WA_NODE_TAGS.SYNC,
                attrs: {},
                content: [
                    {
                        tag: WA_NODE_TAGS.COLLECTION,
                        attrs: {
                            name: WA_APP_STATE_COLLECTIONS.REGULAR_HIGH,
                            version: String(version)
                        },
                        content: [{ tag: WA_NODE_TAGS.SNAPSHOT, attrs: {}, content: snapshotRef }]
                    }
                ]
            }
        ]
    })

    let warnCount = 0
    const makeLogger = (): Logger => ({
        level: 'trace',
        trace: () => undefined,
        debug: () => undefined,
        info: () => undefined,
        warn: () => {
            warnCount += 1
        },
        error: () => undefined,
        child: () => makeLogger()
    })

    const client = new WaAppStateSyncClient({
        serverClock: { nowMs: () => Date.now(), nowSeconds: () => Math.floor(Date.now() / 1000) },
        logger: makeLogger(),
        query,
        store
    })

    let downloadCalls = 0
    const result = await client.sync({
        collections: [WA_APP_STATE_COLLECTIONS.REGULAR_HIGH],
        downloadExternalBlob: async (_collection, kind) => {
            downloadCalls += 1
            assert.equal(kind, 'snapshot')
            return snapshotBytes
        }
    })

    // Does not throw, does not loop into ERROR_RETRY: one download, success state.
    assert.equal(downloadCalls, 1)
    assert.equal(result.collections.length, 1)
    assert.equal(result.collections[0].state, WA_APP_STATE_COLLECTION_STATES.SUCCESS)
    assert.ok(warnCount >= 1)

    // Partial state is persisted so the collection leaves version 0 and later
    // patches apply incrementally instead of re-requesting the same snapshot.
    const persisted = await store.getCollectionState(WA_APP_STATE_COLLECTIONS.REGULAR_HIGH)
    assert.equal(persisted.version, version)
    assert.equal(persisted.initialized, true)
    assert.equal(persisted.indexValueMap.size, 1)
})

test('regular bootstrap retains the authenticated agent snapshot across the assignment upload ACK', async () => {
    const store = new WaAppStateMemoryStore()
    const key = {
        keyId: new Uint8Array(6).fill(1),
        keyData: new Uint8Array(32).fill(2),
        timestamp: 1
    }
    await store.upsertSyncKeys([key])
    const crypto = new WaAppStateCrypto()
    const operation = proto.SyncdMutation.SyncdOperation.SET
    const index = JSON.stringify(['deviceAgent', 'a'])
    const record = await crypto.encryptMutation({
        ...key,
        operation,
        index,
        value: { timestamp: 1, agentAction: { deviceId: 0 } },
        version: 7
    })
    const hash = await crypto.ltHashAdd(APP_STATE_EMPTY_LT_HASH, [record.valueMac])
    const snapshot = proto.SyncdSnapshot.encode({
        version: { version: 1 },
        keyId: { id: key.keyId },
        records: [
            {
                index: { blob: record.indexMac },
                value: { blob: record.valueBlob },
                keyId: { id: key.keyId }
            }
        ],
        mac: await crypto.generateSnapshotMac(key.keyData, hash, 1, 'regular')
    }).finish()
    const reference = proto.ExternalBlobReference.encode({ directPath: '/test/snapshot' }).finish()
    const deferred: boolean[] = []
    let calls = 0
    const client = new WaAppStateSyncClient({
        serverClock: { nowMs: () => 1, nowSeconds: () => 0 },
        logger: createNoopLogger(),
        store,
        query: async (node) => {
            calls += 1
            const sync = (node.content as readonly BinaryNode[])[0]
            const collection = (sync.content as readonly BinaryNode[])[0]
            if (calls === 2) {
                const blob = (collection.content as readonly BinaryNode[])[0].content as Uint8Array
                const patch = proto.SyncdPatch.decode(blob)
                const change = patch.mutations?.[0]
                assert.equal(change?.operation, operation)
                const valueBlob = change?.record?.value?.blob
                const indexMac = change?.record?.index?.blob
                assert.ok(valueBlob && indexMac)
                const decrypted = await crypto.decryptMutation({
                    ...key,
                    operation,
                    indexMac,
                    valueBlob
                })
                assert.equal(decrypted.index, JSON.stringify(['agentChatAssignment', 'chat@lid']))
                assert.equal(decrypted.version, 7)
                assert.equal(decrypted.value?.chatAssignment?.deviceAgentId, '')
            }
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
                                attrs: { name: 'regular', version: String(calls) },
                                content:
                                    calls === 1
                                        ? [{ tag: 'snapshot', attrs: {}, content: reference }]
                                        : []
                            }
                        ]
                    }
                ]
            }
        }
    })
    const result = await client.sync({
        collections: ['regular'],
        pendingMutations: [
            {
                collection: 'regular',
                operation: 'set',
                index: JSON.stringify(['agentChatAssignment', 'chat@lid']),
                value: { timestamp: 2, chatAssignment: { deviceAgentId: '' } },
                timestamp: 2,
                version: 7
            }
        ],
        assignmentCheckpoint: async (page) => {
            deferred.push(page.uploadDeferred === true)
            return undefined
        },
        downloadExternalBlob: async () => snapshot
    })
    assert.equal(calls, 2)
    assert.deepEqual(deferred, [true, false])
    assert.equal(result.collections[0].uploadDeferred, undefined)
    assert.equal(result.collections[0].state, 'success')
    assert.equal(result.collections[0].replaced, true)
    assert.equal(result.collections[0].mutations?.[0].index, index)
    assert.equal((await store.getCollectionState('regular')).version, 2)
})

test('an assignment queued during a read waits and uploads its own patch', async () => {
    const store = new WaAppStateMemoryStore()
    await store.upsertSyncKeys([
        { keyId: new Uint8Array(6).fill(1), keyData: new Uint8Array(32).fill(2), timestamp: 1 }
    ])
    const uploads: boolean[] = []
    const client = new WaAppStateSyncClient({
        logger: createNoopLogger(),
        store,
        serverClock: { nowMs: () => 1, nowSeconds: () => 0 },
        query: async (node) => {
            const collection = (
                (node.content as readonly BinaryNode[])[0].content as readonly BinaryNode[]
            )[0]
            const content = collection.content as readonly BinaryNode[] | undefined
            uploads.push(content?.some((child) => child.tag === WA_NODE_TAGS.PATCH) ?? false)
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
                                attrs: { name: 'regular', version: String(uploads.length - 1) }
                            }
                        ]
                    }
                ]
            }
        }
    })
    const read = client.sync({ collections: ['regular'] })
    const write = client.sync({
        collections: ['regular'],
        pendingMutations: [
            {
                collection: 'regular',
                operation: 'set',
                index: JSON.stringify(['agentChatAssignment', 'chat@lid']),
                value: { timestamp: 2, chatAssignment: { deviceAgentId: 'a' } },
                timestamp: 2,
                version: 7
            }
        ]
    })
    await Promise.all([read, write])
    assert.deepEqual(uploads, [false, true])
})

test('recordless patch mutations are skipped before decoding', async () => {
    const client = new WaAppStateSyncClient({
        logger: createNoopLogger(),
        store: new WaAppStateMemoryStore(),
        serverClock: { nowMs: () => 1, nowSeconds: () => 0 },
        query: async () => {
            throw new Error('unexpected')
        }
    })
    assert.deepEqual(
        await client['decryptPatchMutations']('regular', { mutations: [{ operation: 0 }] }),
        []
    )
})

for (const failure of ['query', 'save', 'decode']) {
    test(
        'saved snapshot still reaches the consumer after a second page fails during ' + failure,
        async () => {
            const store = new WaAppStateMemoryStore()
            const key = {
                keyId: new Uint8Array(6).fill(1),
                keyData: new Uint8Array(32).fill(2),
                timestamp: 1
            }
            await store.upsertSyncKeys([key])
            const crypto = new WaAppStateCrypto()
            const operation = proto.SyncdMutation.SyncdOperation.SET
            const index = JSON.stringify(['deviceAgent', 'a'])
            const record = await crypto.encryptMutation({
                ...key,
                operation,
                index,
                value: { timestamp: 1, agentAction: { deviceId: 0 } },
                version: 7
            })
            const hash = await crypto.ltHashAdd(APP_STATE_EMPTY_LT_HASH, [record.valueMac])
            const snapshot = proto.SyncdSnapshot.encode({
                version: { version: 1 },
                keyId: { id: key.keyId },
                records: [
                    {
                        index: { blob: record.indexMac },
                        value: { blob: record.valueBlob },
                        keyId: { id: key.keyId }
                    }
                ],
                mac: await crypto.generateSnapshotMac(key.keyData, hash, 1, 'regular')
            }).finish()
            const reference = proto.ExternalBlobReference.encode({
                directPath: '/test/snapshot'
            }).finish()

            let calls = 0
            const persisted = store.setCollectionStates.bind(store)
            store.setCollectionStates = async (updates) => {
                if (calls > 1 && failure === 'save') throw new Error('save')
                await persisted(updates)
            }
            const client = new WaAppStateSyncClient({
                logger: createNoopLogger(),
                store,
                serverClock: { nowMs: () => 1, nowSeconds: () => 0 },
                query: async () => {
                    calls++
                    if (calls > 1 && failure === 'query') throw new Error('query')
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
                                        attrs: {
                                            name: 'regular',
                                            version: String(calls),
                                            has_more_patches: String(calls === 1)
                                        },
                                        content: [
                                            { tag: 'snapshot', attrs: {}, content: reference }
                                        ]
                                    }
                                ]
                            }
                        ]
                    }
                }
            })
            let received: readonly string[] = []
            const options = {
                collections: ['regular'] as const,
                downloadExternalBlob: async () =>
                    calls > 1 && failure === 'decode' ? new Uint8Array([255]) : snapshot,
                onPartialSync: async (result: WaAppStateSyncResult) => {
                    received = result.collections[0].mutations?.map((m) => m.index) ?? []
                }
            }
            if (failure === 'decode') {
                const result = await client.sync(options)
                received = result.collections[0].mutations?.map((m) => m.index) ?? []
            } else await assert.rejects(client.sync(options), new RegExp(failure))
            assert.ok(calls > 1, 'the second page was requested')
            assert.equal((await store.getCollectionState('regular')).version, 1)
            assert.deepEqual(received, [index])
        }
    )
}

test('a signed ordinary patch ignores a leading recordless REMOVE without shifting the SET', async () => {
    const store = new WaAppStateMemoryStore()
    const key = {
        keyId: new Uint8Array(6).fill(2),
        keyData: new Uint8Array(32).fill(3),
        timestamp: 1
    }
    await store.upsertSyncKeys([key])
    const crypto = new WaAppStateCrypto()
    const index = JSON.stringify(['pin_v1', 'chat@lid'])
    const record = await crypto.encryptMutation({
        ...key,
        operation: proto.SyncdMutation.SyncdOperation.SET,
        index,
        value: { timestamp: 1, pinAction: { pinned: true } },
        version: 5
    })
    const hash = await crypto.ltHashAdd(APP_STATE_EMPTY_LT_HASH, [record.valueMac])
    const collection = 'regular_low'
    const snapshotMac = await crypto.generateSnapshotMac(key.keyData, hash, 1, collection)
    const patchMac = await crypto.generatePatchMac(
        key.keyData,
        snapshotMac,
        [record.valueMac],
        1,
        collection
    )
    const patch = proto.SyncdPatch.encode({
        version: { version: 1 },
        keyId: { id: key.keyId },
        snapshotMac,
        patchMac,
        mutations: [
            { operation: proto.SyncdMutation.SyncdOperation.REMOVE },
            {
                operation: proto.SyncdMutation.SyncdOperation.SET,
                record: {
                    keyId: { id: key.keyId },
                    index: { blob: record.indexMac },
                    value: { blob: record.valueBlob }
                }
            }
        ]
    }).finish()
    let calls = 0
    const client = new WaAppStateSyncClient({
        logger: createNoopLogger(),
        store,
        serverClock: { nowMs: () => 1, nowSeconds: () => 0 },
        query: async () => {
            if (calls++) throw new Error('later page')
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
                                attrs: { name: collection, version: '1', has_more_patches: 'true' },
                                content: [
                                    {
                                        tag: 'patches',
                                        attrs: {},
                                        content: [{ tag: 'patch', attrs: {}, content: patch }]
                                    }
                                ]
                            }
                        ]
                    }
                ]
            }
        }
    })
    let saved: WaAppStateSyncResult | undefined
    await assert.rejects(
        client.sync({
            collections: [collection],
            onPartialSync: async (result) => {
                saved = result
            }
        }),
        /later page/
    )
    assert.equal((await store.getCollectionState(collection)).version, 1)
    assert.equal(saved?.collections[0].mutations?.[0].operation, 'set')
    assert.equal(saved?.collections[0].mutations?.[0].index, index)
})

test('assignment refresh requests a new snapshot and leaves the saved cursor on invalid MAC', async () => {
    const store = new WaAppStateMemoryStore()
    const key = {
        keyId: new Uint8Array(6).fill(4),
        keyData: new Uint8Array(32).fill(3),
        timestamp: 1
    }
    await store.upsertSyncKeys([key])
    await store.setCollectionStates([
        {
            collection: 'regular',
            version: 5,
            hash: APP_STATE_EMPTY_LT_HASH,
            indexValueMap: new Map()
        }
    ])
    let requests = 0
    const client = new WaAppStateSyncClient({
        logger: createNoopLogger(),
        store,
        serverClock: { nowMs: () => 1, nowSeconds: () => 0 },
        query: async (node) => {
            requests++
            const sync = (node.content as readonly BinaryNode[])[0]
            const request = (sync.content as readonly BinaryNode[])[0]
            assert.equal(request.attrs.version, '0')
            assert.equal(request.attrs.return_snapshot, 'true')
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
                                attrs: { name: 'regular', version: '6' },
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
    const bad = proto.SyncdSnapshot.encode({
        keyId: { id: key.keyId },
        version: { version: 6 },
        records: [],
        mac: new Uint8Array(32)
    }).finish()
    await assert.rejects(
        client.sync({
            collections: ['regular'],
            refreshAssignments: true,
            downloadExternalBlob: async () => bad
        }),
        /snapshot unavailable/
    )
    assert.equal(requests, 1)
    assert.equal((await store.getCollectionState('regular')).version, 5)
})
