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
    computeAdvIdentityHmac,
    verifyDeviceIdentityAccountSignature,
    verifyKeyIndexListSignature
} from 'zapo-js/signal'
import { bytesToBase64, concatBytes, uint8Equal } from 'zapo-js/util'

import { FakeWaServer } from '../api/FakeWaServer'
import { buildIqError } from '../protocol/iq/router'

import { createZapoMobileClient } from './helpers/zapo-mobile-client'

const PHONE = '5511970004444'
const HOSTED_JID = `${PHONE}:99@hosted`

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

async function until(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!condition()) {
        assert.ok(Date.now() < deadline, 'condition not reached in time')
        await new Promise((resolve) => setTimeout(resolve, 10))
    }
}

test('mobile primary transitions to hosted and pairs the Cloud API device end to end', async () => {
    const server = await FakeWaServer.start({ tcp: true })
    const { client: primary } = await createZapoMobileClient(server, {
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
    const { client: primary } = await createZapoMobileClient(server, {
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
    const { client: primary } = await createZapoMobileClient(server, {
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
    const { client: primary } = await createZapoMobileClient(server, {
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
            [
                { reason: 'hosted_transition', coexToken: info.ref },
                { reason: 'e2ee_transition', coexToken: info.ref }
            ]
        )
    } finally {
        await primary.disconnect().catch(() => undefined)
        await server.stop()
    }
})

test('the server dropping the hosted device from account_sync unpairs the account', async () => {
    const server = await FakeWaServer.start({ tcp: true })
    const { client: primary } = await createZapoMobileClient(server, {
        sessionId: 'coex-server-unpair',
        phoneNumber: PHONE
    })

    try {
        await primary.connect()
        const pipeline = await server.waitForAuthenticatedPipeline(5_000)
        await primary.mobile.linkHostedDevice((await hostedPairing(server)).info)
        const hostedIdentity = identityPublicKey(primary)
        const uploadsBefore = server.capturedPreKeyUploadsSnapshot().length

        await server.pushAccountSyncDevices(pipeline, {
            devices: [{ deviceJid: `${PHONE}@s.whatsapp.net`, keyIndex: 0 }]
        })
        await until(() => !primary.mobile.isHostedAccount())

        assert.equal(uint8Equal(identityPublicKey(primary), hostedIdentity), false)
        assert.equal(server.capturedPreKeyUploadsSnapshot().length, uploadsBefore + 1)
        assert.deepEqual(await primary.mobile.listCompanions(), [])
    } finally {
        await primary.disconnect().catch(() => undefined)
        await server.stop()
    }
})

test('connectBusinessPlatform from a provider QR pairs the hosted device and defers its history when shared', async () => {
    const server = await FakeWaServer.start({ tcp: true })
    const simulated = simulatedGraph(server)
    const { client: primary } = await createZapoMobileClient(server, {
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
    const { client: primary } = await createZapoMobileClient(server, {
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
    const { client: primary } = await createZapoMobileClient(server, {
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
    const { client: primary } = await createZapoMobileClient(server, {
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
