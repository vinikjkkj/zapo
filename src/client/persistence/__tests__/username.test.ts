import assert from 'node:assert/strict'
import test from 'node:test'

import { applyContactUsernames, collectMexUsernameUpdates } from '@client/persistence/username'
import type { WaMexNotificationEvent } from '@client/types'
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

test('applyContactUsernames flushes queued contact writes once before reading', async () => {
    const contactStore = new WaContactMemoryStore()
    const queued: WaContactUpsert[] = []
    const writes: WaContactUpsert[] = []
    // A handle still in the write-behind queue: the store only sees it after a flush.
    queued.push({
        jid: '1@lid',
        phoneNumber: '5511@s.whatsapp.net',
        username: 'a',
        lastUpdatedMs: 1
    })
    let flushes = 0
    await applyContactUsernames(
        {
            contactStore,
            persistContact: (record) => writes.push(record),
            flushContacts: async () => {
                flushes += 1
                await contactStore.upsertBatch(queued.splice(0))
            }
        },
        [
            { jid: '1@lid', username: null },
            { jid: '5511@s.whatsapp.net', username: 'b' }
        ]
    )
    assert.equal(flushes, 1)
    assert.deepEqual(
        writes.map((record) => [record.jid, record.username]),
        [
            ['1@lid', null],
            ['1@lid', 'b']
        ]
    )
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
        [
            ['1@lid', 'alice'],
            ['5522@s.whatsapp.net', 'bob']
        ]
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
