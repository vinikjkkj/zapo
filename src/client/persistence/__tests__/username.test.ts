import assert from 'node:assert/strict'
import test from 'node:test'

import {
    applyContactUsernames,
    collectMexUsernameUpdates,
    createContactUsernameWriter
} from '@client/persistence/username'
import type { WaMexNotificationEvent } from '@client/types'
import { createNoopLogger } from '@infra/log/types'
import type { WaContactUpsert, WaStoredContactRecord } from '@store/contracts/contact.store'
import { WaContactMemoryStore } from '@store/memory/contact.store'

async function applyTo(
    seed: readonly WaStoredContactRecord[],
    updates: Parameters<typeof applyContactUsernames>[1]
): Promise<WaContactUpsert[] & { reads: number; flushes: number }> {
    const contactStore = new WaContactMemoryStore()
    await contactStore.upsertBatch(seed)
    const writes = Object.assign([] as WaContactUpsert[], { reads: 0, flushes: 0 })
    const getByJid = contactStore.getByJid.bind(contactStore)
    contactStore.getByJid = async (jid) => {
        writes.reads += 1
        return getByJid(jid)
    }
    await applyContactUsernames(
        {
            contactStore,
            persistContact: (record) => writes.push(record),
            flushContacts: async () => {
                writes.flushes += 1
                return { remaining: 0 }
            }
        },
        updates
    )
    return writes
}

test('applyContactUsernames sets a handle on a lid without reading the store', async () => {
    const writes = await applyTo(
        [],
        [
            { jid: '1@lid', username: 'alice' },
            { jid: '2@lid', username: 'bob', phoneNumber: '5522@s.whatsapp.net' }
        ]
    )
    assert.deepEqual(
        writes.map((record) => [record.jid, record.username, record.phoneNumber]),
        [
            ['1@lid', 'alice', undefined],
            ['2@lid', 'bob', '5522@s.whatsapp.net']
        ]
    )
    assert.equal(writes.reads, 0)
    assert.equal(writes.flushes, 0)
})

/**
 * A contact store behind a write-behind queue: writes wait in `queued` until a
 * flush, and a stalled queue keeps them there.
 */
function queuedStore() {
    const contactStore = new WaContactMemoryStore()
    const state = { queued: [] as WaContactUpsert[], stalled: false, flushes: 0 }
    return {
        contactStore,
        state,
        options: {
            contactStore,
            persistContact: (record: WaContactUpsert) => {
                state.queued.push(record)
            },
            flushContacts: async () => {
                state.flushes += 1
                if (state.stalled) return { remaining: state.queued.length }
                await contactStore.upsertBatch(state.queued.splice(0))
                return { remaining: 0 }
            }
        }
    }
}

test('applyContactUsernames reads after the queued writes, its own included', async () => {
    const { contactStore, state, options } = queuedStore()
    // A handle still in the write-behind queue: the store only sees it after a flush.
    state.queued.push({
        jid: '1@lid',
        phoneNumber: '5511@s.whatsapp.net',
        username: 'a',
        lastUpdatedMs: 1
    })
    const deferred = await applyContactUsernames(options, [
        { jid: '5511@s.whatsapp.net', username: 'b' },
        { jid: '1@lid', username: null }
    ])
    assert.deepEqual(deferred, [])
    assert.equal(state.flushes, 2)
    assert.deepEqual(
        state.queued.map((record) => [record.jid, record.username]),
        [['1@lid', null]]
    )
    await options.flushContacts()
    assert.equal((await contactStore.getByJid('1@lid'))?.username, undefined)
})

test('contact username writer keeps a phone-number set made while the queue is stalled', async () => {
    const { contactStore, state, options } = queuedStore()
    state.queued.push({
        jid: '1@lid',
        phoneNumber: '5511@s.whatsapp.net',
        username: 'old',
        lastUpdatedMs: 1
    })
    state.stalled = true
    const flushContacts = options.flushContacts
    let calls = 0
    const writer = createContactUsernameWriter({
        ...options,
        deleteRetryDelayMs: 1,
        flushContacts: async () => {
            calls += 1
            if (calls > 2) state.stalled = false
            return flushContacts()
        },
        logger: createNoopLogger()
    })
    writer.write([{ jid: '5511@s.whatsapp.net', username: 'new' }])
    await writer.drain(1_000)
    await flushContacts()
    assert.equal((await contactStore.getByJid('1@lid'))?.username, 'new')
})

