import { randomUUID } from 'node:crypto'

import { isHostedAdvAccount } from '@auth/account-type'
import {
    parseCoexPairingString,
    parseCoexProviderQr,
    type ParsedCoexPairingString
} from '@auth/pairing/coex-qr'
import { decideHostedPairing, WaCoexError } from '@auth/pairing/hosted-pairing'
import type { WaAuthClient } from '@auth/WaAuthClient'
import type {
    WaCoexGraphData,
    WaCoexPairingStatusCallbackInput,
    WaCoexProcessAuthChallengeInput,
    WaCoexProcessAuthChallengeResult
} from '@client/coex/graph-operations'
import type { LinkCompanionResult } from '@client/coordinators/WaMobileCoordinator'
import type { CoexPendingTransition } from '@client/persistence/companion-host'
import type { WaClientPluginContext } from '@client/plugins/types'
import type { Logger } from '@infra/log/types'
import { StoreLock } from '@infra/perf/StoreLock'
import { proto } from '@proto'
import { WA_COEX_PAIRING_STATUS } from '@protocol/coex-graph'
import {
    WA_COEX_ONBOARDING_SURFACE_ENTRYPOINT,
    WA_COEX_ONBOARDING_SURFACES,
    type WaCoexEntrypoint
} from '@protocol/constants'
import { getLoginIdentity } from '@protocol/jid'
import { SIGNAL_UPLOAD_PREKEYS_COUNT } from '@signal/api/constants'
import { buildPreKeyUploadIq, parsePreKeyUploadFailure } from '@signal/api/prekeys'
import {
    generatePreKeyPair,
    generateRegistrationInfo,
    generateSignedPreKey
} from '@signal/registration/keygen'
import type { WaStoreSession } from '@store/types'
import type { BinaryNode } from '@transport/types'
import { delay } from '@util/async'
import { bytesToBase64, uint8Equal } from '@util/bytes'
import { toError } from '@util/primitives'

const COEX_IQ_TIMEOUT_MS = 32_000
const ENROLLMENT_LOCK_KEY = 'coex-enrollment'
const DEFAULT_PREKEY_UPLOAD_RETRY: WaCoexPrekeyUploadRetry = { attempts: 5, delayMs: 1_000 }

/** Why a hosted account goes back to `E2EE`. */
export type WaCoexUnpairReason = 'user_initiated' | 'server_initiated' | 'pair_request_failure'

/**
 * Onboarding identity when it does not come as the `HOSTED_` QR: the typed-code flow
 * takes `serverSignedData` and `sessionId` from the `hosted` notification.
 *
 * @sensitive `nonce` and `serverSignedData` authorize the onboarding: never log or persist them.
 */
export interface WaCoexAuthChallenge {
    /** The QR nonce, or the 8-character code the user typed. */
    readonly nonce: string
    readonly serverSignedData: string
    /** `loggingContext.sessionId` of the QR, echoed to Meta. */
    readonly sessionId: string
    /** Account number as digits only; defaults to the number of this session. */
    readonly phoneNumber?: string
    /**
     * `supportedOnboardingSurface` of the QR (`WA_COEX_ONBOARDING_SURFACES`); picks
     * the history consent entrypoint. Defaults to `AI_FROM_META`, the QR's own default.
     */
    readonly supportedOnboardingSurface?: number
}

/**
 * The Meta Graph side of the enrollment. The client wires the SMB-token coordinator in
 * by default; a host can inject its own, e.g. in tests.
 */
export interface WaCoexGraphClient {
    /** Pre-onboarding setup mutation of the consent step. */
    setupPreOnboarding(input: { readonly phoneNumber: string }): Promise<boolean>
    /** Exchanges the provider's auth challenge for the hosted device's pairing strings. */
    processAuthChallenge(
        input: WaCoexProcessAuthChallengeInput
    ): Promise<WaCoexProcessAuthChallengeResult>
    /** Tells the provider whether the hosted device ended up paired. */
    reportPairingStatus(input: WaCoexPairingStatusCallbackInput): Promise<WaCoexGraphData>
}

