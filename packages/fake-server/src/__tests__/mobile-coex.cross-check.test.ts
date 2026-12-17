import assert from 'node:assert/strict'
import test from 'node:test'

import {
    type ParsedCoexPairingString,
    type Proto,
    proto,
    type WaClient,
    WaCoexError,
    type WaCoexGraphClient,
    WaCoexSmbTokenError
} from 'zapo-js'
import { toRawPubKey, X25519 } from 'zapo-js/crypto'
import {
    ADV_PREFIX_HOSTED_ACCOUNT_SIGNATURE,
    buildPreKeyUploadIq,
    computeAdvIdentityHmac,
    generatePreKeyPair,
    generateRegistrationInfo,
    generateSignedPreKey,
    verifyDeviceIdentityAccountSignature,
    verifyKeyIndexListSignature
} from 'zapo-js/signal'
import { bytesToBase64, concatBytes, uint8Equal } from 'zapo-js/util'

import { FakeWaServer } from '../api/FakeWaServer'
import type { WaFakeConnectionPipeline } from '../infra/WaFakeConnectionPipeline'
import { buildIqError } from '../protocol/iq/router'

import {
    createZapoMobileClient,
    type CreateZapoMobileClientOptions
} from './helpers/zapo-mobile-client'

const PHONE = '5511970004444'
const HOSTED_JID = `${PHONE}:99@hosted`
const LID_USER = '111122223333444'
const HOSTED_LID_JID = `${LID_USER}:99@hosted.lid`

/** The Business app, the only primary that hosts a Cloud API device. */
function createBusinessPrimary(server: FakeWaServer, options: CreateZapoMobileClientOptions = {}) {
    return createZapoMobileClient(server, { ...options, deviceInfo: { business: true } })
}

async function hostedPairing(
    server: FakeWaServer,
    overrides: Partial<ParsedCoexPairingString> = {}
) {
    const offer = server.companionHost.offerHostedPairing()
    const identity = await X25519.generateKeyPair()
    const noise = await X25519.generateKeyPair()
    const advSecret = (await X25519.generateKeyPair()).privKey
    const info: ParsedCoexPairingString = {
        ref: offer.ref,
        noisePublicKey: noise.pubKey,
        identityPublicKey: identity.pubKey,
        advSecretKey: advSecret,
        platform: 'j',
        refCert: offer.refCert,
        ...overrides
    }
    return { info, identity }
}

function pairingString(info: ParsedCoexPairingString): string {
    return `CAPI_${[
        info.ref,
        bytesToBase64(info.noisePublicKey),
        bytesToBase64(info.identityPublicKey),
        bytesToBase64(info.advSecretKey),
        info.platform,
        info.refCert
    ].join(',')}`
}

const TEXT = new TextEncoder()

function lenField(fieldNumber: number, payload: Uint8Array): Uint8Array {
    return concatBytes([Uint8Array.of((fieldNumber << 3) | 2, payload.length), payload])
}

function strField(fieldNumber: number, value: string): Uint8Array {
    return lenField(fieldNumber, TEXT.encode(value))
}

/** The `HOSTED_` QR a provider shows: a `CoexAuth` protobuf with its logging context. */
function providerQr(surface: number, sessionId: string): string {
    return `HOSTED_${bytesToBase64(
        concatBytes([
            strField(1, 'provider-nonce'),
            strField(2, 'provider-signed-data'),
            Uint8Array.of(3 << 3, surface),
            lenField(4, strField(1, sessionId))
        ])
    )}`
}

/**
 * Stands in for Meta's GraphQL: the provider side mints a pairing offer on the
 * fake server when the auth challenge arrives, as the real exchange would.
 */
function simulatedGraph(server: FakeWaServer) {
    const calls: Array<{ readonly kind: string; readonly input: unknown }> = []
    const graph: WaCoexGraphClient = {
        setupPreOnboarding: (input) => {
            calls.push({ kind: 'setup', input })
            return Promise.resolve(true)
        },
        processAuthChallenge: async (input) => {
            calls.push({ kind: 'process', input })
            const { info } = await hostedPairing(server)
            return { companionPairingInfo: [pairingString(info)], isCritical: false }
        },
        reportPairingStatus: (input) => {
            calls.push({ kind: 'report', input })
            return Promise.resolve({})
        }
    }
    return { graph, calls }
}

/**
 * Captures what the primary sends to the hosted device. The fake server has no
 * Signal session for device 99, so delivery is observed at the dispatch seam.
 */
function observeHostedDelivery(primary: WaClient) {
    const history: Array<{ readonly deviceJid: string; readonly syncType: number | null }> = []
    const keyShares: string[] = []
    const coordinator = primary.mobile as unknown as Record<string, unknown>
    coordinator.messageDispatch = {
        sendAppStateSyncKeyShare: (deviceJid: string) => {
            keyShares.push(deviceJid)
            return Promise.resolve()
        },
        publishProtocolMessageToDevice: (
            deviceJid: string,
            message: Proto.Message.IProtocolMessage
        ) => {
            history.push({ deviceJid, syncType: message.historySyncNotification?.syncType ?? null })
            return Promise.resolve({})
        }
    }
    coordinator.appStateStore = {
        getActiveSyncKey: () => Promise.resolve({ keyId: new Uint8Array([1]) })
    }
    return { history, keyShares }
}

