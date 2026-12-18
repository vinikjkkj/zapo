import { createNoopLogger, createStore, type Logger, WaClient, type WaClientOptions } from 'zapo-js'
import type { WaMobileTransportDeviceInfo } from 'zapo-js/auth'

import { type FakeMobilePrimary, seedFakeMobilePrimary } from '../../api/FakeMobilePrimary'
import type { FakeWaServer } from '../../api/FakeWaServer'

const NOOP_LOGGER: Logger = createNoopLogger('error')

export interface CreateZapoMobileClientOptions {
    readonly sessionId?: string
    readonly phoneNumber?: string
    readonly lidUser?: string
    readonly pushName?: string
    readonly connectTimeoutMs?: number
    readonly logger?: Logger
    /** Overrides merged over the default phone identity, e.g. `{ business: true }`. */
    readonly deviceInfo?: Partial<WaMobileTransportDeviceInfo>
    readonly companionHost?: WaClientOptions['companionHost']
}

export interface ZapoMobileClientFixture {
    readonly client: WaClient
    readonly primary: FakeMobilePrimary
}

/**
 * Builds a client that connects as a registered mobile primary: credentials are
 * seeded into the store up front (registration happens out of band) and the
 * transport dials the server's raw-TCP listener, so the server must be started
 * with `{ tcp: true }`.
 */
export async function createZapoMobileClient(
    server: FakeWaServer,
    options: CreateZapoMobileClientOptions = {}
): Promise<ZapoMobileClientFixture> {
    const store = createStore({})
    const sessionId = options.sessionId ?? 'fake-server-mobile-cross-check'
    const primary = await seedFakeMobilePrimary(store, sessionId, {
        phoneNumber: options.phoneNumber ?? '5511999999999',
        ...(options.lidUser ? { lidUser: options.lidUser } : {}),
        ...(options.pushName ? { pushName: options.pushName } : {}),
        ...(options.deviceInfo ? { deviceInfo: options.deviceInfo } : {})
    })

    const client = new WaClient(
        {
            store,
            sessionId,
            mobileTransport: {
                deviceInfo: primary.deviceInfo,
                tcpUrl: server.tcpUrl
            },
            connectTimeoutMs: options.connectTimeoutMs ?? 60_000,
            ...(options.companionHost ? { companionHost: options.companionHost } : {}),
            proxy: {
                mediaUpload: server.mediaProxyAgent,
                mediaDownload: server.mediaProxyAgent
            },
            testHooks: {
                noiseRootCa: server.noiseRootCa
            }
        },
        options.logger ?? NOOP_LOGGER
    )

    return { client, primary }
}