/** How often the prekey upload that follows an identity rotation is tried, and the wait between tries. */
export interface WaCoexPrekeyUploadRetry {
    readonly attempts: number
    readonly delayMs: number
}

/** Graph client, the decoder of the pairing string it returns, and the upload retry policy. */
export interface WaCoexPlatformOptions {
    /** Defaults to the client's SMB-token Graph coordinator. */
    readonly graph?: WaCoexGraphClient
    /** Defaults to {@link parseCoexPairingString}. */
    readonly parsePairingInfo?: (pairingInfo: string) => ParsedCoexPairingString
    /** Defaults to 5 attempts, 1 s apart, the app's own policy. */
    readonly prekeyUploadRetry?: WaCoexPrekeyUploadRetry
}

/** Options of `connectBusinessPlatform`. */
export interface WaCoexConnectOptions extends WaCoexPlatformOptions {
    /**
     * Whether the user agrees to share chat history with the hosted device. Records the
     * consent (or refusal) for the entrypoint of the QR's surface before pairing; left
     * unset, the consent already on record stands.
     */
    readonly shareHistory?: boolean
}

/** What the enrollment needs from the companion host that owns the ADV epoch. */
export interface WaCoexHost {
    hasCompanionDevices(): Promise<boolean>
    hasHostedDevice(): Promise<boolean>
    /** Unlinks every companion; resolves with the `coex_token` of the answer, if any. */
    removeAllCompanions(reason: string): Promise<string | null>
    /**
     * Starts a fresh ADV epoch under the current identity and moves the transition on record to
     * its login phase in the same write; coex products go unless the record keeps them.
     */
    resetAdvEpoch(): Promise<void>
    /** The transition on record as it stands, a restart's included; `null` when there is none. */
    readTransition(): Promise<CoexPendingTransition | null>
    /**
     * The one write of the transition record: applies `update` to the record as it stands once
     * earlier writes are persisted, so a stale copy never replaces a newer one. A phase never
     * goes back, and `null` drops the record. Resolves with the record after the write.
     */
    updateTransition(
        update: (current: CoexPendingTransition | null) => CoexPendingTransition | null
    ): Promise<CoexPendingTransition | null>
    /** `false` when nothing outside the process keeps what `writePendingTransition` records. */
    isTransitionRecordDurable(): boolean
    /** Loads the tracked state, restoring the hosted flag a credentials store lost. */
    prepare(): Promise<void>
    /** Counts the hosted devices linked so far, to tell whether one was linked since a moment. */
    hostedLinkGeneration(): number
    linkHostedDevice(info: ParsedCoexPairingString): Promise<LinkCompanionResult>
    /** Records the history consent of a connect flow; resolves with the undo for a failed flow. */
    recordHistoryConsent(entrypoint: WaCoexEntrypoint, share: boolean): Promise<() => Promise<void>>
}

export interface WaCoexEnrollmentDeps {
    readonly logger: Logger
    readonly authClient: Pick<
        WaAuthClient,
        | 'getCurrentCredentials'
        | 'persistAdvAccountType'
        | 'persistSignalIdentity'
        | 'persistServerHasPreKeys'
        | 'mirrorSignalIdentity'
    >
    readonly stores: Pick<
        WaStoreSession,
        'signal' | 'preKey' | 'session' | 'identity' | 'senderKey' | 'deviceList'
    >
    readonly queryWithContext: WaClientPluginContext['queryWithContext']
    readonly host: WaCoexHost
    readonly platform?: WaCoexPlatformOptions
    /** Resolves once the post-connect tasks, which hold a prefetched key bundle, are done. */
    readonly waitForPassiveTasks?: () => Promise<void>
    /**
     * Keeps background prekey work off the identity while it is replaced; resolves with the
     * release, once the work running is done.
     */
    readonly holdPrekeyWork?: () => Promise<() => void>
    /** Restarts the socket with a fresh login, resolving once the server's `success` is in. */
    readonly reconnect?: () => Promise<void>
}

