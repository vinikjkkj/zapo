import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'

import {
    buildCommsConfig,
    loadOrCreateCredentials,
    persistCredentials
} from '@auth/credentials-flow'
import type { WaAuthCredentials } from '@auth/types'
import { createNoopLogger } from '@infra/log/types'
import { proto } from '@proto'
import { WaPreKeyMemoryStore } from '@store/memory/pre-key.store'
import { WaSignalMemoryStore } from '@store/memory/signal.store'
import type { WaCommsConfig, WaProxyDispatcher, WaProxyTransport } from '@transport/types'

function createCredentials(): WaAuthCredentials {
    return {
        noiseKeyPair: {
            pubKey: new Uint8Array(32).fill(1),
            privKey: new Uint8Array(32).fill(2)
        },
        registrationInfo: {
            registrationId: 10,
            identityKeyPair: {
                pubKey: new Uint8Array(32).fill(3),
                privKey: new Uint8Array(32).fill(4)
            }
        },
        signedPreKey: {
            keyId: 5,
            keyPair: {
                pubKey: new Uint8Array(32).fill(6),
                privKey: new Uint8Array(32).fill(7)
            },
            signature: new Uint8Array(64).fill(8),
            uploaded: false
        },
        advSecretKey: new Uint8Array(32).fill(9),
        meJid: '5511999999999:2@s.whatsapp.net',
        serverHasPreKeys: false
    }
}

test('auth flow persists and restores existing credentials', async () => {
    const credentials = createCredentials()
    let saved: WaAuthCredentials | null = credentials

    const authStore = {
        load: async () => saved,
        save: async (next: WaAuthCredentials) => {
            saved = next
        },
        clear: async () => {
            saved = null
        }
    }
    const signalStore = new WaSignalMemoryStore()
    const preKeyStore = new WaPreKeyMemoryStore()

    const loaded = await loadOrCreateCredentials({
        logger: createNoopLogger(),
        authStore,
        signalStore,
        preKeyStore
    })

    assert.equal(loaded.meJid, credentials.meJid)
    await persistCredentials(
        { logger: createNoopLogger(), authStore, signalStore, preKeyStore },
        {
            ...loaded,
            meDisplayName: 'Tester'
        }
    )
    assert.equal(saved?.meDisplayName, 'Tester')
})

test('buildCommsConfig switches between login and registration payloads', async () => {
    const logger = createNoopLogger()
    const credentials = createCredentials()
    const version = '2.3000.1020607560'
    const wsDispatcher: WaProxyDispatcher = {
        dispatch: () => undefined
    }

    const loginConfig = await buildCommsConfig(
        logger,
        credentials,
        {
            url: 'wss://web.whatsapp.com/ws/chat',
            urls: ['wss://backup'],
            connectTimeoutMs: 10,
            reconnectIntervalMs: 20,
            timeoutIntervalMs: 30,
            maxReconnectAttempts: 40,
            proxy: {
                ws: wsDispatcher
            }
        },
        {
            deviceBrowser: 'Chrome',
            deviceOsDisplayName: 'Windows',
            requireFullSync: false,
            version
        }
    )

    assert.equal(loginConfig.noise.isRegistered, true)
    assert.ok(loginConfig.noise.loginPayloadConfig)
    assert.equal(loginConfig.noise.registrationPayloadConfig, undefined)
    assert.equal(loginConfig.noise.loginPayloadConfig?.versionBase, version)
    assert.equal(loginConfig.dispatcher, wsDispatcher)
    assert.equal(loginConfig.agent, undefined)

    const registrationConfig = await buildCommsConfig(
        logger,
        { ...credentials, meJid: undefined },
        {
            url: 'wss://web.whatsapp.com/ws/chat'
        },
        {
            deviceBrowser: 'Chrome',
            deviceOsDisplayName: 'Windows',
            requireFullSync: true,
            version
        }
    )

    assert.equal(registrationConfig.noise.isRegistered, false)
    assert.ok(registrationConfig.noise.registrationPayloadConfig)
    assert.equal(registrationConfig.noise.registrationPayloadConfig?.versionBase, version)
})