function identityPublicKey(client: WaClient): Uint8Array {
    return toRawPubKey(client.auth.getCurrentCredentials()!.registrationInfo.identityKeyPair.pubKey)
}

function transitionUploads(server: FakeWaServer) {
    return server.capturedPreKeyUploadsSnapshot().filter((upload) => upload.transition)
}

/**
 * Records every login the server authenticates and the connection that carried each of the
 * stanzas that matter to a coexistence transition.
 */
function trackConnections(server: FakeWaServer) {
    const pipelines: WaFakeConnectionPipeline[] = []
    const arrivals: Array<{ readonly kind: string; readonly connection: unknown }> = []
    server.onAuthenticatedPipeline((pipeline) => {
        pipelines.push(pipeline)
    })
    server.registerIqHandler({ xmlns: 'encrypt', type: 'set' }, (iq, context) => {
        const op = Array.isArray(iq.content) ? iq.content.find((child) => child.tag === 'op') : null
        arrivals.push({
            kind: `upload:${op?.attrs.reason ?? 'plain'}`,
            connection: context?.connection
        })
        return null
    })
    server.registerIqHandler(
        { xmlns: 'md', type: 'set', childTag: 'pair-device' },
        (iq, context) => {
            arrivals.push({ kind: 'pair-device', connection: context?.connection })
            return null
        }
    )
    return {
        pipelines,
        /** The connection of the first `kind` stanza, or the first one that follows an `after` one. */
        connectionOf: (kind: string, after?: string) => {
            const start = after ? arrivals.findIndex((arrival) => arrival.kind === after) : 0
            return arrivals.slice(Math.max(start, 0)).find((arrival) => arrival.kind === kind)
                ?.connection
        }
    }
}

/** A message the server acks on a healthy connection and ignores on a stale one. */
function probeMessage(primary: WaClient, timeoutMs = 3_000) {
    return primary.lowlevel.query(
        { tag: 'message', attrs: { to: `${PHONE}9@s.whatsapp.net`, type: 'text' } },
        timeoutMs
    )
}

async function until(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!condition()) {
        assert.ok(Date.now() < deadline, 'condition not reached in time')
        await new Promise((resolve) => setTimeout(resolve, 10))
    }
}

test('mobile primary transitions to hosted and pairs the Cloud API device end to end', async () => {
    const server = await FakeWaServer.start({ tcp: true })
    const { client: primary } = await createBusinessPrimary(server, {
        sessionId: 'coex-primary',
        phoneNumber: PHONE
    })

    try {
        await primary.connect()
        await server.waitForAuthenticatedPipeline(5_000)
        const identityBefore = identityPublicKey(primary)
        const { info, identity } = await hostedPairing(server)

        const linked = await primary.mobile.linkHostedDevice(info)

        assert.deepEqual(linked, { deviceJid: HOSTED_JID, keyIndex: 1, hosted: true })
        const credentials = primary.auth.getCurrentCredentials()!
        assert.equal(credentials.advAccountType, proto.ADVEncryptionType.HOSTED)
        assert.equal(uint8Equal(identityPublicKey(primary), identityBefore), false)

        const transitions = transitionUploads(server)
        assert.equal(transitions.length, 1)
        assert.deepEqual(transitions[0].transition, {
            reason: 'hosted_transition',
            coexToken: info.ref
        })
        assert.ok(
            uint8Equal(transitions[0].identityKey, identityPublicKey(primary)),
            'the server learned the rotated identity'
        )

        const [hosted] = server.companionHost.linkedCompanions()
        assert.equal(server.companionHost.linkedCompanions().length, 1)
        assert.equal(hosted.deviceJid, HOSTED_JID)
        assert.equal(hosted.hosted, true)
        assert.equal(hosted.ref, info.ref)
        assert.equal(hosted.keyIndex, 1)

        const wrapped = proto.ADVSignedDeviceIdentityHMAC.decode(hosted.deviceIdentityBytes)
        assert.equal(wrapped.accountType, proto.ADVEncryptionType.HOSTED)
        assert.ok(
            uint8Equal(
                wrapped.hmac!,
                computeAdvIdentityHmac(
                    info.advSecretKey,
                    concatBytes([ADV_PREFIX_HOSTED_ACCOUNT_SIGNATURE, wrapped.details!])
                )
            )
        )
        const signed = proto.ADVSignedDeviceIdentity.decode(wrapped.details!)
        const details = proto.ADVDeviceIdentity.decode(signed.details!)
        assert.equal(details.deviceType, proto.ADVEncryptionType.HOSTED)
        assert.equal(details.accountType, proto.ADVEncryptionType.HOSTED)
        assert.equal(
            await verifyDeviceIdentityAccountSignature(
                signed.details!,
                signed.accountSignature!,
                identity.pubKey,
                identityPublicKey(primary),
                true
            ),
            true
        )

        const keyIndexList = server.companionHost.publishedKeyIndexList()
        assert.ok(keyIndexList)
        assert.deepEqual([...keyIndexList.validIndexes], [0, 1])
        const signedList = proto.ADVSignedKeyIndexList.decode(keyIndexList.bytes)
        assert.equal(
            await verifyKeyIndexListSignature(
                signedList.details!,
                signedList.accountSignature!,
                identityPublicKey(primary)
            ),
            true
        )
        assert.equal(
            proto.ADVKeyIndexList.decode(signedList.details!).accountType,
            proto.ADVEncryptionType.HOSTED
        )
    } finally {
        await primary.disconnect().catch(() => undefined)
        await server.stop()
    }
})