/**
 * Moves a mobile-primary account between `E2EE` and `HOSTED` (coexistence with the Cloud
 * API): rotates the Signal identity, uploads prekeys under the transition reason and
 * rolls back when the hosted pairing fails. Transitions run one at a time.
 */
export class WaCoexEnrollment {
    private readonly logger: Logger
    private readonly authClient: WaCoexEnrollmentDeps['authClient']
    private readonly stores: WaCoexEnrollmentDeps['stores']
    private readonly queryWithContext: WaCoexEnrollmentDeps['queryWithContext']
    private readonly host: WaCoexHost
    private readonly platform: WaCoexPlatformOptions
    private readonly waitForPassiveTasks: () => Promise<void>
    private readonly holdPrekeyWork: () => Promise<() => void>
    private readonly reconnect: () => Promise<void>
    private readonly uploadRetry: WaCoexPrekeyUploadRetry
    private readonly lock = new StoreLock()
    private running = 0
    /** The `coex_token` the server handed out for the next return to `E2EE`: it sends it once. */
    private coexToken: string | null = null

    public constructor(deps: WaCoexEnrollmentDeps) {
        this.logger = deps.logger.child({ scope: 'coex' })
        this.authClient = deps.authClient
        this.stores = deps.stores
        this.queryWithContext = deps.queryWithContext
        this.host = deps.host
        this.platform = deps.platform ?? {}
        this.waitForPassiveTasks = deps.waitForPassiveTasks ?? (() => Promise.resolve())
        this.holdPrekeyWork = deps.holdPrekeyWork ?? (() => Promise.resolve(() => undefined))
        this.reconnect = deps.reconnect ?? (() => Promise.resolve())
        this.uploadRetry = this.platform.prekeyUploadRetry ?? DEFAULT_PREKEY_UPLOAD_RETRY
    }

    /** `true` while a transition or hosted pairing is in flight. */
    public isBusy(): boolean {
        return this.running > 0
    }

    /**
     * Keeps the `coex_token` a `devices` or `account_sync` notification carried for the next
     * upload; one that arrives mid-transition goes into its record, since the server sends it once.
     */
    public noteCoexToken(token: string): void {
        this.coexToken = token
        void this.host
            .readTransition()
            .then((record) =>
                record
                    ? this.host.updateTransition((current) =>
                          current?.reason === 'e2ee_transition' && !current.phase
                              ? { ...current, coexToken: token }
                              : current
                      )
                    : undefined
            )
            .catch((error) => {
                this.logger.warn('recording the coex token failed', {
                    message: toError(error).message
                })
            })
    }

    /**
     * Runs `link` after the hosted pairing decision for a QR of the given kind; a hosted QR
     * that fails to pair rolls the account back to `E2EE`. Every link takes the transition
     * lock, so none signs a device with an identity a transition is swapping.
     *
     * @throws {WaCoexError} `duplicate_hosted_pairing_request` when a hosted device is already linked.
     */
    public async runLink<T>(
        input: { readonly hostedQr: boolean; readonly ref: string },
        link: () => Promise<T>
    ): Promise<T> {
        return this.exclusive(async () => {
            await this.host.prepare()
            const accountHosted = isHostedAdvAccount(this.authClient.getCurrentCredentials())
            const decision = decideHostedPairing({
                accountHosted,
                hostedDeviceExists: accountHosted ? await this.host.hasHostedDevice() : false,
                hostedQr: input.hostedQr
            })
            this.logger.debug('hosted pairing decision', { decision, hostedQr: input.hostedQr })
            if (decision === 'reject_duplicate') {
                throw new WaCoexError(
                    'duplicate_hosted_pairing_request',
                    'a hosted device is already linked to this account'
                )
            }
            if (decision === 'transition') {
                await this.transitionToHosted(input.ref)
            }
            try {
                return await link()
            } catch (error) {
                if (input.hostedQr) {
                    await this.unpair('pair_request_failure').catch((rollbackError) => {
                        this.logger.warn('rollback after hosted pairing failure failed', {
                            message: toError(rollbackError).message
                        })
                    })
                }
                throw error
            }
        })
    }

