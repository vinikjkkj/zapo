import { isHostedAdvAccount, resolveAdvAccountType } from '@auth/account-type'
import type { ParsedCoexPairingString } from '@auth/pairing/coex-qr'
import {
    buildSignedCompanionIdentity,
    buildSignedKeyIndexList,
    completePrimaryHandshake,
    derivePemKey,
    parseCompanionQr,
    preparePrimaryHello
} from '@auth/pairing/companion-host'
import { toPairDeviceError, WaCoexError } from '@auth/pairing/hosted-pairing'
import {
    type WaCoexAuthChallenge,
    type WaCoexConnectOptions,
    WaCoexEnrollment,
    type WaCoexPlatformOptions
} from '@client/coordinators/WaCoexEnrollment'
import { parseCoexToken, parsePairDeviceResult } from '@client/events/coex'
import { DEVICE_NOTIFICATION_ACTIONS, parseDeviceNotification } from '@client/events/devices'
import { parseHostedNotificationEvents } from '@client/events/hosted'
import {
    collectCoexHistory,
    computeCoexHistoryWindow,
    decideFullHistoryOnDemand,
    sendCoexHistoryChunks,
    type SendCoexHistoryDeps,
    type WaCoexHistorySource
} from '@client/messaging/coex-history'
import {
    buildFullHistorySyncOnDemandResponse,
    buildHistorySyncBootstrapMessage,
    buildNoHistorySyncNotification,
    type PhoneNumberToLidMapping
} from '@client/messaging/companion-host'
import {
    clearCoexEntrypoints,
    declineCoexConsent,
    findCoexProduct,
    grantCoexConsent,
    hasAnyCoexConsent,
    markCoexOnboarded,
    restoreCoexProduct
} from '@client/persistence/coex-consent'
import type {
    CoexPendingTransition,
    CoexProductState,
    CompanionHostEpochState,
    CompanionHostPersistence,
    CompanionRecord
} from '@client/persistence/companion-host'
import type { WaClientPluginContext } from '@client/plugins/types'
import type {
    WaClientEventMap,
    WaHostedNotificationEvent,
    WaIncomingProtocolMessageEvent
} from '@client/types'
import type { WaClientDependencies } from '@client/WaClientFactory'
import { randomIntAsync, toRawPubKey } from '@crypto'
import type { Logger } from '@infra/log/types'
import { proto, type Proto } from '@proto'
import {
    WA_COEX_ENTRYPOINTS,
    WA_COEX_PRODUCT_ENTRYPOINT_IDS,
    WA_COEX_PRODUCT_SURFACES,
    type WaCoexEntrypoint
} from '@protocol/constants'
import {
    applyDeviceToJid,
    isHostedDeviceId,
    isHostedDeviceJid,
    isOwnAccountJid,
    normalizeDeviceJid,
    parseSignalAddressFromJid,
    toUserJid
} from '@protocol/jid'
import { WA_IQ_TYPES, WA_NODE_TAGS } from '@protocol/nodes'
import { WA_NOTIFICATION_TYPES } from '@protocol/notification'
import type { WaStoreSession } from '@store/types'
import {
    assertIqResult,
    type BinaryNode,
    findNodeChild,
    getNodeBytesContent,
    getNodeChildren,
    getNodeTextContent
} from '@transport'
import {
    buildKeyIndexListPublishIq,
    buildPairDeviceIq,
    buildPrimaryHelloIq,
    buildRemoveAllCompanionDevicesIq,
    buildRemoveCompanionDeviceIq,
    type ClientPairingProps
} from '@transport/node/builders/mobile'
import { delay } from '@util/async'
import { toError } from '@util/primitives'

const PAIR_DEVICE_TIMEOUT_MS = 32_000
const KEY_INDEX_TIMEOUT_MS = 32_000
const REMOVE_DEVICE_TIMEOUT_MS = 32_000
const PRIMARY_HELLO_TIMEOUT_MS = 120_000
const LINK_CODE_FINISH_TIMEOUT_MS = 120_000
const PEM_TTL_SECONDS = 5 * 24 * 60 * 60
/** Times a `pair-device` is redone after the server answers with another timestamp to sign with. */
const PAIR_DEVICE_TIMESTAMP_RETRIES = 3
/** Furthest ahead of the server clock a timestamp the server asks for may be. */
const PAIR_DEVICE_RETRY_MAX_SKEW_SECONDS = 86_400
const COMPANION_PROVISION_ATTEMPTS = 8
const COMPANION_PROVISION_RETRY_MS = 1500
/** Epoch key index after a coexistence reset: the first device linked then takes index 1. */
const ADV_EPOCH_RESET_KEY_INDEX = 0

/** The companions tracked when a device list was asked for, and how many hosted links existed then. */
interface RosterObservation {
    readonly companions: readonly CompanionRecord[]
    readonly hostedLinks: number
}

/** One link of a device: a later link of the same device slot takes another key index. */
function linkKey(companion: CompanionRecord): string {
    return `${companion.deviceJid}#${companion.keyIndex}`
}

const PHASE_RANK = { start: 0, uploaded: 1, login: 2 } as const

function phaseRank(transition: CoexPendingTransition): number {
    return PHASE_RANK[transition.phase ?? 'start']
}

function isHostedCompanion(companion: CompanionRecord): boolean {
    return (
        companion.hosted === true ||
        isHostedDeviceId(parseSignalAddressFromJid(companion.deviceJid).device)
    )
}

const OFFBOARDING_ENTRYPOINTS: ReadonlyMap<string, readonly number[]> = new Map(
    Object.entries(WA_COEX_PRODUCT_ENTRYPOINT_IDS)
)
/** Products whose `onboarding_status: completed` starts tracking history consent (as onboarded, not consented). */
const ONBOARDING_COMPLETE_ENTRYPOINTS: ReadonlyMap<string, number> = new Map([
    [WA_COEX_PRODUCT_SURFACES.AI_FROM_META, WA_COEX_ENTRYPOINTS.AI_FROM_META],
    [WA_COEX_PRODUCT_SURFACES.AUTOMATION, WA_COEX_ENTRYPOINTS.AUTOMATION],
    [WA_COEX_PRODUCT_SURFACES.BB_PRO, WA_COEX_ENTRYPOINTS.BB_PRO]
])
const FULL_HISTORY_RESPONSE_SUCCESS =
    proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult
        .FullHistorySyncOnDemandResponseCode.REQUEST_SUCCESS
const EMPTY_COEX_HISTORY: WaCoexHistorySource = () => []

interface CompanionFinishData {
    readonly companionIdentityPub: Uint8Array
    readonly wrappedKeyBundle: Uint8Array
}

interface PendingCompanionHello {
    readonly ref: string
    readonly wrappedCompanionEphemeralPub: Uint8Array
    readonly companionServerAuthKeyPub: Uint8Array
}

interface CompleteLinkInput {
    readonly ref: string
    readonly companionIdentityPublicKey: Uint8Array
    readonly companionNoisePublicKey: Uint8Array
    readonly advSecretKey: Uint8Array
    readonly platform: string
    /** Set for the hosted (Cloud API) device: its `ref-cert`. */
    readonly hostedRefCert?: string
}

type WaMobileEmit = <K extends keyof WaClientEventMap>(
    event: K,
    ...args: Parameters<WaClientEventMap[K]>
) => void

/** Result of a successful {@link WaMobileCoordinator.linkCompanion}. */
export interface LinkCompanionResult {
    readonly deviceJid: string
    readonly keyIndex: number
    /** `true` when the linked device is the hosted (Cloud API) one. */
    readonly hosted?: boolean
}

/** Dependencies for {@link WaMobileCoordinator}, injected by the client factory. */
export interface WaMobileCoordinatorDeps {
    readonly logger: Logger
    readonly authClient: WaClientDependencies['authClient']
    readonly messageDispatch: WaClientDependencies['messageDispatch']
    readonly chatCoordinator: WaClientDependencies['chatCoordinator']
    readonly deviceSync: WaClientDependencies['signalDeviceSync']
    readonly appStateStore: WaClientPluginContext['stores']['appState']
    readonly queryWithContext: WaClientPluginContext['queryWithContext']
    readonly emitEvent: WaMobileEmit
    readonly registerIncomingHandler: WaClientPluginContext['registerIncomingHandler']
    readonly isMobilePrimary: () => boolean
    /** `true` when the registered primary is a WhatsApp Business app, the only kind that hosts coex devices. */
    readonly isBusinessPrimary: () => boolean
    readonly subscribeProtocolMessage: (
        handler: (event: WaIncomingProtocolMessageEvent) => void
    ) => () => void
    /** Signal stores a coexistence transition rotates and the device-list cache it refreshes. */
    readonly stores: Pick<
        WaStoreSession,
        'signal' | 'preKey' | 'session' | 'identity' | 'senderKey' | 'deviceList'
    >
    readonly persistence?: CompanionHostPersistence
    readonly includePem?: boolean
    /** Graph client and pairing parser behind {@link WaMobileCoordinator.connectBusinessPlatform}. */
    readonly coex?: WaCoexPlatformOptions
    /** Resolves once the post-connect tasks are done; a coex transition waits on it. */
    readonly waitForPassiveTasks?: () => Promise<void>
    /** Keeps background prekey work off the identity while a transition replaces it. */
    readonly holdPrekeyWork?: () => Promise<() => void>
    /** Restarts the socket with a fresh login, resolving once the server's `success` is in. */
    readonly reconnect?: () => Promise<void>
    /** History a hosted device may ask for; yields nothing when omitted. */
    readonly coexHistorySource?: WaCoexHistorySource
    /** Uploads a history chunk too large to ride inline; without it such a chunk fails to send. */
    readonly uploadCoexHistoryBlob?: SendCoexHistoryDeps['uploadBlob']
    /** Server-adjusted clock in ms; defaults to `Date.now`. */
    readonly now?: () => number
}