test('disconnecting the Business Platform returns the account to E2EE with the removal token', async () => {
    const server = await FakeWaServer.start({ tcp: true })
    const { client: primary } = await createBusinessPrimary(server, {
        sessionId: 'coex-disconnect',
        phoneNumber: PHONE
    })

    try {
        await primary.connect()
        await server.waitForAuthenticatedPipeline(5_000)
        const { info } = await hostedPairing(server)
        await primary.mobile.linkHostedDevice(info)
        const hostedIdentity = identityPublicKey(primary)
        server.companionHost.setRemovalCoexToken('removal-token')

        await primary.mobile.disconnectBusinessPlatform()

        assert.deepEqual(server.companionHost.linkedCompanions(), [])
        assert.equal(primary.mobile.isHostedAccount(), false)
        assert.equal(uint8Equal(identityPublicKey(primary), hostedIdentity), false)
        const transitions = transitionUploads(server)
        assert.deepEqual(
            transitions.map((upload) => upload.transition),
            [
                { reason: 'hosted_transition', coexToken: info.ref },
                { reason: 'e2ee_transition', coexToken: 'removal-token' }
            ]
        )
        assert.ok(uint8Equal(transitions[1].identityKey, identityPublicKey(primary)))
    } finally {
        await primary.disconnect().catch(() => undefined)
        await server.stop()
    }
})

test('a second hosted pairing request is rejected while a hosted device is linked', async () => {
    const server = await FakeWaServer.start({ tcp: true })
    const { client: primary } = await createBusinessPrimary(server, {
        sessionId: 'coex-duplicate',
        phoneNumber: PHONE
    })

    try {
        await primary.connect()
        await server.waitForAuthenticatedPipeline(5_000)
        await primary.mobile.linkHostedDevice((await hostedPairing(server)).info)
        const uploadsBefore = server.capturedPreKeyUploadsSnapshot().length

        await assert.rejects(
            async () => primary.mobile.linkHostedDevice((await hostedPairing(server)).info),
            (error: unknown) =>
                error instanceof WaCoexError && error.code === 'duplicate_hosted_pairing_request'
        )

        assert.equal(primary.mobile.isHostedAccount(), true)
        assert.equal(server.companionHost.linkedCompanions().length, 1)
        assert.equal(server.capturedPreKeyUploadsSnapshot().length, uploadsBefore)
    } finally {
        await primary.disconnect().catch(() => undefined)
        await server.stop()
    }
})

test('a rejected hosted pairing rolls the account back to E2EE', async () => {
    const server = await FakeWaServer.start({ tcp: true })
    const { client: primary } = await createBusinessPrimary(server, {
        sessionId: 'coex-rollback',
        phoneNumber: PHONE
    })

    try {
        await primary.connect()
        await server.waitForAuthenticatedPipeline(5_000)
        const { info } = await hostedPairing(server, { refCert: 'not-the-certificate' })

        await assert.rejects(
            () => primary.mobile.linkHostedDevice(info),
            (error: unknown) => error instanceof WaCoexError
        )

        assert.equal(primary.mobile.isHostedAccount(), false)
        assert.deepEqual(server.companionHost.linkedCompanions(), [])
        assert.deepEqual(
            transitionUploads(server).map((upload) => upload.transition),
            [{ reason: 'hosted_transition', coexToken: info.ref }],
            'the QR ref is the token of the way in only'
        )
        const rollback = server.capturedPreKeyUploadsSnapshot().at(-1)!
        assert.equal(rollback.transition, undefined)
        assert.ok(uint8Equal(rollback.identityKey, identityPublicKey(primary)))
    } finally {
        await primary.disconnect().catch(() => undefined)
        await server.stop()
    }
})

test('the server dropping the hosted device from account_sync unpairs the account', async () => {
    const server = await FakeWaServer.start({ tcp: true })
    const { client: primary } = await createBusinessPrimary(server, {
        sessionId: 'coex-server-unpair',
        phoneNumber: PHONE
    })

    const seen = trackConnections(server)

    try {
        await primary.connect()
        await until(() => seen.pipelines.length === 1)
        await primary.mobile.linkHostedDevice((await hostedPairing(server)).info)
        const hostedIdentity = identityPublicKey(primary)
        assert.equal(seen.pipelines.length, 2, 'the hosted transition logged in again')

        server.companionHost.removeCompanions(
            server.companionHost.linkedCompanions().map((companion) => companion.deviceJid)
        )
        server.registries.unregisterDeviceId(server.companionHost.primary!.jid, 99)
        await server.pushAccountSyncDevices(seen.pipelines[1], {
            devices: [{ deviceJid: `${PHONE}@s.whatsapp.net`, keyIndex: 0 }]
        })
        await until(() => !primary.mobile.isHostedAccount())
        await until(() => seen.pipelines.length === 3)

        assert.equal(uint8Equal(identityPublicKey(primary), hostedIdentity), false)
        const learned = server.capturedPreKeyUploadsSnapshot().at(-1)!.identityKey
        assert.ok(
            uint8Equal(learned, identityPublicKey(primary)),
            'the server learned the identity'
        )
        await until(() => !seen.pipelines[1].isAuthenticated())
        await until(() => primary.getState().connected)
        assert.deepEqual(await primary.mobile.listCompanions(), [])
        assert.equal((await probeMessage(primary)).tag, 'ack', 'the unpairing login acks')
    } finally {
        await primary.disconnect().catch(() => undefined)
        await server.stop()
    }
})

