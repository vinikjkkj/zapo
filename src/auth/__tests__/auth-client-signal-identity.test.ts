import assert from 'node:assert/strict'
import test from 'node:test'

import type { WaAuthCredentials } from '@auth/types'
import { WaAuthClient } from '@auth/WaAuthClient'
import { createNoopLogger } from '@infra/log/types'
import { generateRegistrationInfo, generateSignedPreKey } from '@signal'
import { WaPreKeyMemoryStore } from '@store/memory/pre-key.store'
import { WaSignalMemoryStore } from '@store/memory/signal.store'
import { uint8Equal } from '@util/bytes'

test('persistSignalIdentity swaps the identity in credentials and the signal store', async () => {
    const state: { saved: WaAuthCredentials | null } = { saved: null }
    const signalStore = new WaSignalMemoryStore()
    const preKeyStore = new WaPreKeyMemoryStore()
    const client = new WaAuthClient(
        { deviceBrowser: 'Chrome', deviceOsDisplayName: 'Windows' },
        {
            logger: createNoopLogger(),
            authStore: {
                load: () => Promise.resolve(state.saved),
                save: (credentials) => {
                    state.saved = credentials
                    return Promise.resolve()
                },
                clear: () => Promise.resolve()
            },
            signalStore,
            preKeyStore,
            socket: {
                sendNode: () => Promise.resolve(),
                query: () => Promise.resolve({ tag: 'iq', attrs: { type: 'result' } })
            }
        }
    )
    const created = await client.loadOrCreateCredentials()
    await client.persistServerHasPreKeys(true)

    const registrationInfo = await generateRegistrationInfo()
    const signedPreKey = await generateSignedPreKey(1, registrationInfo.identityKeyPair.privKey)
    await client.persistSignalIdentity(registrationInfo, signedPreKey)

    const current = client.getCurrentCredentials()
    assert.ok(current)
    assert.equal(current.registrationInfo.registrationId, registrationInfo.registrationId)
    assert.equal(
        uint8Equal(
            current.registrationInfo.identityKeyPair.pubKey,
            created.registrationInfo.identityKeyPair.pubKey
        ),
        false
    )
    assert.equal(
        current.serverHasPreKeys,
        false,
        'the server holds no prekeys for the new identity'
    )
    assert.equal(state.saved?.registrationInfo.registrationId, registrationInfo.registrationId)

    const mirrored = await signalStore.getRegistrationInfo()
    assert.equal(mirrored?.registrationId, registrationInfo.registrationId)
    assert.equal((await signalStore.getSignedPreKey())?.keyId, signedPreKey.keyId)
    assert.equal(await preKeyStore.getServerHasPreKeys(), false)
})

test('mirrorSignalIdentity saves a rotated identity whose save failed before it mirrors it', async () => {
    const saved: { current: WaAuthCredentials | null } = { current: null }
    let failing = false
    const signalStore = new WaSignalMemoryStore()
    const client = new WaAuthClient(
        { deviceBrowser: 'Chrome', deviceOsDisplayName: 'Windows' },
        {
            logger: createNoopLogger(),
            authStore: {
                load: () => Promise.resolve(saved.current),
                save: (credentials) => {
                    if (failing) {
                        return Promise.reject(new Error('disk full'))
                    }
                    saved.current = credentials
                    return Promise.resolve()
                },
                clear: () => Promise.resolve()
            },
            signalStore,
            preKeyStore: new WaPreKeyMemoryStore(),
            socket: {
                sendNode: () => Promise.resolve(),
                query: () => Promise.resolve({ tag: 'iq', attrs: { type: 'result' } })
            }
        }
    )
    await client.loadOrCreateCredentials()
    const registrationInfo = await generateRegistrationInfo()
    const signedPreKey = await generateSignedPreKey(1, registrationInfo.identityKeyPair.privKey)

    failing = true
    await assert.rejects(
        () => client.persistSignalIdentity(registrationInfo, signedPreKey),
        /disk full/
    )
    await assert.rejects(() => client.mirrorSignalIdentity(), /disk full/)

    failing = false
    await client.mirrorSignalIdentity()

    assert.equal(
        saved.current?.registrationInfo.registrationId,
        registrationInfo.registrationId,
        'a restart loads the identity the stores hold'
    )
    assert.equal(
        (await signalStore.getRegistrationInfo())?.registrationId,
        registrationInfo.registrationId
    )
})

test('mirrorSignalIdentity repairs a mirror a failed write left on the previous identity', async () => {
    const saved: { current: WaAuthCredentials | null } = { current: null }
    const signalStore = new WaSignalMemoryStore()
    const preKeyStore = new WaPreKeyMemoryStore()
    const client = new WaAuthClient(
        { deviceBrowser: 'Chrome', deviceOsDisplayName: 'Windows' },
        {
            logger: createNoopLogger(),
            authStore: {
                load: () => Promise.resolve(saved.current),
                save: (credentials) => {
                    saved.current = credentials
                    return Promise.resolve()
                },
                clear: () => Promise.resolve()
            },
            signalStore,
            preKeyStore,
            socket: {
                sendNode: () => Promise.resolve(),
                query: () => Promise.resolve({ tag: 'iq', attrs: { type: 'result' } })
            }
        }
    )
    await client.loadOrCreateCredentials()
    const previous = await signalStore.getSignedPreKey()
    const registrationInfo = await generateRegistrationInfo()
    const signedPreKey = await generateSignedPreKey(1, registrationInfo.identityKeyPair.privKey)
    const setSignedPreKey = signalStore.setSignedPreKey.bind(signalStore)
    signalStore.setSignedPreKey = () => Promise.reject(new Error('disk full'))

    await assert.rejects(
        () => client.persistSignalIdentity(registrationInfo, signedPreKey),
        /disk full/
    )

    assert.equal(
        (await signalStore.getRegistrationInfo())?.registrationId,
        registrationInfo.registrationId
    )
    assert.deepEqual((await signalStore.getSignedPreKey())?.signature, previous?.signature)

    signalStore.setSignedPreKey = setSignedPreKey
    await client.mirrorSignalIdentity()

    assert.deepEqual((await signalStore.getSignedPreKey())?.signature, signedPreKey.signature)
    assert.equal(await preKeyStore.getServerHasPreKeys(), false)
})