test('contact username writer drain backs off when every store read fails', async () => {
    const { contactStore, options } = queuedStore()
    let reads = 0
    contactStore.getByJid = async () => {
        reads += 1
        throw new Error('store down')
    }
    let warnings = 0
    const logger = { ...createNoopLogger(), warn: () => void (warnings += 1) }
    const writer = createContactUsernameWriter({
        ...options,
        deleteRetryDelayMs: 50,
        logger
    })
    writer.write([{ jid: '1@lid', username: null }])
    await writer.drain(200)
    // The first attempt, one immediate retry, then one per 50 ms delay.
    assert.ok(reads >= 2 && reads <= 8, `reads: ${reads}`)
    assert.ok(warnings <= 2 * reads + 2, `warnings: ${warnings}`)
})

test('applyContactUsernames defers a delete while the contact queue is stalled', async () => {
    const { contactStore, state, options } = queuedStore()
    state.queued.push({
        jid: '1@lid',
        phoneNumber: '5511@s.whatsapp.net',
        username: 'a',
        lastUpdatedMs: 1
    })
    state.stalled = true
    let reads = 0
    const getByJid = contactStore.getByJid.bind(contactStore)
    contactStore.getByJid = async (jid) => {
        reads += 1
        return getByJid(jid)
    }
    const deferred = await applyContactUsernames(options, [{ jid: '1@lid', username: null }])
    assert.deepEqual(deferred, [{ jid: '1@lid', username: null }])
    assert.equal(reads, 0)
    assert.equal(state.queued.length, 1)
})

test('contact username writer retries a deferred delete once the queue drains', async () => {
    const { contactStore, state, options } = queuedStore()
    state.queued.push({
        jid: '1@lid',
        phoneNumber: '5511@s.whatsapp.net',
        username: 'a',
        lastUpdatedMs: 1
    })
    state.stalled = true
    const flushContacts = options.flushContacts
    let calls = 0
    const writer = createContactUsernameWriter({
        ...options,
        flushContacts: async () => {
            calls += 1
            // The first batch cannot decide; the queue drains before the retry.
            if (calls > 2) state.stalled = false
            return flushContacts()
        },
        logger: createNoopLogger()
    })
    writer.write([{ jid: '1@lid', username: null }])
    await writer.drain(1_000)
    assert.ok(calls > 2)
    await flushContacts()
    assert.equal((await contactStore.getByJid('1@lid'))?.username, undefined)
})

test('contact username writer keeps a deferred delete until the queue drains', async () => {
    const { contactStore, state, options } = queuedStore()
    state.queued.push({
        jid: '1@lid',
        phoneNumber: '5511@s.whatsapp.net',
        username: 'a',
        lastUpdatedMs: 1
    })
    state.stalled = true
    const flushContacts = options.flushContacts
    let calls = 0
    const writer = createContactUsernameWriter({
        ...options,
        deleteRetryDelayMs: 1,
        flushContacts: async () => {
            calls += 1
            // Two flushes per attempt: recover only after ten attempts, well past
            // the old limit of three retries.
            if (calls > 20) state.stalled = false
            return flushContacts()
        },
        logger: createNoopLogger()
    })
    writer.write([{ jid: '1@lid', username: null }])
    await writer.drain(5_000)
    assert.ok(calls > 20)
    await flushContacts()
    assert.equal((await contactStore.getByJid('1@lid'))?.username, undefined)
})

test('contact username writer drops kept deletes when draining runs out of time', async () => {
    const { contactStore, state, options } = queuedStore()
    state.queued.push({
        jid: '1@lid',
        phoneNumber: '5511@s.whatsapp.net',
        username: 'a',
        lastUpdatedMs: 1
    })
    state.stalled = true
    const writer = createContactUsernameWriter({
        ...options,
        deleteRetryDelayMs: 1,
        logger: createNoopLogger()
    })
    writer.write([{ jid: '1@lid', username: null }])
    await writer.drain(50)
    state.stalled = false
    await options.flushContacts()
    // Nothing is retried after the drain gave up.
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.deepEqual(state.queued, [])
    assert.equal((await contactStore.getByJid('1@lid'))?.username, 'a')
})

