import assert from 'node:assert/strict'
import test from 'node:test'

import { APP_STATE_EMPTY_LT_HASH } from '@appstate/constants'
import { WaAppStateCrypto } from '@appstate/crypto/WaAppStateCrypto'
import { WaAppStateSyncClient } from '@appstate/sync/WaAppStateSyncClient'
import type {
    WaAppStateMutation,
    WaAppStateMutationInput,
    WaAppStateSyncOptions
} from '@appstate/types'
import { WaAppStateMutationCoordinator } from '@client/coordinators/WaAppStateMutationCoordinator'
import type { WaAgentUpdate, WaChatAssignmentUpdate, WaClientEventMap } from '@client/types'
import { createNoopLogger } from '@infra/log/types'
import type { WaMediaTransferClient } from '@media/transfer/WaMediaTransferClient'
import { proto, type Proto } from '@proto'
import { withAppStateLock } from '@store/locks/appstate.lock'
import { WaAppStateMemoryStore } from '@store/memory/appstate.store'
import { WaContactMemoryStore } from '@store/memory/contact.store'
import { WaMessageMemoryStore } from '@store/memory/message.store'
import type { BinaryNode } from '@transport/types'

const lid = 'chat@lid'
const pn = 'chat@s.whatsapp.net'
const agentIndex = ['deviceAgent', 'a']
const chatIndex = ['agentChatAssignment', lid]

function mutation(
    parts: readonly string[],
    value: Proto.ISyncActionValue | null,
    operation: 'set' | 'remove' = 'set'
): WaAppStateMutation {
    return {
        collection: 'regular',
        version: 7,
        index: JSON.stringify(parts),
        operation,
        value,
        source: 'patch',
        timestamp: 1,
        indexMac: new Uint8Array(),
        valueMac: new Uint8Array(),
        keyId: new Uint8Array()
    }
}

async function fixture(writeFails = false, mapped = true) {
    const store = withAppStateLock(new WaAppStateMemoryStore())
    const contacts = new WaContactMemoryStore()
    if (mapped) await contacts.upsert({ jid: lid, lid, phoneNumber: pn, lastUpdatedMs: 1 })
    const agents: WaAgentUpdate[] = []
    const changes: WaChatAssignmentUpdate[] = []
    const sent: WaAppStateMutationInput[] = []
    let replaced = false
    let incoming: readonly WaAppStateMutation[] = []
    const chat = new WaAppStateMutationCoordinator({
        serverClock: { nowMs: () => 1, nowSeconds: () => 0 },
        logger: createNoopLogger(),
        messageStore: new WaMessageMemoryStore(),
        assignments: store.assignments,
        contacts,
        getAccount: () => ({ meJid: 'self:3@s.whatsapp.net', meDisplayName: 'Business' }),
        emitAgent: (event) => agents.push(event),
        emitAssignment: (event) => changes.push(event),
        appStateSync: {
            sync: async (options: WaAppStateSyncOptions) => {
                if (writeFails && options.pendingMutations?.length) throw new Error('upload failed')
                sent.push(...(options.pendingMutations ?? []))
                const mutations = incoming
                incoming = []
                return {
                    collections: [{ collection: 'regular', state: 'success', mutations, replaced }]
                }
            }
        } as unknown as WaAppStateSyncClient,
        mediaTransfer: {} as unknown as WaMediaTransferClient,
        isConnected: () => true
    })
    return {
        contacts,
        async replace(...mutations: WaAppStateMutation[]) {
            replaced = true
            incoming = mutations
            await chat.sync()
            replaced = false
        },
        chat,
        agents,
        changes,
        sent,
        store,
        async sync(...mutations: WaAppStateMutation[]) {
            incoming = mutations
            await chat.sync()
        }
    }
}

test('agent SET preserves zero and missing device IDs, soft deletion differs from REMOVE', async () => {
    const { chat, sync, agents } = await fixture()
    await sync(mutation(agentIndex, { agentAction: { deviceId: 0, name: 'stored' } }))
    assert.deepEqual(await chat.getAgents(), [
        { id: 'a', deviceId: 0, name: 'Business', deleted: false, currentDevice: false }
    ])
    await sync(
        mutation(agentIndex, { agentAction: { name: 'A', isDeleted: true } }),
        mutation(agentIndex, {})
    )
    assert.deepEqual(await chat.getAgents(), [
        { id: 'a', deviceId: -1, name: 'A', deleted: true, currentDevice: false }
    ])
    await sync(mutation(agentIndex, null, 'remove'))
    assert.deepEqual(await chat.getAgents(), [])
    assert.equal(agents.length, 3)
    assert.deepEqual(agents[2], { agentId: 'a', agent: null })
})

