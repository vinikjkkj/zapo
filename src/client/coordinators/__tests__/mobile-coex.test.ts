import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { ParsedCoexPairingString } from '@auth/pairing/coex-qr'
import { WaCoexError } from '@auth/pairing/hosted-pairing'
import type { WaAuthCredentials } from '@auth/types'
import { WaAuthClient } from '@auth/WaAuthClient'
import type { WaCoexGraphClient } from '@client/coordinators/WaCoexEnrollment'
import {
    WaMobileCoordinator,
    type WaMobileCoordinatorDeps
} from '@client/coordinators/WaMobileCoordinator'
import type {
    CoexPendingTransition,
    CoexProductState,
    CompanionHostEpochState,
    CompanionRecord
} from '@client/persistence/companion-host'
import { toRawPubKey, X25519 } from '@crypto'
import { createNoopLogger, type Logger } from '@infra/log/types'
import { proto, type Proto } from '@proto'
import {
    ADV_PREFIX_HOSTED_ACCOUNT_SIGNATURE,
    computeAdvIdentityHmac,
    generatePreKeyPair,
    generateRegistrationInfo,
    generateSignedPreKey,
    verifyDeviceIdentityAccountSignature,
    verifyKeyIndexListSignature
} from '@signal'
import { WaDeviceListMemoryStore } from '@store/memory/device-list.store'
import { WaIdentityMemoryStore } from '@store/memory/identity.store'
import { WaPreKeyMemoryStore } from '@store/memory/pre-key.store'
import { SenderKeyMemoryStore } from '@store/memory/sender-key.store'
import { WaSessionMemoryStore } from '@store/memory/session.store'
import { WaSignalMemoryStore } from '@store/memory/signal.store'
import { type BinaryNode, findNodeChild, getFirstNodeChild, getNodeChildren } from '@transport'
import {
    bytesToBase64,
    bytesToBase64UrlSafe,
    concatBytes,
    TEXT_ENCODER,
    uint8Equal
} from '@util/bytes'

const PHONE = '5511999999999'
const ME_JID = `${PHONE}@s.whatsapp.net`
const HOSTED_JID = `${PHONE}:99@hosted`
const ME_LID = '111122223333444@lid'
const HOSTED_LID_JID = '111122223333444:99@hosted.lid'
const PLAIN_JID = `${PHONE}:12@s.whatsapp.net`
const NOW_MS = 1_700_000_000_000
const SOCKET = {
    sendNode: () => Promise.resolve(),
    query: () => Promise.resolve({ tag: 'iq', attrs: { type: 'result' } } as BinaryNode)
}

function createAuthStore(initial: WaAuthCredentials | null) {
    let current = initial
    return {
        load: () => Promise.resolve(current),
        save: (credentials: WaAuthCredentials) => {
            current = credentials
            return Promise.resolve()
        },
        clear: () => {
            current = null
            return Promise.resolve()
        }
    }
}

function authClientOptions() {
    return { deviceBrowser: 'Chrome', deviceOsDisplayName: 'Windows' } as const
}

async function createAuthClient(advAccountType: Proto.ADVEncryptionType | undefined, lid: boolean) {
    const seed = new WaAuthClient(authClientOptions(), {
        logger: createNoopLogger(),
        authStore: createAuthStore(null),
        signalStore: new WaSignalMemoryStore(),
        preKeyStore: new WaPreKeyMemoryStore(),
        socket: SOCKET
    })
    const fresh = await seed.loadOrCreateCredentials()
    const signalStore = new WaSignalMemoryStore()
    const preKeyStore = new WaPreKeyMemoryStore()
    const authClient = new WaAuthClient(authClientOptions(), {
        logger: createNoopLogger(),
        authStore: createAuthStore({
            ...fresh,
            meJid: ME_JID,
            ...(lid ? { meLid: ME_LID } : {}),
            ...(advAccountType !== undefined ? { advAccountType } : {})
        }),
        signalStore,
        preKeyStore,
        socket: SOCKET
    })
    await authClient.loadOrCreateCredentials()
    return { authClient, signalStore, preKeyStore }
}

function record(deviceJid: string, keyIndex: number, hosted = false): CompanionRecord {
    return {
        deviceJid,
        keyIndex,
        companionIdentityPublicKey: new Uint8Array([keyIndex]),
        addedAtSeconds: 1,
        ...(hosted ? { hosted: true, platformType: 23 } : {})
    }
}

function result(content?: BinaryNode[]): BinaryNode {
    return { tag: 'iq', attrs: { type: 'result' }, ...(content ? { content } : {}) }
}

function errorIq(code: number): BinaryNode {
    return {
        tag: 'iq',
        attrs: { type: 'error' },
        content: [{ tag: 'error', attrs: { code: String(code), text: 'nope' } }]
    }
}

interface HarnessConfig {
    readonly hosted?: boolean
    /** The account type the credentials carry; unset reads as a store that never saved one. */
    readonly advAccountType?: Proto.ADVEncryptionType
    /** Gives the account the LID the server lists its devices under. */
    readonly lid?: boolean
    /** The saved epoch; a function reads it against the identity the account holds. */
    readonly epoch?:
        | CompanionHostEpochState
        | ((identityPublicKey: Uint8Array) => CompanionHostEpochState)
    readonly serverDeviceJids?: readonly string[]
    /** Device list cached for the account before the test starts, as an unrefreshed one would be. */
    readonly staleDeviceJids?: readonly string[]
    readonly respond?: (context: string, node: BinaryNode) => BinaryNode | undefined
    readonly coex?: WaMobileCoordinatorDeps['coex']
    readonly reconnect?: () => Promise<void>
    readonly logger?: Logger
    /** `false` makes the session a plain WhatsApp primary. */
    readonly business?: boolean
    /** `false` makes the session a web companion. */
    readonly mobilePrimary?: boolean
    /** Keeps the answer of the first query of `context` pending until `until` settles. */
    readonly hold?: { readonly context: string; readonly until: Promise<void> }
    /** Makes the next `failingSaves.count` saves of the epoch throw. */
    readonly failingSaves?: { count: number }
    /** Keeps the first own-device lookup pending until `until` settles. */
    readonly holdSync?: { readonly until: Promise<void> }
    /** Makes the own-device lookup fail while `fail` is set. */
    readonly syncFailure?: { fail: boolean }
    /** Keeps the first save of the epoch pending until `until` settles; the list `saved` keeps completion order. */
    readonly slowFirstSave?: { readonly until: Promise<void>; readonly reached?: () => void }
    /** Runs each time a transition waits for the post-connect tasks. */
    readonly onPassiveWait?: () => Promise<void>
    /** Runs while a save of the epoch is in flight, before it completes. */
    readonly onSave?: (state: CompanionHostEpochState) => Promise<void>
}

interface PeerMessageLog {
    readonly peerMessages: Array<{
        readonly deviceJid: string
        readonly message: Proto.Message.IProtocolMessage
    }>
    readonly keyShares: string[]
}

async function createHarness(config: HarnessConfig = {}) {
    const { authClient, signalStore, preKeyStore } = await createAuthClient(
        config.advAccountType ??
            (config.hosted === true ? proto.ADVEncryptionType.HOSTED : undefined),
        config.lid === true
    )
    const stores = {
        signal: signalStore,
        preKey: preKeyStore,
        session: new WaSessionMemoryStore(),
        identity: new WaIdentityMemoryStore(),
        senderKey: new SenderKeyMemoryStore(),
        deviceList: new WaDeviceListMemoryStore()
    }
    if (config.staleDeviceJids) {
        await stores.deviceList.upsertUserDevicesBatch([
            {
                userJid: ME_JID,
                deviceJids: [...config.staleDeviceJids],
                updatedAtMs: Date.now()
            }
        ])
    }
    const syncCalls: Array<readonly string[]> = []
    /** Whether each own-device lookup asked to skip the cache. */
    const syncFresh: boolean[] = []
    let syncHeld = false
    let firstSaveSeen = false
    let held = false
    const queries: Array<{ context: string; node: BinaryNode }> = []
    const emitted: Array<[string, unknown[]]> = []
    const incomingHandlers: Array<(node: BinaryNode) => Promise<boolean>> = []
    const saved: CompanionHostEpochState[] = []
    /** The identity public key in the credentials when each epoch in `saved` was written. */
    const identityAtSave: Uint8Array[] = []
    const log: PeerMessageLog = { peerMessages: [], keyShares: [] }
    const order: string[] = []
    const deps = {
        logger: config.logger ?? createNoopLogger(),
        authClient,
        messageDispatch: {
            sendAppStateSyncKeyShare: (deviceJid: string) => {
                log.keyShares.push(deviceJid)
                order.push('key share')
                return Promise.resolve()
            },
            publishProtocolMessageToDevice: (
                deviceJid: string,
                message: Proto.Message.IProtocolMessage
            ) => {
                log.peerMessages.push({ deviceJid, message })
                order.push('peer message')
                return Promise.resolve({})
            }
        },
        chatCoordinator: { set: () => Promise.resolve() },
        deviceSync: {
            // Answers from the device-list cache when it holds the user, as the real sync does, unless asked fresh.
            syncDeviceList: async (
                userJids: readonly string[],
                _timeoutMs?: number,
                options?: { readonly fresh?: boolean }
            ) => {
                syncCalls.push([...userJids])
                syncFresh.push(options?.fresh === true)
                if (config.holdSync && !syncHeld) {
                    syncHeld = true
                    await config.holdSync.until
                }
                if (config.syncFailure?.fail) {
                    throw new Error('usync timed out')
                }
                const [cached] = options?.fresh
                    ? []
                    : await stores.deviceList.getUserDevicesBatch([ME_JID])
                return [{ deviceJids: [...(cached?.deviceJids ?? config.serverDeviceJids ?? [])] }]
            }
        },
        appStateStore: { getActiveSyncKey: () => Promise.resolve({ keyId: new Uint8Array([1]) }) },
        stores,
        queryWithContext: async (context: string, node: BinaryNode) => {
            queries.push({ context, node })
            order.push(context)
            if (config.hold?.context === context && !held) {
                held = true
                await config.hold.until
            }
            const custom = config.respond?.(context, node)
            if (custom) {
                return custom
            }
            if (context === 'companion-host.pair-device') {
                const pairDevice = getFirstNodeChild(node)
                const hosted = pairDevice ? findNodeChild(pairDevice, 'ref-cert') : undefined
                return result([{ tag: 'device', attrs: { jid: hosted ? HOSTED_JID : PLAIN_JID } }])
            }
            return result()
        },
        emitEvent: (event: string, ...args: unknown[]) => {
            emitted.push([event, args])
        },
        isMobilePrimary: () => config.mobilePrimary !== false,
        isBusinessPrimary: () => config.business !== false,
        subscribeProtocolMessage: () => () => undefined,
        registerIncomingHandler: (registration: {
            handler: (node: BinaryNode) => Promise<boolean>
        }) => {
            incomingHandlers.push(registration.handler)
            return () => undefined
        },
        persistence: {
            load: () =>
                typeof config.epoch === 'function'
                    ? config.epoch(
                          authClient.getCurrentCredentials()!.registrationInfo.identityKeyPair
                              .pubKey
                      )
                    : (config.epoch ?? null),
            save: async (state: CompanionHostEpochState) => {
                if (config.failingSaves && config.failingSaves.count > 0) {
                    config.failingSaves.count -= 1
                    throw new Error('disk full')
                }
                if (config.slowFirstSave && !firstSaveSeen) {
                    firstSaveSeen = true
                    config.slowFirstSave.reached?.()
                    await config.slowFirstSave.until
                }
                await config.onSave?.(state)
                saved.push(state)
                identityAtSave.push(
                    authClient.getCurrentCredentials()!.registrationInfo.identityKeyPair.pubKey
                )
            }
        },
        coex: config.coex,
        waitForPassiveTasks: () => {
            order.push('passive tasks')
            return config.onPassiveWait?.() ?? Promise.resolve()
        },
        reconnect: () => {
            order.push('reconnect')
            return config.reconnect ? config.reconnect() : Promise.resolve()
        },
        now: () => NOW_MS
    } as unknown as WaMobileCoordinatorDeps
    const coordinator = new WaMobileCoordinator(deps)
    return {
        coordinator,
        authClient,
        stores,
        queries,
        emitted,
        incomingHandlers,
        saved,
        identityAtSave,
        log,
        /** Own-device lookups the coordinator asked the device sync for. */
        syncCalls,
        syncFresh,
        /** Queries, reconnects and passive-task waits in the order they happened. */
        order,
        epoch: () => saved.at(-1),
        contexts: () => queries.map((query) => query.context),
        query: (context: string) => queries.filter((entry) => entry.context === context),
        credentials: () => authClient.getCurrentCredentials()!
    }
}

async function makeHostedInfo(ref = 'CAPI-REF-1') {
    const identity = await X25519.generateKeyPair()
    const noise = await X25519.generateKeyPair()
    const advSecret = (await X25519.generateKeyPair()).privKey
    const info: ParsedCoexPairingString = {
        ref,
        noisePublicKey: noise.pubKey,
        identityPublicKey: identity.pubKey,
        advSecretKey: advSecret,
        platform: 'j',
        refCert: 'CERT-1'
    }
    return { info, identity }
}

async function makePlainQr() {
    const identity = await X25519.generateKeyPair()
    const noise = await X25519.generateKeyPair()
    const advSecret = (await X25519.generateKeyPair()).privKey
    const qr = [
        'REF123',
        bytesToBase64UrlSafe(noise.pubKey),
        bytesToBase64UrlSafe(identity.pubKey),
        bytesToBase64UrlSafe(advSecret),
        'CHROME'
    ].join(',')
    return { qr, identity, advSecret }
}

function pairDeviceChildren(node: BinaryNode): readonly BinaryNode[] {
    const pairDevice = getFirstNodeChild(node)
    assert.ok(pairDevice)
    return getNodeChildren(pairDevice)
}

function decodeUploadedIdentity(node: BinaryNode) {
    const content = pairDeviceChildren(node).find(
        (child) => child.tag === 'device-identity'
    )?.content
    assert.ok(content instanceof Uint8Array)
    const wrapped = proto.ADVSignedDeviceIdentityHMAC.decode(content)
    const signed = proto.ADVSignedDeviceIdentity.decode(wrapped.details!)
    const details = proto.ADVDeviceIdentity.decode(signed.details!)
    return { wrapped, signed, details }
}

function decodeUploadedKeyIndexList(node: BinaryNode) {
    const content = pairDeviceChildren(node).find(
        (child) => child.tag === 'key-index-list'
    )?.content
    assert.ok(content instanceof Uint8Array)
    const signed = proto.ADVSignedKeyIndexList.decode(content)
    return { signed, list: proto.ADVKeyIndexList.decode(signed.details!) }
}

function uploadOp(node: BinaryNode): BinaryNode | undefined {
    const first = getNodeChildren(node)[0]
    return first?.tag === 'op' ? first : undefined
}

function opToken(op: BinaryNode | undefined): string | undefined {
    const content = op?.content
    return Array.isArray(content) ? (content[0]?.content as string | undefined) : undefined
}

async function until(condition: () => boolean, timeoutMs = 20_000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!condition()) {
        assert.ok(Date.now() < deadline, 'condition not reached in time')
        await new Promise((resolve) => setTimeout(resolve, 5))
    }
}