test('an account_sync that omits a hosted device the server still lists does not unpair the account', async () => {
    const server = await FakeWaServer.start({ tcp: true })
    const { client: primary } = await createBusinessPrimary(server, {
        sessionId: 'coex-stale-account-sync',
        phoneNumber: PHONE
    })
    const seen = trackConnections(server)

    try {
        await primary.connect()
        await until(() => seen.pipelines.length === 1)
        await primary.mobile.linkHostedDevice((await hostedPairing(server)).info)
        const hostedIdentity = identityPublicKey(primary)
        const uploads = server.capturedPreKeyUploadsSnapshot().length

        await server.pushAccountSyncDevices(seen.pipelines[1], {
            devices: [{ deviceJid: `${PHONE}@s.whatsapp.net`, keyIndex: 0 }]
        })
        await new Promise((resolve) => setTimeout(resolve, 300))

        assert.equal(primary.mobile.isHostedAccount(), true)
        assert.ok(uint8Equal(identityPublicKey(primary), hostedIdentity), 'the identity stays')
        assert.equal(server.capturedPreKeyUploadsSnapshot().length, uploads)
        assert.equal(seen.pipelines.length, 2, 'no login of an unpairing')
        assert.equal((await primary.mobile.listCompanions()).length, 1)
    } finally {
        await primary.disconnect().catch(() => undefined)
        await server.stop()
    }
})

test('connectBusinessPlatform from a provider QR pairs the hosted device and defers its history when shared', async () => {
    const server = await FakeWaServer.start({ tcp: true })
    const simulated = simulatedGraph(server)
    const { client: primary } = await createBusinessPrimary(server, {
        sessionId: 'coex-connect-share',
        phoneNumber: PHONE,
        companionHost: { coex: { graph: simulated.graph } }
    })

    try {
        await primary.connect()
        await server.waitForAuthenticatedPipeline(5_000)
        const delivery = observeHostedDelivery(primary)

        const linked = await primary.mobile.connectBusinessPlatform(
            providerQr(1, 'provider-session'),
            { shareHistory: true }
        )

        assert.deepEqual(linked, { deviceJid: HOSTED_JID, keyIndex: 1, hosted: true })
        assert.equal(primary.mobile.isHostedAccount(), true)
        assert.deepEqual(
            simulated.calls.map((call) => call.kind),
            ['setup', 'process', 'report']
        )
        assert.deepEqual(simulated.calls[0].input, { phoneNumber: PHONE })
        const request = simulated.calls[1].input as {
            nonce: string
            serverSignedData: string
            phoneNumber: string
            loggingContext: { sessionId: string }
        }
        assert.equal(request.nonce, 'provider-nonce')
        assert.equal(request.serverSignedData, 'provider-signed-data')
        assert.equal(request.phoneNumber, PHONE)
        assert.equal(request.loggingContext.sessionId, 'provider-session')
        assert.deepEqual(simulated.calls[2].input, {
            processAuthRequest: request,
            pairingStatus: 'PAIRED'
        })

        const [consent] = await primary.mobile.listCoexProducts()
        assert.equal(consent.entrypoint, 1)
        assert.ok(consent.chatHistorySharedTs > 0)
        assert.equal(server.companionHost.linkedCompanions().length, 1)

        await until(() => delivery.keyShares.length > 0)
        assert.deepEqual(delivery.keyShares, [HOSTED_JID])
        assert.deepEqual(delivery.history, [], 'with consent the history is deferred, not declined')
    } finally {
        await primary.disconnect().catch(() => undefined)
        await server.stop()
    }
})

test('connectBusinessPlatform without sharing the history sends the hosted device NO_HISTORY', async () => {
    const server = await FakeWaServer.start({ tcp: true })
    const simulated = simulatedGraph(server)
    const { client: primary } = await createBusinessPrimary(server, {
        sessionId: 'coex-connect-decline',
        phoneNumber: PHONE,
        companionHost: { coex: { graph: simulated.graph } }
    })

    try {
        await primary.connect()
        await server.waitForAuthenticatedPipeline(5_000)
        const delivery = observeHostedDelivery(primary)

        await primary.mobile.connectBusinessPlatform(providerQr(3, 'provider-session'), {
            shareHistory: false
        })
        await until(() => delivery.keyShares.length > 0)

        const [refusal] = await primary.mobile.listCoexProducts()
        assert.equal(refusal.entrypoint, 8)
        assert.equal(refusal.chatHistorySharedTs, 0)
        assert.deepEqual(delivery.history, [
            { deviceJid: HOSTED_JID, syncType: proto.Message.HistorySyncType.NO_HISTORY }
        ])
        assert.deepEqual(delivery.keyShares, [HOSTED_JID])
    } finally {
        await primary.disconnect().catch(() => undefined)
        await server.stop()
    }
})