test('snapshot orphan resolves on arrival, reassignment via PN replaces LID and both clear encodings work', async () => {
    const { chat, sync, changes, store } = await fixture()
    await sync({
        ...mutation(chatIndex, { chatAssignment: { deviceAgentId: 'a' } }),
        source: 'snapshot'
    })
    assert.equal(await chat.getChatAssignment(pn), null)
    assert.deepEqual(await chat.getAssignedChats('a'), [])
    assert.equal(changes.length, 0)
    await sync(mutation(agentIndex, { agentAction: { deviceId: 3 } }))
    assert.equal((await chat.getChatAssignment(pn))?.currentDevice, true)
    assert.deepEqual(await chat.getAssignedChats('a'), [lid])
    await sync(
        mutation(['deviceAgent', 'b'], { agentAction: {} }),
        mutation(['agentChatAssignment', pn], { chatAssignment: { deviceAgentId: 'b' } })
    )
    await sync(
        mutation(chatIndex, null, 'remove'),
        mutation(chatIndex, {}),
        mutation(['agentChatAssignment'], { chatAssignment: {} })
    )
    assert.equal((await chat.getChatAssignment(lid))?.id, 'b')
    assert.deepEqual(await chat.getAssignedChats('a'), [])
    await sync(mutation(chatIndex, { chatAssignment: { deviceAgentId: '' } }))
    assert.equal(await chat.getChatAssignment(pn), null)
    await sync(
        mutation(chatIndex, { chatAssignment: { deviceAgentId: 'a' } }),
        mutation(chatIndex, { chatAssignment: {} })
    )
    assert.equal(await chat.getChatAssignment(lid), null)
    assert.deepEqual(
        changes.map((event) => event.agentId),
        ['a', 'b', null, 'a', null]
    )
    await sync(
        mutation(chatIndex, { chatAssignment: { deviceAgentId: 'late' } }),
        mutation(chatIndex, { chatAssignment: {} }),
        mutation(['deviceAgent', 'late'], { agentAction: {} })
    )
    assert.deepEqual(await chat.getAssignedChats('late'), [])
    await store.clear()
    assert.deepEqual(await chat.getAgents(), [])
})

test('assignment writes use regular v7 SET with a normalized JID and an explicitly encoded empty string', async () => {
    const { chat, sync, sent } = await fixture()
    await sync(mutation(agentIndex, { agentAction: {} }))
    await assert.rejects(chat.assignChat(lid, ''), /agent ID/)
    await chat.assignChat('chat:3@lid', 'a')
    assert.equal((await chat.getChatAssignment(pn))?.id, 'a')
    await chat.unassignChat(lid)
    assert.equal(await chat.getChatAssignment(pn), null)
    assert.deepEqual(
        sent,
        ['a', ''].map((deviceAgentId) => ({
            collection: 'regular',
            operation: 'set',
            index: JSON.stringify(chatIndex),
            version: 7,
            timestamp: 1,
            value: { timestamp: 1, chatAssignment: { deviceAgentId } }
        }))
    )
    const clear = sent[1]
    assert.equal(clear.operation, 'set')
    assert.deepEqual(
        [
            ...proto.SyncActionValue.ChatAssignmentAction.encode(
                clear.value.chatAssignment ?? {}
            ).finish()
        ],
        [10, 0]
    )
})

test('failed uploads do not publish assignments or change lookups', async () => {
    const { chat, sync, changes } = await fixture(true)
    await sync(mutation(agentIndex, { agentAction: {} }))
    await assert.rejects(chat.assignChat(lid, 'a'), /upload failed/)
    assert.equal(await chat.getChatAssignment(lid), null)
    assert.equal(changes.length, 0)
})

test('the app-state facade preserves a provider-owned view on shutdown and clears it on logout', async () => {
    const provider = new WaAppStateMemoryStore(undefined, { maxCollectionEntries: 1 })
    const store = withAppStateLock(provider)
    provider.assignments.setAssignment(pn, 'a')
    provider.assignments.setAssignment(lid, 'b')
    assert.equal(provider.assignments.chats.size, 1)
    await store.destroy?.()
    assert.equal(provider.assignments.chats.get(lid), 'b')
    await withAppStateLock(provider).clear()
    assert.equal(provider.assignments.chats.size, 0)
})

const roster = mutation(agentIndex, { agentAction: {} })
const assign = (jid: string, deviceAgentId: string) =>
    mutation(['agentChatAssignment', jid], { chatAssignment: { deviceAgentId } })