test('linkHostedDevice transitions an E2EE account to hosted, then pairs the hosted device', async () => {
    const harness = await createHarness({
        epoch: { rawId: 777, currentKeyIndex: 0, companions: [] }
    })
    const oldIdentity = harness.credentials().registrationInfo.identityKeyPair
    const { info, identity } = await makeHostedInfo()

    const linked = await harness.coordinator.linkHostedDevice(info)

    assert.deepEqual(linked, { deviceJid: HOSTED_JID, keyIndex: 1, hosted: true })
    assert.deepEqual(harness.contexts(), ['coex.prekeys-upload', 'companion-host.pair-device'])

    const credentials = harness.credentials()
    const newIdentity = credentials.registrationInfo.identityKeyPair
    assert.equal(harness.coordinator.isHostedAccount(), true)
    assert.equal(credentials.advAccountType, proto.ADVEncryptionType.HOSTED)
    assert.equal(uint8Equal(newIdentity.pubKey, oldIdentity.pubKey), false, 'identity rotated')

    const upload = harness.query('coex.prekeys-upload')[0].node
    const op = uploadOp(upload)
    assert.deepEqual(op?.attrs, { mode: 'set', reason: 'hosted_transition' })
    assert.equal(opToken(op), info.ref, 'the QR ref stands in as the coex token')
    assert.deepEqual(
        getNodeChildren(upload)
            .slice(1)
            .map((child) => child.tag),
        ['identity', 'registration', 'type', 'list', 'skey']
    )
    const uploadedIdentity = findNodeChild(upload, 'identity')?.content
    assert.ok(uploadedIdentity instanceof Uint8Array)
    assert.ok(uint8Equal(uploadedIdentity, toRawPubKey(newIdentity.pubKey)))
    assert.equal(credentials.serverHasPreKeys, true)

    const pairDevice = harness.query('companion-host.pair-device')[0].node
    const children = pairDeviceChildren(pairDevice)
    assert.equal(children.at(-1)?.tag, 'ref-cert')
    assert.equal(children.at(-1)?.content, 'CERT-1')
    assert.equal(children.find((child) => child.tag === 'ref')?.content, info.ref)

    const { wrapped, signed, details } = decodeUploadedIdentity(pairDevice)
    assert.equal(details.deviceType, proto.ADVEncryptionType.HOSTED)
    assert.equal(details.accountType, proto.ADVEncryptionType.HOSTED)
    assert.equal(details.keyIndex, 1)
    assert.notEqual(details.rawId, 777, 'the ADV epoch restarted with a new raw id')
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
    assert.ok(uint8Equal(signed.accountSignatureKey!, toRawPubKey(newIdentity.pubKey)))
    assert.equal(
        await verifyDeviceIdentityAccountSignature(
            signed.details!,
            signed.accountSignature!,
            identity.pubKey,
            signed.accountSignatureKey!,
            true
        ),
        true
    )

    const { signed: signedList, list } = decodeUploadedKeyIndexList(pairDevice)
    assert.equal(list.rawId, details.rawId)
    assert.equal(list.accountType, proto.ADVEncryptionType.HOSTED)
    assert.deepEqual(list.validIndexes, [0, 1])
    assert.equal(
        await verifyKeyIndexListSignature(
            signedList.details!,
            signedList.accountSignature!,
            signedList.accountSignatureKey!
        ),
        true,
        'the key-index list is verified with [6,2]'
    )

    const companions = await harness.coordinator.listCompanions()
    assert.equal(companions.length, 1)
    assert.equal(companions[0].deviceJid, HOSTED_JID)
    assert.equal(companions[0].hosted, true)
    assert.equal(companions[0].platformType, proto.DeviceProps.PlatformType.CLOUD_API)
    assert.equal(harness.saved.at(-1)?.companions[0].hosted, true)

    const linkedEvent = harness.emitted.find(([event]) => event === 'companion_host_linked')
    assert.deepEqual(linkedEvent?.[1][0], { deviceJid: HOSTED_JID, keyIndex: 1, hosted: true })
})

test('the transition logs companions out first and wipes the old Signal state', async () => {
    const harness = await createHarness({
        epoch: {
            rawId: 5,
            currentKeyIndex: 3,
            companions: [record(`${PHONE}:8@s.whatsapp.net`, 3)]
        },
        respond: (context) =>
            context === 'companion-host.remove-all-devices'
                ? result([{ tag: 'coex_token', attrs: {}, content: 'token-from-removal' }])
                : undefined
    })
    const staleAddress = { user: '5511888888888', device: 0 }
    await harness.stores.identity.setRemoteIdentity(staleAddress, new Uint8Array(32).fill(7))
    const stalePreKey = await generatePreKeyPair(4_000)
    await harness.stores.preKey.putPreKey(stalePreKey)
    const { info } = await makeHostedInfo()

    await harness.coordinator.linkHostedDevice(info)

    assert.deepEqual(harness.contexts(), [
        'companion-host.remove-all-devices',
        'coex.prekeys-upload',
        'companion-host.pair-device'
    ])
    const removal = getFirstNodeChild(harness.query('companion-host.remove-all-devices')[0].node)
    assert.deepEqual(removal?.attrs, { all: 'true', reason: 'user_initiated_pairing' })
    assert.equal(
        opToken(uploadOp(harness.query('coex.prekeys-upload')[0].node)),
        'token-from-removal',
        'the token of the removal answer replaces the QR ref'
    )
    assert.equal(await harness.stores.identity.getRemoteIdentity(staleAddress), null)
    assert.equal(await harness.stores.preKey.getPreKeyById(4_000), null)
    const revoked = harness.emitted.filter(([event]) => event === 'companion_host_revoked')
    assert.equal(revoked.length, 1)
    assert.equal(
        harness.query('companion-host.key-index-list').length,
        0,
        'the key-index list is not republished for the epoch that is about to restart'
    )
})

test('the rotation drops the post-quantum keys of the old identity and the upload stays classic', async () => {
    const harness = await createHarness()
    const { preKey } = harness.stores
    const kyber = (keyId: number, lastResort: boolean) => ({
        keyId,
        keyPair: { pubKey: new Uint8Array(1568), privKey: new Uint8Array(3168) },
        signature: new Uint8Array(64),
        lastResort
    })
    await preKey.putKyberPreKeys([kyber(10, false), kyber(11, true)])
    await preKey.reserveKyberPreKeyIds(5)
    await preKey.setPqMigrated(true)
    const { info } = await makeHostedInfo()

    await harness.coordinator.linkHostedDevice(info)

    assert.equal(await preKey.getKyberPreKeyById(10), null)
    assert.equal(await preKey.getLatestKyberLastResortKey(), null)
    assert.equal(await preKey.getPqMigrated(), false, 'the new identity provisions its own set')
    assert.equal(await preKey.reserveKyberPreKeyIds(1), 1)
    assert.deepEqual(
        getNodeChildren(harness.query('coex.prekeys-upload')[0].node).map((child) => child.tag),
        ['op', 'identity', 'registration', 'type', 'list', 'skey']
    )
})

test('the rotated identity lands in credentials and the signal store together', async () => {
    const harness = await createHarness()
    const before = harness.credentials().registrationInfo
    const { info } = await makeHostedInfo()

    await harness.coordinator.linkHostedDevice(info)

    const stored = await harness.stores.signal.getRegistrationInfo()
    const credentials = harness.credentials()
    assert.ok(stored)
    assert.equal(stored.registrationId, credentials.registrationInfo.registrationId)
    assert.ok(
        uint8Equal(
            stored.identityKeyPair.pubKey,
            credentials.registrationInfo.identityKeyPair.pubKey
        )
    )
    assert.equal(uint8Equal(stored.identityKeyPair.pubKey, before.identityKeyPair.pubKey), false)
    const signedPreKey = await harness.stores.signal.getSignedPreKey()
    assert.equal(signedPreKey?.keyId, credentials.signedPreKey.keyId)
})

test('a second hosted pairing request is rejected and leaves the account untouched', async () => {
    const harness = await createHarness({
        hosted: true,
        epoch: {
            rawId: 5,
            currentKeyIndex: 1,
            companions: [record(HOSTED_JID, 1, true)]
        }
    })
    const identityBefore = harness.credentials().registrationInfo.identityKeyPair.pubKey
    const { info } = await makeHostedInfo()

    await assert.rejects(
        () => harness.coordinator.linkHostedDevice(info),
        (error: unknown) =>
            error instanceof WaCoexError && error.code === 'duplicate_hosted_pairing_request'
    )

    assert.deepEqual(harness.contexts(), [])
    assert.ok(
        uint8Equal(harness.credentials().registrationInfo.identityKeyPair.pubKey, identityBefore)
    )
    assert.equal(harness.coordinator.isHostedAccount(), true)
})

test('a plain companion on a hosted account with a hosted device pairs without a transition', async () => {
    const harness = await createHarness({
        hosted: true,
        epoch: {
            rawId: 5,
            currentKeyIndex: 1,
            companions: [record(HOSTED_JID, 1, true)]
        }
    })
    const identity = harness.credentials().registrationInfo.identityKeyPair
    const { qr, identity: companionIdentity, advSecret } = await makePlainQr()

    const linked = await harness.coordinator.linkCompanion(qr)

    assert.deepEqual(linked, { deviceJid: PLAIN_JID, keyIndex: 2 })
    assert.deepEqual(harness.contexts(), ['companion-host.pair-device'])
    const pairDevice = harness.query('companion-host.pair-device')[0].node
    assert.equal(
        pairDeviceChildren(pairDevice).some((child) => child.tag === 'ref-cert'),
        false
    )
    const { wrapped, signed, details } = decodeUploadedIdentity(pairDevice)
    assert.equal(details.accountType, proto.ADVEncryptionType.HOSTED)
    assert.equal(details.deviceType ?? proto.ADVEncryptionType.E2EE, proto.ADVEncryptionType.E2EE)
    assert.equal(wrapped.accountType, proto.ADVEncryptionType.HOSTED)
    assert.ok(
        uint8Equal(
            wrapped.hmac!,
            computeAdvIdentityHmac(
                advSecret,
                concatBytes([ADV_PREFIX_HOSTED_ACCOUNT_SIGNATURE, wrapped.details!])
            )
        ),
        'the HMAC prefix follows the account'
    )
    assert.ok(uint8Equal(signed.accountSignatureKey!, toRawPubKey(identity.pubKey)))
    assert.equal(
        await verifyDeviceIdentityAccountSignature(
            signed.details!,
            signed.accountSignature!,
            companionIdentity.pubKey,
            signed.accountSignatureKey!,
            false
        ),
        true,
        'the account signature stays on [6,0]'
    )
    const { list } = decodeUploadedKeyIndexList(pairDevice)
    assert.equal(list.accountType, proto.ADVEncryptionType.HOSTED)
    assert.deepEqual(list.validIndexes, [0, 1, 2])
    const companions = await harness.coordinator.listCompanions()
    assert.equal(companions.find((entry) => entry.deviceJid === PLAIN_JID)?.hosted, undefined)
})

test('a hosted account with no hosted device transitions again before a plain pairing', async () => {
    const harness = await createHarness({ hosted: true })
    const identityBefore = harness.credentials().registrationInfo.identityKeyPair.pubKey
    const { qr } = await makePlainQr()

    await harness.coordinator.linkCompanion(qr)

    assert.deepEqual(harness.contexts(), ['coex.prekeys-upload', 'companion-host.pair-device'])
    const op = uploadOp(harness.query('coex.prekeys-upload')[0].node)
    assert.equal(op?.attrs.reason, 'hosted_transition')
    assert.equal(opToken(op), 'REF123')
    assert.equal(harness.coordinator.isHostedAccount(), true)
    assert.equal(
        uint8Equal(harness.credentials().registrationInfo.identityKeyPair.pubKey, identityBefore),
        false
    )
    const { details } = decodeUploadedIdentity(harness.query('companion-host.pair-device')[0].node)
    assert.equal(details.accountType, proto.ADVEncryptionType.HOSTED)
    assert.equal(details.deviceType ?? proto.ADVEncryptionType.E2EE, proto.ADVEncryptionType.E2EE)
})

test('a plain pairing on an E2EE account never touches the identity', async () => {
    const harness = await createHarness()
    const identityBefore = harness.credentials().registrationInfo.identityKeyPair.pubKey
    const { qr } = await makePlainQr()

    await harness.coordinator.linkCompanion(qr)

    assert.deepEqual(harness.contexts(), ['companion-host.pair-device'])
    assert.ok(
        uint8Equal(harness.credentials().registrationInfo.identityKeyPair.pubKey, identityBefore)
    )
    assert.equal(harness.coordinator.isHostedAccount(), false)
})

test('a failed hosted pairing rolls the account back to E2EE and rethrows a typed error', async () => {
    const harness = await createHarness({
        respond: (context) => (context === 'companion-host.pair-device' ? errorIq(419) : undefined)
    })
    const identityBefore = harness.credentials().registrationInfo.identityKeyPair.pubKey
    const { info } = await makeHostedInfo('CAPI-REF-9')

    await assert.rejects(
        () => harness.coordinator.linkHostedDevice(info),
        (error: unknown) =>
            error instanceof WaCoexError &&
            error.code === 'offboarding_in_progress' &&
            error.iqCode === 419
    )

    assert.deepEqual(harness.contexts(), [
        'coex.prekeys-upload',
        'companion-host.pair-device',
        'coex.prekeys-upload'
    ])
    const [transition, , rollback] = harness.queries.map((entry) => uploadOp(entry.node))
    assert.equal(transition?.attrs.reason, 'hosted_transition')
    assert.equal(opToken(transition), 'CAPI-REF-9')
    assert.equal(rollback, undefined, 'the QR ref is the token of the way in only: no <op> back')
    assert.equal(harness.coordinator.isHostedAccount(), false)
    assert.equal(harness.credentials().advAccountType, proto.ADVEncryptionType.E2EE)
    assert.equal(
        uint8Equal(harness.credentials().registrationInfo.identityKeyPair.pubKey, identityBefore),
        false
    )
    assert.deepEqual(await harness.coordinator.listCompanions(), [])
    assert.ok(harness.emitted.some(([event]) => event === 'companion_host_error'))
})

test('disconnectBusinessPlatform rotates, logs everything out and returns to E2EE', async () => {
    const harness = await createHarness({
        hosted: true,
        epoch: {
            rawId: 5,
            currentKeyIndex: 2,
            companions: [record(HOSTED_JID, 1, true), record(PLAIN_JID, 2)]
        },
        respond: (context) =>
            context === 'companion-host.remove-all-devices'
                ? result([{ tag: 'coex_token', attrs: {}, content: 'token-out' }])
                : undefined
    })
    const identityBefore = harness.credentials().registrationInfo.identityKeyPair.pubKey

    await harness.coordinator.disconnectBusinessPlatform()

    assert.deepEqual(harness.contexts(), [
        'companion-host.remove-all-devices',
        'coex.prekeys-upload'
    ])
    const removal = getFirstNodeChild(harness.query('companion-host.remove-all-devices')[0].node)
    assert.deepEqual(removal?.attrs, { all: 'true', reason: 'user_initiated' })
    const op = uploadOp(harness.query('coex.prekeys-upload')[0].node)
    assert.deepEqual(op?.attrs, { mode: 'set', reason: 'e2ee_transition' })
    assert.equal(opToken(op), 'token-out')
    assert.equal(harness.coordinator.isHostedAccount(), false)
    assert.equal(
        uint8Equal(harness.credentials().registrationInfo.identityKeyPair.pubKey, identityBefore),
        false
    )
    assert.deepEqual(await harness.coordinator.listCompanions(), [])
    const revoked = harness.emitted.filter(([event]) => event === 'companion_host_revoked')
    assert.equal(revoked.length, 2)
})