test('contact username writer drops a deferred delete superseded by a newer update', async () => {
    const { contactStore, state, options } = queuedStore()
    state.queued.push({
        jid: '1@lid',
        phoneNumber: '5511@s.whatsapp.net',
        username: 'a',
        lastUpdatedMs: 1
    })
    state.stalled = true
    const flushContacts = options.flushContacts
    let calls = 0
    const writer = createContactUsernameWriter({
        ...options,
        flushContacts: async () => {
            calls += 1
            return flushContacts()
        },
        logger: createNoopLogger()
    })
    writer.write([{ jid: '1@lid', username: null }])
    writer.write([{ jid: '1@lid', username: 'new' }])
    await writer.drain(1_000)
    // Both calls are the first batch's flush attempts; the superseded retry never ran.
    assert.equal(calls, 2)
    state.stalled = false
    await flushContacts()
    assert.equal((await contactStore.getByJid('1@lid'))?.username, 'new')
})

test('contact username writer applies batches in arrival order', async () => {
    const { contactStore, options } = queuedStore()
    await contactStore.upsert({
        jid: '1@lid',
        phoneNumber: '5511@s.whatsapp.net',
        username: 'a',
        lastUpdatedMs: 1
    })
    let releaseRead: () => void = () => undefined
    const readGate = new Promise<void>((resolve) => {
        releaseRead = resolve
    })
    const getByJid = contactStore.getByJid.bind(contactStore)
    contactStore.getByJid = async (jid) => {
        await readGate
        return getByJid(jid)
    }
    const writer = createContactUsernameWriter({ ...options, logger: createNoopLogger() })
    writer.write([{ jid: '1@lid', username: null }])
    writer.write([{ jid: '1@lid', username: 'later' }])
    releaseRead()
    await writer.drain(1_000)
    await options.flushContacts()
    assert.equal((await getByJid('1@lid'))?.username, 'later')
})

test('contact username writer keeps going after a batch whose store read throws', async () => {
    const { contactStore, options } = queuedStore()
    await contactStore.upsert({ jid: '5511@s.whatsapp.net', lastUpdatedMs: 1 })
    const getByJid = contactStore.getByJid.bind(contactStore)
    let failed = false
    contactStore.getByJid = async (jid) => {
        if (jid === '5599@s.whatsapp.net' && !failed) {
            failed = true
            throw new Error('store down')
        }
        return getByJid(jid)
    }
    const writer = createContactUsernameWriter({ ...options, logger: createNoopLogger() })
    writer.write([{ jid: '5599@s.whatsapp.net', username: 'x' }])
    writer.write([{ jid: '5511@s.whatsapp.net', username: 'y' }])
    await writer.drain(1_000)
    await options.flushContacts()
    assert.equal((await getByJid('5511@s.whatsapp.net'))?.username, 'y')
})

test('contact username writer retries the deletes of a batch that failed part way', async () => {
    const { contactStore, state, options } = queuedStore()
    for (const n of [1, 2]) {
        state.queued.push({
            jid: `${n}@lid`,
            phoneNumber: `55${n}@s.whatsapp.net`,
            username: `old${n}`,
            lastUpdatedMs: 1
        })
    }
    const flushContacts = options.flushContacts
    let calls = 0
    const writer = createContactUsernameWriter({
        ...options,
        deleteRetryDelayMs: 1,
        flushContacts: async () => {
            calls += 1
            // 1@lid is deferred on a stalled queue, then the flush for 2@lid fails.
            if (calls <= 2) return { remaining: 1 }
            if (calls === 3) throw new Error('store down')
            return flushContacts()
        },
        logger: createNoopLogger()
    })
    writer.write([
        { jid: '1@lid', username: null },
        { jid: '2@lid', username: null }
    ])
    await writer.drain(1_000)
    await flushContacts()
    assert.equal((await contactStore.getByJid('1@lid'))?.username, undefined)
    assert.equal((await contactStore.getByJid('2@lid'))?.username, undefined)
})

test('contact username writer stops flushing and reading once a drain cancels it', async () => {
    const { contactStore, options } = queuedStore()
    let reads = 0
    contactStore.getByJid = async () => {
        reads += 1
        return null
    }
    let flushes = 0
    let releaseFlush: () => void = () => undefined
    const flushGate = new Promise<void>((resolve) => {
        releaseFlush = resolve
    })
    const writer = createContactUsernameWriter({
        ...options,
        flushContacts: async () => {
            flushes += 1
            await flushGate
            return { remaining: 0 }
        },
        logger: createNoopLogger()
    })
    writer.write([
        { jid: '1@lid', username: null },
        { jid: '2@lid', username: null },
        { jid: '5511@s.whatsapp.net', username: 'x' }
    ])
    await writer.drain(20)
    releaseFlush()
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(flushes, 1)
    assert.equal(reads, 0)
})