test('a device-qualified contact alias matches and clears a bare chat', async () => {
    const { contacts, sync, chat } = await fixture(false, false)
    await sync(roster, assign(pn, 'a'))
    await contacts.upsert({ jid: lid, lid, phoneNumber: 'chat:0@s.whatsapp.net', lastUpdatedMs: 1 })
    assert.equal((await chat.getChatAssignment(lid))?.id, 'a')
    await sync(assign(lid, ''))
    assert.equal(await chat.getChatAssignment(pn), null)
})

for (const [first, last] of [
    [pn, lid],
    [lid, pn]
]) {
    for (const next of ['b', '']) {
        test('late mapping after ' + first + ' followed by ' + (next || 'clear'), async () => {
            const { contacts, sync, chat } = await fixture(false, false)
            await sync(
                roster,
                mutation(['deviceAgent', 'b'], { agentAction: {} }),
                assign(first, 'a'),
                assign(last, next)
            )
            await contacts.upsert({ jid: lid, lid, phoneNumber: pn, lastUpdatedMs: 1 })
            for (const jid of [pn, lid])
                assert.equal((await chat.getChatAssignment(jid))?.id ?? '', next)
            assert.deepEqual(await chat.getAssignedChats('a'), [])
            assert.deepEqual(await chat.getAssignedChats('b'), next ? [lid] : [])
        })
    }
}

test('empty replacement reports removals even when contact lookup throws', async () => {
    const { sync, replace, chat, changes, agents, contacts } = await fixture()
    await sync(roster, assign(pn, 'a'))
    contacts.getByJid = async () => {
        throw new Error('offline')
    }
    await replace()
    assert.deepEqual(await chat.getAgents(), [])
    assert.deepEqual(
        changes.map((event) => event.agentId),
        ['a', null]
    )
    assert.equal(agents.filter((event) => !event.agent).length, 1)
})

test('a restored assignment avoids a removal and explicit clears are reported once', async () => {
    const { sync, replace, changes, agents } = await fixture()
    await sync(roster, assign(pn, 'a'))
    await replace(roster, assign(lid, 'a'))
    assert.equal(changes.filter((event) => !event.agentId).length, 0)
    await replace(mutation(agentIndex, null, 'remove'), assign(pn, ''))
    assert.equal(changes.filter((event) => !event.agentId).length, 1)
    assert.equal(agents.filter((event) => !event.agent).length, 1)
})

type LegacyEvents = Omit<WaClientEventMap, 'agent_update' | 'chat_assignment_update'>
test('existing complete event maps still typecheck', () => {
    const accepts = (map: LegacyEvents): WaClientEventMap => map
    assert.equal(typeof accepts, 'function')
})

test('legacy regular cursor refreshes once across concurrent assignment reads', async () => {
    let calls = 0
    const options = {
        logger: createNoopLogger(),
        messageStore: new WaMessageMemoryStore(),
        mediaTransfer: {} as WaMediaTransferClient,
        serverClock: { nowMs: () => 1, nowSeconds: () => 0 },
        isConnected: () => true,
        loadAssignmentState: async () => ({ initialized: true }),
        appStateSync: {
            sync: async (input: WaAppStateSyncOptions) => {
                calls++
                assert.deepEqual(input.collections, ['regular'])
                return {
                    collections: [
                        {
                            collection: 'regular',
                            state: 'success',
                            replaced: true,
                            mutations: [roster, assign(lid, 'a')]
                        }
                    ]
                }
            }
        } as unknown as WaAppStateSyncClient
    }
    const chat = new WaAppStateMutationCoordinator(options)
    const [agents, agent, chats] = await Promise.all([
        chat.getAgents(),
        chat.getChatAssignment(lid),
        chat.getAssignedChats('a')
    ])
    assert.equal(calls, 1)
    assert.equal(agents.length, 1)
    assert.equal(agent?.id, 'a')
    assert.deepEqual(chats, [lid])
    await chat.getAgents()
    assert.equal(calls, 1)
})

function coordinator(
    sync: (options: WaAppStateSyncOptions) => Promise<unknown>,
    extra: Partial<ConstructorParameters<typeof WaAppStateMutationCoordinator>[0]> = {}
) {
    return new WaAppStateMutationCoordinator({
        logger: createNoopLogger(),
        messageStore: new WaMessageMemoryStore(),
        mediaTransfer: {} as WaMediaTransferClient,
        serverClock: { nowMs: () => 1, nowSeconds: () => 0 },
        isConnected: () => true,
        appStateSync: { sync } as unknown as WaAppStateSyncClient,
        ...extra
    })
}