test('disconnectBusinessPlatform does nothing on an account that is not hosted', async () => {
    const harness = await createHarness()
    const identityBefore = harness.credentials().registrationInfo.identityKeyPair.pubKey

    await harness.coordinator.disconnectBusinessPlatform()

    assert.deepEqual(harness.contexts(), [])
    assert.ok(
        uint8Equal(harness.credentials().registrationInfo.identityKeyPair.pubKey, identityBefore)
    )
})

test('account_sync without the hosted device runs the server-initiated unpairing once a fresh lookup agrees', async () => {
    const harness = await createHarness({
        hosted: true,
        serverDeviceJids: [ME_JID],
        epoch: {
            rawId: 5,
            currentKeyIndex: 1,
            companions: [record(HOSTED_JID, 1, true)]
        }
    })
    const identityBefore = harness.credentials().registrationInfo.identityKeyPair.pubKey

    await harness.incomingHandlers[0]({
        tag: 'notification',
        attrs: { type: 'account_sync' },
        content: [
            {
                tag: 'devices',
                attrs: {},
                content: [{ tag: 'device', attrs: { jid: ME_JID, 'key-index': '0' } }]
            }
        ]
    })
    await until(() => !harness.coordinator.isHostedAccount())

    assert.deepEqual(harness.contexts(), ['coex.prekeys-upload'])
    assert.equal(
        uploadOp(harness.query('coex.prekeys-upload')[0].node),
        undefined,
        'without a token the upload is the plain one'
    )
    assert.equal(
        uint8Equal(harness.credentials().registrationInfo.identityKeyPair.pubKey, identityBefore),
        false
    )
    const revoked = harness.emitted.filter(([event]) => event === 'companion_host_revoked')
    assert.deepEqual(
        revoked.map(([, args]) => args[0]),
        [{ deviceJid: HOSTED_JID }]
    )
})

test('a devices notification removing the hosted device unpairs with the token it carried', async () => {
    const harness = await createHarness({
        hosted: true,
        epoch: {
            rawId: 5,
            currentKeyIndex: 1,
            companions: [record(HOSTED_JID, 1, true)]
        }
    })

    await harness.incomingHandlers[0]({
        tag: 'notification',
        attrs: { type: 'devices', id: 'n1', from: ME_JID },
        content: [
            {
                tag: 'remove',
                attrs: {},
                content: [
                    { tag: 'device', attrs: { jid: HOSTED_JID } },
                    { tag: 'coex_token', attrs: {}, content: 'token-from-server' }
                ]
            }
        ]
    })
    await until(() => !harness.coordinator.isHostedAccount())

    assert.deepEqual(harness.contexts(), [
        'companion-host.remove-all-devices',
        'coex.prekeys-upload'
    ])
    const removal = getFirstNodeChild(harness.query('companion-host.remove-all-devices')[0].node)
    assert.equal(removal?.attrs.reason, 'server_initiated')
    const op = uploadOp(harness.query('coex.prekeys-upload')[0].node)
    assert.equal(op?.attrs.reason, 'e2ee_transition')
    assert.equal(opToken(op), 'token-from-server')
})

test('a devices notification about someone else is ignored', async () => {
    const harness = await createHarness({
        hosted: true,
        epoch: {
            rawId: 5,
            currentKeyIndex: 1,
            companions: [record(HOSTED_JID, 1, true)]
        }
    })

    await harness.incomingHandlers[0]({
        tag: 'notification',
        attrs: { type: 'devices', id: 'n1', from: '5511777777777@s.whatsapp.net' },
        content: [
            {
                tag: 'remove',
                attrs: {},
                content: [{ tag: 'device', attrs: { jid: '5511777777777:99@hosted' } }]
            }
        ]
    })
    await new Promise((resolve) => setTimeout(resolve, 20))

    assert.deepEqual(harness.contexts(), [])
    assert.equal(harness.coordinator.isHostedAccount(), true)
})

function accountSyncListing(hostedJid?: string): BinaryNode {
    return {
        tag: 'notification',
        attrs: { type: 'account_sync' },
        content: [
            {
                tag: 'devices',
                attrs: {},
                content: [
                    { tag: 'device', attrs: { jid: ME_JID, 'key-index': '0' } },
                    ...(hostedJid
                        ? [{ tag: 'device', attrs: { jid: hostedJid, 'key-index': '1' } }]
                        : [])
                ]
            }
        ]
    }
}

for (const [label, recorded] of [
    ['PN', HOSTED_JID],
    ['LID', HOSTED_LID_JID]
] as const) {
    test(`a ${label} hosted record stays tracked while the server lists it as hosted.lid`, async () => {
        const harness = await createHarness({
            hosted: true,
            lid: true,
            epoch: { rawId: 5, currentKeyIndex: 1, companions: [record(recorded, 1, true)] },
            serverDeviceJids: [ME_JID, HOSTED_LID_JID]
        })

        await harness.incomingHandlers[0](accountSyncListing(HOSTED_LID_JID))
        const reconciled = await harness.coordinator.reconcileCompanions()
        await idle()

        assert.deepEqual(reconciled, [])
        assert.deepEqual(harness.contexts(), [])
        assert.equal(harness.coordinator.isHostedAccount(), true)
        assert.deepEqual(
            (await harness.coordinator.listCompanions()).map((companion) => companion.deviceJid),
            [recorded]
        )
    })

    test(`a ${label} hosted record is dropped, and the account unpaired, once account_sync stops listing it and a fresh lookup agrees`, async () => {
        const harness = await createHarness({
            hosted: true,
            lid: true,
            serverDeviceJids: [ME_JID],
            epoch: { rawId: 5, currentKeyIndex: 1, companions: [record(recorded, 1, true)] }
        })

        await harness.incomingHandlers[0](accountSyncListing())
        await until(() => !harness.coordinator.isHostedAccount())

        assert.deepEqual(
            harness.emitted
                .filter(([event]) => event === 'companion_host_revoked')
                .map(([, args]) => args[0]),
            [{ deviceJid: recorded }]
        )
        assert.deepEqual(harness.contexts(), ['coex.prekeys-upload'])
    })
}

test('a devices notification removing the hosted.lid device unpairs a PN hosted record', async () => {
    const harness = await createHarness({
        hosted: true,
        lid: true,
        epoch: { rawId: 5, currentKeyIndex: 1, companions: [record(HOSTED_JID, 1, true)] }
    })

    await harness.incomingHandlers[0]({
        tag: 'notification',
        attrs: { type: 'devices', id: 'n1', from: ME_LID },
        content: [
            {
                tag: 'remove',
                attrs: {},
                content: [{ tag: 'device', attrs: { jid: HOSTED_LID_JID } }]
            }
        ]
    })
    await until(() => !harness.coordinator.isHostedAccount())

    assert.deepEqual(harness.contexts(), [
        'companion-host.remove-all-devices',
        'coex.prekeys-upload'
    ])
})

const HOSTED_RECORDED_EPOCH: CompanionHostEpochState = {
    rawId: 5,
    currentKeyIndex: 1,
    companions: [record(HOSTED_JID, 1, true)]
}

test('an account_sync built before the pairing does not unpair while a fresh lookup lists the hosted device', async () => {
    const harness = await createHarness({
        hosted: true,
        epoch: HOSTED_RECORDED_EPOCH,
        serverDeviceJids: [ME_JID, HOSTED_JID]
    })
    const identityBefore = harness.credentials().registrationInfo.identityKeyPair.pubKey

    await harness.incomingHandlers[0](accountSyncListing())
    await idle()

    assert.equal(harness.syncCalls.length, 1, 'the omission was checked with a lookup')
    assert.deepEqual(harness.contexts(), [])
    assert.equal(harness.coordinator.isHostedAccount(), true)
    assert.ok(
        uint8Equal(harness.credentials().registrationInfo.identityKeyPair.pubKey, identityBefore)
    )
    assert.deepEqual(
        (await harness.coordinator.listCompanions()).map((companion) => companion.deviceJid),
        [HOSTED_JID]
    )
    assert.equal(
        harness.emitted.some(([event]) => event === 'companion_host_revoked'),
        false
    )
})

test('an account_sync that omits the hosted device proves nothing when the lookup comes back empty', async () => {
    const empty = await createHarness({ hosted: true, epoch: HOSTED_RECORDED_EPOCH })
    await empty.incomingHandlers[0](accountSyncListing())
    await idle()
    assert.equal(empty.coordinator.isHostedAccount(), true)
    assert.equal((await empty.coordinator.listCompanions()).length, 1)
})

test('the connect reconcile reads past a stale device-list cache before it unpairs', async () => {
    const harness = await createHarness({
        hosted: true,
        epoch: HOSTED_RECORDED_EPOCH,
        staleDeviceJids: [ME_JID],
        serverDeviceJids: [ME_JID, HOSTED_JID]
    })

    const removed = await harness.coordinator.reconcileCompanions()
    await idle()

    assert.deepEqual(removed, [])
    assert.deepEqual(harness.contexts(), [])
    assert.equal(harness.coordinator.isHostedAccount(), true)
    assert.equal((await harness.coordinator.listCompanions()).length, 1)
})

test('the connect reconcile skips the cache only when the account is hosted or tracks a hosted device', async () => {
    const plain = await createHarness({
        serverDeviceJids: [ME_JID, PLAIN_JID],
        epoch: { rawId: 5, currentKeyIndex: 2, companions: [record(PLAIN_JID, 2)] }
    })
    await plain.coordinator.reconcileCompanions()
    assert.deepEqual(plain.syncFresh, [false])

    const hostedAccount = await createHarness({
        hosted: true,
        serverDeviceJids: [ME_JID, PLAIN_JID],
        epoch: { rawId: 5, currentKeyIndex: 2, companions: [record(PLAIN_JID, 2)] }
    })
    await hostedAccount.coordinator.reconcileCompanions()
    assert.deepEqual(hostedAccount.syncFresh, [true])

    const trackedHosted = await createHarness({
        serverDeviceJids: [ME_JID, HOSTED_JID],
        epoch: { rawId: 5, currentKeyIndex: 1, companions: [record(HOSTED_JID, 1, true)] }
    })
    await trackedHosted.coordinator.reconcileCompanions()
    assert.deepEqual(trackedHosted.syncFresh, [true])
})

test('the connect reconcile unpairs when the lookup past the cache confirms the hosted device is gone', async () => {
    const harness = await createHarness({
        hosted: true,
        epoch: HOSTED_RECORDED_EPOCH,
        staleDeviceJids: [ME_JID, HOSTED_JID],
        serverDeviceJids: [ME_JID]
    })

    const removed = await harness.coordinator.reconcileCompanions()
    await until(() => !harness.coordinator.isHostedAccount())

    assert.deepEqual(removed, [HOSTED_JID])
    assert.deepEqual(harness.contexts(), ['coex.prekeys-upload'])
})

test('an account_sync from the own hosted device with the coex_token unpairs whatever a lookup would say', async () => {
    const harness = await createHarness({
        hosted: true,
        epoch: HOSTED_RECORDED_EPOCH,
        serverDeviceJids: [ME_JID, HOSTED_JID]
    })

    await harness.incomingHandlers[0](accountSyncDroppingHosted())
    await until(() => !harness.coordinator.isHostedAccount())

    assert.equal(
        opToken(uploadOp(harness.query('coex.prekeys-upload')[0].node)),
        ACCOUNT_SYNC_TOKEN
    )
})

test('an account_sync from another sender with the coex_token still needs the lookup to agree', async () => {
    const harness = await createHarness({
        hosted: true,
        epoch: HOSTED_RECORDED_EPOCH,
        serverDeviceJids: [ME_JID, HOSTED_JID]
    })
    const sync = accountSyncDroppingHosted()

    await harness.incomingHandlers[0]({ ...sync, attrs: { ...sync.attrs, from: ME_JID } })
    await idle()

    assert.equal(harness.syncCalls.length, 1)
    assert.equal(harness.coordinator.isHostedAccount(), true)
    assert.deepEqual(harness.contexts(), [])
})

for (const label of ['hosted', 'plain'] as const) {
    test(`a ${label} pairing drops the cached device list of the account`, async () => {
        let repopulate = (): Promise<void> => Promise.resolve()
        const harness = await createHarness({
            lid: true,
            epoch: { rawId: 5, currentKeyIndex: 0, companions: [] },
            // The login that follows a transition syncs the own device list again.
            reconnect: () => repopulate()
        })
        const seed = () =>
            harness.stores.deviceList.upsertUserDevicesBatch([
                { userJid: ME_JID, deviceJids: [ME_JID], updatedAtMs: Date.now() },
                { userJid: ME_LID, deviceJids: [ME_LID], updatedAtMs: Date.now() }
            ])
        repopulate = seed
        await seed()

        if (label === 'hosted') {
            const { info } = await makeHostedInfo()
            await harness.coordinator.linkHostedDevice(info)
        } else {
            const { qr } = await makePlainQr()
            await harness.coordinator.linkCompanion(qr)
        }

        const cached = await harness.stores.deviceList.getUserDevicesBatch([ME_JID, ME_LID])
        assert.deepEqual(cached, [null, null])
    })
}

interface GraphBehaviour {
    readonly pairingInfo?: readonly string[]
    readonly setup?: () => Promise<boolean>
    readonly process?: () => Promise<never>
    readonly onCall?: (kind: string) => void
}

function fakeGraph(info: ParsedCoexPairingString, behaviour: GraphBehaviour = {}) {
    const calls: Array<{ readonly kind: string; readonly input: unknown }> = []
    const graph: WaCoexGraphClient = {
        setupPreOnboarding: (input) => {
            calls.push({ kind: 'setup', input })
            behaviour.onCall?.('setup')
            return behaviour.setup ? behaviour.setup() : Promise.resolve(true)
        },
        processAuthChallenge: (input) => {
            calls.push({ kind: 'process', input })
            behaviour.onCall?.('process')
            return (
                behaviour.process?.() ??
                Promise.resolve({
                    companionPairingInfo: behaviour.pairingInfo ?? ['CAPI_raw'],
                    isCritical: false
                })
            )
        },
        reportPairingStatus: (input) => {
            calls.push({ kind: 'report', input })
            return Promise.resolve({})
        }
    }
    const parsed: string[] = []
    return {
        calls,
        parsed,
        platform: {
            graph,
            parsePairingInfo: (raw: string) => {
                parsed.push(raw)
                return info
            }
        }
    }
}

const CHALLENGE = {
    nonce: 'nonce-1',
    serverSignedData: 'signed-data',
    phoneNumber: PHONE,
    sessionId: 'session-1'
}

const TEXT = new TextEncoder()

function lenField(fieldNumber: number, payload: Uint8Array): Uint8Array {
    return concatBytes([Uint8Array.of((fieldNumber << 3) | 2, payload.length), payload])
}

function strField(fieldNumber: number, value: string): Uint8Array {
    return lenField(fieldNumber, TEXT.encode(value))
}

/** A provider `HOSTED_` QR: `CoexAuth` with nonce, signed data, surface and logging context. */
function providerQr(surface: number, sessionId = 'session-qr'): string {
    return `HOSTED_${bytesToBase64(
        concatBytes([
            strField(1, 'nonce-qr'),
            strField(2, 'signed-qr'),
            Uint8Array.of(3 << 3, surface),
            lenField(4, strField(1, sessionId))
        ])
    )}`
}

function consented(entrypoint: number, at = 7, onboardingTs = 5): CoexProductState {
    return { entrypoint, productId: 'default', onboardingTs, chatHistorySharedTs: at }
}

function historySyncTypes(harness: { log: PeerMessageLog }): Array<number | null | undefined> {
    return harness.log.peerMessages.map((entry) => entry.message.historySyncNotification?.syncType)
}

