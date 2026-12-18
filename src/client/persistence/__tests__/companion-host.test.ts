import assert from 'node:assert/strict'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { createFileCompanionHostPersistence } from '@client/persistence/companion-host'

test('file persistence round-trips the epoch including companion key bytes', async () => {
    const path = join(tmpdir(), 'zapo-companion-host-persistence.test.json')
    await rm(path, { force: true })
    const persistence = createFileCompanionHostPersistence(path)

    assert.equal(await persistence.load(), null)

    await persistence.save({
        rawId: 8_675_309,
        currentKeyIndex: 2,
        companions: [
            {
                deviceJid: 'x:1@s.whatsapp.net',
                keyIndex: 1,
                companionIdentityPublicKey: new Uint8Array([1, 2, 3]),
                addedAtSeconds: 100
            },
            {
                deviceJid: 'x:2@s.whatsapp.net',
                keyIndex: 2,
                companionIdentityPublicKey: new Uint8Array([4, 5, 6]),
                addedAtSeconds: 200
            }
        ]
    })

    const loaded = await persistence.load()
    assert.ok(loaded)
    assert.equal(loaded.rawId, 8_675_309)
    assert.equal(loaded.currentKeyIndex, 2)
    assert.equal(loaded.companions.length, 2)
    assert.deepEqual([...loaded.companions[0].companionIdentityPublicKey], [1, 2, 3])
    assert.deepEqual([...loaded.companions[1].companionIdentityPublicKey], [4, 5, 6])
    assert.equal(loaded.companions[1].deviceJid, 'x:2@s.whatsapp.net')

    await rm(path, { force: true })
})

test('file persistence round-trips the coex products and omits them when there are none', async () => {
    const path = join(tmpdir(), 'zapo-companion-host-coex.test.json')
    await rm(path, { force: true })
    const persistence = createFileCompanionHostPersistence(path)
    const coexProducts = [
        { entrypoint: 1, productId: 'default', onboardingTs: 10, chatHistorySharedTs: 20 },
        { entrypoint: 9, productId: 'default', onboardingTs: 30, chatHistorySharedTs: 0 }
    ]

    await persistence.save({ rawId: 1, currentKeyIndex: 0, companions: [], coexProducts })
    assert.deepEqual((await persistence.load())?.coexProducts, coexProducts)

    await persistence.save({ rawId: 1, currentKeyIndex: 0, companions: [] })
    const withoutCoex = await persistence.load()
    assert.ok(withoutCoex)
    assert.equal('coexProducts' in withoutCoex, false)

    await rm(path, { force: true })
})

test('file persistence keeps the hosted marker and reads records saved before it existed', async () => {
    const path = join(tmpdir(), 'zapo-companion-host-persistence-hosted.test.json')
    await rm(path, { force: true })
    const persistence = createFileCompanionHostPersistence(path)

    await persistence.save({
        rawId: 1,
        currentKeyIndex: 2,
        companions: [
            {
                deviceJid: 'x:1@s.whatsapp.net',
                keyIndex: 1,
                companionIdentityPublicKey: new Uint8Array([1]),
                addedAtSeconds: 1
            },
            {
                deviceJid: 'x:99@hosted',
                keyIndex: 2,
                companionIdentityPublicKey: new Uint8Array([2]),
                addedAtSeconds: 2,
                hosted: true,
                platformType: 23
            }
        ]
    })

    const loaded = await persistence.load()
    assert.ok(loaded)
    assert.equal(loaded.companions[0].hosted, undefined)
    assert.equal(loaded.companions[0].platformType, undefined)
    assert.equal(loaded.companions[1].hosted, true)
    assert.equal(loaded.companions[1].platformType, 23)

    await rm(path, { force: true })
})

test('file persistence round-trips the pending transition and omits it once it is over', async () => {
    const path = join(tmpdir(), 'zapo-companion-host-pending-transition.test.json')
    await rm(path, { force: true })
    const persistence = createFileCompanionHostPersistence(path)
    const pendingTransition = {
        reason: 'e2ee_transition',
        coexToken: 'token-1',
        keepCoexProducts: false
    } as const

    await persistence.save({ rawId: 1, currentKeyIndex: 0, companions: [], pendingTransition })
    assert.deepEqual((await persistence.load())?.pendingTransition, pendingTransition)

    await persistence.save({ rawId: 1, currentKeyIndex: 0, companions: [] })
    const finished = await persistence.load()
    assert.ok(finished)
    assert.equal('pendingTransition' in finished, false)

    await rm(path, { force: true })
})