test('a held-back upload stays out of the checkpoint and the view', async () => {
    const checkpoints: (string | undefined)[] = []
    const chat = coordinator(async (options) => {
        if (!options.pendingMutations?.length)
            return {
                collections: [{ collection: 'regular', state: 'success', mutations: [roster] }]
            }
        const page = {
            collection: 'regular',
            state: 'success',
            replaced: true,
            uploadDeferred: true,
            mutations: [roster]
        } as const
        checkpoints.push(await options.assignmentCheckpoint?.(page))
        await options.onPartialSync?.({ collections: [page] })
        throw new Error('offline')
    })
    await chat.sync()
    await assert.rejects(chat.assignChat(lid, 'a'), /offline/)
    assert.deepEqual(JSON.parse(checkpoints[0] ?? '').chats, [])
    assert.equal(await chat.getChatAssignment(lid), null)
})

test('an accepted write is delivered when a later page fails', async () => {
    const chat = coordinator(async (options) => {
        await options.onPartialSync?.({
            collections: [{ collection: 'regular', state: 'success', mutations: [roster] }]
        })
        throw new Error('offline')
    })
    await assert.rejects(chat.assignChat(lid, 'a'), /offline/)
    assert.equal((await chat.getChatAssignment(lid))?.id, 'a')
})

test('a replacement reports changed chats and survives a throwing listener', async () => {
    const changes: WaChatAssignmentUpdate[] = []
    const second = mutation(['deviceAgent', 'b'], { agentAction: {} })
    const snapshot = (entry: WaAppStateMutation): WaAppStateMutation => ({
        ...entry,
        source: 'snapshot'
    })
    const pages = [
        { mutations: [roster, second, assign('one@lid', 'a'), assign('two@lid', 'a')] },
        { replaced: true, mutations: [snapshot(second), snapshot(assign('one@lid', 'b'))] }
    ]
    const chat = coordinator(
        async () => ({
            collections: [{ collection: 'regular', state: 'success', ...pages.shift() }]
        }),
        {
            emitAgent: (event) => {
                if (!event.agent) throw new Error('listener')
            },
            emitAssignment: (event) => changes.push(event)
        }
    )
    await chat.sync()
    changes.length = 0
    await chat.sync()
    assert.deepEqual(changes, [
        { chatJid: 'one@lid', agentId: 'b' },
        { chatJid: 'two@lid', agentId: null }
    ])
})

test('reads wait for a replacement to finish', async () => {
    const contacts = new WaContactMemoryStore()
    let lookups = 0
    let holdAt = 0
    let started: () => void = () => undefined
    const reached = new Promise<void>((resolve) => (started = resolve))
    let release: () => void = () => undefined
    const held = new Promise<void>((resolve) => (release = resolve))
    const lookup = contacts.getByJid.bind(contacts)
    contacts.getByJid = async (jid) => {
        if (++lookups === holdAt) {
            started()
            await held
        }
        return lookup(jid)
    }
    const chat = coordinator(
        async () => ({
            collections: [
                {
                    collection: 'regular',
                    state: 'success',
                    replaced: true,
                    mutations: [assign(pn, 'a'), roster]
                }
            ]
        }),
        { contacts }
    )
    await chat.sync()
    holdAt = lookups + 1
    const second = chat.sync()
    await reached
    const agents = chat.getAgents()
    await new Promise((resolve) => setImmediate(resolve))
    release()
    await second
    assert.equal((await agents).length, 1)
})

test('the checkpoint keeps chats beyond the default view limit', async () => {
    const provider = new WaAppStateMemoryStore(undefined, { maxCollectionEntries: 60_000 })
    for (let index = 0; index < 50_001; index++)
        provider.assignments.setAssignment(`${index}@lid`, 'a')
    let saved = ''
    const chat = coordinator(
        async (options) => {
            const page = { collection: 'regular', state: 'success', mutations: [roster] } as const
            saved = (await options.assignmentCheckpoint?.(page)) ?? ''
            return { collections: [page] }
        },
        { assignments: provider.assignments }
    )
    await chat.sync()
    assert.equal(JSON.parse(saved).chats.length, 50_001)
})

const syncKey = {
    keyId: new Uint8Array(6).fill(1),
    keyData: new Uint8Array(32).fill(2),
    timestamp: 1
}