test('connectBusinessPlatform reverts the consent when the server refuses the pairing', async () => {
    const server = await FakeWaServer.start({ tcp: true })
    const simulated = simulatedGraph(server)
    const wrongCert: WaCoexGraphClient = {
        ...simulated.graph,
        processAuthChallenge: async (input) => {
            const { info } = await hostedPairing(server, { refCert: 'not-the-certificate' })
            simulated.calls.push({ kind: 'process', input })
            return { companionPairingInfo: [pairingString(info)], isCritical: false }
        }
    }
    const { client: primary } = await createBusinessPrimary(server, {
        sessionId: 'coex-connect-refused',
        phoneNumber: PHONE,
        companionHost: { coex: { graph: wrongCert } }
    })

    try {
        await primary.connect()
        await server.waitForAuthenticatedPipeline(5_000)

        await assert.rejects(
            () =>
                primary.mobile.connectBusinessPlatform(providerQr(1, 's'), { shareHistory: true }),
            (error: unknown) => error instanceof WaCoexError
        )

        assert.equal(primary.mobile.isHostedAccount(), false)
        assert.deepEqual(await primary.mobile.listCoexProducts(), [])
        const report = simulated.calls.at(-1)
        assert.equal(report?.kind, 'report')
        assert.equal((report?.input as { pairingStatus: string }).pairingStatus, 'ERROR')
    } finally {
        await primary.disconnect().catch(() => undefined)
        await server.stop()
    }
})

test('connectBusinessPlatform goes through the SMB token of the session when no graph client is injected', async () => {
    const server = await FakeWaServer.start({ tcp: true })
    const smaxIds: string[] = []
    server.registerIqHandler({ xmlns: 'fb:thrift_iq', type: 'get' }, (iq) => {
        smaxIds.push(iq.attrs.smax_id)
        return buildIqError(iq, { code: 429, text: 'rate-overlimit' })
    })
    const { client: primary } = await createBusinessPrimary(server, {
        sessionId: 'coex-connect-default-graph',
        phoneNumber: PHONE
    })

    try {
        await primary.connect()
        await server.waitForAuthenticatedPipeline(5_000)

        await assert.rejects(
            () =>
                primary.mobile.connectBusinessPlatform(providerQr(1, 's'), { shareHistory: true }),
            (error: unknown) =>
                error instanceof WaCoexSmbTokenError && error.code === 'rate_limited'
        )

        assert.ok(smaxIds.length > 0 && smaxIds.every((id) => id === '118'))
        assert.equal(primary.mobile.isHostedAccount(), false)
        assert.deepEqual(await primary.mobile.listCoexProducts(), [])
        assert.equal(transitionUploads(server).length, 0)
    } finally {
        await primary.disconnect().catch(() => undefined)
        await server.stop()
    }
})

test('after the identity rotation the primary logs in again and pairs on the new connection', async () => {
    const server = await FakeWaServer.start({ tcp: true })
    const seen = trackConnections(server)
    const { client: primary } = await createBusinessPrimary(server, {
        sessionId: 'coex-relogin',
        phoneNumber: PHONE
    })

    try {
        await primary.connect()
        await until(() => seen.pipelines.length === 1)
        assert.equal((await probeMessage(primary)).tag, 'ack', 'a healthy connection acks')

        await primary.mobile.linkHostedDevice((await hostedPairing(server)).info)

        assert.equal(seen.pipelines.length, 2)
        const [stale, fresh] = seen.pipelines
        assert.equal(seen.connectionOf('upload:hosted_transition'), stale)
        assert.equal(seen.connectionOf('pair-device'), fresh, 'nothing but the login goes after')
        await until(() => !stale.isAuthenticated())
        assert.equal(fresh.isAuthenticated(), true)
        assert.equal((await probeMessage(primary)).tag, 'ack', 'the new connection acks')
        assert.equal(primary.mobile.isHostedAccount(), true)
    } finally {
        await primary.disconnect().catch(() => undefined)
        await server.stop()
    }
})

test('a rolled back pairing logs in again after each rotation', async () => {
    const server = await FakeWaServer.start({ tcp: true })
    const seen = trackConnections(server)
    const { client: primary } = await createBusinessPrimary(server, {
        sessionId: 'coex-relogin-rollback',
        phoneNumber: PHONE
    })

    try {
        await primary.connect()
        await until(() => seen.pipelines.length === 1)
        const { info } = await hostedPairing(server, { refCert: 'not-the-certificate' })

        await assert.rejects(
            () => primary.mobile.linkHostedDevice(info),
            (error: unknown) => error instanceof WaCoexError
        )

        assert.equal(seen.pipelines.length, 3)
        const [first, second, third] = seen.pipelines
        assert.equal(seen.connectionOf('upload:hosted_transition'), first)
        assert.equal(seen.connectionOf('pair-device'), second)
        assert.equal(
            seen.connectionOf('upload:plain', 'pair-device'),
            second,
            'the rollback upload carries no token, so no <op>'
        )
        assert.equal(third.isAuthenticated(), true)
        assert.equal((await probeMessage(primary)).tag, 'ack')
    } finally {
        await primary.disconnect().catch(() => undefined)
        await server.stop()
    }
})