/**
 * Hosts companion devices from a mobile-primary session: signs a companion's
 * device identity, uploads `pair-device`, tracks the linked set, and can revoke
 * a device. Exposed at `client.mobile`; requires a registered primary session.
 * Supports the QR ({@link linkCompanion}) and pairing-code
 * ({@link linkCompanionByCode}) flows, and links the number to the Cloud API as
 * a hosted device ({@link connectBusinessPlatform}, {@link linkHostedDevice}).
 */
export class WaMobileCoordinator {
    private readonly authClient: WaMobileCoordinatorDeps['authClient']
    private readonly messageDispatch: WaMobileCoordinatorDeps['messageDispatch']
    private readonly chatCoordinator: WaMobileCoordinatorDeps['chatCoordinator']
    private readonly deviceSync: WaMobileCoordinatorDeps['deviceSync']
    private readonly appStateStore: WaMobileCoordinatorDeps['appStateStore']
    private readonly stores: WaMobileCoordinatorDeps['stores']
    private readonly coex: WaCoexEnrollment
    private readonly queryWithContext: WaMobileCoordinatorDeps['queryWithContext']
    private readonly emitEvent: WaMobileEmit
    private readonly isMobilePrimary: () => boolean
    private readonly isBusinessPrimary: () => boolean
    private readonly logger: Logger
    private readonly persistence?: CompanionHostPersistence
    private readonly includePem: boolean
    private readonly coexHistorySource: WaCoexHistorySource
    private readonly uploadCoexHistoryBlob?: SendCoexHistoryDeps['uploadBlob']
    private readonly now: () => number
    private readonly inflightCoexHistory = new Set<string>()
    private epoch: CompanionHostEpochState | null = null
    private hostedLinks = 0
    private epochLoad: Promise<CompanionHostEpochState | null> | null = null
    private epochCreation: Promise<CompanionHostEpochState> | null = null
    /** Tail of the epoch commits: each one starts once the one before it has persisted. */
    private epochCommits: Promise<void> = Promise.resolve()
    /** An epoch change the persistence has not taken yet; the next commit saves it again. */
    private epochUnsaved = false
    /** Effects of epoch changes not saved yet: a refused save keeps them for the next one. */
    private epochEffects: Array<() => void> = []
    private pendingCompanionHello: PendingCompanionHello | null = null
    private pendingFinish: {
        readonly ref: string
        readonly resolve: (data: CompanionFinishData) => void
    } | null = null
    private accountKeyIndexes: ReadonlySet<number> = new Set([0])
    private pushNameSeeded = false

    constructor(deps: WaMobileCoordinatorDeps) {
        this.authClient = deps.authClient
        this.messageDispatch = deps.messageDispatch
        this.chatCoordinator = deps.chatCoordinator
        this.deviceSync = deps.deviceSync
        this.appStateStore = deps.appStateStore
        this.stores = deps.stores
        this.queryWithContext = deps.queryWithContext
        this.emitEvent = deps.emitEvent
        this.isMobilePrimary = deps.isMobilePrimary
        this.isBusinessPrimary = deps.isBusinessPrimary
        this.logger = deps.logger.child({ scope: 'mobile' })
        this.persistence = deps.persistence
        this.includePem = deps.includePem ?? false
        this.coexHistorySource = deps.coexHistorySource ?? EMPTY_COEX_HISTORY
        this.uploadCoexHistoryBlob = deps.uploadCoexHistoryBlob
        this.now = deps.now ?? Date.now
        this.coex = new WaCoexEnrollment({
            logger: deps.logger,
            authClient: deps.authClient,
            stores: deps.stores,
            queryWithContext: deps.queryWithContext,
            platform: deps.coex,
            waitForPassiveTasks: deps.waitForPassiveTasks,
            holdPrekeyWork: deps.holdPrekeyWork,
            reconnect: deps.reconnect,
            host: {
                hasCompanionDevices: () => this.hasCompanionDevices(),
                hasHostedDevice: () => this.hasHostedDevice(),
                removeAllCompanions: (reason) => this.removeAllCompanionsForTransition(reason),
                resetAdvEpoch: () => this.resetAdvEpoch(),
                readTransition: () => this.readTransition(),
                updateTransition: (update) => this.updateTransition(update),
                isTransitionRecordDurable: () => this.persistence !== undefined,
                prepare: async () => {
                    await this.loadTrackedEpoch()
                },
                hostedLinkGeneration: () => this.hostedLinks,
                linkHostedDevice: (info) => this.completeHostedLink(info),
                recordHistoryConsent: (entrypoint, share) =>
                    this.recordCoexHistoryConsent(entrypoint, share)
            }
        })
        deps.registerIncomingHandler({
            tag: WA_NODE_TAGS.NOTIFICATION,
            prepend: true,
            handler: (node) => this.handleNotification(node)
        })
        deps.subscribeProtocolMessage((event) => this.handleProtocolMessage(event))
    }

    /**
     * Links the companion from its pairing QR: signs the device identity, uploads
     * `pair-device`, and returns the server-assigned device jid.
     *
     * @throws when there is no primary session or the server rejects the upload
     * (e.g. the linked-device cap is reached).
     */
    async linkCompanion(qr: string): Promise<LinkCompanionResult> {
        try {
            const parsed = parseCompanionQr(qr)
            return await this.coex.runLink({ hostedQr: false, ref: parsed.ref }, () =>
                this.completeLink({
                    ref: parsed.ref,
                    companionIdentityPublicKey: parsed.identityPublicKey,
                    companionNoisePublicKey: parsed.noisePublicKey,
                    advSecretKey: parsed.advSecretKey,
                    platform: parsed.platform
                })
            )
        } catch (error) {
            const normalized = toError(error)
            this.logger.warn('companion link failed', { message: normalized.message })
            this.emitEvent('companion_host_error', normalized)
            throw normalized
        }
    }

    /**
     * Links a companion via its 8-character pairing code (the "link with phone
     * number" flow). The companion must have requested a code for this account
     * first (its `companion_hello` is recorded); this drives `primary_hello`,
     * awaits `companion_finish`, and completes the same `pair-device` upload as
     * the QR path.
     *
     * @throws when there is no primary session, no companion is pending, the code
     * is wrong, or the handshake times out.
     */
    async linkCompanionByCode(pairingCode: string): Promise<LinkCompanionResult> {
        try {
            this.requirePrimaryIdentityKeyPair()
            const hello = this.pendingCompanionHello
            if (!hello) {
                throw new Error(
                    'no pending companion; a companion must request a pairing code for this account first'
                )
            }
            return await this.coex.runLink({ hostedQr: false, ref: hello.ref }, () =>
                this.runLinkCodeHandshake(pairingCode, hello)
            )
        } catch (error) {
            const normalized = toError(error)
            this.logger.warn('companion link-by-code failed', { message: normalized.message })
            this.emitEvent('companion_host_error', normalized)
            throw normalized
        }
    }

    /**
     * Drives the link-code handshake and the final `pair-device` upload. Reads the
     * account identity here, after any coexistence transition, because the
     * handshake binds to it.
     */
    private async runLinkCodeHandshake(
        pairingCode: string,
        hello: PendingCompanionHello
    ): Promise<LinkCompanionResult> {
        const accountIdentityKeyPair = this.requirePrimaryIdentityKeyPair()
        const prepared = await preparePrimaryHello({
            pairingCode: pairingCode.replace(/[^0-9A-Za-z]/g, '').toUpperCase(),
            wrappedCompanionEphemeralPub: hello.wrappedCompanionEphemeralPub
        })
        let finishTimeout: ReturnType<typeof setTimeout> | undefined
        const finishPromise = new Promise<CompanionFinishData>((resolve, reject) => {
            this.pendingFinish = { ref: hello.ref, resolve }
            finishTimeout = setTimeout(() => {
                if (this.pendingFinish?.ref === hello.ref) {
                    this.pendingFinish = null
                    reject(new Error('link-code companion_finish timed out'))
                }
            }, LINK_CODE_FINISH_TIMEOUT_MS)
        })
        finishPromise.catch(() => undefined)
        let finish: CompanionFinishData
        try {
            const helloResult = await this.queryWithContext(
                'companion-host.primary-hello',
                buildPrimaryHelloIq({
                    ref: hello.ref,
                    wrappedPrimaryEphemeralPub: prepared.wrappedPrimaryEphemeralPub,
                    primaryIdentityPub: toRawPubKey(accountIdentityKeyPair.pubKey)
                }),
                PRIMARY_HELLO_TIMEOUT_MS
            )
            assertIqResult(helloResult, 'companion-host.primary-hello')
            finish = await finishPromise
        } finally {
            clearTimeout(finishTimeout)
            if (this.pendingFinish?.ref === hello.ref) {
                this.pendingFinish = null
            }
        }
        const advSecretKey = await completePrimaryHandshake({
            sharedEphemeral: prepared.sharedEphemeral,
            wrappedKeyBundle: finish.wrappedKeyBundle,
            companionIdentityPub: finish.companionIdentityPub,
            primaryIdentityKeyPair: accountIdentityKeyPair
        })
        this.pendingCompanionHello = null
        return await this.completeLink({
            ref: hello.ref,
            companionIdentityPublicKey: toRawPubKey(finish.companionIdentityPub),
            companionNoisePublicKey: hello.companionServerAuthKeyPub,
            advSecretKey,
            platform: 'link-code'
        })
    }