test('a primary that is not WhatsApp Business refuses the Business Platform before any effect', async () => {
    const { info } = await makeHostedInfo()
    const graph = fakeGraph(info)
    const harness = await createHarness({ business: false, coex: graph.platform })
    const identityBefore = harness.credentials().registrationInfo.identityKeyPair.pubKey
    const refused = (error: unknown) =>
        error instanceof WaCoexError && error.code === 'not_business_primary'

    await assert.rejects(() => harness.coordinator.linkHostedDevice(info), refused)
    await assert.rejects(
        () => harness.coordinator.connectBusinessPlatform(CHALLENGE, { shareHistory: true }),
        refused
    )

    assert.deepEqual(harness.order, [])
    assert.deepEqual(graph.calls, [])
    assert.deepEqual(harness.saved, [], 'no consent and no epoch were written')
    assert.equal(harness.coordinator.isHostedAccount(), false)
    assert.ok(
        uint8Equal(harness.credentials().registrationInfo.identityKeyPair.pubKey, identityBefore)
    )
})

test('a companion session is refused the Business Platform with the same typed error', async () => {
    const { info } = await makeHostedInfo()
    const harness = await createHarness({ business: false, mobilePrimary: false })
    const refused = (error: unknown) =>
        error instanceof WaCoexError && error.code === 'not_business_primary'

    await assert.rejects(() => harness.coordinator.linkHostedDevice(info), refused)
    await assert.rejects(() => harness.coordinator.connectBusinessPlatform(CHALLENGE), refused)
})

test('connectBusinessPlatform exchanges the challenge, pairs the hosted device and reports PAIRED', async () => {
    const { info } = await makeHostedInfo()
    const graph = fakeGraph(info)
    const harness = await createHarness({ coex: graph.platform })

    const linked = await harness.coordinator.connectBusinessPlatform(CHALLENGE)

    assert.equal(linked.hosted, true)
    assert.deepEqual(graph.parsed, ['CAPI_raw'])
    assert.deepEqual(
        graph.calls.map((call) => call.kind),
        ['setup', 'process', 'report']
    )
    assert.deepEqual(graph.calls[0].input, { phoneNumber: PHONE })
    const request = graph.calls[1].input as {
        loggingContext: { sessionId: string; smbClientSessionId: string }
    }
    assert.deepEqual(request, {
        nonce: 'nonce-1',
        serverSignedData: 'signed-data',
        phoneNumber: PHONE,
        loggingContext: {
            sessionId: 'session-1',
            smbClientSessionId: request.loggingContext.smbClientSessionId
        }
    })
    assert.ok(request.loggingContext.smbClientSessionId.length > 0)
    assert.deepEqual(graph.calls[2].input, { processAuthRequest: request, pairingStatus: 'PAIRED' })
    assert.equal(harness.coordinator.isHostedAccount(), true)
})

test('connectBusinessPlatform reads the provider QR: number from the session, session id from the QR', async () => {
    const { info } = await makeHostedInfo()
    const graph = fakeGraph(info)
    const harness = await createHarness({ coex: graph.platform })

    await harness.coordinator.connectBusinessPlatform(providerQr(1, 'session-from-qr'))

    const request = graph.calls[1].input as {
        nonce: string
        serverSignedData: string
        phoneNumber: string
        loggingContext: { sessionId: string; smbClientSessionId: string }
    }
    assert.equal(request.nonce, 'nonce-qr')
    assert.equal(request.serverSignedData, 'signed-qr')
    assert.equal(request.phoneNumber, PHONE)
    assert.equal(request.loggingContext.sessionId, 'session-from-qr')
    assert.notEqual(request.loggingContext.smbClientSessionId, 'session-from-qr')
    await assert.rejects(
        () => harness.coordinator.connectBusinessPlatform('2@ref,AAAA,AAAA,AAAA,CHROME'),
        /must start with HOSTED_/
    )
})

test('each connect flow labels itself with its own smb client session id', async () => {
    const { info } = await makeHostedInfo()
    const graph = fakeGraph(info)
    const harness = await createHarness({ coex: graph.platform })

    await harness.coordinator.connectBusinessPlatform(CHALLENGE)
    await harness.coordinator.disconnectBusinessPlatform()
    await harness.coordinator.connectBusinessPlatform(CHALLENGE)

    const ids = graph.calls
        .filter((call) => call.kind === 'process')
        .map(
            (call) =>
                (call.input as { loggingContext: { smbClientSessionId: string } }).loggingContext
                    .smbClientSessionId
        )
    assert.equal(ids.length, 2)
    assert.notEqual(ids[0], ids[1])
})

test('connectBusinessPlatform parses the pairing string with the real parser by default', async () => {
    const { info } = await makeHostedInfo('CAPI-DEFAULT-REF')
    const capi = `CAPI_${[
        info.ref,
        bytesToBase64(info.noisePublicKey),
        bytesToBase64(info.identityPublicKey),
        bytesToBase64(info.advSecretKey),
        'j',
        info.refCert
    ].join(',')}`
    const graph = fakeGraph(info, { pairingInfo: [capi] })
    const harness = await createHarness({ coex: { graph: graph.platform.graph } })

    const linked = await harness.coordinator.connectBusinessPlatform(CHALLENGE)

    assert.equal(linked.hosted, true)
    const children = pairDeviceChildren(harness.query('companion-host.pair-device')[0].node)
    assert.equal(children.find((child) => child.tag === 'ref')?.content, info.ref)
    assert.equal(children.at(-1)?.content, info.refCert)
})

test('shareHistory true records the consent before the pre-onboarding setup and defers the hosted history', async () => {
    const { info } = await makeHostedInfo()
    const seenAtSetup: Array<readonly CoexProductState[] | undefined> = []
    const probe: { epoch?: () => CompanionHostEpochState | undefined } = {}
    const graph = fakeGraph(info, {
        onCall: (kind) => {
            if (kind === 'setup') {
                seenAtSetup.push(probe.epoch?.()?.coexProducts)
            }
        }
    })
    const harness = await createHarness({ coex: graph.platform })
    probe.epoch = harness.epoch

    await harness.coordinator.connectBusinessPlatform(providerQr(1), { shareHistory: true })
    await until(() => harness.log.keyShares.length > 0)

    const expected = [
        { entrypoint: 1, productId: 'default', onboardingTs: NOW_MS, chatHistorySharedTs: NOW_MS }
    ]
    assert.deepEqual(seenAtSetup, [expected])
    assert.deepEqual(harness.epoch()?.coexProducts, expected, 'the transition keeps the consent')
    assert.deepEqual(harness.log.keyShares, [HOSTED_JID])
    assert.deepEqual(harness.log.peerMessages, [], 'nothing is sent while the history is deferred')
})

test('shareHistory false records the refusal and the hosted device gets NO_HISTORY plus the key share', async () => {
    const { info } = await makeHostedInfo()
    const graph = fakeGraph(info)
    const harness = await createHarness({ coex: graph.platform })

    await harness.coordinator.connectBusinessPlatform(providerQr(3), { shareHistory: false })
    await until(() => harness.log.keyShares.length > 0)

    assert.deepEqual(harness.epoch()?.coexProducts, [
        { entrypoint: 8, productId: 'default', onboardingTs: NOW_MS, chatHistorySharedTs: 0 }
    ])
    assert.deepEqual(
        harness.log.peerMessages.map((entry) => entry.deviceJid),
        [HOSTED_JID]
    )
    assert.deepEqual(historySyncTypes(harness), [proto.Message.HistorySyncType.NO_HISTORY])
    assert.deepEqual(harness.log.keyShares, [HOSTED_JID])
})

test('without shareHistory the consent on record stands', async () => {
    const { info } = await makeHostedInfo()
    const graph = fakeGraph(info)
    const harness = await createHarness({
        coex: graph.platform,
        epoch: { rawId: 3, currentKeyIndex: 0, companions: [], coexProducts: [consented(9)] }
    })

    await harness.coordinator.connectBusinessPlatform(providerQr(4))
    await until(() => harness.log.keyShares.length > 0)

    assert.deepEqual(harness.epoch()?.coexProducts, [consented(9)])
    assert.deepEqual(harness.log.peerMessages, [], 'the recorded consent defers the history')
})

test('the QR surface picks the consent entrypoint', async () => {
    const { info } = await makeHostedInfo()
    const expected: ReadonlyArray<readonly [number, number]> = [
        [0, 3],
        [1, 1],
        [2, 6],
        [3, 8],
        [4, 9]
    ]
    for (const [surface, entrypoint] of expected) {
        const graph = fakeGraph(info)
        const harness = await createHarness({ coex: graph.platform })

        await harness.coordinator.connectBusinessPlatform(providerQr(surface), {
            shareHistory: true
        })

        assert.deepEqual(
            harness.epoch()?.coexProducts?.map((product) => product.entrypoint),
            [entrypoint],
            `surface ${surface}`
        )
    }

    const graph = fakeGraph(info)
    const harness = await createHarness({ coex: graph.platform })
    await assert.rejects(
        () => harness.coordinator.connectBusinessPlatform(providerQr(42), { shareHistory: true }),
        (error: unknown) =>
            error instanceof WaCoexError && error.code === 'unknown_onboarding_surface'
    )
    assert.deepEqual(harness.contexts(), [])
    await harness.coordinator.connectBusinessPlatform(providerQr(42))
    assert.equal(harness.coordinator.isHostedAccount(), true)
})

test('a failed pairing reverts the consent of its flow and keeps the other products', async () => {
    const { info } = await makeHostedInfo()
    const graph = fakeGraph(info)
    const harness = await createHarness({
        coex: graph.platform,
        epoch: { rawId: 3, currentKeyIndex: 0, companions: [], coexProducts: [consented(6)] },
        respond: (context) => (context === 'companion-host.pair-device' ? errorIq(456) : undefined)
    })

    await assert.rejects(
        () => harness.coordinator.connectBusinessPlatform(providerQr(1), { shareHistory: true }),
        (error: unknown) => error instanceof WaCoexError && error.code === 'number_mismatch'
    )

    assert.equal(harness.coordinator.isHostedAccount(), false)
    assert.deepEqual(harness.epoch()?.coexProducts, [consented(6)])
    assert.equal(graph.calls.at(-1)?.kind, 'report')
})

test('a failure before the pairing reverts the consent without touching the account', async () => {
    const { info } = await makeHostedInfo()
    const graph = fakeGraph(info, {
        process: () => Promise.reject(new Error('graph unavailable'))
    })
    const harness = await createHarness({ coex: graph.platform })

    await assert.rejects(
        () => harness.coordinator.connectBusinessPlatform(providerQr(1), { shareHistory: true }),
        /graph unavailable/
    )

    assert.deepEqual(harness.contexts(), [], 'no transition happened')
    assert.deepEqual(await harness.coordinator.listCoexProducts(), [])
    assert.equal(harness.coordinator.isHostedAccount(), false)
})

test('a refused consent reverts to the previous grant when the flow fails', async () => {
    const { info } = await makeHostedInfo()
    const graph = fakeGraph(info, {
        process: () => Promise.reject(new Error('graph unavailable'))
    })
    const harness = await createHarness({
        coex: graph.platform,
        epoch: { rawId: 3, currentKeyIndex: 0, companions: [], coexProducts: [consented(1, 99)] }
    })

    await assert.rejects(
        () => harness.coordinator.connectBusinessPlatform(providerQr(1), { shareHistory: false }),
        /graph unavailable/
    )

    assert.deepEqual(await harness.coordinator.listCoexProducts(), [consented(1, 99)])
})

test('the pre-onboarding setup is best effort', async () => {
    const { info } = await makeHostedInfo()
    for (const setup of [
        () => Promise.reject(new Error('setup down')),
        () => Promise.resolve(false)
    ]) {
        const graph = fakeGraph(info, { setup })
        const harness = await createHarness({ coex: graph.platform })

        const linked = await harness.coordinator.connectBusinessPlatform(CHALLENGE)

        assert.equal(linked.hosted, true)
        assert.deepEqual(
            graph.calls.map((call) => call.kind),
            ['setup', 'process', 'report']
        )
    }
})

test('connectBusinessPlatform reports ERROR when the pairing fails, after the rollback', async () => {
    const { info } = await makeHostedInfo()
    const graph = fakeGraph(info)
    const harness = await createHarness({
        coex: graph.platform,
        respond: (context) => (context === 'companion-host.pair-device' ? errorIq(456) : undefined)
    })

    await assert.rejects(
        () => harness.coordinator.connectBusinessPlatform(CHALLENGE),
        (error: unknown) => error instanceof WaCoexError && error.code === 'number_mismatch'
    )

    const report = graph.calls.at(-1)
    assert.equal(report?.kind, 'report')
    const input = report?.input as { pairingStatus: string; errorMessage: string }
    assert.equal(input.pairingStatus, 'ERROR')
    assert.match(input.errorMessage, /456/)
    assert.equal(harness.coordinator.isHostedAccount(), false)
})

test('connectBusinessPlatform reports ERROR when the exchange fails or returns no pairing', async () => {
    const { info } = await makeHostedInfo()
    const failing = fakeGraph(info, { process: () => Promise.reject(new Error('challenge down')) })
    const rejected = await createHarness({ coex: failing.platform })
    await assert.rejects(
        () => rejected.coordinator.connectBusinessPlatform(CHALLENGE),
        /challenge down/
    )
    const empty = fakeGraph(info, { pairingInfo: [] })
    const unpaired = await createHarness({ coex: empty.platform })
    await assert.rejects(
        () => unpaired.coordinator.connectBusinessPlatform(CHALLENGE),
        (error: unknown) => error instanceof WaCoexError && error.code === 'missing_pairing_info'
    )
    for (const graph of [failing, empty]) {
        assert.deepEqual(
            graph.calls.map((call) => call.kind),
            ['setup', 'process', 'report']
        )
        const input = graph.calls[2].input as { pairingStatus: string; errorMessage: string }
        assert.equal(input.pairingStatus, 'ERROR')
        assert.ok(input.errorMessage.length > 0)
    }
})

test('connectBusinessPlatform needs a graph client, from options or the client', async () => {
    const { info } = await makeHostedInfo()
    const bare = await createHarness()
    await assert.rejects(
        () => bare.coordinator.connectBusinessPlatform(CHALLENGE),
        (error: unknown) => error instanceof WaCoexError && error.code === 'graph_not_configured'
    )
    assert.deepEqual(bare.contexts(), [])

    const override = fakeGraph(info)
    const linked = await bare.coordinator.connectBusinessPlatform(CHALLENGE, override.platform)
    assert.equal(linked.hosted, true)

    const empty = fakeGraph(info, { pairingInfo: [] })
    const other = await createHarness({ coex: empty.platform })
    await assert.rejects(
        () => other.coordinator.connectBusinessPlatform(CHALLENGE),
        (error: unknown) => error instanceof WaCoexError && error.code === 'missing_pairing_info'
    )
})

test('the consent survives the transition into coex and is forgotten when leaving it', async () => {
    const harness = await createHarness({
        epoch: { rawId: 3, currentKeyIndex: 0, companions: [], coexProducts: [consented(1)] }
    })
    const { info } = await makeHostedInfo()

    await harness.coordinator.linkHostedDevice(info)
    assert.deepEqual(await harness.coordinator.listCoexProducts(), [consented(1)])

    await harness.coordinator.disconnectBusinessPlatform()
    assert.deepEqual(await harness.coordinator.listCoexProducts(), [])
    assert.equal('coexProducts' in (harness.epoch() ?? {}), false)
})

