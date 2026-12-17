import assert from 'node:assert/strict'
import test from 'node:test'

import { applyContactUsernames, collectMexUsernameUpdates } from '@client/persistence/username'
import type { WaMexNotificationEvent } from '@client/types'
import type { WaContactUpsert, WaStoredContactRecord } from '@store/contracts/contact.store'
import { WaContactMemoryStore } from '@store/memory/contact.store'

async function applyTo(
    seed: readonly WaStoredContactRecord[],
    updates: Parameters<typeof applyContactUsernames>[1]
): Promise<WaContactUpsert[]> {
    const contactStore = new WaContactMemoryStore()
    await contactStore.upsertBatch(seed)
    const writes: WaContactUpsert[] = []
    await applyContactUsernames(
        { contactStore, persistContact: (record) => writes.push(record) },
        updates
    )
    return writes
}

test('applyContactUsernames sets a handle on a lid without reading the store', async () => {
    const writes = await applyTo([], [{ jid: '1@lid', username: 'alice' }])
    assert.equal(writes.length, 1)
    assert.equal(writes[0].jid, '1@lid')
    assert.equal(writes[0].username, 'alice')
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