test('contact username writer cancels running work when the drain runs out of time', async () => {
    const { contactStore, state, options } = queuedStore()
    await contactStore.upsert({
        jid: '1@lid',
        phoneNumber: '5511@s.whatsapp.net',
        username: 'a',
        lastUpdatedMs: 1
    })
    const getByJid = contactStore.getByJid.bind(contactStore)
    let releaseRead: () => void = () => undefined
    const readGate = new Promise<void>((resolve) => {
        releaseRead = resolve
    })
    contactStore.getByJid = async (jid) => {
        await readGate
        return getByJid(jid)
    }
    const writer = createContactUsernameWriter({ ...options, logger: createNoopLogger() })
    writer.write([{ jid: '1@lid', username: null }])
    writer.write([{ jid: '2@lid', username: 'queued' }])
    await writer.drain(20)
    // The stuck read finishes after shutdown gave up: nothing it or the queued
    // batch would write may land.
    releaseRead()
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.deepEqual(state.queued, [])
    // A write after the drain still applies.
    writer.write([{ jid: '3@lid', username: 'fresh' }])
    await writer.drain(1_000)
    assert.deepEqual(
        (state.queued as WaContactUpsert[]).map((record) => [record.jid, record.username]),
        [['3@lid', 'fresh']]
    )
})

test('contact username writer keeps deletes when slow flushes outlast the batch timeout', async () => {
    const { contactStore, state, options } = queuedStore()
    for (const n of [1, 2, 3, 4]) {
        state.queued.push({
            jid: `${n}@lid`,
            phoneNumber: `55${n}@s.whatsapp.net`,
            username: `old${n}`,
            lastUpdatedMs: 1
        })
    }
    state.stalled = true
    const flushContacts = options.flushContacts
    const writer = createContactUsernameWriter({
        ...options,
        // Each stalled flush takes longer than a whole batch may run.
        flushContacts: async () => {
            if (state.stalled) await new Promise((resolve) => setTimeout(resolve, 30))
            return flushContacts()
        },
        logger: createNoopLogger(),
        batchTimeoutMs: 20,
        deleteRetryDelayMs: 1
    })
    writer.write([
        { jid: '1@lid', username: null },
        { jid: '2@lid', username: null },
        { jid: '3@lid', username: null },
        { jid: '4@lid', username: null }
    ])
    // A newer set during the stall replaces the pending delete for 3@lid.
    await new Promise((resolve) => setTimeout(resolve, 40))
    writer.write([{ jid: '3@lid', username: 'newer' }])
    setTimeout(() => {
        state.stalled = false
    }, 150)
    await writer.drain(3_000)
    // Let any abandoned flush or read finish: its writes are cancelled.
    await new Promise((resolve) => setTimeout(resolve, 80))
    await flushContacts()
    assert.deepEqual(
        await Promise.all(
            ['1@lid', '2@lid', '3@lid', '4@lid'].map(
                async (jid) => (await contactStore.getByJid(jid))?.username
            )
        ),
        [undefined, undefined, 'newer', undefined]
    )
})

test('contact username writer retries a timed-out batch and cancels its late writes', async () => {
    const { contactStore, options } = queuedStore()
    await contactStore.upsertBatch([
        { jid: '1@lid', phoneNumber: '5511@s.whatsapp.net', username: 'a', lastUpdatedMs: 1 },
        { jid: '2@lid', phoneNumber: '5522@s.whatsapp.net', username: 'b', lastUpdatedMs: 1 }
    ])
    const getByJid = contactStore.getByJid.bind(contactStore)
    const slowOnce = new Set(['1@lid', '2@lid'])
    contactStore.getByJid = async (jid) => {
        if (slowOnce.delete(jid)) await new Promise((resolve) => setTimeout(resolve, 50))
        return getByJid(jid)
    }
    const writer = createContactUsernameWriter({
        ...options,
        logger: createNoopLogger(),
        batchTimeoutMs: 10,
        deleteRetryDelayMs: 1
    })
    // Both deletes time out on a slow read. The first is retried and lands; the
    // second is replaced by a newer set that its late write must not overwrite.
    writer.write([{ jid: '1@lid', username: null }])
    writer.write([{ jid: '2@lid', username: null }])
    writer.write([{ jid: '2@lid', username: 'newer' }])
    await writer.drain(1_000)
    // Let the abandoned reads finish: their writes are cancelled.
    await new Promise((resolve) => setTimeout(resolve, 80))
    await options.flushContacts()
    assert.equal((await getByJid('1@lid'))?.username, undefined)
    assert.equal((await getByJid('2@lid'))?.username, 'newer')
})