test('removing companions never drops the coex products', async () => {
    const coexProducts = [consented(1)]
    const spared = await createHarness({
        hosted: true,
        epoch: {
            rawId: 5,
            currentKeyIndex: 2,
            companions: [record(HOSTED_JID, 1, true), record(PLAIN_JID, 2)],
            coexProducts
        }
    })
    await spared.coordinator.revokeAllCompanions('user_initiated', { excludeHostedCompanion: true })
    assert.deepEqual(spared.epoch()?.coexProducts, coexProducts)

    const reconciled = await createHarness({
        hosted: true,
        serverDeviceJids: [ME_JID, HOSTED_JID],
        epoch: {
            rawId: 5,
            currentKeyIndex: 2,
            companions: [record(HOSTED_JID, 1, true), record(PLAIN_JID, 2)],
            coexProducts
        }
    })
    assert.deepEqual(await reconciled.coordinator.reconcileCompanions(), [PLAIN_JID])
    assert.deepEqual(reconciled.epoch()?.coexProducts, coexProducts)

    const transitioning = await createHarness({
        epoch: {
            rawId: 5,
            currentKeyIndex: 1,
            companions: [record(PLAIN_JID, 1)],
            coexProducts
        }
    })
    await transitioning.coordinator.linkHostedDevice((await makeHostedInfo()).info)
    assert.ok(transitioning.contexts().includes('companion-host.remove-all-devices'))
    assert.deepEqual(transitioning.epoch()?.coexProducts, coexProducts)
})

test('a failed hosted pairing keeps the coex products the rollback has nothing to do with', async () => {
    const harness = await createHarness({
        epoch: { rawId: 3, currentKeyIndex: 0, companions: [], coexProducts: [consented(6)] },
        respond: (context) => (context === 'companion-host.pair-device' ? errorIq(419) : undefined)
    })
    const { info } = await makeHostedInfo()

    await assert.rejects(() => harness.coordinator.linkHostedDevice(info))

    assert.equal(harness.coordinator.isHostedAccount(), false)
    assert.deepEqual(await harness.coordinator.listCoexProducts(), [consented(6)])
})

test('revokeAllCompanions can spare the hosted device and keeps its record', async () => {
    const harness = await createHarness({
        hosted: true,
        epoch: {
            rawId: 5,
            currentKeyIndex: 2,
            companions: [record(HOSTED_JID, 1, true), record(PLAIN_JID, 2)]
        }
    })

    await harness.coordinator.revokeAllCompanions('user_initiated', {
        excludeHostedCompanion: true
    })

    const removal = getFirstNodeChild(harness.query('companion-host.remove-all-devices')[0].node)
    assert.equal(removal?.attrs.exclude_hosted_companion, 'true')
    assert.deepEqual(
        (await harness.coordinator.listCompanions()).map((entry) => entry.deviceJid),
        [HOSTED_JID]
    )
    const revoked = harness.emitted.filter(([event]) => event === 'companion_host_revoked')
    assert.deepEqual(
        revoked.map(([, args]) => args[0]),
        [{ deviceJid: PLAIN_JID }]
    )
    const { signed, list } = decodeKeyIndexListFromPublish(
        harness.query('companion-host.key-index-list')[0].node
    )
    assert.ok(signed.accountSignatureKey, 'a hosted account republishes with its signature key')
    assert.equal(list.accountType, proto.ADVEncryptionType.HOSTED)
    assert.deepEqual(list.validIndexes, [0, 1])
})

function decodeKeyIndexListFromPublish(node: BinaryNode) {
    const content = getFirstNodeChild(node)?.content
    assert.ok(content instanceof Uint8Array)
    const signed = proto.ADVSignedKeyIndexList.decode(content)
    return { signed, list: proto.ADVKeyIndexList.decode(signed.details!) }
}

const NOW_SECONDS = NOW_MS / 1000

/** Answers `retry-ts` to the first `times` pair-device uploads, then the device. */
function retryTimestampTimes(times: number, ts: number) {
    let remaining = times
    const respond: NonNullable<HarnessConfig['respond']> = (context) =>
        context === 'companion-host.pair-device' && remaining-- > 0
            ? result([{ tag: 'retry-ts', attrs: { ts: String(ts) } }])
            : undefined
    return respond
}

function uploadedTimestamps(node: BinaryNode) {
    return {
        identity: Number(decodeUploadedIdentity(node).details.timestamp),
        keyIndexList: Number(decodeUploadedKeyIndexList(node).list.timestamp),
        keyIndexListAttr: Number(
            pairDeviceChildren(node).find((child) => child.tag === 'key-index-list')?.attrs.ts
        )
    }
}

test('the ADV timestamps of a pairing follow the server clock, not the local one', async () => {
    const harness = await createHarness()
    const { qr } = await makePlainQr()

    await harness.coordinator.linkCompanion(qr)
    await harness.coordinator.publishKeyIndexList()

    assert.deepEqual(uploadedTimestamps(harness.query('companion-host.pair-device')[0].node), {
        identity: NOW_SECONDS,
        keyIndexList: NOW_SECONDS,
        keyIndexListAttr: NOW_SECONDS
    })
    assert.equal((await harness.coordinator.listCompanions())[0].addedAtSeconds, NOW_SECONDS)
    const publish = harness.query('companion-host.key-index-list')[0].node
    assert.equal(Number(decodeKeyIndexListFromPublish(publish).list.timestamp), NOW_SECONDS)
    assert.equal(Number(getFirstNodeChild(publish)?.attrs.ts), NOW_SECONDS)
})

test('a retry-ts answer repeats the pair-device signed with that timestamp and does not roll back', async () => {
    const harness = await createHarness({ respond: retryTimestampTimes(1, NOW_SECONDS + 5) })
    const { info } = await makeHostedInfo()

    const linked = await harness.coordinator.linkHostedDevice(info)

    assert.equal(linked.hosted, true)
    assert.deepEqual(harness.contexts(), [
        'coex.prekeys-upload',
        'companion-host.pair-device',
        'companion-host.pair-device'
    ])
    const [first, second] = harness.query('companion-host.pair-device').map((entry) => entry.node)
    assert.deepEqual(uploadedTimestamps(first), {
        identity: NOW_SECONDS,
        keyIndexList: NOW_SECONDS,
        keyIndexListAttr: NOW_SECONDS
    })
    assert.deepEqual(uploadedTimestamps(second), {
        identity: NOW_SECONDS + 5,
        keyIndexList: NOW_SECONDS + 5,
        keyIndexListAttr: NOW_SECONDS + 5
    })
    assert.equal(decodeUploadedIdentity(second).details.keyIndex, 1)
    assert.equal(harness.coordinator.isHostedAccount(), true)
    assert.equal(
        harness.emitted.some(([event]) => event === 'companion_host_error'),
        false
    )
    assert.equal((await harness.coordinator.listCompanions())[0].addedAtSeconds, NOW_SECONDS + 5)
})

test('a plain pairing answers a retry-ts the same way', async () => {
    const harness = await createHarness({ respond: retryTimestampTimes(2, NOW_SECONDS + 1) })
    const { qr } = await makePlainQr()

    const linked = await harness.coordinator.linkCompanion(qr)

    assert.equal(linked.deviceJid, PLAIN_JID)
    assert.equal(harness.query('companion-host.pair-device').length, 3)
})

test('a server that keeps asking for another timestamp ends in a typed error after the retries', async () => {
    const harness = await createHarness({
        hosted: true,
        epoch: { rawId: 5, currentKeyIndex: 0, companions: [record(HOSTED_JID, 1, true)] },
        respond: retryTimestampTimes(Infinity, NOW_SECONDS + 3)
    })
    const { qr } = await makePlainQr()

    await assert.rejects(
        () => harness.coordinator.linkCompanion(qr),
        (error: unknown) =>
            error instanceof WaCoexError &&
            error.code === 'retry_timestamp' &&
            error.retryTimestampSeconds === NOW_SECONDS + 3
    )

    assert.equal(harness.query('companion-host.pair-device').length, 4)
})

test('a retry-ts more than a day ahead of the server clock is refused', async () => {
    const harness = await createHarness({
        respond: retryTimestampTimes(Infinity, NOW_SECONDS + 86_401)
    })
    const { qr } = await makePlainQr()

    await assert.rejects(
        () => harness.coordinator.linkCompanion(qr),
        (error: unknown) => error instanceof WaCoexError && error.code === 'retry_timestamp'
    )

    assert.equal(harness.query('companion-host.pair-device').length, 1)
})

test('a pair-device error on a plain pairing keeps its message and gains a typed code', async () => {
    const harness = await createHarness({
        respond: (context) => (context === 'companion-host.pair-device' ? errorIq(463) : undefined)
    })
    const { qr } = await makePlainQr()

    await assert.rejects(
        () => harness.coordinator.linkCompanion(qr),
        (error: unknown) =>
            error instanceof WaCoexError &&
            error.code === 'account_restricted' &&
            error.message === 'companion-host.pair-device iq failed (463: nope)'
    )
    assert.equal(harness.coordinator.isHostedAccount(), false)
})

test('the hosted device never gets the history bootstrap: NO_HISTORY without consent, nothing with it', async () => {
    const without = await createHarness()
    const { info } = await makeHostedInfo()

    await without.coordinator.linkHostedDevice(info)
    await until(() => without.log.keyShares.length > 0)

    assert.deepEqual(historySyncTypes(without), [proto.Message.HistorySyncType.NO_HISTORY])
    assert.deepEqual(without.log.keyShares, [HOSTED_JID])

    const withConsent = await createHarness({
        epoch: { rawId: 3, currentKeyIndex: 0, companions: [], coexProducts: [consented(1)] }
    })
    await withConsent.coordinator.linkHostedDevice(info)
    await until(() => withConsent.log.keyShares.length > 0)

    assert.deepEqual(withConsent.log.peerMessages, [])
    assert.deepEqual(withConsent.log.keyShares, [HOSTED_JID])
})

function deferred() {
    let release!: () => void
    const promise = new Promise<void>((resolve) => {
        release = resolve
    })
    return { promise, release }
}

async function idle(ms = 20): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms))
}

test('the transition logs in again after the upload and pairs only once the success is in', async () => {
    const reconnecting = deferred()
    const harness = await createHarness({ reconnect: () => reconnecting.promise })
    const identityBefore = harness.credentials().registrationInfo.identityKeyPair.pubKey
    const { info } = await makeHostedInfo()

    const linking = harness.coordinator.linkHostedDevice(info)
    await until(() => harness.order.includes('reconnect'))
    await idle()

    assert.deepEqual(
        harness.order,
        ['passive tasks', 'coex.prekeys-upload', 'reconnect'],
        'nothing else goes out while the login is pending'
    )
    assert.equal(harness.coordinator.isHostedAccount(), true, 'the state is final before the login')
    assert.equal(
        uint8Equal(harness.credentials().registrationInfo.identityKeyPair.pubKey, identityBefore),
        false,
        'the new login starts from the rotated identity'
    )

    reconnecting.release()
    await linking

    assert.deepEqual(harness.order.slice(0, 5), [
        'passive tasks',
        'coex.prekeys-upload',
        'reconnect',
        'passive tasks',
        'companion-host.pair-device'
    ])
})

test('a failed hosted pairing logs in again after the rollback upload as well', async () => {
    const harness = await createHarness({
        respond: (context) => (context === 'companion-host.pair-device' ? errorIq(419) : undefined)
    })
    const { info } = await makeHostedInfo()

    await assert.rejects(() => harness.coordinator.linkHostedDevice(info))

    assert.deepEqual(
        harness.order.filter((entry) => entry !== 'passive tasks'),
        [
            'coex.prekeys-upload',
            'reconnect',
            'companion-host.pair-device',
            'coex.prekeys-upload',
            'reconnect'
        ]
    )
    assert.deepEqual(harness.order.slice(-2), ['reconnect', 'passive tasks'])
})

test('disconnecting the Business Platform logs in again once the account is E2EE', async () => {
    const reconnecting = deferred()
    const harness = await createHarness({
        hosted: true,
        epoch: {
            rawId: 5,
            currentKeyIndex: 1,
            companions: [record(HOSTED_JID, 1, true)]
        },
        reconnect: () => reconnecting.promise
    })

    const disconnecting = harness.coordinator.disconnectBusinessPlatform()
    await until(() => harness.order.includes('reconnect'))
    await idle()

    assert.deepEqual(harness.order, [
        'passive tasks',
        'companion-host.remove-all-devices',
        'coex.prekeys-upload',
        'reconnect'
    ])
    assert.equal(harness.coordinator.isHostedAccount(), false)
    reconnecting.release()
    await disconnecting
    assert.equal(harness.order.at(-1), 'passive tasks')
})

test('a hosted device the server dropped is unpaired on a new login', async () => {
    const harness = await createHarness({
        hosted: true,
        epoch: {
            rawId: 5,
            currentKeyIndex: 1,
            companions: [record(HOSTED_JID, 1, true)]
        }
    })

    await harness.incomingHandlers[0]({
        tag: 'notification',
        attrs: { type: 'devices', id: 'n1', from: ME_JID },
        content: [
            {
                tag: 'remove',
                attrs: {},
                content: [{ tag: 'device', attrs: { jid: HOSTED_JID } }]
            }
        ]
    })
    await until(() => harness.order.filter((entry) => entry === 'reconnect').length === 1)

    assert.deepEqual(
        harness.order.filter((entry) => entry !== 'passive tasks'),
        ['companion-host.remove-all-devices', 'coex.prekeys-upload', 'reconnect']
    )
})

test('no login of its own without a transition', async () => {
    const plain = await createHarness()
    const { qr } = await makePlainQr()
    await plain.coordinator.linkCompanion(qr)
    assert.deepEqual(plain.order, ['companion-host.pair-device'])

    const notHosted = await createHarness()
    await notHosted.coordinator.disconnectBusinessPlatform()
    assert.deepEqual(notHosted.order, [])

    const duplicate = await createHarness({
        hosted: true,
        epoch: { rawId: 5, currentKeyIndex: 1, companions: [record(HOSTED_JID, 1, true)] }
    })
    const { info } = await makeHostedInfo()
    await assert.rejects(() => duplicate.coordinator.linkHostedDevice(info))
    assert.deepEqual(duplicate.order, [])
})

test('a failed login stops the transition before any pairing', async () => {
    const harness = await createHarness({
        reconnect: () => Promise.reject(new Error('socket refused'))
    })
    const { info } = await makeHostedInfo()

    await assert.rejects(
        () => harness.coordinator.linkHostedDevice(info),
        (error: unknown) =>
            error instanceof WaCoexError &&
            error.code === 'reconnect_failed' &&
            /socket refused/.test(error.message)
    )

    assert.equal(harness.order.includes('companion-host.pair-device'), false)
    assert.ok(harness.emitted.some(([event]) => event === 'companion_host_error'))
})

test('the hosted device is provisioned on the new login, never before it', async () => {
    const harness = await createHarness()
    const { info } = await makeHostedInfo()

    await harness.coordinator.linkHostedDevice(info)
    await until(() => harness.log.keyShares.length > 0)

    const reconnect = harness.order.indexOf('reconnect')
    const pairing = harness.order.indexOf('companion-host.pair-device')
    assert.equal(harness.order.filter((entry) => entry === 'reconnect').length, 1)
    assert.ok(reconnect >= 0 && pairing > reconnect)
    assert.ok(harness.order.indexOf('peer message') > pairing)
    assert.ok(harness.order.indexOf('key share') > harness.order.indexOf('peer message'))
})