test('buildCommsConfig resolves async version function once per call', async () => {
    let calls = 0
    const resolver = async () => {
        calls += 1
        return '2.3000.9999999'
    }
    const config = await buildCommsConfig(
        createNoopLogger(),
        createCredentials(),
        { url: 'wss://web.whatsapp.com/ws/chat' },
        {
            deviceBrowser: 'Chrome',
            deviceOsDisplayName: 'Linux',
            requireFullSync: false,
            version: resolver
        }
    )
    assert.equal(calls, 1)
    assert.equal(config.noise.loginPayloadConfig?.versionBase, '2.3000.9999999')
})

test('buildCommsConfig rejects version resolvers that return a non-string', async () => {
    await assert.rejects(
        () =>
            buildCommsConfig(
                createNoopLogger(),
                createCredentials(),
                { url: 'wss://web.whatsapp.com/ws/chat' },
                {
                    requireFullSync: false,
                    version: (() => undefined) as unknown as () => string
                }
            ),
        /version resolver returned a non-string value/
    )
})

test('buildCommsConfig maps ws proxy agent when provided', async () => {
    const wsAgent = new http.Agent({ keepAlive: true })
    const config = await buildCommsConfig(
        createNoopLogger(),
        createCredentials(),
        {
            url: 'wss://web.whatsapp.com/ws/chat',
            proxy: {
                ws: wsAgent
            }
        },
        {
            deviceBrowser: 'Chrome',
            deviceOsDisplayName: 'Windows',
            requireFullSync: false
        }
    )

    assert.equal(config.dispatcher, undefined)
    assert.equal(config.agent, wsAgent)
    wsAgent.destroy()
})

test('buildCommsConfig forwards the ws proxy agent to a mobile TCP session', async () => {
    const wsAgent = Object.assign(new http.Agent({ keepAlive: true }), {
        proxy: new URL('http://127.0.0.1:3128')
    })
    const config = await buildCommsConfig(
        createNoopLogger(),
        {
            ...createCredentials(),
            deviceInfo: {
                manufacturer: 'Google',
                device: 'panther',
                osVersion: '14',
                osBuildNumber: 'AP3A',
                appVersion: '2.26.15.11'
            }
        },
        {
            proxy: {
                ws: wsAgent
            }
        },
        { requireFullSync: false }
    )

    assert.equal(config.agent, wsAgent)
    assert.ok(config.rawWebSocketConstructor)
    wsAgent.destroy()
})

async function buildMobileCommsConfig(ws: WaProxyTransport): Promise<WaCommsConfig> {
    return buildCommsConfig(
        createNoopLogger(),
        {
            ...createCredentials(),
            deviceInfo: {
                manufacturer: 'Google',
                device: 'panther',
                osVersion: '14',
                osBuildNumber: 'AP3A',
                appVersion: '2.26.15.11'
            }
        },
        { proxy: { ws } },
        { requireFullSync: false }
    )
}

test('buildCommsConfig rejects mobile proxies the raw TCP tunnel cannot honour', async () => {
    const dispatcher: WaProxyDispatcher = { dispatch: () => true }
    await assert.rejects(
        buildMobileCommsConfig(dispatcher),
        /dispatchers cannot tunnel raw TCP/,
        'an undici dispatcher must fail loudly instead of dialling g.whatsapp.net directly'
    )

    const socksAgent = Object.assign(new http.Agent(), {
        proxy: { host: '127.0.0.1', port: 1080, type: 5 }
    })
    await assert.rejects(
        buildMobileCommsConfig(socksAgent),
        /socks proxy agents cannot tunnel raw TCP/
    )
    socksAgent.destroy()

    const httpsProxyAgent = Object.assign(new http.Agent(), {
        proxy: new URL('https://127.0.0.1:8443')
    })
    await assert.rejects(
        buildMobileCommsConfig(httpsProxyAgent),
        /proxy protocol https: is not supported/
    )
    httpsProxyAgent.destroy()

    const malformedCredentialAgent = Object.assign(new http.Agent(), {
        proxy: new URL('http://user:pa%ss@127.0.0.1:3128')
    })
    await assert.rejects(buildMobileCommsConfig(malformedCredentialAgent), (error: unknown) => {
        assert.match(String(error), /proxy url password contains a malformed percent escape/)
        assert.doesNotMatch(String(error), /pa%ss/)
        return true
    })
    malformedCredentialAgent.destroy()

    const plainAgent = new http.Agent()
    await assert.rejects(buildMobileCommsConfig(plainAgent), /exposes no proxy url/)
    plainAgent.destroy()
})