    /** Re-signs and republishes the key-index list for the current device set. */
    async publishKeyIndexList(): Promise<void> {
        const accountIdentityKeyPair = this.requirePrimaryIdentityKeyPair()
        const epoch = await this.ensureEpoch()
        const timestampSeconds = this.nowSeconds()
        const validIndexes = this.validKeyIndexes(epoch)
        const currentIndex = validIndexes[validIndexes.length - 1]
        const keyIndexListBytes = await buildSignedKeyIndexList({
            accountIdentityKeyPair,
            rawId: epoch.rawId,
            currentIndex,
            timestampSeconds,
            validIndexes,
            accountType: resolveAdvAccountType(this.authClient.getCurrentCredentials())
        })
        const iq = buildKeyIndexListPublishIq({ keyIndexListBytes, timestampSeconds })
        const result = await this.queryWithContext(
            'companion-host.key-index-list',
            iq,
            KEY_INDEX_TIMEOUT_MS
        )
        assertIqResult(result, 'companion-host.key-index-list')
        this.logger.debug('key-index list published', { currentIndex, validIndexes })
    }

    /**
     * Unlinks a companion this primary linked: sends the `remove-companion-device`
     * IQ, drops it from the tracked set, and republishes the key-index list for
     * the reduced device set.
     *
     * @throws when there is no registered primary session, the companion is not
     * tracked, or the server rejects the removal.
     */
    async revokeCompanion(companionDeviceJid: string, reason = 'user_initiated'): Promise<void> {
        this.requirePrimaryIdentityKeyPair()
        const epoch = await this.ensureEpoch()
        if (!epoch.companions.some((companion) => companion.deviceJid === companionDeviceJid)) {
            throw new Error(`companion ${companionDeviceJid} is not tracked by this primary`)
        }
        const result = await this.queryWithContext(
            'companion-host.remove-device',
            buildRemoveCompanionDeviceIq({ deviceJid: companionDeviceJid, reason }),
            REMOVE_DEVICE_TIMEOUT_MS
        )
        assertIqResult(result, 'companion-host.remove-device')
        this.forgetAccountKeyIndex(parseSignalAddressFromJid(companionDeviceJid).device)
        await this.commitEpoch((current) => ({
            ...current,
            companions: current.companions.filter(
                (companion) => companion.deviceJid !== companionDeviceJid
            )
        }))
        await this.publishKeyIndexList().catch((error) => {
            this.logger.warn('key-index list republish failed after companion revoke', {
                deviceJid: companionDeviceJid,
                message: toError(error).message
            })
        })
        this.logger.info('companion revoked', { deviceJid: companionDeviceJid, reason })
        this.emitEvent('companion_host_revoked', { deviceJid: companionDeviceJid })
    }

    /**
     * Unlinks EVERY companion from the account in a single `remove-companion-device`
     * `all="true"` stanza (the phone's "log out all companion devices"), clears the
     * tracked set, and republishes the key-index list for the primary alone.
     * `excludeHostedCompanion` spares the hosted (Cloud API) device, which stays
     * tracked along with its key index.
     *
     * @throws when there is no registered primary session or the server rejects
     * the removal.
     */
    async revokeAllCompanions(
        reason = 'user_initiated',
        options: { readonly excludeHostedCompanion?: boolean } = {}
    ): Promise<void> {
        this.requirePrimaryIdentityKeyPair()
        await this.ensureEpoch()
        await this.sendRemoveAllCompanions(reason, options.excludeHostedCompanion)
        const keepHosted = options.excludeHostedCompanion === true
        let kept: readonly CompanionRecord[] = []
        let removed: readonly string[] = []
        this.accountKeyIndexes = new Set([0])
        await this.commitEpoch((current) => {
            kept = keepHosted ? current.companions.filter(isHostedCompanion) : []
            removed = current.companions
                .filter((companion) => !kept.includes(companion))
                .map((companion) => companion.deviceJid)
            return { ...current, companions: kept }
        })
        await this.publishKeyIndexList().catch((error) => {
            this.logger.warn('key-index list republish failed after revoke-all', {
                message: toError(error).message
            })
        })
        this.logger.info('all companions revoked', {
            count: removed.length,
            keptHosted: kept.length,
            reason
        })
        for (const deviceJid of removed) {
            this.emitEvent('companion_host_revoked', { deviceJid })
        }
    }

    /**
     * Links the number to the Cloud API as a hosted device from the provider's pairing
     * string. An `E2EE` account transitions to `HOSTED` first, and a failed pairing rolls it
     * back; the socket logs in again after each transition, without connection events. Use
     * {@link connectBusinessPlatform} to start from the provider's QR.
     *
     * @throws {WaCoexError} `not_business_primary` when the session is not a WhatsApp Business
     * primary (nothing is touched), `duplicate_hosted_pairing_request` when a hosted device is
     * already linked, `identity_diverged` when the prekey upload that follows the identity
     * rotation kept failing, or the typed code of the server's `pair-device` error.
     */
    async linkHostedDevice(info: ParsedCoexPairingString): Promise<LinkCompanionResult> {
        return this.runCoexOperation('link hosted device', () => this.coex.linkHosted(info), {
            needsBusiness: true
        })
    }

    /**
     * Connects the Business Platform from the provider's `HOSTED_` QR (or the challenge of the
     * typed-code flow): records the history consent when `shareHistory` is set, runs the Meta
     * pre-onboarding (best effort) and the auth challenge exchange, pairs the hosted device as
     * in {@link linkHostedDevice}, and reports the outcome. A failed flow reverts its consent.
     * The Meta calls use this session's SMB token unless `options.graph` replaces them.
     *
     * @throws {WaCoexError} `not_business_primary`, `graph_not_configured`, `missing_pairing_info`,
     * `identity_diverged` (see {@link linkHostedDevice}), or the typed code of the server's
     * `pair-device` error.
     */
    async connectBusinessPlatform(
        source: string | WaCoexAuthChallenge,
        options: WaCoexConnectOptions = {}
    ): Promise<LinkCompanionResult> {
        return this.runCoexOperation(
            'connect business platform',
            () => this.coex.connect(source, options),
            { needsBusiness: true }
        )
    }

    /**
     * Disconnects the Business Platform: rotates the Signal identity, logs out every companion
     * (the hosted device included) and flags the account `E2EE` again, then logs the socket in
     * again. A no-op when the account is not hosted.
     *
     * @throws {WaCoexError} `identity_diverged` when the prekey upload that follows the rotation
     * kept failing: the local identity is then new while the server still holds the old one, the
     * account stays flagged `HOSTED`, and calling this again uploads that identity, without
     * rotating it again. After `reconnect_failed` the client is closed: `connect()` finishes the login.
     */
    async disconnectBusinessPlatform(): Promise<void> {
        await this.runCoexOperation('disconnect business platform', () =>
            this.coex.disconnect('user_initiated')
        )
    }

    /** `true` when the account is flagged `HOSTED`, i.e. its number is linked to the Cloud API. */
    isHostedAccount(): boolean {
        return isHostedAdvAccount(this.authClient.getCurrentCredentials())
    }

    /** Returns the companions this primary has linked in the current epoch. */
    async listCompanions(): Promise<readonly CompanionRecord[]> {
        const epoch = await this.ensureEpoch()
        return epoch.companions
    }

    /**
     * Reconciles the tracked companion set against the account's live device list
     * on the server (`usync`, read past the device-list cache only when the account is hosted
     * or tracks a hosted device: a cached list may answer otherwise). Drops companions
     * the server no longer lists - one the user unlinked, or one that self-removed
     * while the primary was offline - then persists and emits `companion_host_revoked`
     * for each. Runs on connect and on `account_sync`; safe to call manually. A no-op
     * (no server query, no epoch created) when no companions are tracked. Returns the
     * removed jids.
     */
    async reconcileCompanions(): Promise<readonly string[]> {
        if (!this.isMobilePrimary()) {
            return []
        }
        if (!this.authClient.getCurrentCredentials()?.meJid) {
            return []
        }
        const epoch = await this.loadTrackedEpoch()
        if (!epoch || epoch.companions.length === 0) {
            return []
        }
        const seen = this.observeRoster(epoch)
        // Only a hosted account can have the lookup end coexistence, so only then it skips the cache.
        const fresh = this.isHostedAccount() || epoch.companions.some(isHostedCompanion)
        const serverJids = await this.queryOwnDeviceJids(fresh)
        if (!serverJids || serverJids.length === 0) {
            return []
        }
        return this.pruneCompanionsToDevices(
            seen,
            new Set(serverJids.map((jid) => parseSignalAddressFromJid(jid).device)),
            true
        )
    }

    /** What a lookup is about to be compared with: the tracked links and the hosted links so far. */
    private observeRoster(epoch: CompanionHostEpochState): RosterObservation {
        return { companions: epoch.companions, hostedLinks: this.hostedLinks }
    }

    /**
     * What a mobile primary owes a login: finishes an account transition a restart cut
     * short, then reconciles the tracked companions. The reconcile is skipped while the
     * transition is unfinished, since the identity it would act on is the one in doubt.
     */
    async handleConnectionOpen(): Promise<void> {
        if (!(await this.resumePendingTransition())) {
            return
        }
        await this.reconcileCompanions()
        await this.reconcileOrphanHostedFlag()
    }

    /**
     * Finishes the transition a restart cut short before the client reports itself open, and
     * fails the connect when it cannot: a send must not start on an identity in doubt.
     * Resolves to `null` at once for a session with nothing that could be pending.
     *
     * @throws when the recovery fails, `identity_diverged` once the upload retries are spent.
     */
    recoverBeforeOpen(): Promise<void> | null {
        const canHaveOne =
            this.isMobilePrimary() &&
            Boolean(this.authClient.getCurrentCredentials()?.meJid) &&
            (this.persistence !== undefined || this.epoch?.pendingTransition !== undefined)
        return canHaveOne ? this.recover() : null
    }

    private async recover(): Promise<void> {
        try {
            await this.coex.resumePendingTransition()
        } catch (error) {
            const normalized = toError(error)
            this.logger.warn('resuming the interrupted account transition failed', {
                message: normalized.message
            })
            this.emitEvent('companion_host_error', normalized)
            throw normalized
        }
    }