test('a failed pairing never reaches the provisioning', async () => {
    const harness = await createHarness({
        respond: (context) => (context === 'companion-host.pair-device' ? errorIq(419) : undefined)
    })
    const { info } = await makeHostedInfo()

    await assert.rejects(() => harness.coordinator.linkHostedDevice(info))
    await idle(50)

    assert.equal(harness.order.includes('peer message'), false)
    assert.equal(harness.order.includes('key share'), false)
})

test('connectBusinessPlatform parses the bare pairing string the Graph answers', async () => {
    const { info } = await makeHostedInfo(`2@${'Zz9_'.repeat(25)}`)
    const bare = [
        info.ref,
        bytesToBase64(info.noisePublicKey),
        bytesToBase64(info.identityPublicKey),
        bytesToBase64(info.advSecretKey),
        'j',
        'dW51c2Vk'
    ].join(',')
    const graph = fakeGraph(info, { pairingInfo: [bare] })
    const harness = await createHarness({ coex: { graph: graph.platform.graph } })

    const linked = await harness.coordinator.connectBusinessPlatform(CHALLENGE)

    assert.equal(linked.hosted, true)
    const children = pairDeviceChildren(harness.query('companion-host.pair-device')[0].node)
    assert.equal(children.find((child) => child.tag === 'ref')?.content, info.ref)
    assert.equal(children.at(-1)?.content, 'dW51c2Vk')
    assert.deepEqual(
        graph.calls.map((call) => call.kind),
        ['setup', 'process', 'report']
    )
})

interface LogRecord {
    readonly level: 'debug' | 'warn' | 'error'
    readonly message: string
    readonly context: Record<string, unknown> | undefined
}

function recordingLogger() {
    const records: LogRecord[] = []
    const logger: Logger = {
        ...createNoopLogger(),
        debug: (message, context) => void records.push({ level: 'debug', message, context }),
        warn: (message, context) => void records.push({ level: 'warn', message, context }),
        error: (message, context) => void records.push({ level: 'error', message, context }),
        child: () => logger
    }
    return { logger, records }
}

const RETRY = { attempts: 3, delayMs: 1 }
/** The `<coex_token>` of a live `account_sync`: 100 ASCII base64 characters. */
const ACCOUNT_SYNC_TOKEN = `${'AbCd0123+/'.repeat(9)}AbCd012345`

function accountSyncDroppingHosted(): BinaryNode {
    return {
        tag: 'notification',
        attrs: { type: 'account_sync', id: 'sync-1', t: '1700000000', from: HOSTED_JID },
        content: [
            {
                tag: 'devices',
                attrs: { dhash: '2:abcdef' },
                content: [
                    {
                        tag: 'coex_token',
                        attrs: {},
                        content: TEXT_ENCODER.encode(ACCOUNT_SYNC_TOKEN)
                    },
                    { tag: 'device', attrs: { jid: ME_JID } },
                    {
                        tag: 'key-index-list',
                        attrs: { ts: '1700000000' },
                        content: new Uint8Array(4)
                    }
                ]
            }
        ]
    }
}

const HOSTED_EPOCH: CompanionHostEpochState = {
    rawId: 5,
    currentKeyIndex: 1,
    companions: [record(HOSTED_JID, 1, true)]
}

function failUploads(times: number, build: () => BinaryNode = () => errorIq(503)) {
    let remaining = times
    const respond: NonNullable<HarnessConfig['respond']> = (context) =>
        context === 'coex.prekeys-upload' && remaining-- > 0 ? build() : undefined
    return respond
}

test('an account_sync carrying the coex_token unpairs with that token on the upload', async () => {
    assert.equal(ACCOUNT_SYNC_TOKEN.length, 100)
    const harness = await createHarness({ hosted: true, epoch: HOSTED_EPOCH })

    await harness.incomingHandlers[0](accountSyncDroppingHosted())
    await until(() => !harness.coordinator.isHostedAccount())

    assert.deepEqual(harness.contexts(), ['coex.prekeys-upload'])
    const op = uploadOp(harness.query('coex.prekeys-upload')[0].node)
    assert.deepEqual(op?.attrs, { mode: 'set', reason: 'e2ee_transition' })
    assert.equal(opToken(op), ACCOUNT_SYNC_TOKEN, 'the same text goes back')
})

test('a transient upload failure is retried with the same keys and the unpairing completes', async () => {
    const { logger, records } = recordingLogger()
    const harness = await createHarness({
        hosted: true,
        epoch: HOSTED_EPOCH,
        logger,
        coex: { prekeyUploadRetry: RETRY },
        respond: failUploads(2)
    })

    await harness.incomingHandlers[0](accountSyncDroppingHosted())
    await until(() => !harness.coordinator.isHostedAccount())

    const uploads = harness.query('coex.prekeys-upload').map((entry) => entry.node)
    assert.equal(uploads.length, 3)
    const [first] = uploads
    for (const upload of uploads) {
        assert.equal(opToken(uploadOp(upload)), ACCOUNT_SYNC_TOKEN)
        assert.deepEqual(
            findNodeChild(upload, 'identity')?.content,
            findNodeChild(first, 'identity')?.content
        )
        assert.deepEqual(findNodeChild(upload, 'list'), findNodeChild(first, 'list'))
    }
    assert.equal(harness.credentials().serverHasPreKeys, true)
    assert.equal(records.filter((entry) => entry.level === 'error').length, 0)
    assert.equal(records.filter((entry) => entry.level === 'warn').length, 0)
    assert.deepEqual(
        records
            .filter((entry) => entry.message === 'coex prekey upload failed, retrying')
            .map((entry) => [entry.level, entry.context?.attempt]),
        [
            ['debug', 1],
            ['debug', 2]
        ]
    )
})

test('a query that times out is retried like a 503', async () => {
    let calls = 0
    const harness = await createHarness({
        hosted: true,
        epoch: HOSTED_EPOCH,
        coex: { prekeyUploadRetry: RETRY },
        respond: (context) => {
            if (context === 'coex.prekeys-upload' && (calls += 1) === 1) {
                throw new Error('query timeout')
            }
            return undefined
        }
    })

    await harness.coordinator.disconnectBusinessPlatform()

    assert.equal(harness.query('coex.prekeys-upload').length, 2)
    assert.equal(harness.coordinator.isHostedAccount(), false)
})

test('an upload that keeps failing reports the diverged identity and keeps the account hosted', async () => {
    const { logger, records } = recordingLogger()
    const harness = await createHarness({
        hosted: true,
        epoch: HOSTED_EPOCH,
        logger,
        coex: { prekeyUploadRetry: RETRY },
        respond: failUploads(Infinity)
    })
    const identityBefore = harness.credentials().registrationInfo.identityKeyPair.pubKey

    await assert.rejects(
        () => harness.coordinator.disconnectBusinessPlatform(),
        (error: unknown) =>
            error instanceof WaCoexError &&
            error.code === 'identity_diverged' &&
            error.iqCode === 503 &&
            /no longer matches the server/.test(error.message)
    )

    assert.equal(harness.query('coex.prekeys-upload').length, RETRY.attempts)
    assert.equal(harness.coordinator.isHostedAccount(), true)
    assert.equal(
        uint8Equal(harness.credentials().registrationInfo.identityKeyPair.pubKey, identityBefore),
        false,
        'the local identity was rotated'
    )
    const errors = records.filter((entry) => entry.level === 'error')
    assert.equal(errors.length, 1)
    assert.equal(errors[0].context?.attempts, RETRY.attempts)
    assert.equal(errors[0].context?.iqCode, 503)
    assert.deepEqual(
        records
            .filter((entry) => entry.message === 'coex prekey upload failed, retrying')
            .map((entry) => entry.level),
        new Array(RETRY.attempts - 1).fill('debug')
    )
    assert.ok(harness.emitted.some(([event]) => event === 'companion_host_error'))
})

test('a 4xx the retry cannot change fails on the first attempt', async () => {
    const harness = await createHarness({
        hosted: true,
        epoch: HOSTED_EPOCH,
        coex: { prekeyUploadRetry: RETRY },
        respond: failUploads(Infinity, () => errorIq(403))
    })

    await assert.rejects(
        () => harness.coordinator.disconnectBusinessPlatform(),
        (error: unknown) =>
            error instanceof WaCoexError &&
            error.code === 'identity_diverged' &&
            error.iqCode === 403
    )

    assert.equal(harness.query('coex.prekeys-upload').length, 1)
})

test('a server-initiated unpairing that diverges emits the error and keeps the token for the next try', async () => {
    let failing = true
    const harness = await createHarness({
        hosted: true,
        epoch: HOSTED_EPOCH,
        coex: { prekeyUploadRetry: RETRY },
        respond: (context) =>
            context === 'coex.prekeys-upload' && failing ? errorIq(503) : undefined
    })

    await harness.incomingHandlers[0](accountSyncDroppingHosted())
    await until(() => harness.emitted.some(([event]) => event === 'companion_host_error'))

    const [, [error]] = harness.emitted.find(([event]) => event === 'companion_host_error')!
    assert.ok(error instanceof WaCoexError && error.code === 'identity_diverged')
    assert.equal(harness.coordinator.isHostedAccount(), true)
    assert.equal(harness.query('coex.prekeys-upload').length, RETRY.attempts)

    failing = false
    await harness.coordinator.disconnectBusinessPlatform()

    const last = harness.query('coex.prekeys-upload').at(-1)!.node
    assert.equal(opToken(uploadOp(last)), ACCOUNT_SYNC_TOKEN, 'the token outlived the failure')
    assert.equal(harness.coordinator.isHostedAccount(), false)
})

test('a hosted transition whose upload keeps failing never pairs and reports the divergence', async () => {
    const harness = await createHarness({
        coex: { prekeyUploadRetry: RETRY },
        respond: failUploads(Infinity)
    })
    const { info } = await makeHostedInfo()

    await assert.rejects(
        () => harness.coordinator.linkHostedDevice(info),
        (error: unknown) => error instanceof WaCoexError && error.code === 'identity_diverged'
    )

    assert.equal(harness.query('companion-host.pair-device').length, 0)
    assert.equal(harness.query('coex.prekeys-upload').length, RETRY.attempts)
    assert.equal(harness.coordinator.isHostedAccount(), false)
})

test('a rollback after a transition that logged companions out does not reuse the removal token', async () => {
    const harness = await createHarness({
        epoch: { rawId: 5, currentKeyIndex: 3, companions: [record(PLAIN_JID, 3)] },
        respond: (context) => {
            if (context === 'companion-host.remove-all-devices') {
                return result([{ tag: 'coex_token', attrs: {}, content: 'token-from-removal' }])
            }
            return context === 'companion-host.pair-device' ? errorIq(419) : undefined
        }
    })
    const { info } = await makeHostedInfo('CAPI-REF-2')

    await assert.rejects(() => harness.coordinator.linkHostedDevice(info))

    const uploads = harness.query('coex.prekeys-upload').map((entry) => uploadOp(entry.node))
    assert.equal(opToken(uploads[0]), 'token-from-removal')
    assert.equal(uploads[1], undefined)
})

test('a rollback keeps the token the server notified for the way back', async () => {
    const harness = await createHarness({
        respond: (context) => (context === 'companion-host.pair-device' ? errorIq(419) : undefined)
    })
    const { info } = await makeHostedInfo('CAPI-REF-3')
    await harness.incomingHandlers[0](accountSyncDroppingHosted())

    await assert.rejects(() => harness.coordinator.linkHostedDevice(info))

    const uploads = harness.query('coex.prekeys-upload').map((entry) => uploadOp(entry.node))
    assert.equal(opToken(uploads[0]), 'CAPI-REF-3')
    assert.equal(uploads[1], undefined, 'the rollback of an own attempt starts without a token')
})

test('a hosted transition is recorded durably before the identity rotates and dropped when it ends', async () => {
    const harness = await createHarness({ epoch: { rawId: 7, currentKeyIndex: 0, companions: [] } })
    const identityBefore = harness.credentials().registrationInfo.identityKeyPair.pubKey
    const { info } = await makeHostedInfo('REF-M1')

    await harness.coordinator.linkHostedDevice(info)

    const written = harness.saved.findIndex((state) => state.pendingTransition)
    assert.deepEqual(harness.saved[written].pendingTransition, {
        reason: 'hosted_transition',
        coexToken: 'REF-M1',
        keepCoexProducts: true,
        replacesIdentity: bytesToBase64(identityBefore)
    })
    assert.ok(
        uint8Equal(harness.identityAtSave[written], identityBefore),
        'the record is saved before the rotation'
    )
    assert.equal(harness.epoch()?.pendingTransition, undefined)
    assert.equal(harness.coordinator.isHostedAccount(), true)
})

test('the way back records the token of its own removal, then the interrupted upload can resume it', async () => {
    let failing = true
    const harness = await createHarness({
        hosted: true,
        epoch: {
            rawId: 5,
            currentKeyIndex: 2,
            companions: [record(HOSTED_JID, 1, true), record(PLAIN_JID, 2)]
        },
        coex: { prekeyUploadRetry: RETRY },
        respond: (context) => {
            if (context === 'companion-host.remove-all-devices') {
                return result([{ tag: 'coex_token', attrs: {}, content: 'token-out' }])
            }
            return context === 'coex.prekeys-upload' && failing ? errorIq(503) : undefined
        }
    })
    const identityBefore = harness.credentials().registrationInfo.identityKeyPair.pubKey

    await assert.rejects(
        () => harness.coordinator.disconnectBusinessPlatform(),
        (error: unknown) => error instanceof WaCoexError && error.code === 'identity_diverged'
    )

    const records = harness.saved.filter((state) => state.pendingTransition)
    assert.deepEqual(records[0].pendingTransition, {
        reason: 'e2ee_transition',
        keepCoexProducts: false,
        unpairReason: 'user_initiated',
        removalPending: true,
        replacesIdentity: bytesToBase64(identityBefore)
    })
    assert.deepEqual(harness.saved.at(-1)?.pendingTransition, {
        reason: 'e2ee_transition',
        coexToken: 'token-out',
        keepCoexProducts: false,
        unpairReason: 'user_initiated',
        replacesIdentity: bytesToBase64(identityBefore)
    })
    assert.ok(
        uint8Equal(harness.identityAtSave[harness.saved.indexOf(records[0])], identityBefore),
        'recorded before the rotation'
    )

    failing = false
    assert.equal(await harness.coordinator.resumePendingTransition(), true)

    const resumed = uploadOp(harness.query('coex.prekeys-upload').at(-1)!.node)
    assert.deepEqual(resumed?.attrs, { mode: 'set', reason: 'e2ee_transition' })
    assert.equal(opToken(resumed), 'token-out')
    assert.equal(harness.coordinator.isHostedAccount(), false)
    assert.equal(harness.epoch()?.pendingTransition, undefined)
    assert.deepEqual(await harness.coordinator.listCompanions(), [])
    assert.equal(harness.order.at(-2), 'reconnect')
})

test('a rotation that fails before the new identity is saved leaves no record to resume', async () => {
    const harness = await createHarness({ epoch: { rawId: 7, currentKeyIndex: 0, companions: [] } })
    const identityBefore = harness.credentials().registrationInfo.identityKeyPair.pubKey
    harness.stores.session.clear = () => Promise.reject(new Error('disk full'))
    const { info } = await makeHostedInfo()

    await assert.rejects(() => harness.coordinator.linkHostedDevice(info), /disk full/)

    assert.ok(
        harness.saved.some((state) => state.pendingTransition),
        'the record was written first'
    )
    assert.equal(harness.epoch()?.pendingTransition, undefined)
    assert.ok(
        uint8Equal(harness.credentials().registrationInfo.identityKeyPair.pubKey, identityBefore)
    )

    await harness.coordinator.handleConnectionOpen()

    assert.deepEqual(harness.contexts(), [])
    assert.equal(harness.coordinator.isHostedAccount(), false)
})