test('disconnecting the Business Platform logs in again once the account is E2EE', async () => {
    const server = await FakeWaServer.start({ tcp: true })
    const seen = trackConnections(server)
    const { client: primary } = await createBusinessPrimary(server, {
        sessionId: 'coex-relogin-disconnect',
        phoneNumber: PHONE
    })

    try {
        await primary.connect()
        await until(() => seen.pipelines.length === 1)
        await primary.mobile.linkHostedDevice((await hostedPairing(server)).info)
        assert.equal(seen.pipelines.length, 2)
        server.companionHost.setRemovalCoexToken('removal-token')

        await primary.mobile.disconnectBusinessPlatform()

        assert.equal(seen.pipelines.length, 3)
        assert.equal(seen.connectionOf('upload:e2ee_transition'), seen.pipelines[1])
        assert.equal(primary.mobile.isHostedAccount(), false)
        assert.equal((await probeMessage(primary)).tag, 'ack')
    } finally {
        await primary.disconnect().catch(() => undefined)
        await server.stop()
    }
})

test('the hosted device is provisioned once, on the connection that paired it', async () => {
    const server = await FakeWaServer.start({ tcp: true })
    const simulated = simulatedGraph(server)
    const seen = trackConnections(server)
    const { client: primary } = await createBusinessPrimary(server, {
        sessionId: 'coex-relogin-provision',
        phoneNumber: PHONE,
        companionHost: { coex: { graph: simulated.graph } }
    })

    try {
        await primary.connect()
        await until(() => seen.pipelines.length === 1)
        const delivery = observeHostedDelivery(primary)

        await primary.mobile.connectBusinessPlatform(providerQr(3, 'provider-session'), {
            shareHistory: false
        })
        await until(() => delivery.keyShares.length > 0)
        await new Promise((resolve) => setTimeout(resolve, 100))

        assert.equal(
            seen.pipelines.length,
            2,
            'one login for the transition, none for provisioning'
        )
        assert.deepEqual(delivery.keyShares, [HOSTED_JID])
        assert.deepEqual(delivery.history, [
            { deviceJid: HOSTED_JID, syncType: proto.Message.HistorySyncType.NO_HISTORY }
        ])
    } finally {
        await primary.disconnect().catch(() => undefined)
        await server.stop()
    }
})

test('the server stops acking messages on the connection whose identity was rotated', async () => {
    const server = await FakeWaServer.start({ tcp: true })
    const { client: primary } = await createBusinessPrimary(server, {
        sessionId: 'coex-stale-socket',
        phoneNumber: PHONE
    })

    try {
        await primary.connect()
        await server.waitForAuthenticatedPipeline(5_000)
        const credentials = primary.auth.getCurrentCredentials()!
        const preKeys = [await generatePreKeyPair(9_000)]
        const sameIdentity = buildPreKeyUploadIq(
            credentials.registrationInfo,
            credentials.signedPreKey,
            preKeys
        )
        const rotated = await generateRegistrationInfo()
        const rotatedUpload = buildPreKeyUploadIq(
            rotated,
            await generateSignedPreKey(1, rotated.identityKeyPair.privKey),
            preKeys
        )
        assert.equal((await probeMessage(primary)).tag, 'ack')

        await primary.lowlevel.query(sameIdentity, 3_000)
        assert.equal((await probeMessage(primary)).tag, 'ack', 'a re-upload is no rotation')

        const uploaded = await primary.lowlevel.query(rotatedUpload, 3_000)

        assert.equal(uploaded.attrs.type, 'result')
        await assert.rejects(() => probeMessage(primary, 300), /query timeout/)
        const iq = await primary.lowlevel.query(
            {
                tag: 'iq',
                attrs: { xmlns: 'passive', type: 'set', to: 's.whatsapp.net' },
                content: [{ tag: 'active', attrs: {} }]
            },
            3_000
        )
        assert.equal(iq.attrs.type, 'result', 'IQs keep working on that connection')
    } finally {
        await primary.disconnect().catch(() => undefined)
        await server.stop()
    }
})

test('the provider removing the hosted device delivers the coex_token and the unpairing goes through', async () => {
    const server = await FakeWaServer.start({ tcp: true })
    const { client: primary } = await createBusinessPrimary(server, {
        sessionId: 'coex-provider-removal',
        phoneNumber: PHONE
    })
    const seen = trackConnections(server)
    const errors: Error[] = []
    primary.on('companion_host_error', (error) => errors.push(error))

    try {
        await primary.connect()
        await until(() => seen.pipelines.length === 1)
        await primary.mobile.linkHostedDevice((await hostedPairing(server)).info)
        const hostedIdentity = identityPublicKey(primary)
        assert.equal(seen.pipelines.length, 2, 'the hosted transition logged in again')

        const token = await server.removeHostedDeviceByProvider(seen.pipelines[1])
        await until(() => !primary.mobile.isHostedAccount())
        await until(() => seen.pipelines.length === 3)

        assert.equal(token.length, 100)
        const teardown = transitionUploads(server).at(-1)!
        assert.deepEqual(teardown.transition, { reason: 'e2ee_transition', coexToken: token })
        assert.ok(uint8Equal(teardown.identityKey, identityPublicKey(primary)))
        assert.equal(uint8Equal(identityPublicKey(primary), hostedIdentity), false)
        assert.deepEqual(server.companionHost.linkedCompanions(), [])
        assert.deepEqual(await primary.mobile.listCompanions(), [])
        assert.deepEqual(errors, [])
        await until(() => primary.getState().connected)
        assert.equal((await probeMessage(primary)).tag, 'ack', 'the E2EE login acks')
    } finally {
        await primary.disconnect().catch(() => undefined)
        await server.stop()
    }
})