async function encodeSnapshot(entries: readonly WaAppStateMutation[]): Promise<Uint8Array> {
    const crypto = new WaAppStateCrypto()
    const records = await Promise.all(
        entries.map((entry) =>
            crypto.encryptMutation({
                ...syncKey,
                operation: proto.SyncdMutation.SyncdOperation.SET,
                index: entry.index,
                value: { timestamp: entry.timestamp, ...entry.value },
                version: 7
            })
        )
    )
    const hash = await crypto.ltHashAdd(
        APP_STATE_EMPTY_LT_HASH,
        records.map((record) => record.valueMac)
    )
    return proto.SyncdSnapshot.encode({
        version: { version: 6 },
        keyId: { id: syncKey.keyId },
        records: records.map((record) => ({
            index: { blob: record.indexMac },
            value: { blob: record.valueBlob },
            keyId: { id: syncKey.keyId }
        })),
        mac: await crypto.generateSnapshotMac(syncKey.keyData, hash, 6, 'regular')
    }).finish()
}

async function encodePatches(entries: readonly WaAppStateMutation[]): Promise<BinaryNode[]> {
    const crypto = new WaAppStateCrypto()
    const nodes: BinaryNode[] = []
    const current = new Map<string, Uint8Array>()
    let hash = APP_STATE_EMPTY_LT_HASH
    for (const [position, entry] of entries.entries()) {
        const version = position + 1
        const record = await crypto.encryptMutation({
            ...syncKey,
            operation: proto.SyncdMutation.SyncdOperation.SET,
            index: entry.index,
            value: { timestamp: entry.timestamp, ...entry.value },
            version: 7
        })
        const replaced = current.get(entry.index)
        const next = await crypto.ltHashSubtractThenAdd(
            hash,
            [record.valueMac],
            replaced ? [replaced] : []
        )
        hash = next.hash
        current.set(entry.index, record.valueMac)
        const snapshotMac = await crypto.generateSnapshotMac(
            syncKey.keyData,
            hash,
            version,
            'regular'
        )
        nodes.push({
            tag: 'patch',
            attrs: {},
            content: proto.SyncdPatch.encode({
                version: { version },
                keyId: { id: syncKey.keyId },
                snapshotMac,
                patchMac: await crypto.generatePatchMac(
                    syncKey.keyData,
                    snapshotMac,
                    [record.valueMac],
                    version,
                    'regular'
                ),
                mutations: [
                    {
                        operation: proto.SyncdMutation.SyncdOperation.SET,
                        record: {
                            index: { blob: record.indexMac },
                            value: { blob: record.valueBlob },
                            keyId: { id: syncKey.keyId }
                        }
                    }
                ]
            }).finish()
        })
    }
    return nodes
}

/** A session whose saved regular cursor predates assignments, over the real sync client. */
async function legacySession(
    input: {
        withKey?: boolean
        failFirstQuery?: boolean
        records?: readonly WaAppStateMutation[]
        asPatches?: boolean
        patchesPerPage?: number
        savedVersion?: number
        contacts?: WaContactMemoryStore
    } = {}
) {
    const store = new WaAppStateMemoryStore()
    if (input.withKey !== false) await store.upsertSyncKeys([syncKey])
    await store.setCollectionStates([
        {
            collection: 'regular',
            version: input.savedVersion ?? 5,
            hash: APP_STATE_EMPTY_LT_HASH,
            indexValueMap: new Map()
        }
    ])
    const records = input.records ?? [roster]
    const snapshot = await encodeSnapshot(records)
    const patches = input.asPatches ? await encodePatches(records) : []
    const events: unknown[] = []
    const requests: string[][] = []
    const missingKeys: number[] = []
    let markStarted: () => void = () => undefined
    const started = new Promise<void>((resolve) => (markStarted = resolve))
    let release: () => void = () => undefined
    const held = new Promise<void>((resolve) => (release = resolve))
    let version = 5
    const appStateSync = new WaAppStateSyncClient({
        logger: createNoopLogger(),
        store,
        serverClock: { nowMs: () => 1, nowSeconds: () => 0 },
        onMissingKeys: async (event) => {
            missingKeys.push(event.keyIds.length)
        },
        query: async (node) => {
            const sync = (node.content as readonly BinaryNode[])[0]
            const collections = sync.content as readonly BinaryNode[]
            requests.push(
                collections.map((entry) => entry.attrs.name + (entry.content ? ':patch' : ''))
            )
            if (requests.length === 1) {
                markStarted()
                await held
                if (input.failFirstQuery) throw new Error('query timeout')
            }
            return {
                tag: 'iq',
                attrs: { type: 'result' },
                content: [
                    {
                        tag: 'sync',
                        attrs: {},
                        content: collections.map(({ attrs }): BinaryNode => {
                            const regular = attrs.name === 'regular'
                            if (regular && input.asPatches) {
                                const from = Number(attrs.version)
                                const to = from + (input.patchesPerPage ?? patches.length)
                                return {
                                    tag: 'collection',
                                    attrs: {
                                        name: attrs.name,
                                        has_more_patches: String(to < patches.length)
                                    },
                                    content: [
                                        {
                                            tag: 'patches',
                                            attrs: {},
                                            content: patches.slice(from, to)
                                        }
                                    ]
                                }
                            }
                            return {
                                tag: 'collection',
                                attrs: {
                                    name: attrs.name,
                                    version: regular ? String(++version) : '1'
                                },
                                content:
                                    regular && attrs.return_snapshot === 'true'
                                        ? [
                                              {
                                                  tag: 'snapshot',
                                                  attrs: {},
                                                  content: proto.ExternalBlobReference.encode({
                                                      directPath: '/test',
                                                      mediaKey: new Uint8Array(32),
                                                      fileSha256: new Uint8Array(32),
                                                      fileEncSha256: new Uint8Array(32)
                                                  }).finish()
                                              }
                                          ]
                                        : []
                            }
                        })
                    }
                ]
            }
        }
    })
    const chat = coordinator(async () => undefined, {
        appStateSync,
        assignments: store.assignments,
        contacts: input.contacts,
        emitAgent: (event) => events.push(event),
        emitAssignment: (event) => events.push(event),
        emitMutation: (event) => events.push(event),
        loadAssignmentState: () => store.getCollectionState('regular'),
        mediaTransfer: {
            downloadAndDecrypt: async () => snapshot
        } as unknown as WaMediaTransferClient
    })
    return { store, chat, requests, missingKeys, events, started, release }
}