test('buildCommsConfig falls back to credentials.deviceInfo when mobileTransport option is absent', async () => {
    const credentials: WaAuthCredentials = {
        ...createCredentials(),
        deviceInfo: {
            manufacturer: 'Google',
            device: 'panther',
            osVersion: '14',
            osBuildNumber: 'AP3A',
            appVersion: '2.26.15.11'
        },
        pushName: 'tester',
        yearClass: 2022,
        memClass: 4096
    }
    const config = await buildCommsConfig(
        createNoopLogger(),
        credentials,
        { url: 'wss://web.whatsapp.com/ws/chat' },
        { requireFullSync: false }
    )
    assert.equal(config.url, 'tcp://g.whatsapp.net:443')
    assert.ok(config.rawWebSocketConstructor, 'expected mobile raw socket ctor')
    assert.equal(config.noise?.isRegistered, true)
    assert.ok(config.noise?.loginPayload, 'expected login payload')
})

test('buildCommsConfig prefers explicit mobileTransport option over credentials.deviceInfo', async () => {
    const credentials: WaAuthCredentials = {
        ...createCredentials(),
        deviceInfo: {
            manufacturer: 'Google',
            device: 'panther',
            osVersion: '14',
            osBuildNumber: 'AP3A',
            appVersion: '2.26.15.11'
        }
    }
    const config = await buildCommsConfig(
        createNoopLogger(),
        credentials,
        { url: 'wss://web.whatsapp.com/ws/chat' },
        {
            requireFullSync: false,
            mobileTransport: {
                deviceInfo: {
                    manufacturer: 'Xiaomi',
                    device: 'redfin',
                    osVersion: '13',
                    osBuildNumber: 'TQ3A',
                    appVersion: '2.26.16.0'
                },
                tcpUrl: 'tcp://override.example:443'
            }
        }
    )
    assert.equal(config.url, 'tcp://override.example:443')
})

function mobileCredentials(): WaAuthCredentials {
    return {
        ...createCredentials(),
        deviceInfo: {
            manufacturer: 'Google',
            device: 'panther',
            osVersion: '14',
            osBuildNumber: 'AP3A',
            appVersion: '2.26.15.11'
        }
    }
}

function decodeLoginPayload(loginPayload: unknown): typeof proto.ClientPayload.prototype {
    assert.ok(loginPayload instanceof Uint8Array, 'expected login payload bytes')
    return proto.ClientPayload.decode(loginPayload)
}

test('buildCommsConfig applies mobileAppVersionOverride to the login payload appVersion', async () => {
    const config = await buildCommsConfig(
        createNoopLogger(),
        mobileCredentials(),
        { url: 'wss://web.whatsapp.com/ws/chat' },
        { requireFullSync: false, mobileAppVersionOverride: '2.26.27.70' }
    )
    const appVersion = decodeLoginPayload(config.noise?.loginPayload).userAgent?.appVersion
    assert.ok(appVersion, 'expected appVersion in the login payload')
    assert.equal(appVersion.primary, 2)
    assert.equal(appVersion.secondary, 26)
    assert.equal(appVersion.tertiary, 27)
    assert.equal(appVersion.quaternary, 70)
})