    /** Pairs the hosted device described by `info`, transitioning the account first when needed. */
    public linkHosted(info: ParsedCoexPairingString): Promise<LinkCompanionResult> {
        return this.runLink({ hostedQr: true, ref: info.ref }, () =>
            this.host.linkHostedDevice(info)
        )
    }

    /**
     * Runs the Business Platform onboarding: consent, pre-onboarding, auth challenge exchange,
     * hosted pairing, outcome report. A failed exchange or pairing reports `ERROR`, and any
     * failure reverts the consent.
     *
     * @throws {WaCoexError} `graph_not_configured`, `unknown_onboarding_surface`, `missing_pairing_info`.
     * @throws when the string is not a valid provider QR.
     */
    public async connect(
        source: string | WaCoexAuthChallenge,
        options: WaCoexConnectOptions = {}
    ): Promise<LinkCompanionResult> {
        const graph = options.graph ?? this.platform.graph
        if (!graph) {
            throw new WaCoexError(
                'graph_not_configured',
                'connecting the business platform needs a graph client'
            )
        }
        const parsePairingInfo =
            options.parsePairingInfo ?? this.platform.parsePairingInfo ?? parseCoexPairingString
        const { challenge, surface } = this.resolveChallenge(source)
        const undoConsent =
            options.shareHistory === undefined
                ? null
                : await this.host.recordHistoryConsent(
                      this.consentEntrypoint(surface),
                      options.shareHistory
                  )
        try {
            return await this.exchangeAndLink(graph, parsePairingInfo, challenge)
        } catch (error) {
            await undoConsent?.().catch((undoError) => {
                this.logger.warn('reverting the history consent failed', {
                    message: toError(undoError).message
                })
            })
            throw error
        }
    }

    private async exchangeAndLink(
        graph: WaCoexGraphClient,
        parsePairingInfo: NonNullable<WaCoexPlatformOptions['parsePairingInfo']>,
        challenge: WaCoexProcessAuthChallengeInput
    ): Promise<LinkCompanionResult> {
        await graph.setupPreOnboarding({ phoneNumber: challenge.phoneNumber }).catch((error) => {
            this.logger.warn('pre-onboarding setup failed, continuing', {
                message: toError(error).message
            })
        })
        let linked: LinkCompanionResult
        try {
            const exchanged = await graph.processAuthChallenge(challenge)
            const pairingInfo = exchanged.companionPairingInfo[0]
            if (!pairingInfo) {
                throw new WaCoexError(
                    'missing_pairing_info',
                    'the auth challenge returned no pairing'
                )
            }
            linked = await this.linkHosted(parsePairingInfo(pairingInfo))
        } catch (error) {
            await this.reportPairingStatus(graph, {
                processAuthRequest: challenge,
                pairingStatus: WA_COEX_PAIRING_STATUS.ERROR,
                errorMessage: toError(error).message
            })
            throw error
        }
        await this.reportPairingStatus(graph, {
            processAuthRequest: challenge,
            pairingStatus: WA_COEX_PAIRING_STATUS.PAIRED
        })
        return linked
    }

    private async reportPairingStatus(
        graph: WaCoexGraphClient,
        input: WaCoexPairingStatusCallbackInput
    ): Promise<void> {
        await graph.reportPairingStatus(input).catch((error) => {
            this.logger.warn('reporting the pairing status failed', {
                pairingStatus: input.pairingStatus,
                message: toError(error).message
            })
        })
    }