test('applyContactUsernames writes a phone-number update to its lid-canonical row', async () => {
    const writes = await applyTo(
        [{ jid: '1@lid', phoneNumber: '5511@s.whatsapp.net', username: 'old', lastUpdatedMs: 1 }],
        [
            { jid: '5511@s.whatsapp.net', username: 'alice' },
            { jid: '5522@s.whatsapp.net', username: 'bob' }
        ]
    )
    assert.deepEqual(
        writes.map((record) => [record.jid, record.username]),
        // A phone number with no stored contact creates no row.
        [['1@lid', 'alice']]
    )
})

test('applyContactUsernames deletes only when the phone number is known', async () => {
    const writes = await applyTo(
        [
            { jid: '1@lid', phoneNumber: '5511@s.whatsapp.net', username: 'a', lastUpdatedMs: 1 },
            { jid: '2@lid', username: 'b', lastUpdatedMs: 1 },
            { jid: '5533@s.whatsapp.net', username: 'c', lastUpdatedMs: 1 },
            { jid: '4@lid', phoneNumber: '5544@s.whatsapp.net', lastUpdatedMs: 1 }
        ],
        [
            { jid: '1@lid', username: null },
            { jid: '2@lid', username: null },
            { jid: '5533@s.whatsapp.net', username: null },
            { jid: '4@lid', username: null },
            { jid: '5@lid', username: null }
        ]
    )
    assert.deepEqual(
        writes.map((record) => [record.jid, record.username]),
        [
            ['1@lid', null],
            ['5533@s.whatsapp.net', null]
        ]
    )
})

function mexEvent(fields: Record<string, unknown>): WaMexNotificationEvent {
    return {
        rawNode: { tag: 'notification', attrs: {} },
        errors: [],
        ...fields
    } as unknown as WaMexNotificationEvent
}

test('collectMexUsernameUpdates routes username notifications by kind', () => {
    assert.deepEqual(
        collectMexUsernameUpdates(
            mexEvent({ kind: 'username_set', username: '@alice', lidJid: '1@lid' }),
            null
        ),
        [{ jid: '1@lid', username: 'alice' }]
    )
    assert.deepEqual(
        collectMexUsernameUpdates(
            mexEvent({ kind: 'username_delete', lidJid: '1@lid', displayName: null }),
            null
        ),
        [{ jid: '1@lid', username: null }]
    )
    assert.deepEqual(
        collectMexUsernameUpdates(
            mexEvent({ kind: 'username_set', username: 'alice', lidJid: '5511@s.whatsapp.net' }),
            null
        ),
        []
    )
    assert.deepEqual(
        collectMexUsernameUpdates(
            mexEvent({ kind: 'username_update_hint', contactHash: 'h' }),
            null
        ),
        []
    )
})

test('collectMexUsernameUpdates drops malformed jids and empty handles', () => {
    for (const lidJid of ['', 'not-a-jid', '1:x@lid']) {
        assert.deepEqual(
            collectMexUsernameUpdates(
                mexEvent({ kind: 'username_set', username: 'a', lidJid }),
                null
            ),
            []
        )
        assert.deepEqual(
            collectMexUsernameUpdates(
                mexEvent({ kind: 'username_delete', lidJid, displayName: null }),
                null
            ),
            []
        )
    }
    assert.deepEqual(
        collectMexUsernameUpdates(
            mexEvent({ kind: 'username_set', username: '@', lidJid: '1@lid' }),
            null
        ),
        []
    )
    assert.deepEqual(
        collectMexUsernameUpdates(
            mexEvent({
                kind: 'own_username_sync',
                ownLidJid: '9@lid',
                username: '@',
                state: null,
                pin: null
            }),
            '9@lid'
        ),
        []
    )
})

test('collectMexUsernameUpdates applies the own sync only for the own lid and a handle', () => {
    const sync = (ownLidJid: string, username: string | null) =>
        mexEvent({ kind: 'own_username_sync', ownLidJid, username, state: null, pin: null })

    assert.deepEqual(collectMexUsernameUpdates(sync('9@lid', 'me'), '9:3@lid'), [
        { jid: '9@lid', username: 'me' }
    ])
    assert.deepEqual(collectMexUsernameUpdates(sync('8@lid', 'me'), '9:3@lid'), [])
    assert.deepEqual(collectMexUsernameUpdates(sync('9@lid', null), '9:3@lid'), [])
    assert.deepEqual(collectMexUsernameUpdates(sync('9@lid', 'me'), null), [])
})