test('buildCommsConfig lets the version option drive a mobile session appVersion', async () => {
    const config = await buildCommsConfig(
        createNoopLogger(),
        mobileCredentials(),
        { url: 'wss://web.whatsapp.com/ws/chat' },
        { requireFullSync: false, version: '2.26.30.5' }
    )
    const appVersion = decodeLoginPayload(config.noise?.loginPayload).userAgent?.appVersion
    assert.ok(appVersion)
    assert.equal(appVersion.primary, 2)
    assert.equal(appVersion.secondary, 26)
    assert.equal(appVersion.tertiary, 30)
    assert.equal(appVersion.quaternary, 5)
})

test('buildCommsConfig prefers the recovery override over the version option on mobile', async () => {
    const config = await buildCommsConfig(
        createNoopLogger(),
        mobileCredentials(),
        { url: 'wss://web.whatsapp.com/ws/chat' },
        { requireFullSync: false, version: '2.26.30.5', mobileAppVersionOverride: '2.26.31.7' }
    )
    const appVersion = decodeLoginPayload(config.noise?.loginPayload).userAgent?.appVersion
    assert.equal(appVersion?.tertiary, 31)
    assert.equal(appVersion?.quaternary, 7)
})

test('buildCommsConfig rejects a non-4-part mobileAppVersionOverride', async () => {
    await assert.rejects(
        () =>
            buildCommsConfig(
                createNoopLogger(),
                mobileCredentials(),
                { url: 'wss://web.whatsapp.com/ws/chat' },
                { requireFullSync: false, mobileAppVersionOverride: '2.26.30' }
            ),
        /mobile session requires a 4-part numeric version/
    )
})

test('buildCommsConfig skips the version resolver when a mobile override is present', async () => {
    const config = await buildCommsConfig(
        createNoopLogger(),
        mobileCredentials(),
        { url: 'wss://web.whatsapp.com/ws/chat' },
        {
            requireFullSync: false,
            version: () => {
                throw new Error('resolver should not run')
            },
            mobileAppVersionOverride: '2.26.31.7'
        }
    )
    const appVersion = decodeLoginPayload(config.noise?.loginPayload).userAgent?.appVersion
    assert.equal(appVersion?.tertiary, 31)
    assert.equal(appVersion?.quaternary, 7)
})

test('buildCommsConfig rejects a non-4-part version on a mobile session', async () => {
    await assert.rejects(
        () =>
            buildCommsConfig(
                createNoopLogger(),
                mobileCredentials(),
                { url: 'wss://web.whatsapp.com/ws/chat' },
                { requireFullSync: false, version: '2.26.30' }
            ),
        /mobile session requires a 4-part numeric version/
    )
})

test('buildCommsConfig accepts a 5-part version on a web session', async () => {
    const config = await buildCommsConfig(
        createNoopLogger(),
        createCredentials(),
        { url: 'wss://web.whatsapp.com/ws/chat' },
        { requireFullSync: false, version: '2.3000.1040229458.1.2' }
    )
    assert.equal(config.url, 'wss://web.whatsapp.com/ws/chat')
    assert.equal(config.rawWebSocketConstructor, undefined, 'expected web (not mobile) transport')
})

test('buildCommsConfig rejects a 6-part version on a web session', async () => {
    await assert.rejects(
        () =>
            buildCommsConfig(
                createNoopLogger(),
                createCredentials(),
                { url: 'wss://web.whatsapp.com/ws/chat' },
                { requireFullSync: false, version: '2.3000.1.2.3.4' }
            ),
        /web session requires a 3- to 5-part numeric version/
    )
})

