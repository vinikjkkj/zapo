import assert from 'node:assert/strict'
import test from 'node:test'

import { isHostedAdvAccount, resolveAdvAccountType } from '@auth/account-type'
import type { WaAuthCredentials } from '@auth/types'
import { WaAuthClient } from '@auth/WaAuthClient'
import { createNoopLogger } from '@infra/log/types'
import { proto } from '@proto'
import { WaPreKeyMemoryStore } from '@store/memory/pre-key.store'
import { WaSignalMemoryStore } from '@store/memory/signal.store'
import type { BinaryNode } from '@transport/types'

function createInMemoryAuthStore(initial: WaAuthCredentials | null = null) {
    let current = initial
    let saves = 0
    return {
        store: {
            load: async () => current,
            save: async (credentials: WaAuthCredentials) => {
                current = credentials
                saves += 1
            },
            clear: async () => {
                current = null
            }
        },
        getCurrent: () => current,
        getSaves: () => saves
    }
}

test('WaAuthClient creates credentials, persists fields and clears state', async () => {
    const auth = createInMemoryAuthStore(null)
    const signalStore = new WaSignalMemoryStore()
    const preKeyStore = new WaPreKeyMemoryStore()

    const client = new WaAuthClient(
        {
            deviceBrowser: 'Chrome',
            deviceOsDisplayName: 'Windows'
        },
        {
            logger: createNoopLogger(),
            authStore: auth.store,
            signalStore,
            preKeyStore,
            socket: {
                sendNode: async () => undefined,
                query: async () => ({ tag: 'iq', attrs: { type: 'result' } })
            }
        }
    )

    const created = await client.loadOrCreateCredentials()
    assert.ok(created.noiseKeyPair.pubKey.length > 0)
    assert.equal(client.getState(false).registered, false)

    await client.persistServerHasPreKeys(true)
    await client.persistRoutingInfo(new Uint8Array([1, 2, 3]))
    await client.persistSuccessAttributes({
        meLid: '123@lid',
        meDisplayName: 'Tester',
        accountCreationTs: 10
    })

    const persisted = client.getCurrentCredentials()
    assert.equal(persisted?.serverHasPreKeys, true)
    assert.deepEqual(persisted?.routingInfo, new Uint8Array([1, 2, 3]))
    assert.equal(persisted?.meLid, '123@lid')

    await client.clearRoutingInfo()
    assert.equal(client.getCurrentCredentials()?.routingInfo, undefined)

    await client.clearStoredCredentials()
    assert.equal(client.getCurrentCredentials(), null)
    assert.equal(auth.getCurrent(), null)
    assert.ok(auth.getSaves() >= 1)
})

test('WaAuthClient emits onPasskeyRequired when the server forces a passkey', async () => {
    const auth = createInMemoryAuthStore(null)
    const sent: BinaryNode[] = []
    let passkeyHasSigner: boolean | null = null

    const client = new WaAuthClient(
        {
            deviceBrowser: 'Chrome',
            deviceOsDisplayName: 'Windows'
        },
        {
            logger: createNoopLogger(),
            authStore: auth.store,
            signalStore: new WaSignalMemoryStore(),
            preKeyStore: new WaPreKeyMemoryStore(),
            socket: {
                sendNode: async (node: BinaryNode) => {
                    sent.push(node)
                },
                query: async () => ({ tag: 'iq', attrs: { type: 'result' } })
            },
            callbacks: {
                onPasskeyRequired: (hasSigner) => {
                    passkeyHasSigner = hasSigner
                }
            }
        }
    )

    const node: BinaryNode = {
        tag: 'notification',
        attrs: { from: 's.whatsapp.net', type: 'passkey_prologue_request', id: '1' }
    }
    const handled = await client.handleLinkCodeNotification(node)

    // no signPasskeyAssertion configured: hasSigner is false and the request is acked
    assert.equal(handled, true)
    assert.equal(passkeyHasSigner, false)
    assert.ok(
        sent.some((n) => n.tag === 'ack'),
        'the passkey prologue request was acked'
    )
})

test('WaAuthClient throws when credentials are required but missing', async () => {
    const auth = createInMemoryAuthStore(null)
    const client = new WaAuthClient(
        {
            deviceBrowser: 'Chrome'
        },
        {
            logger: createNoopLogger(),
            authStore: auth.store,
            signalStore: new WaSignalMemoryStore(),
            preKeyStore: new WaPreKeyMemoryStore(),
            socket: {
                sendNode: async () => undefined,
                query: async () => ({ tag: 'iq', attrs: { type: 'result' } })
            }
        }
    )

    await assert.rejects(
        () => client.requestPairingCode('5511999999999'),
        /credentials are not initialized/
    )
})