test('a login after a restart mid-transition finishes the hosted transition with the recorded token', async () => {
    const harness = await createHarness({
        epoch: {
            rawId: 5,
            currentKeyIndex: 0,
            companions: [],
            coexProducts: [consented(1)],
            pendingTransition: {
                reason: 'hosted_transition',
                coexToken: 'REF-LOST',
                keepCoexProducts: true
            }
        }
    })

    await harness.coordinator.handleConnectionOpen()

    const op = uploadOp(harness.query('coex.prekeys-upload')[0].node)
    assert.deepEqual(op?.attrs, { mode: 'set', reason: 'hosted_transition' })
    assert.equal(opToken(op), 'REF-LOST')
    assert.equal(harness.coordinator.isHostedAccount(), true)
    assert.equal(harness.credentials().serverHasPreKeys, true)
    assert.equal(harness.order.includes('reconnect'), true)
    assert.equal(harness.epoch()?.pendingTransition, undefined)
    assert.deepEqual(harness.epoch()?.coexProducts, [consented(1)], 'the consent is kept')
})

test('a login after a restart mid-way back finishes the E2EE transition and forgets the consent', async () => {
    const harness = await createHarness({
        hosted: true,
        epoch: {
            rawId: 5,
            currentKeyIndex: 1,
            companions: [],
            coexProducts: [consented(1)],
            pendingTransition: {
                reason: 'e2ee_transition',
                coexToken: 'TK',
                keepCoexProducts: false
            }
        }
    })

    await harness.coordinator.handleConnectionOpen()

    assert.equal(opToken(uploadOp(harness.query('coex.prekeys-upload')[0].node)), 'TK')
    assert.equal(harness.coordinator.isHostedAccount(), false)
    assert.equal(harness.epoch()?.coexProducts, undefined)
    assert.equal(harness.epoch()?.pendingTransition, undefined)
})

test('a resume that keeps failing reports the divergence, keeps the record and holds the reconcile back', async () => {
    let failing = true
    const harness = await createHarness({
        hosted: true,
        serverDeviceJids: [ME_JID],
        coex: { prekeyUploadRetry: RETRY },
        respond: (context) =>
            context === 'coex.prekeys-upload' && failing ? errorIq(503) : undefined,
        epoch: {
            rawId: 5,
            currentKeyIndex: 1,
            companions: [record(HOSTED_JID, 1, true)],
            pendingTransition: {
                reason: 'e2ee_transition',
                coexToken: 'TK',
                keepCoexProducts: false
            }
        }
    })

    await harness.coordinator.handleConnectionOpen()

    const [, [error]] = harness.emitted.find(([event]) => event === 'companion_host_error')!
    assert.ok(error instanceof WaCoexError && error.code === 'identity_diverged')
    assert.equal(harness.query('coex.prekeys-upload').length, RETRY.attempts)
    assert.equal(
        harness.syncCalls.length,
        0,
        'no companion is reconciled against a doubtful identity'
    )
    assert.equal(harness.coordinator.isHostedAccount(), true)

    failing = false
    await harness.coordinator.handleConnectionOpen()

    assert.equal(
        opToken(uploadOp(harness.query('coex.prekeys-upload').at(-1)!.node)),
        'TK',
        'the next login retries with the same token'
    )
    assert.equal(harness.coordinator.isHostedAccount(), false)
})

test('a login with no interrupted transition goes straight to the reconcile', async () => {
    const harness = await createHarness({
        hosted: true,
        epoch: HOSTED_RECORDED_EPOCH,
        serverDeviceJids: [ME_JID, HOSTED_JID]
    })

    await harness.coordinator.handleConnectionOpen()

    assert.deepEqual(harness.contexts(), [])
    assert.equal(harness.order.includes('reconnect'), false)
    assert.equal(harness.syncCalls.length, 1)
})

test('a plain pairing waits for a transition in flight and signs with the identity it ends on', async () => {
    const uploadAccepted = deferred()
    const harness = await createHarness({
        hold: { context: 'coex.prekeys-upload', until: uploadAccepted.promise }
    })
    const { info } = await makeHostedInfo()
    const { qr } = await makePlainQr()

    const hosting = harness.coordinator.linkHostedDevice(info)
    await until(() => harness.order.includes('coex.prekeys-upload'))
    const plain = harness.coordinator.linkCompanion(qr)
    await idle(50)

    assert.equal(
        harness.order.includes('companion-host.pair-device'),
        false,
        'no device is signed while the identity is being swapped'
    )

    uploadAccepted.release()
    await Promise.all([hosting, plain])

    const [first, second] = harness.query('companion-host.pair-device').map((entry) => entry.node)
    assert.ok(findNodeChildDeep(first, 'ref-cert'), 'the transition owner pairs first')
    assert.equal(findNodeChildDeep(second, 'ref-cert'), undefined)
    const accountKey = decodeUploadedIdentity(second).signed.accountSignatureKey!
    assert.ok(
        uint8Equal(
            accountKey,
            toRawPubKey(harness.credentials().registrationInfo.identityKeyPair.pubKey)
        )
    )
    assert.equal(decodeUploadedIdentity(second).details.accountType, proto.ADVEncryptionType.HOSTED)
})

function findNodeChildDeep(node: BinaryNode, tag: string): BinaryNode | undefined {
    const wrapper = getFirstNodeChild(node)
    return wrapper ? findNodeChild(wrapper, tag) : undefined
}

test('two plain pairings in a row take the lock one after the other', async () => {
    const harness = await createHarness()
    const first = await makePlainQr()
    const second = await makePlainQr()

    await Promise.all([
        harness.coordinator.linkCompanion(first.qr),
        harness.coordinator.linkCompanion(second.qr)
    ])

    const keyIndexes = harness
        .query('companion-host.pair-device')
        .map((entry) => decodeUploadedIdentity(entry.node).details.keyIndex)
    assert.deepEqual(keyIndexes, [1, 2])
})

test('a store that lost the account type gets it back from the hosted device the epoch tracks', async () => {
    const harness = await createHarness({ epoch: HOSTED_RECORDED_EPOCH })
    assert.equal(harness.credentials().advAccountType, undefined)
    assert.equal(harness.coordinator.isHostedAccount(), false)

    await harness.coordinator.handleConnectionOpen()

    assert.equal(harness.coordinator.isHostedAccount(), true)
    assert.equal(harness.credentials().advAccountType, proto.ADVEncryptionType.HOSTED)
})

test('the account type comes back on any first read of the companion state', async () => {
    const harness = await createHarness({ epoch: HOSTED_RECORDED_EPOCH })

    await harness.coordinator.listCompanions()

    assert.equal(harness.coordinator.isHostedAccount(), true)
})

test('a recorded E2EE account type or a plain companion state is left alone', async () => {
    const explicit = await createHarness({
        advAccountType: proto.ADVEncryptionType.E2EE,
        epoch: HOSTED_RECORDED_EPOCH
    })
    await explicit.coordinator.handleConnectionOpen()
    assert.equal(explicit.coordinator.isHostedAccount(), false)

    const plain = await createHarness({
        epoch: { rawId: 5, currentKeyIndex: 2, companions: [record(PLAIN_JID, 2)] }
    })
    await plain.coordinator.handleConnectionOpen()
    assert.equal(plain.credentials().advAccountType, undefined)
})

const OLD_IDENTITY = bytesToBase64(new Uint8Array(33).fill(7))

function pendingEpoch(
    pendingTransition: CoexPendingTransition,
    companions: readonly CompanionRecord[] = []
): CompanionHostEpochState {
    return { rawId: 5, currentKeyIndex: 1, companions, pendingTransition }
}

test('a hosted transition cut before its identity rotated is dropped, not uploaded', async () => {
    const harness = await createHarness({
        epoch: (identity) =>
            pendingEpoch({
                reason: 'hosted_transition',
                coexToken: 'REF-CUT',
                keepCoexProducts: true,
                replacesIdentity: bytesToBase64(identity)
            })
    })
    const identityBefore = harness.credentials().registrationInfo.identityKeyPair.pubKey

    await harness.coordinator.handleConnectionOpen()

    assert.deepEqual(harness.contexts(), [])
    assert.equal(harness.epoch()?.pendingTransition, undefined)
    assert.equal(harness.coordinator.isHostedAccount(), false)
    assert.ok(
        uint8Equal(harness.credentials().registrationInfo.identityKeyPair.pubKey, identityBefore)
    )
})

test('a way back cut before its identity rotated rotates it, then uploads it', async () => {
    const harness = await createHarness({
        hosted: true,
        epoch: (identity) =>
            pendingEpoch({
                reason: 'e2ee_transition',
                coexToken: 'TK-CUT',
                keepCoexProducts: false,
                unpairReason: 'server_initiated',
                replacesIdentity: bytesToBase64(identity)
            })
    })
    const identityBefore = harness.credentials().registrationInfo.identityKeyPair.pubKey

    await harness.coordinator.handleConnectionOpen()

    const now = harness.credentials().registrationInfo.identityKeyPair.pubKey
    assert.equal(uint8Equal(now, identityBefore), false, 'the rotation was completed')
    const upload = uploadOp(harness.query('coex.prekeys-upload')[0].node)
    assert.deepEqual(upload?.attrs, { mode: 'set', reason: 'e2ee_transition' })
    assert.equal(opToken(upload), 'TK-CUT')
    assert.equal(harness.coordinator.isHostedAccount(), false)
    assert.equal(harness.epoch()?.pendingTransition, undefined)
})

test('a removal the way back still owed is redone, and its token carries the upload', async () => {
    const harness = await createHarness({
        hosted: true,
        epoch: pendingEpoch(
            {
                reason: 'e2ee_transition',
                keepCoexProducts: false,
                unpairReason: 'user_initiated',
                removalPending: true,
                replacesIdentity: OLD_IDENTITY
            },
            [record(HOSTED_JID, 1, true), record(PLAIN_JID, 2)]
        ),
        respond: (context) =>
            context === 'companion-host.remove-all-devices'
                ? result([{ tag: 'coex_token', attrs: {}, content: 'token-late' }])
                : undefined
    })

    await harness.coordinator.handleConnectionOpen()

    const removal = getFirstNodeChild(harness.query('companion-host.remove-all-devices')[0].node)
    assert.equal(removal?.attrs.reason, 'user_initiated')
    assert.equal(opToken(uploadOp(harness.query('coex.prekeys-upload')[0].node)), 'token-late')
    assert.deepEqual(await harness.coordinator.listCompanions(), [])
    assert.equal(harness.coordinator.isHostedAccount(), false)
})

test('a login that failed after the upload is finished without uploading again', async () => {
    let failing = true
    const harness = await createHarness({
        hosted: true,
        epoch: pendingEpoch(
            {
                reason: 'e2ee_transition',
                coexToken: 'TK',
                keepCoexProducts: false,
                replacesIdentity: OLD_IDENTITY
            },
            [record(HOSTED_JID, 1, true)]
        ),
        reconnect: () => (failing ? Promise.reject(new Error('socket down')) : Promise.resolve())
    })

    await harness.coordinator.handleConnectionOpen()
    const [, [error]] = harness.emitted.find(([event]) => event === 'companion_host_error')!
    assert.ok(error instanceof WaCoexError && error.code === 'reconnect_failed')
    assert.equal(harness.coordinator.isHostedAccount(), false, 'the upload had been accepted')
    assert.equal(harness.epoch()?.pendingTransition?.phase, 'login')
    assert.equal(harness.epoch()?.pendingTransition?.coexToken, undefined)
    const uploads = harness.query('coex.prekeys-upload').length

    failing = false
    await harness.coordinator.handleConnectionOpen()

    assert.equal(harness.query('coex.prekeys-upload').length, uploads, 'no second upload')
    assert.equal(harness.epoch()?.pendingTransition, undefined)
    assert.equal(harness.order.filter((entry) => entry === 'reconnect').length, 2)
})

test('recovering before the client opens fails the connect when the upload keeps failing', async () => {
    const harness = await createHarness({
        hosted: true,
        coex: { prekeyUploadRetry: RETRY },
        respond: (context) => (context === 'coex.prekeys-upload' ? errorIq(503) : undefined),
        epoch: pendingEpoch({
            reason: 'e2ee_transition',
            coexToken: 'TK',
            keepCoexProducts: false,
            replacesIdentity: OLD_IDENTITY
        })
    })

    await assert.rejects(
        () => harness.coordinator.recoverBeforeOpen() ?? Promise.resolve(),
        (error: unknown) => error instanceof WaCoexError && error.code === 'identity_diverged'
    )
    assert.ok(harness.emitted.some(([event]) => event === 'companion_host_error'))
    assert.equal(harness.coordinator.isHostedAccount(), true)
})

test('a hosted removal seen while a plain pairing is in flight runs once the pairing is over', async () => {
    const release = deferred()
    const harness = await createHarness({
        hosted: true,
        epoch: HOSTED_EPOCH,
        hold: { context: 'companion-host.pair-device', until: release.promise }
    })
    const { qr } = await makePlainQr()

    const pairing = harness.coordinator.linkCompanion(qr)
    await until(() => harness.order.includes('companion-host.pair-device'))
    await harness.incomingHandlers[0]({
        tag: 'notification',
        attrs: { type: 'devices', id: 'n1', from: ME_JID },
        content: [
            {
                tag: 'remove',
                attrs: {},
                content: [
                    { tag: 'device', attrs: { jid: HOSTED_JID } },
                    { tag: 'coex_token', attrs: {}, content: 'token-from-server' }
                ]
            }
        ]
    })
    assert.equal(harness.coordinator.isHostedAccount(), true, 'waits behind the pairing')

    release.release()
    await pairing
    await until(() => !harness.coordinator.isHostedAccount())

    assert.equal(
        opToken(uploadOp(harness.query('coex.prekeys-upload')[0].node)),
        'token-from-server'
    )
})

test('a hosted account that tracks no hosted device is unpaired once a fresh lookup lists none', async () => {
    const harness = await createHarness({
        hosted: true,
        serverDeviceJids: [ME_JID],
        epoch: { rawId: 5, currentKeyIndex: 1, companions: [] }
    })

    await harness.coordinator.handleConnectionOpen()
    await until(() => !harness.coordinator.isHostedAccount())

    const kept = await createHarness({
        hosted: true,
        serverDeviceJids: [ME_JID, HOSTED_JID],
        epoch: { rawId: 5, currentKeyIndex: 1, companions: [] }
    })
    await kept.coordinator.handleConnectionOpen()
    await idle(50)
    assert.equal(kept.coordinator.isHostedAccount(), true)
})

test('two consent updates started together both survive', async () => {
    const harness = await createHarness({
        epoch: { rawId: 3, currentKeyIndex: 0, companions: [], coexProducts: [consented(1, 99)] }
    })

    await Promise.all([
        harness.coordinator.declineCoexHistoryConsent(1),
        harness.coordinator.grantCoexHistoryConsent(3)
    ])

    const products = await harness.coordinator.listCoexProducts()
    assert.equal(products.find((product) => product.entrypoint === 1)?.chatHistorySharedTs, 0)
    assert.equal(products.find((product) => product.entrypoint === 3)?.chatHistorySharedTs, NOW_MS)
    assert.deepEqual(harness.epoch()?.coexProducts, products)
})