test('an armed teardown answers an identity replacing upload without the token with 503 and takes it with the token', async () => {
    const server = await FakeWaServer.start({ tcp: true })
    const { client: primary } = await createBusinessPrimary(server, {
        sessionId: 'coex-teardown-gate',
        phoneNumber: PHONE
    })

    try {
        await primary.connect()
        await server.waitForAuthenticatedPipeline(5_000)
        server.companionHost.requireCoexTokenForTeardown('teardown-token')
        const credentials = primary.auth.getCurrentCredentials()!
        const preKeys = [await generatePreKeyPair(9_000)]
        const rotated = await generateRegistrationInfo()
        const signedPreKey = await generateSignedPreKey(1, rotated.identityKeyPair.privKey)
        const rotatedUpload = (transition?: { reason: string; coexToken: string }) =>
            primary.lowlevel.query(
                buildPreKeyUploadIq(rotated, signedPreKey, preKeys, transition),
                3_000
            )

        const routine = await primary.lowlevel.query(
            buildPreKeyUploadIq(credentials.registrationInfo, credentials.signedPreKey, preKeys),
            3_000
        )
        assert.equal(routine.attrs.type, 'result', 'a top-up with the same identity is fine')

        for (const transition of [
            undefined,
            { reason: 'e2ee_transition', coexToken: 'not-the-token' }
        ]) {
            const refused = await rotatedUpload(transition)
            assert.equal(refused.attrs.type, 'error')
            const error = Array.isArray(refused.content) ? refused.content[0] : undefined
            assert.deepEqual(error?.attrs, { code: '503', text: 'service-unavailable' })
        }
        const rotatedKey = toRawPubKey(rotated.identityKeyPair.pubKey)
        assert.equal(
            server
                .capturedPreKeyUploadsSnapshot()
                .some((upload) => uint8Equal(upload.identityKey, rotatedKey)),
            false,
            'a refused upload is not learned'
        )

        const accepted = await rotatedUpload({
            reason: 'e2ee_transition',
            coexToken: 'teardown-token'
        })

        assert.equal(accepted.attrs.type, 'result')
        assert.ok(
            uint8Equal(server.capturedPreKeyUploadsSnapshot().at(-1)!.identityKey, rotatedKey)
        )
    } finally {
        await primary.disconnect().catch(() => undefined)
        await server.stop()
    }
})

/** Answers 503 to the `e2ee_transition` uploads the client sends while `refuse()` says so. */
function refuseTeardownUploads(server: FakeWaServer, refuse: () => boolean) {
    const attempts: string[] = []
    server.registerIqHandler({ xmlns: 'encrypt', type: 'set' }, (iq) => {
        const op = Array.isArray(iq.content) ? iq.content.find((child) => child.tag === 'op') : null
        if (op?.attrs.reason !== 'e2ee_transition') {
            return null
        }
        attempts.push(iq.attrs.id)
        return refuse() ? buildIqError(iq, { code: 503, text: 'service-unavailable' }) : null
    })
    return attempts
}

test('a 503 on the unpairing upload is retried until the server accepts it', async () => {
    const server = await FakeWaServer.start({ tcp: true })
    const { client: primary } = await createBusinessPrimary(server, {
        sessionId: 'coex-upload-retry',
        phoneNumber: PHONE,
        companionHost: { coex: { prekeyUploadRetry: { attempts: 5, delayMs: 10 } } }
    })
    let refusals = 2
    const attempts = refuseTeardownUploads(server, () => refusals-- > 0)

    try {
        await primary.connect()
        await server.waitForAuthenticatedPipeline(5_000)
        await primary.mobile.linkHostedDevice((await hostedPairing(server)).info)
        server.companionHost.setRemovalCoexToken('removal-token')

        await primary.mobile.disconnectBusinessPlatform()

        assert.equal(attempts.length, 3, 'two refusals, then the accepted upload')
        assert.equal(primary.mobile.isHostedAccount(), false)
        const [accepted] = transitionUploads(server).filter(
            (upload) => upload.transition?.reason === 'e2ee_transition'
        )
        assert.equal(accepted.transition?.coexToken, 'removal-token')
        assert.ok(uint8Equal(accepted.identityKey, identityPublicKey(primary)))
        assert.equal((await probeMessage(primary)).tag, 'ack')
    } finally {
        await primary.disconnect().catch(() => undefined)
        await server.stop()
    }
})