    /**
     * `true` while a transition still owes the identity its own prekey upload, which the
     * server refuses from an ordinary one: nothing else may upload prekeys meanwhile. Reads
     * the record on the first call only.
     */
    isIdentityUploadOwed(): boolean | Promise<boolean> {
        if (!this.isMobilePrimary()) {
            return false
        }
        const owed = (epoch: CompanionHostEpochState | null): boolean =>
            epoch?.pendingTransition !== undefined && !epoch.pendingTransition.phase
        if (this.epoch || !this.persistence) {
            return owed(this.epoch)
        }
        return this.loadTrackedEpoch().then(owed)
    }

    /**
     * A hosted account tracking no hosted device lost the work of its way back to `E2EE` (the
     * removal was seen, then the process stopped): a lookup past the cache that lists none
     * confirms it, and the unpairing runs.
     */
    private async reconcileOrphanHostedFlag(): Promise<void> {
        if (!this.isMobilePrimary() || !this.isHostedAccount()) {
            return
        }
        const epoch = await this.loadTrackedEpoch()
        if (!epoch || epoch.companions.some(isHostedCompanion)) {
            return
        }
        const { hostedLinks } = this.observeRoster(epoch)
        if (await this.hostedDeviceAbsentOnServer()) {
            this.unpairAfterHostedDeviceRemoval(hostedLinks)
        }
    }

    /**
     * Finishes the account transition a restart interrupted between the identity rotation
     * and the server accepting the prekey upload: uploads again with the reason and token
     * recorded before the rotation. A failure (`identity_diverged` once the retries are
     * spent) is emitted as `companion_host_error` and keeps the record for the next login.
     * Resolves `false` when the transition is still unfinished.
     */
    async resumePendingTransition(): Promise<boolean> {
        if (!this.isMobilePrimary() || !this.authClient.getCurrentCredentials()?.meJid) {
            return true
        }
        try {
            await this.recover()
            return true
        } catch {
            return false
        }
    }

    /**
     * Prunes the companions `seen` tracked before the lookup to those whose device slot is
     * still in `serverDeviceIndexes`, persisting and emitting `companion_host_revoked` for each
     * drop once the roster is saved. A link made after the observation is not covered by it,
     * so it stays. Shared by the connect-time (`usync`) and `account_sync` paths. The hosted
     * device missing from the list takes the account back to `E2EE`, so it only goes when
     * `hostedAbsenceConfirmed`, or a fresh lookup agrees it is gone with no hosted link made since.
     */
    private async pruneCompanionsToDevices(
        seen: RosterObservation,
        serverDeviceIndexes: ReadonlySet<number>,
        hostedAbsenceConfirmed: boolean
    ): Promise<readonly string[]> {
        const isGone = (companion: CompanionRecord): boolean =>
            !serverDeviceIndexes.has(parseSignalAddressFromJid(companion.deviceJid).device)
        let confirmed = hostedAbsenceConfirmed
        if (
            !confirmed &&
            seen.companions.some((companion) => isHostedCompanion(companion) && isGone(companion))
        ) {
            confirmed =
                (await this.hostedDeviceAbsentOnServer()) && this.hostedLinks === seen.hostedLinks
        }
        const covered = new Set(seen.companions.map(linkKey))
        let removedCompanions: readonly CompanionRecord[] = []
        await this.commitEpoch((current) => {
            removedCompanions = current.companions.filter(
                (companion) =>
                    covered.has(linkKey(companion)) &&
                    isGone(companion) &&
                    (confirmed || !isHostedCompanion(companion))
            )
            if (removedCompanions.length === 0) {
                return current
            }
            const gone = removedCompanions
            const hosted = gone.some(isHostedCompanion)
            this.afterEpochSaved(() => {
                this.logger.info('reconciled companions with server device list', {
                    removed: gone.length
                })
                for (const companion of gone) {
                    this.emitEvent('companion_host_revoked', { deviceJid: companion.deviceJid })
                }
                if (hosted) {
                    this.unpairAfterHostedDeviceRemoval(seen.hostedLinks)
                }
            })
            return {
                ...current,
                companions: current.companions.filter((companion) => !gone.includes(companion))
            }
        })
        return removedCompanions.map((companion) => companion.deviceJid)
    }

    /**
     * `true` when a lookup that skips the device-list cache lists the account's devices
     * without a hosted one. A failed or empty lookup proves nothing and reads `false`.
     */
    private async hostedDeviceAbsentOnServer(): Promise<boolean> {
        const serverJids = await this.queryOwnDeviceJids()
        if (!serverJids || serverJids.length === 0) {
            return false
        }
        return !serverJids.some((jid) => isHostedDeviceId(parseSignalAddressFromJid(jid).device))
    }

    /**
     * The server dropped the hosted device: takes the account back to `E2EE`. Runs
     * in the background so the device-list handler that spotted it is not held up.
     */
    private unpairAfterHostedDeviceRemoval(observedLinks: number): void {
        void this.coex.handleHostedDeviceRemovedByServer(observedLinks).catch((error) => {
            const normalized = toError(error)
            this.logger.warn('unpairing after hosted device removal failed', {
                message: normalized.message
            })
            this.emitEvent('companion_host_error', normalized)
        })
    }

    /**
     * Keeps the `coex_token` a notification carries (`devices` > `coex_token` on an
     * `account_sync`, or inside the action child of a `devices` one). It runs before the
     * reconcile that may start the unpairing, which needs the token for its upload.
     */
    private noteCoexToken(node: BinaryNode): void {
        const coexToken = parseCoexToken(node)
        if (coexToken) {
            this.coex.noteCoexToken(coexToken)
        }
    }

    /**
     * Reads a `devices` notification: keeps the `coex_token` it may carry, and
     * treats the removal of the account's own hosted device as the server ending
     * the coexistence.
     */
    private handleDevicesNotification(node: BinaryNode): void {
        this.noteCoexToken(node)
        const parsed = parseDeviceNotification(node)
        if (
            !parsed ||
            parsed.action !== DEVICE_NOTIFICATION_ACTIONS.REMOVE ||
            !parsed.devices.some((device) => isHostedDeviceId(device.deviceId))
        ) {
            return
        }
        const credentials = this.authClient.getCurrentCredentials()
        if (
            !this.isMobilePrimary() ||
            !isHostedAdvAccount(credentials) ||
            !isOwnAccountJid(parsed.fromJid, credentials?.meJid, credentials?.meLid)
        ) {
            return
        }
        this.unpairAfterHostedDeviceRemoval(this.hostedLinks)
    }

    /**
     * Reconciles from an `account_sync` notification's `<devices>` payload so a
     * companion the user just unlinked is pruned immediately. The payload may have
     * been built before a pairing that finished since, so its omission of the hosted
     * device only ends the coexistence when the hosted device itself says so
     * ({@link isOwnHostedRemovalSync}) or a fresh lookup agrees.
     */
    private async reconcileFromAccountSync(node: BinaryNode): Promise<void> {
        if (!this.isMobilePrimary()) {
            return
        }
        const devices = findNodeChild(node, WA_NODE_TAGS.DEVICES)
        if (!devices) {
            return
        }
        const epoch = await this.loadTrackedEpoch()
        if (!epoch || epoch.companions.length === 0) {
            return
        }
        const seen = this.observeRoster(epoch)
        const serverDeviceIndexes = new Set<number>([0])
        for (const child of getNodeChildren(devices)) {
            if (child.tag !== WA_NODE_TAGS.DEVICE) {
                continue
            }
            const jid = child.attrs.jid
            if (jid) {
                serverDeviceIndexes.add(parseSignalAddressFromJid(jid).device)
            }
        }
        await this.pruneCompanionsToDevices(
            seen,
            serverDeviceIndexes,
            this.isOwnHostedRemovalSync(node)
        )
    }

    /**
     * `true` for the `account_sync` the provider's removal makes the hosted device itself
     * send: it comes from the account's own hosted device and carries the `<coex_token>`
     * the return to `E2EE` needs. A sync from anyone else cannot stand for that removal.
     */
    private isOwnHostedRemovalSync(node: BinaryNode): boolean {
        const from = node.attrs.from
        if (!from || !isHostedDeviceJid(from) || parseCoexToken(node) === null) {
            return false
        }
        const credentials = this.authClient.getCurrentCredentials()
        return isOwnAccountJid(from, credentials?.meJid, credentials?.meLid)
    }

    /** The epoch in memory or on the persistence; `null` when the primary tracks none yet. */
    private async loadTrackedEpoch(): Promise<CompanionHostEpochState | null> {
        if (this.epoch || !this.persistence) {
            return this.epoch
        }
        this.epochLoad ??= this.loadPersistedEpoch(this.persistence).finally(() => {
            this.epochLoad = null
        })
        return this.epochLoad
    }

    /** Reads the saved epoch once, whoever asks first, and restores the hosted flag it implies. */
    private async loadPersistedEpoch(
        persistence: CompanionHostPersistence
    ): Promise<CompanionHostEpochState | null> {
        const loaded = await persistence.load()
        if (!loaded) {
            return this.epoch
        }
        this.epoch ??= loaded
        await this.restoreHostedAccountType(this.epoch)
        return this.epoch
    }

    /**
     * A credentials store that predates `advAccountType` drops the flag on a restart, so a
     * hosted account reads as `E2EE` again. The hosted device tracked in the companion state
     * outlives that: the account is hosted again, and the flag is written back.
     */
    private async restoreHostedAccountType(epoch: CompanionHostEpochState): Promise<void> {
        const credentials = this.authClient.getCurrentCredentials()
        if (
            !credentials ||
            credentials.advAccountType !== undefined ||
            !epoch.companions.some(isHostedCompanion)
        ) {
            return
        }
        try {
            await this.authClient.persistAdvAccountType(proto.ADVEncryptionType.HOSTED)
            this.logger.warn(
                'the credentials lost the account type; a hosted device is tracked, so it is hosted again'
            )
        } catch (error) {
            this.logger.warn('restoring the hosted account type failed', {
                message: toError(error).message
            })
        }
    }