test('a write queued behind a failing read is still uploaded', async () => {
    const { chat, requests, started, release } = await legacySession({ failFirstQuery: true })
    const read = assert.rejects(chat.getAgents(), /query timeout/)
    await started
    const write = chat.assignChat(lid, 'a')
    release()
    await Promise.all([read, write])
    assert.deepEqual(requests, [['regular'], ['regular:patch']])
})

test('a full sync requested during an assignment refresh still covers every collection', async () => {
    const { chat, requests, started, release } = await legacySession()
    const read = chat.getAgents()
    await started
    const full = chat.sync()
    release()
    await read
    assert.equal((await full).collections.length, 5)
    assert.equal(requests[1].length, 5)
})

test('a refresh blocked by a missing key requests that key', async () => {
    const { chat, missingKeys, release } = await legacySession({ withKey: false })
    release()
    await assert.rejects(chat.getAgents(), /snapshot unavailable/)
    assert.deepEqual(missingKeys, [1])
})

test('a write queued behind a refresh keeps the refreshed checkpoint', async () => {
    const { chat, store, started, release } = await legacySession()
    const read = chat.getAgents()
    await started
    const write = chat.assignChat(lid, 'a')
    release()
    await Promise.all([read, write])
    const saved = JSON.parse((await store.getCollectionState('regular')).assignmentData ?? 'null')
    assert.equal(saved.agents.length, 1)
    assert.deepEqual(saved.chats, [[lid, 'a']])
})

test('a saved cursor at version zero is an empty view and needs no snapshot', async () => {
    const saved: (string | undefined)[] = []
    const chat = coordinator(
        async (options) => {
            assert.ok(!options.refreshAssignments)
            const page = { collection: 'regular', state: 'success', mutations: [roster] } as const
            saved.push(await options.assignmentCheckpoint?.(page))
            return { collections: [page] }
        },
        { loadAssignmentState: async () => ({ initialized: true, version: 0 }) }
    )
    assert.deepEqual(await chat.getAgents(), [])
    await chat.sync()
    assert.equal((await chat.getAgents()).length, 1)
    assert.equal(JSON.parse(saved[0] ?? 'null').agents.length, 1)
})

test('one sync looks each contact up once and an unrelated patch looks up none', async () => {
    let lookups = 0
    const contacts = new WaContactMemoryStore()
    contacts.getByJid = async () => {
        lookups += 1
        return null
    }
    const saved: (string | undefined)[] = []
    const pages = [
        { replaced: true, mutations: [roster, assign(pn, 'a'), assign('two@s.whatsapp.net', 'a')] },
        { mutations: [mutation(['quick_reply', '1'], {})] },
        { mutations: [assign(pn, '')] }
    ]
    const chat = coordinator(
        async (options) => {
            const page = { collection: 'regular', state: 'success', ...pages.shift() } as const
            saved.push(await options.assignmentCheckpoint?.(page))
            return { collections: [page] }
        },
        { contacts }
    )
    await chat.sync()
    assert.equal(lookups, 2)
    await chat.sync()
    assert.equal(lookups, 2)
    assert.equal(saved[1], saved[0])
    await chat.sync()
    assert.deepEqual(JSON.parse(saved[2] ?? 'null').chats, [
        ['two@s.whatsapp.net', 'a'],
        [pn, '']
    ])
})