test('WaAuthClient persists the adv account type and reads an unflagged account as E2EE', async () => {
    const auth = createInMemoryAuthStore(null)
    const client = new WaAuthClient(
        { deviceBrowser: 'Chrome', deviceOsDisplayName: 'Windows' },
        {
            logger: createNoopLogger(),
            authStore: auth.store,
            signalStore: new WaSignalMemoryStore(),
            preKeyStore: new WaPreKeyMemoryStore(),
            socket: {
                sendNode: async () => undefined,
                query: async () => ({ tag: 'iq', attrs: { type: 'result' } })
            }
        }
    )

    const created = await client.loadOrCreateCredentials()
    assert.equal(created.advAccountType, undefined)
    assert.equal(resolveAdvAccountType(created), proto.ADVEncryptionType.E2EE)
    assert.equal(isHostedAdvAccount(created), false)

    const savesBefore = auth.getSaves()
    await client.persistAdvAccountType(proto.ADVEncryptionType.E2EE)
    assert.equal(auth.getSaves(), savesBefore, 'the default type is not written back')
    assert.equal(auth.getCurrent()?.advAccountType, undefined)

    await client.persistAdvAccountType(proto.ADVEncryptionType.HOSTED)
    assert.equal(auth.getCurrent()?.advAccountType, proto.ADVEncryptionType.HOSTED)
    assert.equal(isHostedAdvAccount(client.getCurrentCredentials()), true)

    const savesAfterHosted = auth.getSaves()
    await client.persistAdvAccountType(proto.ADVEncryptionType.HOSTED)
    assert.equal(auth.getSaves(), savesAfterHosted, 'an unchanged type is not saved again')

    await client.persistAdvAccountType(proto.ADVEncryptionType.E2EE)
    assert.equal(isHostedAdvAccount(auth.getCurrent()), false)
})

test('WaAuthClient saves the adv account type again after the store refused it', async () => {
    const auth = createInMemoryAuthStore(null)
    let refuse = false
    const client = new WaAuthClient(
        { deviceBrowser: 'Chrome', deviceOsDisplayName: 'Windows' },
        {
            logger: createNoopLogger(),
            authStore: {
                ...auth.store,
                save: (credentials) =>
                    refuse ? Promise.reject(new Error('disk full')) : auth.store.save(credentials)
            },
            signalStore: new WaSignalMemoryStore(),
            preKeyStore: new WaPreKeyMemoryStore(),
            socket: {
                sendNode: async () => undefined,
                query: async () => ({ tag: 'iq', attrs: { type: 'result' } })
            }
        }
    )
    await client.loadOrCreateCredentials()

    refuse = true
    await assert.rejects(
        () => client.persistAdvAccountType(proto.ADVEncryptionType.HOSTED),
        /disk full/
    )
    assert.equal(auth.getCurrent()?.advAccountType, undefined)

    refuse = false
    await client.persistAdvAccountType(proto.ADVEncryptionType.HOSTED)
    assert.equal(auth.getCurrent()?.advAccountType, proto.ADVEncryptionType.HOSTED)
})

test('WaAuthClient saves the account type again when an older save finished while a newer one failed', async () => {
    const auth = createInMemoryAuthStore(null)
    const releases: Array<(outcome: 'ok' | 'fail') => void> = []
    const order: string[] = []
    let gated = false
    const client = new WaAuthClient(
        { deviceBrowser: 'Chrome', deviceOsDisplayName: 'Windows' },
        {
            logger: createNoopLogger(),
            authStore: {
                ...auth.store,
                save: (credentials) => {
                    if (!gated) {
                        return auth.store.save(credentials)
                    }
                    const label = credentials.advAccountType === undefined ? 'plain' : 'hosted'
                    return new Promise<void>((resolve, reject) => {
                        releases.push((outcome) => {
                            order.push(`${label}:${outcome}`)
                            if (outcome === 'fail') {
                                reject(new Error('disk full'))
                                return
                            }
                            void auth.store.save(credentials).then(resolve, reject)
                        })
                    })
                }
            },
            signalStore: new WaSignalMemoryStore(),
            preKeyStore: new WaPreKeyMemoryStore(),
            socket: {
                sendNode: async () => undefined,
                query: async () => ({ tag: 'iq', attrs: { type: 'result' } })
            }
        }
    )
    await client.loadOrCreateCredentials()

    gated = true
    const older = client.persistServerHasPreKeys(true)
    const newer = client.persistAdvAccountType(proto.ADVEncryptionType.HOSTED)
    const newerOutcome = newer.then(
        () => 'saved',
        (error: Error) => error.message
    )
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(releases.length, 1, 'the second save waits for the first')
    releases[0]('ok')
    await older
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(releases.length, 2)
    releases[1]('fail')
    assert.equal(await newerOutcome, 'disk full')
    assert.deepEqual(order, ['plain:ok', 'hosted:fail'])
    assert.equal(auth.getCurrent()?.advAccountType, undefined)

    gated = false
    await client.persistAdvAccountType(proto.ADVEncryptionType.HOSTED)
    assert.equal(
        auth.getCurrent()?.advAccountType,
        proto.ADVEncryptionType.HOSTED,
        'the failed newer snapshot is saved by the retry'
    )
})