    /**
     * Shares the primary's active app-state sync key with a linked companion via
     * an `APP_STATE_SYNC_KEY_SHARE` peer message so it can decrypt app-state.
     * Establishes the outbound Signal session on demand, so call it once the
     * companion is online (prekeys uploaded), not at link time.
     *
     * @throws when there is no primary session or no active sync key.
     */
    async shareAppStateSyncKeys(companionDeviceJid: string): Promise<void> {
        this.requirePrimaryIdentityKeyPair()
        const activeKey = await this.appStateStore.getActiveSyncKey()
        if (!activeKey) {
            throw new Error(
                'no active app-state sync key to share; the primary session is not initialized'
            )
        }
        await this.messageDispatch.sendAppStateSyncKeyShare(companionDeviceJid, [activeKey])
        this.logger.info('shared app-state sync key with companion', {
            deviceJid: companionDeviceJid
        })
    }

    /**
     * Pushes the `INITIAL_BOOTSTRAP` history sync to a linked companion as a
     * `HISTORY_SYNC_NOTIFICATION` peer message. Flips the companion's
     * `initialChatHistory` bootstrap flag; without it the companion self-removes
     * with `HistorySyncTimeout`. Requires the companion online with prekeys.
     *
     * @throws when there is no registered primary session.
     */
    async sendHistorySyncBootstrap(
        companionDeviceJid: string,
        options: { readonly phoneNumberToLidMappings?: readonly PhoneNumberToLidMapping[] } = {}
    ): Promise<void> {
        this.requirePrimaryIdentityKeyPair()
        const { message, payloadBytes } = await buildHistorySyncBootstrapMessage({
            phoneNumberToLidMappings: options.phoneNumberToLidMappings
        })
        await this.messageDispatch.publishProtocolMessageToDevice(companionDeviceJid, message)
        this.logger.info('companion-host history sync bootstrap sent', {
            deviceJid: companionDeviceJid,
            mappings: options.phoneNumberToLidMappings?.length ?? 0,
            payloadBytes
        })
    }

    /**
     * Tells a hosted companion no history will be shared (`NO_HISTORY` peer message). Sent
     * automatically at link time when no history consent is recorded.
     *
     * @throws when there is no registered primary session.
     */
    async sendNoHistorySync(hostedDeviceJid: string): Promise<void> {
        this.requirePrimaryIdentityKeyPair()
        await this.messageDispatch.publishProtocolMessageToDevice(
            hostedDeviceJid,
            buildNoHistorySyncNotification()
        )
        this.logger.info('companion-host no-history sync sent', { deviceJid: hostedDeviceJid })
    }

    /**
     * Records that the user agreed to share chat history with the coex product at `entrypoint`
     * (see `WA_COEX_ENTRYPOINTS`), effective now: the history a hosted companion later asks for
     * ends at this moment. Persisted through `companionHost.persistence`. Call it from your
     * consent screen before linking the hosted device, or pass `shareHistory` to
     * `connectBusinessPlatform`.
     */
    async grantCoexHistoryConsent(entrypoint: WaCoexEntrypoint): Promise<CoexProductState> {
        const nowMs = this.now()
        const products = await this.updateCoexProducts((current) =>
            grantCoexConsent(current, { entrypoint: assertEntrypoint(entrypoint) }, nowMs)
        )
        return this.requireCoexProduct(products, entrypoint)
    }

    /**
     * Records the consent of a connect flow and returns the undo that restores the product, for
     * a flow that fails. The undo leaves the product alone once a later decision replaced the
     * state this flow wrote.
     */
    private async recordCoexHistoryConsent(
        entrypoint: WaCoexEntrypoint,
        share: boolean
    ): Promise<() => Promise<void>> {
        assertEntrypoint(entrypoint)
        const nowMs = this.now()
        let previous: CoexProductState | null = null
        const products = await this.updateCoexProducts((current) => {
            previous = findCoexProduct(current, { entrypoint })
            return share
                ? grantCoexConsent(current, { entrypoint }, nowMs)
                : declineCoexConsent(current, { entrypoint }, nowMs)
        })
        const written = this.requireCoexProduct(products, entrypoint)
        return async () => {
            await this.updateCoexProducts((current) =>
                findCoexProduct(current, { entrypoint }) === written
                    ? restoreCoexProduct(current, { entrypoint }, previous)
                    : current
            )
        }
    }

    /**
     * Records that the user refused to share chat history with the coex product at `entrypoint`:
     * a later history request from its hosted companion is answered `DECLINED_SHARING_HISTORY`.
     */
    async declineCoexHistoryConsent(entrypoint: WaCoexEntrypoint): Promise<CoexProductState> {
        const nowMs = this.now()
        const products = await this.updateCoexProducts((current) =>
            declineCoexConsent(current, { entrypoint: assertEntrypoint(entrypoint) }, nowMs)
        )
        return this.requireCoexProduct(products, entrypoint)
    }

    /** Returns the coex products this primary tracks, each with its history consent. */
    async listCoexProducts(): Promise<readonly CoexProductState[]> {
        const epoch = await this.ensureEpoch()
        return epoch.coexProducts ?? []
    }

    private requireCoexProduct(
        products: readonly CoexProductState[],
        entrypoint: number
    ): CoexProductState {
        const product = products.find((candidate) => candidate.entrypoint === entrypoint)
        if (!product) {
            throw new Error(`coex product ${entrypoint} missing after update`)
        }
        return product
    }

    /**
     * Applies `update` to the latest coex products and persists the epoch when it returns a
     * new array; the commits run in turn, so none is lost to another. A save the persistence
     * refuses leaves a refusal in effect until it is saved, but takes a grant back: a consent
     * the caller was told failed must not authorize a history transfer.
     */
    private async updateCoexProducts(
        update: (products: readonly CoexProductState[]) => readonly CoexProductState[]
    ): Promise<readonly CoexProductState[]> {
        let previous: readonly CoexProductState[] = []
        let next: readonly CoexProductState[] = []
        try {
            await this.commitEpoch((epoch) => {
                previous = epoch.coexProducts ?? []
                next = update(previous)
                return next === previous ? epoch : { ...epoch, coexProducts: next }
            })
        } catch (error) {
            const grants = next.filter(
                (written) =>
                    written.chatHistorySharedTs > 0 &&
                    findCoexProduct(previous, written) !== written
            )
            if (grants.length > 0) {
                await this.commitEpoch((epoch) => {
                    let products = epoch.coexProducts ?? []
                    for (const written of grants) {
                        if (findCoexProduct(products, written) === written) {
                            products = restoreCoexProduct(
                                products,
                                written,
                                findCoexProduct(previous, written)
                            )
                        }
                    }
                    return { ...epoch, coexProducts: products }
                }).catch(() => undefined)
            }
            throw error
        }
        return next
    }

    /**
     * `ClientPairingProps` for the `<client-props>` pair-device element. A
     * LID-native primary declares the chat DB LID-migrated + pure-LID session so
     * the companion runs `setIsLidMigrated` at pair time and does not self-remove
     * on its LID-addressed blocklist.
     */
    private buildClientPairingProps(): ClientPairingProps {
        const meLid = this.authClient.getCurrentCredentials()?.meLid
        const lidNative = typeof meLid === 'string' && meLid.length > 0
        return {
            isChatDbLidMigrated: lidNative,
            isSyncdPureLidSession: lidNative,
            isSyncdSnapshotRecoveryEnabled: false
        }
    }

    /**
     * Seeds the primary's own `setting_pushName` into the `critical_block`
     * app-state collection, once per session. The companion's critical bootstrap
     * completes only when it finds an applied `SettingPushName` action; without
     * one it self-removes with `syncd_timeout`. Falls back to the account phone
     * number when no push name is set. Idempotent and best-effort.
     */
    private async ensureAccountPushNameAppState(): Promise<void> {
        if (this.pushNameSeeded) {
            return
        }
        const credentials = this.authClient.getCurrentCredentials()
        const meJidUser = credentials?.meJid?.split('@')[0]?.split(':')[0]
        const name = credentials?.pushName?.trim() || meJidUser
        if (!name) {
            throw new Error('cannot seed setting_pushName: primary has no pushName or meJid')
        }
        await this.chatCoordinator.set({ schema: 'SettingPushName', name })
        this.pushNameSeeded = true
        this.logger.info('seeded primary setting_pushName into critical_block app-state', {
            name
        })
    }