    /**
     * Builds the Graph request input from a provider QR or a structured challenge.
     * `smbClientSessionId` only labels the flow in Meta's logs, so each flow gets its own.
     */
    private resolveChallenge(source: string | WaCoexAuthChallenge): {
        readonly challenge: WaCoexProcessAuthChallengeInput
        readonly surface: number
    } {
        let fields: WaCoexAuthChallenge
        if (typeof source === 'string') {
            const qr = parseCoexProviderQr(source)
            fields = {
                nonce: qr.nonce,
                serverSignedData: qr.serverSignedData,
                sessionId: qr.loggingContext?.sessionId ?? '',
                supportedOnboardingSurface: qr.supportedOnboardingSurface
            }
        } else {
            fields = source
        }
        return {
            surface: fields.supportedOnboardingSurface ?? WA_COEX_ONBOARDING_SURFACES.AI_FROM_META,
            challenge: {
                nonce: fields.nonce,
                serverSignedData: fields.serverSignedData,
                phoneNumber: fields.phoneNumber ?? this.ownPhoneNumber(),
                loggingContext: { sessionId: fields.sessionId, smbClientSessionId: randomUUID() }
            }
        }
    }

    private consentEntrypoint(surface: number): WaCoexEntrypoint {
        const entrypoint = WA_COEX_ONBOARDING_SURFACE_ENTRYPOINT[surface]
        if (entrypoint === undefined) {
            throw new WaCoexError(
                'unknown_onboarding_surface',
                `no history consent entrypoint for onboarding surface ${surface}`
            )
        }
        return entrypoint
    }

    private ownPhoneNumber(): string {
        const meJid = this.authClient.getCurrentCredentials()?.meJid
        if (!meJid) {
            throw new Error(
                'connecting the business platform needs a registered session (no meJid)'
            )
        }
        return String(getLoginIdentity(meJid).username)
    }

    /**
     * Takes a hosted account back to `E2EE`, finishing first a transition a failure left on
     * record. A no-op for an account that is not hosted and has none, so it can never rotate
     * the identity of a plain one. A failed unpairing keeps the `coex_token`: the server sends
     * it once, and the next attempt needs it.
     *
     * @throws {WaCoexError} `identity_diverged` when the prekey upload failed after the rotation.
     */
    public disconnect(reason: WaCoexUnpairReason = 'user_initiated'): Promise<void> {
        return this.exclusive(async () => {
            await this.host.prepare()
            if (await this.host.readTransition()) {
                await this.continueTransition()
            }
            if (!isHostedAdvAccount(this.authClient.getCurrentCredentials())) {
                this.logger.debug('disconnect skipped: account is not hosted', { reason })
                return
            }
            await this.unpair(reason)
        })
    }

    /**
     * Finishes a transition a restart cut short, from the step it was cut at. Resolves `false`
     * when there was none.
     *
     * @throws {WaCoexError} `identity_diverged` when the upload kept failing; the record stays
     * for the next login.
     */
    public resumePendingTransition(): Promise<boolean> {
        return this.exclusive(async () => {
            const pending = await this.host.readTransition()
            if (!pending) {
                return false
            }
            this.logger.info('resuming an interrupted account transition', {
                reason: pending.reason,
                phase: pending.phase ?? 'start',
                withToken: pending.coexToken !== undefined
            })
            await this.continueTransition()
            return true
        })
    }

    /**
     * The server dropped the hosted device: unpairs once the transition in flight is over,
     * unless the account is no longer hosted or a hosted device was linked after
     * `observedLinks`, the count of hosted links when the removal was seen.
     */
    public async handleHostedDeviceRemovedByServer(observedLinks: number): Promise<void> {
        await this.exclusive(async () => {
            await this.host.prepare()
            if (!isHostedAdvAccount(this.authClient.getCurrentCredentials())) {
                this.logger.debug('hosted device removal skipped: account is not hosted')
                return
            }
            if (this.host.hostedLinkGeneration() !== observedLinks) {
                this.logger.debug('hosted device removal skipped: a hosted device was linked since')
                return
            }
            await this.unpair('server_initiated')
        })
    }