test('WaAuthClient clears the store after the saves already waiting, so none brings it back', async () => {
    const auth = createInMemoryAuthStore(null)
    const releases: Array<() => void> = []
    let gated = false
    const client = new WaAuthClient(
        { deviceBrowser: 'Chrome', deviceOsDisplayName: 'Windows' },
        {
            logger: createNoopLogger(),
            authStore: {
                ...auth.store,
                save: async (credentials) => {
                    if (gated) {
                        await new Promise<void>((resolve) => releases.push(resolve))
                    }
                    await auth.store.save(credentials)
                }
            },
            signalStore: new WaSignalMemoryStore(),
            preKeyStore: new WaPreKeyMemoryStore(),
            socket: {
                sendNode: async () => undefined,
                query: async () => ({ tag: 'iq', attrs: { type: 'result' } })
            }
        }
    )
    await client.loadOrCreateCredentials()

    gated = true
    const saves = [
        client.persistServerHasPreKeys(true),
        client.persistAdvAccountType(proto.ADVEncryptionType.HOSTED)
    ]
    await new Promise((resolve) => setImmediate(resolve))
    const cleared = client.clearStoredCredentials()
    assert.equal(client.getCurrentCredentials(), null, 'the memory is cleared at once')
    gated = false
    releases.forEach((release) => release())
    await Promise.all([...saves, cleared])

    assert.equal(auth.getCurrent(), null)
})

test('WaAuthClient keeps the adv account type loaded from a stored session', async () => {
    const seed = new WaAuthClient(
        { deviceBrowser: 'Chrome', deviceOsDisplayName: 'Windows' },
        {
            logger: createNoopLogger(),
            authStore: createInMemoryAuthStore(null).store,
            signalStore: new WaSignalMemoryStore(),
            preKeyStore: new WaPreKeyMemoryStore(),
            socket: {
                sendNode: async () => undefined,
                query: async () => ({ tag: 'iq', attrs: { type: 'result' } })
            }
        }
    )
    const fresh = await seed.loadOrCreateCredentials()
    const stored = createInMemoryAuthStore({
        ...fresh,
        meJid: '5511999999999:0@s.whatsapp.net',
        advAccountType: proto.ADVEncryptionType.HOSTED
    })
    const client = new WaAuthClient(
        { deviceBrowser: 'Chrome', deviceOsDisplayName: 'Windows' },
        {
            logger: createNoopLogger(),
            authStore: stored.store,
            signalStore: new WaSignalMemoryStore(),
            preKeyStore: new WaPreKeyMemoryStore(),
            socket: {
                sendNode: async () => undefined,
                query: async () => ({ tag: 'iq', attrs: { type: 'result' } })
            }
        }
    )

    const loaded = await client.loadOrCreateCredentials()
    assert.equal(loaded.advAccountType, proto.ADVEncryptionType.HOSTED)

    await client.persistServerHasPreKeys(true)
    assert.equal(
        stored.getCurrent()?.advAccountType,
        proto.ADVEncryptionType.HOSTED,
        'unrelated credential updates keep the account type'
    )
})