    private async completeLink(input: CompleteLinkInput): Promise<LinkCompanionResult> {
        const accountIdentityKeyPair = this.requirePrimaryIdentityKeyPair()
        await this.ensureEpoch()
        const accountType = resolveAdvAccountType(this.authClient.getCurrentCredentials())
        const isHostedDevice = input.hostedRefCert !== undefined
        if (isHostedDevice && accountType !== proto.ADVEncryptionType.HOSTED) {
            throw new Error('a hosted device can only be linked to a hosted account')
        }
        await this.ensureAccountPushNameAppState().catch((error) => {
            this.logger.warn('failed to seed primary setting_pushName app-state', {
                message: toError(error).message
            })
        })
        const epoch = await this.ensureEpoch()
        const keyIndex = this.nextKeyIndex(epoch)
        const validIndexes = [...this.validKeyIndexes(epoch), keyIndex].sort((a, b) => a - b)
        this.logger.info('linking companion', {
            platform: input.platform,
            keyIndex,
            hosted: isHostedDevice
        })
        let timestampSeconds = this.nowSeconds()
        let deviceJid: string
        for (let retry = 0; ; retry += 1) {
            const signed = await buildSignedCompanionIdentity({
                accountIdentityKeyPair,
                companionIdentityPublicKey: input.companionIdentityPublicKey,
                advSecretKey: input.advSecretKey,
                rawId: epoch.rawId,
                keyIndex,
                timestampSeconds,
                validIndexes,
                accountType,
                isHostedDevice
            })
            const iq = buildPairDeviceIq({
                ref: input.ref,
                companionNoisePublicKey: input.companionNoisePublicKey,
                deviceIdentityBytes: signed.deviceIdentityBytes,
                keyIndexListBytes: signed.keyIndexListBytes,
                keyIndexListTimestampSeconds: timestampSeconds,
                clientProps: this.buildClientPairingProps(),
                pem: this.includePem
                    ? {
                          aesGcmKeyBytes: derivePemKey(
                              input.advSecretKey,
                              input.companionNoisePublicKey
                          ),
                          ttlSeconds: PEM_TTL_SECONDS
                      }
                    : undefined,
                refCert: input.hostedRefCert
            })
            const result = await this.queryWithContext(
                'companion-host.pair-device',
                iq,
                PAIR_DEVICE_TIMEOUT_MS
            )
            if (result.tag === WA_NODE_TAGS.IQ && result.attrs.type === WA_IQ_TYPES.ERROR) {
                throw toPairDeviceError(result, 'companion-host.pair-device')
            }
            assertIqResult(result, 'companion-host.pair-device')
            const parsed = parsePairDeviceResult(result)
            if (parsed.deviceJid) {
                deviceJid = parsed.deviceJid
                break
            }
            if (parsed.malformedRetryTimestamp) {
                throw new Error('pair-device result has a malformed <retry-ts>')
            }
            if (parsed.retryTimestampSeconds === null) {
                throw new Error('pair-device result missing <device jid>')
            }
            timestampSeconds = this.acceptRetryTimestamp(parsed.retryTimestampSeconds, retry)
        }
        const record: CompanionRecord = {
            deviceJid: '',
            keyIndex,
            companionIdentityPublicKey: input.companionIdentityPublicKey,
            addedAtSeconds: timestampSeconds
        }
        const hosted =
            isHostedDevice || isHostedDeviceId(parseSignalAddressFromJid(deviceJid).device)
        await this.commitEpoch((current) => ({
            ...current,
            currentKeyIndex: Math.max(current.currentKeyIndex, keyIndex),
            companions: [
                ...current.companions,
                {
                    ...record,
                    deviceJid,
                    ...(hosted
                        ? { hosted: true, platformType: proto.DeviceProps.PlatformType.CLOUD_API }
                        : {})
                }
            ]
        }))
        if (hosted) {
            this.hostedLinks += 1
        }
        await this.invalidateOwnDeviceList().catch((error) => {
            this.logger.debug('own device list invalidation failed after pairing', {
                message: toError(error).message
            })
        })
        const linked: LinkCompanionResult = { deviceJid, keyIndex, ...(hosted ? { hosted } : {}) }
        this.logger.info('companion linked', { deviceJid, keyIndex, hosted })
        this.emitEvent('companion_host_linked', linked)
        this.provisionLinkedCompanion(deviceJid, hosted)
        return linked
    }

    private nowSeconds(): number {
        return Math.floor(this.now() / 1000)
    }

    /**
     * The timestamp a `pair-device` answer asks the ADV identity to be signed with, after the
     * checks that keep a bad server answer from looping the pairing: a bounded number of
     * retries and no timestamp more than a day ahead of the server clock.
     *
     * @throws {WaCoexError} `retry_timestamp` when either check fails.
     */
    private acceptRetryTimestamp(retryTimestampSeconds: number, retriesDone: number): number {
        if (retriesDone >= PAIR_DEVICE_TIMESTAMP_RETRIES) {
            throw new WaCoexError(
                'retry_timestamp',
                'pair-device kept asking for the ADV identity to be signed with a new timestamp',
                { retryTimestampSeconds }
            )
        }
        if (retryTimestampSeconds > this.nowSeconds() + PAIR_DEVICE_RETRY_MAX_SKEW_SECONDS) {
            throw new WaCoexError(
                'retry_timestamp',
                'pair-device asked for a timestamp more than a day ahead of the server clock',
                { retryTimestampSeconds }
            )
        }
        this.logger.debug('pair-device asked for a new ADV timestamp', { retryTimestampSeconds })
        return retryTimestampSeconds
    }

    /**
     * Best-effort background provisioning after a companion links, fire-and-forget
     * and retried: the companion needs a moment to upload prekeys before the
     * outbound Signal session these peer messages ride on can be established. A
     * plain companion gets the history-sync bootstrap and the app-state key share.
     * A hosted (coex) companion gets `NO_HISTORY` plus the key share when no history
     * consent is recorded, and only the key share when it is (its history waits for
     * the companion's own request).
     */
    private provisionLinkedCompanion(deviceJid: string, hosted: boolean): void {
        void this.provisionLinkedCompanionWithRetry(deviceJid, hosted).catch((error) => {
            const normalized = toError(error)
            this.logger.warn('companion provisioning failed', {
                deviceJid,
                message: normalized.message
            })
            this.emitEvent('companion_host_error', normalized)
        })
    }

    private async provisionLinkedCompanionWithRetry(
        deviceJid: string,
        hosted: boolean
    ): Promise<void> {
        let lastError: unknown
        for (let attempt = 1; attempt <= COMPANION_PROVISION_ATTEMPTS; attempt += 1) {
            if (attempt > 1) {
                await delay(COMPANION_PROVISION_RETRY_MS)
            }
            try {
                await this.provisionCompanionOnce(deviceJid, hosted)
                this.logger.info('companion provisioned', { deviceJid, attempts: attempt })
                return
            } catch (error) {
                lastError = error
                this.logger.debug('companion provisioning attempt failed', {
                    deviceJid,
                    attempt,
                    message: toError(error).message
                })
            }
        }
        throw toError(lastError)
    }

    private async provisionCompanionOnce(deviceJid: string, hosted: boolean): Promise<void> {
        if (!hosted) {
            await this.sendHistorySyncBootstrap(deviceJid)
            await this.shareAppStateSyncKeysBestEffort(deviceJid)
            return
        }
        if (await this.hostedHistoryIsDeferred()) {
            await this.shareAppStateSyncKeys(deviceJid)
            return
        }
        await this.sendNoHistorySync(deviceJid)
        await this.shareAppStateSyncKeysBestEffort(deviceJid)
    }

    private shareAppStateSyncKeysBestEffort(deviceJid: string): Promise<void> {
        return this.shareAppStateSyncKeys(deviceJid).catch((error) => {
            this.logger.debug('companion app-state key share (best-effort) failed', {
                deviceJid,
                message: toError(error).message
            })
        })
    }

    /**
     * `true` when some product holds history consent, so the hosted companion's history is
     * deferred; the key share is then the only reachability proof, hence retried.
     */
    private async hostedHistoryIsDeferred(): Promise<boolean> {
        const epoch = await this.ensureEpoch()
        return hasAnyCoexConsent(epoch.coexProducts ?? [])
    }

    private handleNotification(node: BinaryNode): Promise<boolean> {
        if (node.attrs.type === 'account_sync') {
            this.noteCoexToken(node)
            this.updateAccountKeyIndexes(node)
            void this.reconcileFromAccountSync(node).catch((error) => {
                this.logger.debug('companion reconcile on account_sync failed', {
                    message: toError(error).message
                })
            })
            return Promise.resolve(false)
        }
        if (node.attrs.type === WA_NOTIFICATION_TYPES.HOSTED) {
            return this.handleHostedNotification(node)
        }
        if (node.attrs.type === WA_NOTIFICATION_TYPES.DEVICES) {
            this.handleDevicesNotification(node)
            return Promise.resolve(false)
        }
        const linkCode = findNodeChild(node, WA_NODE_TAGS.LINK_CODE_COMPANION_REG)
        if (linkCode) {
            const stage = linkCode.attrs.stage
            if (stage === 'companion_hello') {
                this.storeCompanionHello(linkCode)
            } else if (stage === 'companion_finish') {
                this.resolveCompanionFinish(linkCode)
            }
        }
        return Promise.resolve(false)
    }

    /**
     * Emits a typed event per known child of a `<notification type="hosted">`
     * after updating the consent state it implies. Returns `false` so the generic
     * notification handler still sends the ack.
     */
    private async handleHostedNotification(node: BinaryNode): Promise<boolean> {
        const parsed = parseHostedNotificationEvents(node)
        for (const unhandled of parsed.unhandled) {
            this.emitEvent('debug_unhandled_stanza', unhandled)
        }
        for (const event of parsed.events) {
            try {
                await this.applyHostedEvent(event)
            } catch (error) {
                this.logger.warn('failed to apply hosted notification to coex state', {
                    kind: event.kind,
                    productSurface: event.productSurface,
                    message: toError(error).message
                })
            }
            this.emitEvent('hosted_notification', event)
        }
        return false
    }

    /**
     * Offboarding forgets the product's history consent. A completed onboarding
     * starts tracking the products the app tracks at that point, without consent;
     * the others only gain state once the app records a consent or refusal.
     */
    private async applyHostedEvent(event: WaHostedNotificationEvent): Promise<void> {
        if (!this.isMobilePrimary()) {
            return
        }
        if (event.kind === 'offboarding') {
            const entrypoints = OFFBOARDING_ENTRYPOINTS.get(event.productSurface)
            if (entrypoints) {
                await this.updateCoexProducts((current) =>
                    clearCoexEntrypoints(current, entrypoints)
                )
            }
            return
        }
        if (event.kind === 'onboarding_status' && event.status === 'completed') {
            const entrypoint = ONBOARDING_COMPLETE_ENTRYPOINTS.get(event.productSurface)
            if (entrypoint !== undefined) {
                const nowMs = this.now()
                await this.updateCoexProducts((current) =>
                    markCoexOnboarded(current, { entrypoint }, nowMs)
                )
            }
        }
    }