    /**
     * The QR `ref` stands in as the `coex_token` of the transition into coex, until the
     * removal of the companions hands out one. It is no token for the way back.
     */
    private async transitionToHosted(ref: string): Promise<void> {
        this.logger.info('transitioning account to hosted')
        let coexToken = ref
        if (await this.host.hasCompanionDevices()) {
            coexToken = (await this.host.removeAllCompanions('user_initiated_pairing')) ?? coexToken
        }
        await this.rotateRecording({
            reason: 'hosted_transition',
            coexToken,
            keepCoexProducts: true
        })
        await this.continueTransition()
    }

    /**
     * Rolling back a failed pairing keeps the coex products; really leaving coex forgets them.
     * The way back starts without a token, as the app does: only the answer of its own
     * removal, or one the server notified, fills it in. A transition already on record is
     * finished instead of started over.
     */
    private async unpair(reason: WaCoexUnpairReason): Promise<void> {
        if (!(await this.host.readTransition())) {
            this.logger.info('transitioning account back to e2ee', { reason })
            if (reason === 'pair_request_failure') {
                this.coexToken = null
            }
            const removalPending = await this.host.hasCompanionDevices()
            await this.rotateRecording({
                reason: 'e2ee_transition',
                ...(this.coexToken ? { coexToken: this.coexToken } : {}),
                keepCoexProducts: reason === 'pair_request_failure',
                unpairReason: reason,
                ...(removalPending ? { removalPending } : {})
            })
        }
        await this.continueTransition()
    }

    /**
     * Takes the transition on record from the step it stands at to its end: rotation, removal of
     * the companions, upload, account type and epoch, fresh login. Every path (a new transition,
     * a restart, a retry) goes through here, and each step reads the record as it stands and
     * moves its phase forward, so a retry never repeats a step that is done.
     */
    private async continueTransition(): Promise<void> {
        const start = await this.host.readTransition()
        if (!start) {
            return
        }
        if (!start.phase) {
            if (!(await this.settleRotation())) {
                return
            }
            await this.removeOwedCompanions()
            await this.uploadPreKeys()
        }
        if (start.phase !== 'login') {
            await this.commitUploaded()
        }
        await this.loginAgain()
        await this.host.updateTransition(() => null)
        if (start.reason === 'e2ee_transition') {
            this.coexToken = null
        }
    }

    /** The server stops acking messages on the socket whose identity was rotated. */
    private async loginAgain(): Promise<void> {
        try {
            await this.reconnect()
        } catch (error) {
            throw new WaCoexError(
                'reconnect_failed',
                `reconnecting after the identity rotation failed: ${toError(error).message}`
            )
        }
        await this.waitForPassiveTasks()
    }

    private currentIdentity(): Uint8Array | undefined {
        return this.authClient.getCurrentCredentials()?.registrationInfo.identityKeyPair.pubKey
    }

    /**
     * Records the transition with the identity it replaces, then rotates that identity, both
     * under the prekey hold. A rotation that fails before the new identity is saved changes
     * nothing, so the record goes too: left behind, a later login would find a rotation to complete.
     */
    private async rotateRecording(record: CoexPendingTransition): Promise<void> {
        if (!this.host.isTransitionRecordDurable()) {
            this.logger.warn(
                'no companionHost.persistence: a restart during this transition cannot be resumed'
            )
        }
        await this.rotateHeld(record)
    }