test('a consent given while a pairing waits for the server is not overwritten by it', async () => {
    const release = deferred()
    const harness = await createHarness({
        hold: { context: 'companion-host.pair-device', until: release.promise }
    })
    const { qr } = await makePlainQr()

    const pairing = harness.coordinator.linkCompanion(qr)
    await until(() => harness.order.includes('companion-host.pair-device'))
    await harness.coordinator.grantCoexHistoryConsent(1)
    release.release()
    await pairing

    assert.equal((await harness.coordinator.listCompanions()).length, 1)
    assert.deepEqual(harness.epoch()?.coexProducts, [consented(1, NOW_MS, NOW_MS)])
})

test('a failed connect leaves the consent decision made while it ran', async () => {
    const { info } = await makeHostedInfo()
    let decide: () => Promise<unknown> = () => Promise.resolve()
    const graph = fakeGraph(info, {
        process: async () => {
            await decide()
            throw new Error('graph unavailable')
        }
    })
    const harness = await createHarness({
        coex: graph.platform,
        epoch: { rawId: 3, currentKeyIndex: 0, companions: [], coexProducts: [consented(1, 99)] }
    })
    decide = () => harness.coordinator.declineCoexHistoryConsent(1)

    await assert.rejects(
        () => harness.coordinator.connectBusinessPlatform(providerQr(1), { shareHistory: true }),
        /graph unavailable/
    )

    const product = (await harness.coordinator.listCoexProducts()).find(
        (entry) => entry.entrypoint === 1
    )
    assert.equal(product?.chatHistorySharedTs, 0, 'the refusal stands, not the earlier grant')
})

test('a grant whose save was refused is taken back, a refusal is not', async () => {
    const failingSaves = { count: 1 }
    const harness = await createHarness({
        failingSaves,
        epoch: { rawId: 3, currentKeyIndex: 0, companions: [], coexProducts: [consented(1, 99)] }
    })

    await assert.rejects(() => harness.coordinator.grantCoexHistoryConsent(3), /disk full/)
    assert.deepEqual(
        await harness.coordinator.listCoexProducts(),
        [consented(1, 99)],
        'the grant that failed is not in effect'
    )

    failingSaves.count = 1
    await assert.rejects(() => harness.coordinator.declineCoexHistoryConsent(1), /disk full/)
    const [product] = await harness.coordinator.listCoexProducts()
    assert.equal(product.chatHistorySharedTs, 0, 'the refusal holds until it is saved')
})

test('a refused save of the epoch is saved again by the next change, even one that changes nothing', async () => {
    const failingSaves = { count: 1 }
    const harness = await createHarness({
        failingSaves,
        epoch: { rawId: 3, currentKeyIndex: 0, companions: [], coexProducts: [consented(1, 99)] }
    })

    await assert.rejects(() => harness.coordinator.declineCoexHistoryConsent(1), /disk full/)
    assert.equal(harness.saved.length, 0)

    await harness.coordinator.declineCoexHistoryConsent(1)

    assert.equal(harness.saved.at(-1)?.coexProducts?.[0].chatHistorySharedTs, 0)
})

const OTHER_PLAIN_JID = `${PHONE}:13@s.whatsapp.net`

function tokenSync(token: string): BinaryNode {
    return {
        tag: 'notification',
        attrs: { type: 'account_sync', id: 'sync-late', t: '1700000000', from: HOSTED_JID },
        content: [
            {
                tag: 'devices',
                attrs: { dhash: '2:late' },
                content: [
                    { tag: 'coex_token', attrs: {}, content: TEXT_ENCODER.encode(token) },
                    { tag: 'device', attrs: { jid: ME_JID } }
                ]
            }
        ]
    }
}

test('a retry after the account type failed to save finishes the transition without uploading again', async () => {
    const harness = await createHarness({ hosted: true, epoch: HOSTED_EPOCH })
    const persistType = harness.authClient.persistAdvAccountType.bind(harness.authClient)
    let failOnce = true
    harness.authClient.persistAdvAccountType = async (type) => {
        await persistType(type)
        if (failOnce) {
            failOnce = false
            throw new Error('disk full')
        }
    }

    await assert.rejects(() => harness.coordinator.disconnectBusinessPlatform(), /disk full/)
    assert.equal(harness.epoch()?.pendingTransition?.phase, 'uploaded')
    const uploads = harness.query('coex.prekeys-upload').length

    await harness.coordinator.disconnectBusinessPlatform()

    assert.equal(harness.query('coex.prekeys-upload').length, uploads, 'the upload is not repeated')
    assert.equal(harness.order.filter((entry) => entry === 'reconnect').length, 1)
    assert.equal(harness.epoch()?.pendingTransition, undefined)
    assert.equal(harness.coordinator.isHostedAccount(), false)
})

test('a new pairing first finishes the transition a failure left on record', async () => {
    const harness = await createHarness()
    const persistType = harness.authClient.persistAdvAccountType.bind(harness.authClient)
    let failOnce = true
    harness.authClient.persistAdvAccountType = async (type) => {
        if (failOnce) {
            failOnce = false
            throw new Error('disk full')
        }
        await persistType(type)
    }
    const { info } = await makeHostedInfo()
    await assert.rejects(() => harness.coordinator.linkHostedDevice(info), /disk full/)
    assert.equal(harness.epoch()?.pendingTransition?.phase, 'uploaded')

    await harness.coordinator.linkHostedDevice(info)

    const uploads = harness.query('coex.prekeys-upload')
    const uploaded = findNodeChild(uploads[uploads.length - 1].node, 'identity')?.content
    assert.ok(uploaded instanceof Uint8Array)
    assert.ok(
        uint8Equal(
            uploaded,
            toRawPubKey(harness.credentials().registrationInfo.identityKeyPair.pubKey)
        ),
        'the server holds the identity the account ended on'
    )
    assert.equal(harness.epoch()?.pendingTransition, undefined)
    assert.equal(harness.coordinator.isHostedAccount(), true)
})

test('a token that arrives before the way back is recorded still reaches the upload', async () => {
    let arrived = false
    const harness = await createHarness({
        hosted: true,
        epoch: { rawId: 5, currentKeyIndex: 0, companions: [] },
        onPassiveWait: async () => {
            if (!arrived) {
                arrived = true
                await harness.incomingHandlers[0](tokenSync(ACCOUNT_SYNC_TOKEN))
            }
        }
    })

    await harness.coordinator.disconnectBusinessPlatform()

    const upload = uploadOp(harness.query('coex.prekeys-upload')[0].node)
    assert.equal(opToken(upload), ACCOUNT_SYNC_TOKEN)
})

test('a failed upload is finished by the next disconnect with the identity already rotated', async () => {
    let failing = true
    const harness = await createHarness({
        hosted: true,
        epoch: HOSTED_EPOCH,
        coex: { prekeyUploadRetry: RETRY },
        respond: (context) =>
            context === 'coex.prekeys-upload' && failing ? errorIq(503) : undefined
    })
    await assert.rejects(
        () => harness.coordinator.disconnectBusinessPlatform(),
        (error: unknown) => error instanceof WaCoexError && error.code === 'identity_diverged'
    )
    const rotated = harness.credentials().registrationInfo.identityKeyPair.pubKey

    failing = false
    await harness.coordinator.disconnectBusinessPlatform()

    assert.ok(
        uint8Equal(harness.credentials().registrationInfo.identityKeyPair.pubKey, rotated),
        'the second call uploads the identity of the first, it does not rotate again'
    )
    assert.equal(harness.coordinator.isHostedAccount(), false)
})

test('a token that arrives while an interrupted rotation resumes is kept for the upload', async () => {
    const harness = await createHarness({
        hosted: true,
        epoch: (identity) =>
            pendingEpoch({
                reason: 'e2ee_transition',
                keepCoexProducts: false,
                unpairReason: 'server_initiated',
                replacesIdentity: bytesToBase64(identity)
            })
    })
    harness.stores.session.clear = async () => {
        await harness.incomingHandlers[0](tokenSync(ACCOUNT_SYNC_TOKEN))
    }

    await harness.coordinator.handleConnectionOpen()

    const upload = uploadOp(harness.query('coex.prekeys-upload')[0].node)
    assert.equal(opToken(upload), ACCOUNT_SYNC_TOKEN)
})

test('a token noted while the login checkpoint is being saved never moves the record back', async () => {
    let injected = false
    const harness = await createHarness({
        hosted: true,
        epoch: HOSTED_EPOCH,
        reconnect: () => Promise.reject(new Error('socket down')),
        onSave: async (state) => {
            if (state.pendingTransition?.phase === 'login' && !injected) {
                injected = true
                await harness.incomingHandlers[0](tokenSync(ACCOUNT_SYNC_TOKEN))
            }
        }
    })

    await assert.rejects(
        () => harness.coordinator.disconnectBusinessPlatform(),
        (error: unknown) => error instanceof WaCoexError && error.code === 'reconnect_failed'
    )
    await idle(30)

    assert.equal(harness.epoch()?.pendingTransition?.phase, 'login')
    assert.equal(harness.query('coex.prekeys-upload').length, 1)
})

test('a consent given while the first save of the epoch is pending is not overwritten by it', async () => {
    const gate = deferred()
    const reached = deferred()
    const harness = await createHarness({
        slowFirstSave: { until: gate.promise, reached: reached.release }
    })

    const listing = harness.coordinator.listCompanions()
    await reached.promise
    const granting = harness.coordinator.grantCoexHistoryConsent(1)
    await idle(10)
    gate.release()
    await Promise.all([listing, granting])

    assert.equal(harness.epoch()?.coexProducts?.[0]?.chatHistorySharedTs, NOW_MS)
})

test('a roster save that fails keeps its revocations for the retry, each emitted once', async () => {
    const failingSaves = { count: 1 }
    const harness = await createHarness({
        failingSaves,
        serverDeviceJids: [ME_JID, PLAIN_JID],
        epoch: {
            rawId: 5,
            currentKeyIndex: 13,
            companions: [record(PLAIN_JID, 12), record(OTHER_PLAIN_JID, 13)]
        }
    })
    const revoked = () => harness.emitted.filter(([event]) => event === 'companion_host_revoked')

    await assert.rejects(() => harness.coordinator.reconcileCompanions(), /disk full/)
    assert.equal(revoked().length, 0, 'nothing is reported before it is saved')

    assert.deepEqual(await harness.coordinator.reconcileCompanions(), [])
    assert.deepEqual(
        revoked().map(([, [event]]) => event),
        [{ deviceJid: OTHER_PLAIN_JID }]
    )

    await harness.coordinator.reconcileCompanions()
    assert.equal(revoked().length, 1, 'and only once')
})

test('a lookup that cannot read the device list stops the transition before anything is undone', async () => {
    const syncFailure = { fail: true }
    const harness = await createHarness({
        hosted: true,
        syncFailure,
        epoch: { rawId: 5, currentKeyIndex: 0, companions: [] }
    })
    const identityBefore = harness.credentials().registrationInfo.identityKeyPair.pubKey

    await assert.rejects(
        () => harness.coordinator.disconnectBusinessPlatform(),
        /device list could not be read/
    )

    assert.deepEqual(harness.contexts(), [])
    assert.equal(harness.coordinator.isHostedAccount(), true)
    assert.ok(
        uint8Equal(harness.credentials().registrationInfo.identityKeyPair.pubKey, identityBefore)
    )
    const { info } = await makeHostedInfo()
    await assert.rejects(
        () => harness.coordinator.linkHostedDevice(info),
        /device list could not be read/
    )
    assert.equal(harness.query('companion-host.pair-device').length, 0)
})

test('the removal token survives a roster save that fails right after the server took the removal', async () => {
    const failingSaves = { count: 0 }
    const harness = await createHarness({
        hosted: true,
        failingSaves,
        epoch: {
            rawId: 5,
            currentKeyIndex: 2,
            companions: [record(HOSTED_JID, 1, true), record(PLAIN_JID, 2)]
        },
        respond: (context) => {
            if (context === 'companion-host.remove-all-devices') {
                failingSaves.count = 1
                return result([{ tag: 'coex_token', attrs: {}, content: 'token-out' }])
            }
            return undefined
        }
    })

    await harness.coordinator.disconnectBusinessPlatform()

    assert.equal(opToken(uploadOp(harness.query('coex.prekeys-upload')[0].node)), 'token-out')
    assert.equal(harness.coordinator.isHostedAccount(), false)
    assert.deepEqual(await harness.coordinator.listCompanions(), [])
})

test('a link made while the lookup is pending is not pruned by a list that predates it', async () => {
    const gate = deferred()
    const harness = await createHarness({
        holdSync: { until: gate.promise },
        serverDeviceJids: [ME_JID],
        epoch: { rawId: 5, currentKeyIndex: 13, companions: [record(OTHER_PLAIN_JID, 13)] }
    })
    const { qr } = await makePlainQr()

    const reconciling = harness.coordinator.reconcileCompanions()
    await idle(10)
    await harness.coordinator.linkCompanion(qr)
    gate.release()

    assert.deepEqual(await reconciling, [OTHER_PLAIN_JID])
    assert.deepEqual(
        (await harness.coordinator.listCompanions()).map((companion) => companion.deviceJid),
        [PLAIN_JID]
    )
})

test('a hosted link made while the orphan lookup is pending is not unpaired by a list that predates it', async () => {
    const gate = deferred()
    const harness = await createHarness({
        hosted: true,
        holdSync: { until: gate.promise },
        serverDeviceJids: [ME_JID],
        epoch: { rawId: 5, currentKeyIndex: 0, companions: [] }
    })
    const { info } = await makeHostedInfo()

    const opening = harness.coordinator.handleConnectionOpen()
    await idle(10)
    await harness.coordinator.linkHostedDevice(info)
    gate.release()
    await opening
    // Waits on the lock an unpairing would hold.
    await harness.coordinator.recoverBeforeOpen()

    assert.deepEqual(harness.query('companion-host.remove-all-devices'), [], 'no way back started')
    assert.equal(harness.coordinator.isHostedAccount(), true)
    assert.equal(
        harness.query('coex.prekeys-upload').length,
        1,
        'only the link transition uploaded'
    )
})

test('a resumed upload repairs a signal store mirror that stayed on the previous identity', async () => {
    const harness = await createHarness({
        hosted: true,
        epoch: pendingEpoch({
            reason: 'e2ee_transition',
            coexToken: 'TK',
            keepCoexProducts: false,
            replacesIdentity: OLD_IDENTITY
        })
    })
    const stale = await generateRegistrationInfo()
    await harness.stores.signal.setSignedPreKey(
        await generateSignedPreKey(1, stale.identityKeyPair.privKey)
    )

    await harness.coordinator.handleConnectionOpen()

    const skey = getNodeChildren(harness.query('coex.prekeys-upload')[0].node).find(
        (child) => child.tag === 'skey'
    )
    const signature = getNodeChildren(skey!).find((child) => child.tag === 'signature')?.content
    assert.ok(signature instanceof Uint8Array)
    assert.ok(uint8Equal(signature, harness.credentials().signedPreKey.signature))
    const stored = await harness.stores.signal.getSignedPreKey()
    assert.ok(uint8Equal(stored!.signature, harness.credentials().signedPreKey.signature))
})

test('the identity owes its upload until the transition record says the server took it', async () => {
    const harness = await createHarness({
        hosted: true,
        epoch: pendingEpoch({
            reason: 'e2ee_transition',
            coexToken: 'TK',
            keepCoexProducts: false,
            replacesIdentity: OLD_IDENTITY
        })
    })

    assert.equal(await harness.coordinator.isIdentityUploadOwed(), true)

    await harness.coordinator.handleConnectionOpen()

    assert.equal(await harness.coordinator.isIdentityUploadOwed(), false)
    const plain = await createHarness({ epoch: { rawId: 1, currentKeyIndex: 0, companions: [] } })
    assert.equal(await plain.coordinator.isIdentityUploadOwed(), false)
})