    /** Routes a hosted device's `FULL_HISTORY_SYNC_ON_DEMAND` peer data request; other protocol messages are ignored. */
    private handleProtocolMessage(event: WaIncomingProtocolMessageEvent): void {
        const protocolMessage = event.protocolMessage
        const request = protocolMessage.peerDataOperationRequestMessage
        if (
            protocolMessage.type !==
                proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_MESSAGE ||
            request?.peerDataOperationRequestType !==
                proto.Message.PeerDataOperationRequestType.FULL_HISTORY_SYNC_ON_DEMAND
        ) {
            return
        }
        void this.handleFullHistorySyncOnDemand(event, request).catch((error) => {
            const normalized = toError(error)
            this.logger.warn('full history sync on demand failed', {
                id: event.key.id,
                message: normalized.message
            })
            this.emitEvent('companion_host_error', normalized)
        })
    }

    /**
     * Answers a full-history request from the account's hosted device with a response code and,
     * on success, sends the history window to it in the background. Malformed requests and
     * requests from any other device are dropped without a reply; a request id already being
     * served is answered but not served twice.
     */
    private async handleFullHistorySyncOnDemand(
        event: WaIncomingProtocolMessageEvent,
        request: Proto.Message.IPeerDataOperationRequestMessage
    ): Promise<void> {
        if (!this.isMobilePrimary()) {
            return
        }
        const log = this.logger.child({ id: event.key.id })
        const stanzaId = event.key.id
        const body = request.fullHistorySyncOnDemandRequest
        const metadata = body?.requestMetadata
        const requestId = metadata?.requestId
        if (!stanzaId || !body || !metadata || !requestId) {
            log.warn('full history request dropped: no request metadata or request id')
            return
        }
        const requesterJid = this.resolveOwnRequesterJid(event)
        if (!requesterJid) {
            log.warn('full history request ignored: sender is not an own device')
            return
        }
        if (!isHostedDeviceId(event.key.senderDevice)) {
            log.debug('full history request ignored: sender is not the hosted device', {
                device: event.key.senderDevice
            })
            return
        }
        const epoch = await this.ensureEpoch()
        const hostedDeviceJid =
            epoch.companions.find((companion) => isHostedDeviceJid(companion.deviceJid))
                ?.deviceJid ?? requesterJid
        const businessProduct = metadata.businessProduct || undefined
        const decision = decideFullHistoryOnDemand({
            isBusinessPrimary: this.isBusinessPrimary(),
            hasHostedDevice: await this.hasHostedDevice().catch(() => false),
            businessProduct,
            products: epoch.coexProducts ?? [],
            nowMs: this.now()
        })
        const accepted = decision.code === FULL_HISTORY_RESPONSE_SUCCESS
        const duplicate = accepted && this.inflightCoexHistory.has(requestId)
        const serve = accepted && !duplicate
        if (duplicate) {
            log.debug('full history request already in flight', { requestId })
        }
        if (serve) {
            this.inflightCoexHistory.add(requestId)
        }
        try {
            await this.messageDispatch.publishProtocolMessageToDevice(
                hostedDeviceJid,
                buildFullHistorySyncOnDemandResponse({
                    stanzaId,
                    requestId,
                    responseCode: decision.code
                })
            )
        } catch (error) {
            if (serve) {
                this.inflightCoexHistory.delete(requestId)
            }
            throw error
        }
        log.info('full history request answered', {
            requestId,
            businessProduct,
            responseCode: decision.code
        })
        this.emitEvent('coex_history_requested', {
            requestId,
            businessProduct,
            requesterJid,
            responseCode: decision.code
        })
        if (serve && decision.consentTs !== undefined) {
            void this.sendCoexHistory({
                hostedDeviceJid,
                requestId,
                sessionId: stanzaId,
                consentTs: decision.consentTs,
                body
            })
        }
    }

    /** Own device (user + device id) that sent `event`, or `null` when the sender is not this account. */
    private resolveOwnRequesterJid(event: WaIncomingProtocolMessageEvent): string | null {
        if (!event.key.fromMe) {
            return null
        }
        try {
            return normalizeDeviceJid(
                applyDeviceToJid(
                    event.key.participant ?? event.key.remoteJid,
                    event.key.senderDevice
                )
            )
        } catch (error) {
            this.logger.warn('full history request has a malformed sender jid', {
                id: event.key.id,
                message: toError(error).message
            })
            return null
        }
    }

    private async sendCoexHistory(input: {
        readonly hostedDeviceJid: string
        readonly requestId: string
        readonly sessionId: string
        readonly consentTs: number
        readonly body: Proto.Message.PeerDataOperationRequestMessage.IFullHistorySyncOnDemandRequest
    }): Promise<void> {
        const { hostedDeviceJid, requestId, body } = input
        try {
            const window = computeCoexHistoryWindow(
                input.consentTs,
                body.historySyncConfig?.fullSyncDaysLimit
            )
            const conversations = await collectCoexHistory(this.coexHistorySource, window)
            const result = await sendCoexHistoryChunks(
                {
                    logger: this.logger,
                    publish: (message) =>
                        this.messageDispatch.publishProtocolMessageToDevice(
                            hostedDeviceJid,
                            message
                        ),
                    uploadBlob: this.uploadCoexHistoryBlob
                },
                {
                    conversations,
                    requestMetadata: body.requestMetadata ?? { requestId },
                    sessionId: input.sessionId
                }
            )
            this.logger.info('coex history sent', {
                deviceJid: hostedDeviceJid,
                requestId,
                chunks: result.chunks,
                messages: result.messages
            })
        } catch (error) {
            const normalized = toError(error)
            this.logger.warn('coex history send failed', {
                deviceJid: hostedDeviceJid,
                requestId,
                message: normalized.message
            })
            this.emitEvent('companion_host_error', normalized)
        } finally {
            this.inflightCoexHistory.delete(requestId)
        }
    }

    /**
     * Tracks the account's live device key-indexes from an `account_sync`
     * notification so a new companion gets a non-colliding key index and the
     * published key-index list keeps every existing device valid.
     */
    private updateAccountKeyIndexes(node: BinaryNode): void {
        const devices = findNodeChild(node, WA_NODE_TAGS.DEVICES)
        if (!devices) {
            return
        }
        const indexes = new Set<number>([0])
        for (const child of getNodeChildren(devices)) {
            if (child.tag !== WA_NODE_TAGS.DEVICE) {
                continue
            }
            const rawIndex = child.attrs['key-index']
            const parsed = rawIndex ? Number.parseInt(rawIndex, 10) : Number.NaN
            if (Number.isInteger(parsed) && parsed >= 0) {
                indexes.add(parsed)
            }
        }
        this.accountKeyIndexes = indexes
        this.logger.debug('account device key-indexes updated', { indexes: [...indexes] })
    }

    private forgetAccountKeyIndex(index: number): void {
        if (!this.accountKeyIndexes.has(index)) {
            return
        }
        const next = new Set(this.accountKeyIndexes)
        next.delete(index)
        this.accountKeyIndexes = next
    }

    /**
     * The key indexes currently valid for this account - index 0 (the primary),
     * the account's own live devices, and every tracked companion. Sorted
     * ascending. Deliberately excludes `epoch.currentKeyIndex`, which is an
     * allocation high-water mark, not proof a device still exists: after revoking
     * the last-linked companion its index must drop out of the published list.
     */
    private validKeyIndexes(epoch: CompanionHostEpochState): number[] {
        const indexes = new Set<number>([0, ...this.accountKeyIndexes])
        for (const companion of epoch.companions) {
            indexes.add(companion.keyIndex)
        }
        return [...indexes].sort((a, b) => a - b)
    }

    /**
     * Allocates the next companion key index, advancing strictly past both the
     * epoch's monotonic high-water mark and every currently-valid index so a
     * revoked index is never reused (reuse breaks previously linked devices).
     */
    private nextKeyIndex(epoch: CompanionHostEpochState): number {
        return Math.max(epoch.currentKeyIndex, ...this.validKeyIndexes(epoch)) + 1
    }

    private storeCompanionHello(linkCode: BinaryNode): void {
        const ref = getNodeTextContent(findNodeChild(linkCode, WA_NODE_TAGS.LINK_CODE_PAIRING_REF))
        const wrapped = this.nodeBytes(
            linkCode,
            WA_NODE_TAGS.LINK_CODE_PAIRING_WRAPPED_COMPANION_EPHEMERAL_PUB
        )
        const authKey = this.nodeBytes(linkCode, WA_NODE_TAGS.COMPANION_SERVER_AUTH_KEY_PUB)
        if (!ref || !wrapped || !authKey) {
            return
        }
        this.pendingCompanionHello = {
            ref,
            wrappedCompanionEphemeralPub: wrapped,
            companionServerAuthKeyPub: authKey
        }
        this.logger.debug('recorded link-code companion_hello', { ref })
    }

    private resolveCompanionFinish(linkCode: BinaryNode): void {
        const ref = getNodeTextContent(findNodeChild(linkCode, WA_NODE_TAGS.LINK_CODE_PAIRING_REF))
        const wrappedKeyBundle = this.nodeBytes(
            linkCode,
            WA_NODE_TAGS.LINK_CODE_PAIRING_WRAPPED_KEY_BUNDLE
        )
        const companionIdentityPub = this.nodeBytes(
            linkCode,
            WA_NODE_TAGS.COMPANION_IDENTITY_PUBLIC
        )
        if (ref && wrappedKeyBundle && companionIdentityPub && this.pendingFinish?.ref === ref) {
            this.pendingFinish.resolve({ companionIdentityPub, wrappedKeyBundle })
            this.pendingFinish = null
        }
    }