    /** Rotates once the post-connect run, which works from the old identity, is done. */
    private async rotateHeld(record?: CoexPendingTransition): Promise<void> {
        await this.waitForPassiveTasks()
        const before = this.currentIdentity()
        const release = await this.holdPrekeyWork()
        try {
            if (record) {
                await this.host.updateTransition(() =>
                    before ? { ...record, replacesIdentity: bytesToBase64(before) } : record
                )
            }
            await this.rotateSignalIdentity()
        } catch (error) {
            const after = this.currentIdentity()
            if (record && before && after && uint8Equal(before, after)) {
                await this.host.updateTransition(() => null).catch((dropError) => {
                    this.logger.warn('dropping the transition record failed', {
                        message: toError(dropError).message
                    })
                })
            }
            throw error
        } finally {
            release()
        }
    }

    /**
     * With the identity the record replaces still in place the rotation never happened: the way
     * into coex is dropped (its pairing is gone) and the way back is rotated now. Resolves
     * `false` when the transition ended here.
     */
    private async settleRotation(): Promise<boolean> {
        const pending = await this.host.readTransition()
        if (!pending) {
            return false
        }
        const current = this.currentIdentity()
        if (
            !pending.replacesIdentity ||
            !current ||
            bytesToBase64(current) !== pending.replacesIdentity
        ) {
            return true
        }
        if (pending.reason === 'hosted_transition') {
            this.logger.warn('dropping a hosted transition cut before its identity rotated')
            await this.host.updateTransition(() => null)
            return false
        }
        this.logger.info('completing the identity rotation an interruption cut short')
        await this.rotateHeld()
        return true
    }

    /**
     * Unlinks every companion when the record says it is still owed, and keeps the token the
     * answer carries in the record, since the server sends it once.
     */
    private async removeOwedCompanions(): Promise<void> {
        const pending = await this.host.readTransition()
        if (!pending?.removalPending) {
            return
        }
        const token = await this.host.removeAllCompanions(
            pending.unpairReason ?? 'server_initiated'
        )
        if (token) {
            this.coexToken = token
        }
        await this.host.updateTransition((current) => {
            if (!current) {
                return current
            }
            const coexToken = token ?? current.coexToken ?? this.coexToken
            const next = { ...current, ...(coexToken ? { coexToken } : {}) }
            delete next.removalPending
            return next
        })
    }

    /** Flips the account type, then starts the new epoch and records that only the login is left. */
    private async commitUploaded(): Promise<void> {
        const pending = await this.host.readTransition()
        if (!pending) {
            return
        }
        await this.authClient.persistAdvAccountType(
            pending.reason === 'hosted_transition'
                ? proto.ADVEncryptionType.HOSTED
                : proto.ADVEncryptionType.E2EE
        )
        await this.host.resetAdvEpoch()
    }

    /**
     * Replaces the primary's Signal identity. Stale sessions, prekeys, sender keys and device
     * lists go first (a new identity beside old sessions would not recover); the credentials
     * are saved before the signal store mirrors them, so a crash in between is repaired on
     * the next load.
     */
    private async rotateSignalIdentity(): Promise<void> {
        const registrationInfo = await generateRegistrationInfo()
        const signedPreKey = await generateSignedPreKey(1, registrationInfo.identityKeyPair.privKey)
        const { session, senderKey, identity, preKey, deviceList, signal } = this.stores
        await Promise.all([
            session.clear(),
            senderKey.clear(),
            identity.clear(),
            preKey.clear(),
            deviceList.clear()
        ])
        await this.authClient.persistSignalIdentity(registrationInfo, signedPreKey)
        await signal.setSignedPreKeyRotationTs(Date.now())
        this.logger.info('signal identity rotated', {
            registrationId: registrationInfo.registrationId
        })
    }