function createRegisteredCredentials(mobile: boolean): WaAuthCredentials {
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

function createClientWith(
    initial: WaAuthCredentials | null,
    options: ConstructorParameters<typeof WaAuthClient>[0] = {},
    logger = createNoopLogger()
) {
    const auth = createInMemoryAuthStore(initial)
    const client = new WaAuthClient(options, {
        logger,
        authStore: auth.store,
        signalStore: new WaSignalMemoryStore(),
        preKeyStore: new WaPreKeyMemoryStore(),
        socket: {
            sendNode: async () => undefined,
            query: async () => ({ tag: 'iq', attrs: { type: 'result' } })
        }
    })
    return { auth, client }
}

test('WaAuthClient persists the server PQ key and never keeps it past a different static key', async () => {
    const { auth, client } = createClientWith(createRegisteredCredentials(true))
    await client.loadOrCreateCredentials()

    const staticKey = new Uint8Array(32).fill(31)
    const pqKey = new Uint8Array(800).fill(32)
    await client.persistServerStaticKey(staticKey)
    await client.persistSuccessAttributes({ serverStaticPqKey: pqKey })
    assert.deepEqual(client.getCurrentCredentials()?.serverStaticPqKey, pqKey)
    assert.deepEqual(auth.getCurrent()?.serverStaticPqKey, pqKey)

    await client.persistSuccessAttributes({ meLid: '123@lid' })
    assert.deepEqual(auth.getCurrent()?.serverStaticPqKey, pqKey, 'absent attribute keeps the key')

    await client.persistServerStaticKey(new Uint8Array(staticKey))
    assert.deepEqual(auth.getCurrent()?.serverStaticPqKey, pqKey, 'same static key keeps the key')

    await client.persistServerStaticKey(new Uint8Array(32).fill(33))
    assert.equal(client.getCurrentCredentials()?.serverStaticPqKey, undefined)
    assert.equal(auth.getCurrent()?.serverStaticPqKey, undefined)
    assert.deepEqual(auth.getCurrent()?.serverStaticKey, new Uint8Array(32).fill(33))

    const nextPqKey = new Uint8Array(800).fill(34)
    await client.persistSuccessAttributes({ serverStaticPqKey: nextPqKey })
    assert.deepEqual(auth.getCurrent()?.serverStaticPqKey, nextPqKey)

    await client.clearStoredCredentials()
    assert.equal(auth.getCurrent(), null)
})

test('WaAuthClient drops a stored PQ key when the first static key arrives without one', async () => {
    const { auth, client } = createClientWith({
        ...createRegisteredCredentials(true),
        serverStaticPqKey: new Uint8Array(800).fill(32)
    })
    await client.loadOrCreateCredentials()

    await client.persistServerStaticKey(new Uint8Array(32).fill(31))

    assert.equal(auth.getCurrent()?.serverStaticPqKey, undefined)
})

test('WaAuthClient applies noisePq to a mobile primary session', async () => {
    const warnings: string[] = []
    const { client } = createClientWith(
        createRegisteredCredentials(true),
        { noisePq: 'enforce' },
        { ...createNoopLogger(), warn: (message) => void warnings.push(message) }
    )
    await client.loadOrCreateCredentials()

    const config = await client.buildCommsConfig({ url: 'wss://web.whatsapp.com/ws/chat' })

    assert.equal(config.noise.pqMode, 'enforce')
    assert.deepEqual(warnings, [])
})

test('WaAuthClient applies noisePq to a companion and warns once that the web client does not', async () => {
    const warnings: string[] = []
    const { client } = createClientWith(
        createRegisteredCredentials(false),
        { noisePq: 'enable' },
        { ...createNoopLogger(), warn: (message) => void warnings.push(message) }
    )
    await client.loadOrCreateCredentials()

    const first = await client.buildCommsConfig({ url: 'wss://web.whatsapp.com/ws/chat' })
    const second = await client.buildCommsConfig({ url: 'wss://web.whatsapp.com/ws/chat' })

    assert.equal(first.noise.pqMode, 'enable')
    assert.equal(second.noise.pqMode, 'enable')
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /web client does not use post-quantum noise/)
})

test('WaAuthClient stays silent about noisePq when the option is off', async () => {
    const warnings: string[] = []
    const { client } = createClientWith(
        createRegisteredCredentials(false),
        {},
        { ...createNoopLogger(), warn: (message) => void warnings.push(message) }
    )
    await client.loadOrCreateCredentials()

    await client.buildCommsConfig({ url: 'wss://web.whatsapp.com/ws/chat' })

    assert.deepEqual(warnings, [])
})

test('WaAuthClient keeps the server PQ key across a signal identity rotation and a type change', async () => {
    const serverStaticKey = new Uint8Array(32).fill(31)
    const serverStaticPqKey = new Uint8Array(800).fill(32)
    const { auth, client } = createClientWith(
        { ...createRegisteredCredentials(true), serverStaticKey, serverStaticPqKey },
        { noisePq: 'enforce' }
    )
    await client.loadOrCreateCredentials()

    await client.persistSignalIdentity(
        {
            registrationId: 77,
            identityKeyPair: {
                pubKey: new Uint8Array(33).fill(41),
                privKey: new Uint8Array(32).fill(42)
            }
        },
        {
            keyId: 1,
            keyPair: { pubKey: new Uint8Array(33).fill(43), privKey: new Uint8Array(32).fill(44) },
            signature: new Uint8Array(64).fill(45),
            uploaded: false
        }
    )
    await client.persistAdvAccountType(proto.ADVEncryptionType.HOSTED)

    const saved = auth.getCurrent()
    assert.equal(saved?.registrationInfo.registrationId, 77)
    assert.equal(saved?.advAccountType, proto.ADVEncryptionType.HOSTED)
    assert.deepEqual(saved?.serverStaticKey, serverStaticKey)
    assert.deepEqual(saved?.serverStaticPqKey, serverStaticPqKey)

    const { noise } = await client.buildCommsConfig({ url: 'wss://web.whatsapp.com/ws/chat' })
    assert.equal(noise.pqMode, 'enforce')
    assert.deepEqual(noise.serverStaticKey, serverStaticKey)
    assert.deepEqual(noise.serverStaticPqKey, serverStaticPqKey)
})
