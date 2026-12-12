import assert from 'node:assert/strict'
import test from 'node:test'

import type { WaAppStateSyncClient } from '@appstate/sync/WaAppStateSyncClient'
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
        // The first lookup reads the old view. The second runs once it is emptied.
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
                    mutations: [assign(lid, 'a'), roster]
                }
            ]
        }),
        { contacts }
    )
    await chat.sync()
    holdAt = lookups + 2
    const second = chat.sync()
    await reached
    const agents = chat.getAgents()
    // Long enough for an unguarded read to return the emptied view.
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