    /**
     * Uploads the rotated identity with fresh prekeys under the reason and token on record,
     * retrying a transient failure, and records that the server took it. When the upload still
     * fails the server keeps the previous identity while the local one is already new, which
     * surfaces as `identity_diverged`.
     */
    private async uploadPreKeys(): Promise<void> {
        const pending = await this.host.readTransition()
        if (!pending) {
            return
        }
        const { reason } = pending
        const coexToken = pending.coexToken ?? null
        await this.authClient.mirrorSignalIdentity()
        const { signal, preKey } = this.stores
        const [registrationInfo, signedPreKey] = await Promise.all([
            signal.getRegistrationInfo(),
            signal.getSignedPreKey()
        ])
        if (!registrationInfo || !signedPreKey) {
            throw new Error('prekey upload needs the rotated signal identity')
        }
        const preKeys = await preKey.getOrGenPreKeys(
            SIGNAL_UPLOAD_PREKEYS_COUNT,
            generatePreKeyPair
        )
        const lastPreKeyId = preKeys[preKeys.length - 1].keyId
        const transition = coexToken ? { reason, coexToken } : undefined
        const attempts = Math.max(1, this.uploadRetry.attempts)
        for (let attempt = 1; ; attempt += 1) {
            try {
                await this.sendPreKeyUpload(
                    buildPreKeyUploadIq(registrationInfo, signedPreKey, preKeys, transition),
                    { count: preKeys.length, reason, withToken: transition !== undefined }
                )
                break
            } catch (error) {
                const failure = toError(error)
                if (attempt < attempts && isTransientUploadFailure(failure)) {
                    this.logger.debug('coex prekey upload failed, retrying', {
                        reason,
                        attempt,
                        attempts,
                        message: failure.message
                    })
                    await delay(this.uploadRetry.delayMs)
                    continue
                }
                const iqCode = failure instanceof WaCoexError ? failure.iqCode : undefined
                this.logger.error('coex prekey upload failed after the identity rotation', {
                    reason,
                    attempts: attempt,
                    withToken: transition !== undefined,
                    message: failure.message,
                    ...(iqCode !== undefined ? { iqCode } : {})
                })
                throw new WaCoexError(
                    'identity_diverged',
                    `the local signal identity no longer matches the server: the ${reason} prekey upload failed after ${attempt} attempt(s) (${failure.message})`,
                    iqCode !== undefined ? { iqCode } : {}
                )
            }
        }
        await this.host.updateTransition((current) =>
            current ? { ...current, phase: 'uploaded' } : current
        )
        await preKey.markKeyAsUploaded(lastPreKeyId)
        await Promise.all([
            preKey.setServerHasPreKeys(true),
            this.authClient.persistServerHasPreKeys(true)
        ])
        this.logger.info('uploaded prekeys for account transition', {
            reason,
            count: preKeys.length
        })
    }

    private async sendPreKeyUpload(
        iq: BinaryNode,
        context: Readonly<Record<string, unknown>>
    ): Promise<void> {
        const response = await this.queryWithContext(
            'coex.prekeys-upload',
            iq,
            COEX_IQ_TIMEOUT_MS,
            context,
            { useSystemId: true }
        )
        if (response.attrs.type !== 'result') {
            const failure = parsePreKeyUploadFailure(response)
            throw new WaCoexError(
                'prekey_upload_failed',
                `coex prekey upload failed (${failure.errorCode ?? 'unknown'}: ${failure.errorText})`,
                failure.errorCode !== undefined ? { iqCode: failure.errorCode } : {}
            )
        }
    }

    private async exclusive<T>(task: () => Promise<T>): Promise<T> {
        this.running += 1
        try {
            return await this.lock.run(ENROLLMENT_LOCK_KEY, task)
        } finally {
            this.running -= 1
        }
    }
}

/** A server-side or timing failure may clear on its own; any other 4xx answers the same again. */
function isTransientUploadFailure(error: Error): boolean {
    if (!(error instanceof WaCoexError)) {
        return true
    }
    const code = error.iqCode
    return code === undefined || code >= 500 || code === 408 || code === 429
}