test('a paged history replay stays silent up to the saved cursor and reports what is newer', async () => {
    const { chat, store, events, release } = await legacySession({
        records: [roster, assign(lid, 'a'), assign('two@lid', 'a'), assign('new@lid', 'a')],
        asPatches: true,
        patchesPerPage: 2,
        savedVersion: 3
    })
    release()
    assert.equal((await chat.getAgents()).length, 1)
    assert.deepEqual(await chat.getAssignedChats('a'), [lid, 'two@lid', 'new@lid'])
    assert.equal((await store.getCollectionState('regular')).version, 4)
    assert.deepEqual(
        events.map((event) => (event as { chatJid?: string }).chatJid),
        ['new@lid', 'new@lid']
    )
})

test('a contact mapped between two pages is used for the later one', async () => {
    const contacts = new WaContactMemoryStore()
    const changes: WaChatAssignmentUpdate[] = []
    let saved = ''
    const chat = coordinator(
        async (options) => {
            const page = { collection: 'regular', state: 'success' } as const
            const first = [roster, assign(pn, 'a')]
            await options.assignmentCheckpoint?.({ ...page, mutations: first })
            await contacts.upsert({ jid: lid, lid, phoneNumber: pn, lastUpdatedMs: 1 })
            const second = [assign(pn, '')]
            saved = (await options.assignmentCheckpoint?.({ ...page, mutations: second })) ?? ''
            return { collections: [{ ...page, mutations: [...first, ...second] }] }
        },
        { contacts, emitAssignment: (event) => changes.push(event) }
    )
    await chat.sync()
    assert.deepEqual(JSON.parse(saved).chats.at(-1), [lid, ''])
    assert.deepEqual(changes.at(-1), { chatJid: lid, agentId: null })
})

test('a logout discards the load and the checkpoint already in progress', async () => {
    let finishLoad: () => void = () => undefined
    const loading = new Promise<void>((resolve) => (finishLoad = resolve))
    const loaded = coordinator(async () => ({ collections: [] }), {
        loadAssignmentState: async () => {
            await loading
            const agent = { id: 'a', name: '', deviceId: 1, deleted: false }
            return {
                initialized: true,
                assignmentData: JSON.stringify({ agents: [agent], chats: [] })
            }
        }
    })
    const read = loaded.getAgents()
    loaded.resetAssignments()
    finishLoad()
    assert.deepEqual(await read, [])

    let checkpoint: string | undefined = 'unset'
    const syncing: WaAppStateMutationCoordinator = coordinator(async (options) => {
        const page = { collection: 'regular', state: 'success', mutations: [roster] } as const
        const pending = options.assignmentCheckpoint?.(page)
        syncing.resetAssignments()
        checkpoint = await pending
        return { collections: [page] }
    })
    await syncing.sync()
    assert.equal(checkpoint, undefined)
    assert.deepEqual(await syncing.getAgents(), [])
})

test('an unreadable saved view does not stop the sync', async () => {
    let refreshed = false
    const chat = coordinator(
        async (options) => {
            refreshed = options.refreshAssignments === true
            const replaced = refreshed
            return {
                collections: [
                    { collection: 'regular', state: 'success', replaced, mutations: [roster] }
                ]
            }
        },
        { loadAssignmentState: async () => ({ initialized: true, assignmentData: '{' }) }
    )
    await chat.sync()
    assert.equal((await chat.getAgents()).length, 1)
    assert.equal(refreshed, true)
})

test('assigning by PN writes the LID index when the contact is mapped', async () => {
    const { chat, sync, sent } = await fixture()
    await sync(roster)
    await chat.assignChat(pn, 'a')
    assert.equal(sent[0].index, JSON.stringify(chatIndex))
})