test('an unpairing upload that keeps failing reports the diverged identity, and a second try recovers it', async () => {
    const server = await FakeWaServer.start({ tcp: true })
    const { client: primary } = await createBusinessPrimary(server, {
        sessionId: 'coex-identity-diverged',
        phoneNumber: PHONE,
        companionHost: { coex: { prekeyUploadRetry: { attempts: 3, delayMs: 10 } } }
    })
    let refusing = true
    const attempts = refuseTeardownUploads(server, () => refusing)
    const errors: Error[] = []
    primary.on('companion_host_error', (error) => errors.push(error))

    try {
        await primary.connect()
        await server.waitForAuthenticatedPipeline(5_000)
        await primary.mobile.linkHostedDevice((await hostedPairing(server)).info)
        const learnedByServer = server.capturedPreKeyUploadsSnapshot().at(-1)!.identityKey
        server.companionHost.setRemovalCoexToken('removal-token')

        await assert.rejects(
            () => primary.mobile.disconnectBusinessPlatform(),
            (error: unknown) =>
                error instanceof WaCoexError &&
                error.code === 'identity_diverged' &&
                error.iqCode === 503
        )

        assert.equal(attempts.length, 3)
        assert.equal(primary.mobile.isHostedAccount(), true)
        assert.equal(
            uint8Equal(identityPublicKey(primary), learnedByServer),
            false,
            'the local identity moved on'
        )
        assert.ok(
            uint8Equal(server.capturedPreKeyUploadsSnapshot().at(-1)!.identityKey, learnedByServer),
            'the server still holds the previous one'
        )
        assert.ok(errors.some((error) => error instanceof WaCoexError))

        refusing = false
        await primary.mobile.disconnectBusinessPlatform()

        assert.equal(primary.mobile.isHostedAccount(), false)
        const recovered = transitionUploads(server).at(-1)!
        assert.deepEqual(recovered.transition, {
            reason: 'e2ee_transition',
            coexToken: 'removal-token'
        })
        assert.ok(uint8Equal(recovered.identityKey, identityPublicKey(primary)))
        assert.equal((await probeMessage(primary)).tag, 'ack')
    } finally {
        await primary.disconnect().catch(() => undefined)
        await server.stop()
    }
})

test('hosted notifications with a provider id and an empty sync reach the app as typed events', async () => {
    const server = await FakeWaServer.start({ tcp: true })
    const { client: primary } = await createBusinessPrimary(server, {
        sessionId: 'coex-hosted-events',
        phoneNumber: PHONE
    })
    const events: Array<{ kind: string; productSurface?: string; providerId?: string }> = []
    primary.on('hosted_notification', (event) => events.push(event))

    try {
        await primary.connect()
        const pipeline = await server.waitForAuthenticatedPipeline(5_000)

        await server.pushHostedNotification(pipeline, [
            {
                tag: 'onboarding_status',
                attrs: { product_surface: 'business_platform', status: 'completed' },
                content: [
                    {
                        tag: 'provider_info',
                        attrs: {},
                        content: [{ tag: 'id', attrs: {}, content: TEXT.encode('988372223287391') }]
                    }
                ]
            }
        ])
        await server.pushHostedNotification(pipeline, [{ tag: 'sync', attrs: {} }])
        await until(() => events.length === 2)

        assert.deepEqual(
            events.map((event) => [event.kind, event.productSurface, event.providerId]),
            [
                ['onboarding_status', 'business_platform', '988372223287391'],
                ['sync', undefined, undefined]
            ]
        )
    } finally {
        await primary.disconnect().catch(() => undefined)
        await server.stop()
    }
})

test('the hosted device answers from its LID on the session the primary opened toward its PN address', async () => {
    const server = await FakeWaServer.start({ tcp: true })
    const seen = trackConnections(server)
    const { client: primary } = await createBusinessPrimary(server, {
        sessionId: 'coex-one-hosted-session',
        phoneNumber: PHONE,
        lidUser: LID_USER
    })
    const received: string[] = []
    primary.on('message', (event) => {
        if (event.message?.conversation) {
            received.push(event.message.conversation)
        }
    })

    try {
        await primary.connect()
        await until(() => seen.pipelines.length === 1)
        await primary.mobile.linkHostedDevice((await hostedPairing(server)).info)

        const hosted = await server.createFakePeer(
            { jid: HOSTED_LID_JID, aliases: [HOSTED_JID] },
            seen.pipelines[1]
        )
        const provisioning = await hosted.expectMessage({ timeoutMs: 15_000 })
        assert.equal(
            provisioning.stanza.attrs.to,
            HOSTED_JID,
            'the pairing answer is what it is sent to'
        )
        assert.equal(provisioning.encType, 'pkmsg')

        await hosted.sendConversation('hello from the hosted device')
        await until(() => received.includes('hello from the hosted device'))
        await new Promise((resolve) => setTimeout(resolve, 100))

        const retries = server
            .capturedStanzaSnapshot()
            .filter((node) => node.tag === 'receipt' && node.attrs.type === 'retry')
        assert.deepEqual(retries, [], 'its first message decrypts without a retry')

        const sentToHosted = () =>
            server
                .capturedStanzaSnapshot()
                .filter((node) => node.tag === 'message' && node.attrs.to === HOSTED_JID)
        await until(() => sentToHosted().length === 2, 5_000)
        const sentBefore = sentToHosted().length
        await primary.mobile.sendNoHistorySync(HOSTED_JID)
        const reply = sentToHosted()
        assert.equal(reply.length, sentBefore + 1)
        const content = reply[reply.length - 1].content
        const enc = Array.isArray(content)
            ? content.find((child) => child.tag === 'enc')
            : undefined
        assert.equal(enc?.attrs.type, 'msg', 'it goes on the session the hosted device answered on')
    } finally {
        await primary.disconnect().catch(() => undefined)
        await server.stop()
    }
})