test('buildCommsConfig turns on post-quantum noise for a mobile primary and passes its server keys', async () => {
    const serverStaticKey = new Uint8Array(32).fill(21)
    const serverStaticPqKey = new Uint8Array(800).fill(22)
    const credentials: WaAuthCredentials = {
        ...mobileCredentials(),
        serverStaticKey,
        serverStaticPqKey
    }

    for (const noisePq of ['enable', 'enforce'] as const) {
        const config = await buildCommsConfig(
            createNoopLogger(),
            credentials,
            { url: 'wss://web.whatsapp.com/ws/chat' },
            { requireFullSync: false, noisePq }
        )
        assert.equal(config.noise.pqMode, noisePq)
        assert.deepEqual(config.noise.serverStaticKey, serverStaticKey)
        assert.deepEqual(config.noise.serverStaticPqKey, serverStaticPqKey)
    }

    const explicit = await buildCommsConfig(
        createNoopLogger(),
        { ...createCredentials(), serverStaticKey, serverStaticPqKey },
        { url: 'wss://web.whatsapp.com/ws/chat' },
        {
            requireFullSync: false,
            noisePq: 'enable',
            mobileTransport: { deviceInfo: mobileCredentials().deviceInfo! }
        }
    )
    assert.equal(explicit.noise.pqMode, 'enable')
})

test('buildCommsConfig keeps a mobile primary on classic noise unless noisePq is set', async () => {
    const config = await buildCommsConfig(
        createNoopLogger(),
        {
            ...mobileCredentials(),
            serverStaticKey: new Uint8Array(32).fill(21),
            serverStaticPqKey: new Uint8Array(800).fill(22)
        },
        { url: 'wss://web.whatsapp.com/ws/chat' },
        { requireFullSync: false }
    )
    assert.equal(config.noise.pqMode, undefined)
})

test('buildCommsConfig never pairs a server PQ key with a missing server static key', async () => {
    const config = await buildCommsConfig(
        createNoopLogger(),
        { ...mobileCredentials(), serverStaticPqKey: new Uint8Array(800).fill(22) },
        { url: 'wss://web.whatsapp.com/ws/chat' },
        { requireFullSync: false, noisePq: 'enable' }
    )
    assert.equal(config.noise.serverStaticKey, undefined)
    assert.equal(config.noise.serverStaticPqKey, undefined)
})

test('buildCommsConfig turns on post-quantum noise for a companion and passes its server keys', async () => {
    const serverStaticKey = new Uint8Array(32).fill(21)
    const serverStaticPqKey = new Uint8Array(800).fill(22)

    for (const noisePq of ['enable', 'enforce'] as const) {
        const config = await buildCommsConfig(
            createNoopLogger(),
            { ...createCredentials(), serverStaticKey, serverStaticPqKey },
            { url: 'wss://web.whatsapp.com/ws/chat' },
            { requireFullSync: false, noisePq }
        )
        assert.equal(
            config.rawWebSocketConstructor,
            undefined,
            'expected web (not mobile) transport'
        )
        assert.equal(config.noise.pqMode, noisePq)
        assert.deepEqual(config.noise.serverStaticKey, serverStaticKey)
        assert.deepEqual(config.noise.serverStaticPqKey, serverStaticPqKey)
    }
})

test('buildCommsConfig keeps a companion on classic noise unless noisePq is set', async () => {
    const config = await buildCommsConfig(
        createNoopLogger(),
        {
            ...createCredentials(),
            serverStaticKey: new Uint8Array(32).fill(21),
            serverStaticPqKey: new Uint8Array(800).fill(22)
        },
        { url: 'wss://web.whatsapp.com/ws/chat' },
        { requireFullSync: false }
    )
    assert.equal(config.noise.pqMode, undefined)
})

test('buildCommsConfig never pairs a companion server PQ key with a missing server static key', async () => {
    const config = await buildCommsConfig(
        createNoopLogger(),
        { ...createCredentials(), serverStaticPqKey: new Uint8Array(800).fill(22) },
        { url: 'wss://web.whatsapp.com/ws/chat' },
        { requireFullSync: false, noisePq: 'enable' }
    )
    assert.equal(config.noise.pqMode, 'enable')
    assert.equal(config.noise.serverStaticKey, undefined)
    assert.equal(config.noise.serverStaticPqKey, undefined)
})