test('the newest record of a PN and LID pair wins whatever the snapshot order', async () => {
    const contacts = new WaContactMemoryStore()
    await contacts.upsert({ jid: lid, lid, phoneNumber: pn, lastUpdatedMs: 1 })
    const other = mutation(['deviceAgent', 'b'], { agentAction: {} })
    const { chat, release } = await legacySession({
        contacts,
        records: [
            roster,
            other,
            { ...assign(pn, 'b'), timestamp: 9 },
            { ...assign(lid, 'a'), timestamp: 2 }
        ]
    })
    release()
    assert.equal((await chat.getChatAssignment(lid))?.id, 'b')
    assert.deepEqual(await chat.getAssignedChats('a'), [])
})

test('a refresh accepts the full patch history in place of a snapshot, without events', async () => {
    const { chat, store, events, release } = await legacySession({
        records: [roster, assign(lid, 'a'), assign(lid, ''), assign(lid, 'a')],
        asPatches: true
    })
    release()
    assert.equal((await chat.getChatAssignment(lid))?.id, 'a')
    const saved = await store.getCollectionState('regular')
    assert.equal(saved.version, 4)
    assert.deepEqual(JSON.parse(saved.assignmentData ?? 'null').chats, [[lid, 'a']])
    assert.deepEqual(events, [])
})

test('losing the visible agent is reported as a cleared assignment', async () => {
    const { sync, changes } = await fixture()
    await sync(roster, assign(lid, 'a'), assign('other@lid', 'a'))
    changes.length = 0
    await sync(assign(lid, 'unknown'))
    await sync(mutation(agentIndex, null, 'remove'))
    assert.deepEqual(changes, [
        { chatJid: lid, agentId: null },
        { chatJid: 'other@lid', agentId: null }
    ])
})

test('a silent replacement reports renamed agents and new assignments, a bootstrap does not', async () => {
    const { replace, agents, changes } = await fixture()
    const silent = (entry: WaAppStateMutation): WaAppStateMutation => ({
        ...entry,
        source: 'snapshot'
    })
    const named = (name: string) => silent(mutation(agentIndex, { agentAction: { name } }))
    await replace(named('Desk'))
    assert.equal(agents.length + changes.length, 0)
    await replace(named('Sales'), silent(assign(lid, 'a')))
    assert.deepEqual(
        agents.map((event) => event.agent?.name),
        ['Sales']
    )
    assert.deepEqual(changes, [{ chatJid: lid, agentId: 'a' }])
})

test('one failing listener does not hide the other pending chats', async () => {
    const reported: string[] = []
    const chat = coordinator(
        async () => ({
            collections: [
                {
                    collection: 'regular',
                    state: 'success',
                    mutations: [assign('one@lid', 'a'), assign('two@lid', 'a'), roster]
                }
            ]
        }),
        {
            emitAssignment: ({ chatJid }) => {
                reported.push(chatJid)
                throw new Error('listener')
            }
        }
    )
    await chat.sync()
    assert.deepEqual(reported, ['one@lid', 'two@lid'])
})

test('an accepted collection is not uploaded again after another one fails', async () => {
    const uploads: string[][] = []
    const chat = coordinator(async (options) => {
        const pending = options.pendingMutations ?? []
        uploads.push(pending.map((entry) => entry.collection))
        if (uploads.length > 1)
            return {
                collections: (options.collections ?? []).map((collection) => ({
                    collection,
                    state: 'success'
                }))
            }
        await options.onPartialSync?.({
            collections: [{ collection: 'regular', state: 'success' }]
        })
        throw new Error('offline')
    })
    const results = await Promise.allSettled([
        chat.assignChat(lid, 'a'),
        chat.setChatLock(lid, true)
    ])
    assert.ok(results.some((result) => result.status === 'rejected'))
    await chat.flushMutations()
    assert.equal(uploads.flat().filter((collection) => collection === 'regular').length, 1)
})

test('a batch still resolving contacts cannot refill a cleared session', async () => {
    const contacts = new WaContactMemoryStore()
    let reached: () => void = () => undefined
    const lookingUp = new Promise<void>((resolve) => (reached = resolve))
    let release: () => void = () => undefined
    const held = new Promise<void>((resolve) => (release = resolve))
    contacts.getByJid = async () => {
        reached()
        await held
        return null
    }
    const store = withAppStateLock(new WaAppStateMemoryStore())
    const events: unknown[] = []
    const chat = coordinator(
        async () => ({
            collections: [
                { collection: 'regular', state: 'success', mutations: [roster, assign(pn, 'a')] }
            ]
        }),
        {
            contacts,
            assignments: store.assignments,
            emitAgent: (event) => events.push(event)
        }
    )
    const run = chat.sync()
    await lookingUp
    chat.resetAssignments()
    await store.clear()
    release()
    await run
    assert.deepEqual(await chat.getAgents(), [])
    assert.equal(events.length, 0)
})