    private nodeBytes(parent: BinaryNode, tag: string): Uint8Array | null {
        return getNodeBytesContent(findNodeChild(parent, tag)) ?? null
    }

    private async runCoexOperation<T>(
        operation: string,
        task: () => Promise<T>,
        options: { readonly needsBusiness?: boolean } = {}
    ): Promise<T> {
        try {
            if (options.needsBusiness) {
                this.requireBusinessPrimary()
            }
            this.requirePrimaryIdentityKeyPair()
            return await task()
        } catch (error) {
            const normalized = toError(error)
            this.logger.warn('coex operation failed', { operation, message: normalized.message })
            this.emitEvent('companion_host_error', normalized)
            throw normalized
        }
    }

    private completeHostedLink(info: ParsedCoexPairingString): Promise<LinkCompanionResult> {
        return this.completeLink({
            ref: info.ref,
            companionIdentityPublicKey: toRawPubKey(info.identityPublicKey),
            companionNoisePublicKey: info.noisePublicKey,
            advSecretKey: info.advSecretKey,
            platform: info.platform,
            hostedRefCert: info.refCert
        })
    }

    /** Sends the `all="true"` removal and returns the `coex_token` of the answer, if any. */
    private async sendRemoveAllCompanions(
        reason: string,
        excludeHostedCompanion?: boolean
    ): Promise<string | null> {
        const result = await this.queryWithContext(
            'companion-host.remove-all-devices',
            buildRemoveAllCompanionDevicesIq({ reason, excludeHostedCompanion }),
            REMOVE_DEVICE_TIMEOUT_MS
        )
        assertIqResult(result, 'companion-host.remove-all-devices')
        return parseCoexToken(result)
    }

    /**
     * Logs every companion out for an account transition. Unlike
     * {@link revokeAllCompanions} it does not republish the key-index list: the
     * ADV epoch restarts under a new identity right after.
     */
    private async removeAllCompanionsForTransition(reason: string): Promise<string | null> {
        await this.ensureEpoch()
        let coexToken: string | null
        try {
            coexToken = await this.sendRemoveAllCompanions(reason)
        } catch (error) {
            throw new WaCoexError('remove_companions_failed', toError(error).message)
        }
        this.accountKeyIndexes = new Set([0])
        // The server's token is in hand: a roster that fails to save is saved by the next write.
        await this.commitEpoch((current) => {
            for (const companion of current.companions) {
                this.afterEpochSaved(() =>
                    this.emitEvent('companion_host_revoked', { deviceJid: companion.deviceJid })
                )
            }
            return { ...current, companions: [] }
        }).catch((error) => {
            this.logger.warn('saving the roster after the removal failed', {
                message: toError(error).message
            })
        })
        return coexToken
    }

    /**
     * Starts a fresh ADV epoch for the transition on record: new raw id, no companions, the
     * record moved to its login phase in the same write. The record's `keepCoexProducts` keeps
     * the consent across a transition into coex; leaving coex forgets it.
     */
    private async resetAdvEpoch(): Promise<void> {
        const rawId = await this.generateRawId()
        await this.commitEpoch((current) => {
            const pending = current.pendingTransition
            return {
                rawId,
                currentKeyIndex: ADV_EPOCH_RESET_KEY_INDEX,
                companions: [],
                ...(pending?.keepCoexProducts && current.coexProducts
                    ? { coexProducts: current.coexProducts }
                    : {}),
                ...(pending
                    ? {
                          pendingTransition: {
                              reason: pending.reason,
                              keepCoexProducts: pending.keepCoexProducts,
                              phase: 'login' as const
                          }
                      }
                    : {})
            }
        })
        this.accountKeyIndexes = new Set([0])
    }

    private async readTransition(): Promise<CoexPendingTransition | null> {
        await this.epochCommits
        return (await this.loadTrackedEpoch())?.pendingTransition ?? null
    }

    private async updateTransition(
        update: (current: CoexPendingTransition | null) => CoexPendingTransition | null
    ): Promise<CoexPendingTransition | null> {
        let written: CoexPendingTransition | null = null
        await this.commitEpoch((epoch) => {
            const current = epoch.pendingTransition ?? null
            const next = update(current)
            written = next && current && phaseRank(next) < phaseRank(current) ? current : next
            if (written === current) {
                return epoch
            }
            const updated = { ...epoch }
            if (written) {
                updated.pendingTransition = written
            } else {
                delete updated.pendingTransition
            }
            return updated
        })
        return written
    }

    /** Device jids of this account as the server lists them now, past the cache. */
    private async listServerDeviceJids(): Promise<readonly string[]> {
        const jids = await this.queryOwnDeviceJids()
        if (!jids) {
            throw new Error('the own device list could not be read')
        }
        return jids
    }

    /**
     * Like {@link listServerDeviceJids}, but a failed lookup is `null`, not an error. It skips
     * the device-list cache unless `fresh` is `false`.
     */
    private async queryOwnDeviceJids(fresh = true): Promise<readonly string[] | null> {
        const meJid = this.authClient.getCurrentCredentials()?.meJid
        if (!meJid) {
            return null
        }
        try {
            const [synced] = fresh
                ? await this.deviceSync.syncDeviceList([meJid], undefined, { fresh: true })
                : await this.deviceSync.syncDeviceList([meJid])
            return synced?.deviceJids ?? []
        } catch (error) {
            this.logger.debug('own device list lookup failed', { message: toError(error).message })
            return null
        }
    }

    /** Drops the cached device list of the account's own users, so the next read asks the server. */
    private async invalidateOwnDeviceList(): Promise<void> {
        const credentials = this.authClient.getCurrentCredentials()
        for (const jid of [credentials?.meJid, credentials?.meLid]) {
            if (jid) {
                await this.stores.deviceList.deleteUserDevices(toUserJid(jid))
            }
        }
    }

    private async hasCompanionDevices(): Promise<boolean> {
        const epoch = await this.ensureEpoch()
        if (epoch.companions.length > 0 || this.accountKeyIndexes.size > 1) {
            return true
        }
        const serverJids = await this.listServerDeviceJids()
        return serverJids.some((jid) => parseSignalAddressFromJid(jid).device !== 0)
    }

    private async hasHostedDevice(): Promise<boolean> {
        const epoch = await this.ensureEpoch()
        if (epoch.companions.some(isHostedCompanion)) {
            return true
        }
        const serverJids = await this.listServerDeviceJids()
        return serverJids.some((jid) => isHostedDeviceId(parseSignalAddressFromJid(jid).device))
    }

    /** Only a WhatsApp Business app hosts a Cloud API device. */
    private requireBusinessPrimary(): void {
        if (!this.isBusinessPrimary()) {
            throw new WaCoexError(
                'not_business_primary',
                'linking the Business Platform needs a WhatsApp Business primary session'
            )
        }
    }

    private requirePrimaryIdentityKeyPair() {
        if (!this.isMobilePrimary()) {
            throw new Error(
                'client.mobile requires a mobile-primary session (connect via mobileTransport / a registered phone identity)'
            )
        }
        const credentials = this.authClient.getCurrentCredentials()
        if (!credentials?.meJid) {
            throw new Error('companion-host requires a registered primary session (no meJid)')
        }
        return credentials.registrationInfo.identityKeyPair
    }

    private async ensureEpoch(): Promise<CompanionHostEpochState> {
        if (this.epochCreation) {
            // The first save is still going: a write started now could be overwritten by it.
            await this.epochCreation
        }
        const tracked = await this.loadTrackedEpoch()
        if (tracked) {
            return tracked
        }
        this.epochCreation ??= this.createEpoch().finally(() => {
            this.epochCreation = null
        })
        return this.epochCreation
    }

    private async createEpoch(): Promise<CompanionHostEpochState> {
        const created = { rawId: await this.generateRawId(), currentKeyIndex: 0, companions: [] }
        if (this.epoch) {
            return this.epoch
        }
        this.epoch = created
        this.epochUnsaved = true
        await this.persist(created)
        this.epochUnsaved = false
        return created
    }

    /**
     * Applies `update` to the epoch as it stands once every earlier commit is persisted, then
     * persists the result. A snapshot read before an await would overwrite what another change
     * wrote meanwhile, so every epoch write goes through here. A write the persistence refused
     * is saved again by the next commit, even one that changes nothing.
     */
    private commitEpoch(
        update: (epoch: CompanionHostEpochState) => CompanionHostEpochState
    ): Promise<CompanionHostEpochState> {
        const commit = this.epochCommits.then(async () => {
            const current = await this.ensureEpoch()
            const next = update(current)
            this.epoch = next
            if (next !== current || this.epochUnsaved) {
                this.epochUnsaved = true
                await this.persist(next)
                this.epochUnsaved = false
            }
            this.runEpochEffects()
            return next
        })
        this.epochCommits = commit.then(
            () => undefined,
            () => undefined
        )
        return commit
    }

    /** Queues what reports an epoch change (an event, an unpairing) until that change is saved. */
    private afterEpochSaved(effect: () => void): void {
        this.epochEffects.push(effect)
    }

    private runEpochEffects(): void {
        const effects = this.epochEffects
        this.epochEffects = []
        for (const effect of effects) {
            try {
                effect()
            } catch (error) {
                this.logger.warn('an effect of an epoch change failed', {
                    message: toError(error).message
                })
            }
        }
    }

    private async generateRawId(): Promise<number> {
        return randomIntAsync(1, 0x7fff_ffff)
    }

    private async persist(state: CompanionHostEpochState): Promise<void> {
        if (this.persistence) {
            await this.persistence.save(state)
        }
    }
}

function assertEntrypoint(entrypoint: number): number {
    if (!Number.isInteger(entrypoint) || entrypoint <= 0) {
        throw new Error(`invalid coex entrypoint: ${entrypoint}`)
    }
    return entrypoint
}
