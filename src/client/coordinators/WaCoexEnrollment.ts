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
import { toError } from '@util/primitives'

const COEX_IQ_TIMEOUT_MS = 32_000
const ENROLLMENT_LOCK_KEY = 'coex-enrollment'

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

/** Graph client plus the decoder of the pairing string it returns. */
export interface WaCoexPlatformOptions {
    /** Defaults to the client's SMB-token Graph coordinator. */
    readonly graph?: WaCoexGraphClient
    /** Defaults to {@link parseCoexPairingString}. */
    readonly parsePairingInfo?: (pairingInfo: string) => ParsedCoexPairingString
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
    /** Starts a fresh ADV epoch under the current identity; coex products go unless kept. */
    resetAdvEpoch(options: { readonly keepCoexProducts: boolean }): Promise<void>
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
    private readonly reconnect: () => Promise<void>
    private readonly lock = new StoreLock()
    private running = 0
    private coexToken: string | null = null

    public constructor(deps: WaCoexEnrollmentDeps) {
        this.logger = deps.logger.child({ scope: 'coex' })
        this.authClient = deps.authClient
        this.stores = deps.stores
        this.queryWithContext = deps.queryWithContext
        this.host = deps.host
        this.platform = deps.platform ?? {}
        this.waitForPassiveTasks = deps.waitForPassiveTasks ?? (() => Promise.resolve())
        this.reconnect = deps.reconnect ?? (() => Promise.resolve())
    }

    /** `true` while a transition or hosted pairing is in flight. */
    public isBusy(): boolean {
        return this.running > 0
    }

    /** Keeps the `coex_token` a `devices` notification carried for the next upload. */
    public noteCoexToken(token: string): void {
        this.coexToken = token
    }

    /**
     * Runs `link` after the hosted pairing decision for a QR of the given kind; a hosted QR
     * that fails to pair rolls the account back to `E2EE`.
     *
     * @throws {WaCoexError} `duplicate_hosted_pairing_request` when a hosted device is already linked.
     */
    public async runLink<T>(
        input: { readonly hostedQr: boolean; readonly ref: string },
        link: () => Promise<T>
    ): Promise<T> {
        if (!isHostedAdvAccount(this.authClient.getCurrentCredentials()) && !input.hostedQr) {
            return link()
        }
        return this.exclusive(async () => {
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
            } finally {
                this.coexToken = null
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
     * hosted pairing, outcome report. A failed flow reports `ERROR` and reverts its consent.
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
        const exchanged = await graph.processAuthChallenge(challenge)
        const pairingInfo = exchanged.companionPairingInfo[0]
        if (!pairingInfo) {
            throw new WaCoexError('missing_pairing_info', 'the auth challenge returned no pairing')
        }
        let linked: LinkCompanionResult
        try {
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
     * Takes a hosted account back to `E2EE`. A no-op for an account that is not
     * hosted, so it can never rotate the identity of a plain one.
     */
    public disconnect(reason: WaCoexUnpairReason = 'user_initiated'): Promise<void> {
        return this.exclusive(async () => {
            if (!isHostedAdvAccount(this.authClient.getCurrentCredentials())) {
                this.logger.debug('disconnect skipped: account is not hosted', { reason })
                return
            }
            try {
                await this.unpair(reason)
            } finally {
                this.coexToken = null
            }
        })
    }

    /**
     * The server dropped the hosted device: runs the `server_initiated` unpairing unless
     * another transition is already in flight.
     */
    public async handleHostedDeviceRemovedByServer(): Promise<void> {
        if (this.isBusy()) {
            this.logger.debug('hosted device removal ignored: a transition is in flight')
            return
        }
        await this.disconnect('server_initiated')
    }

    private async transitionToHosted(ref: string): Promise<void> {
        this.logger.info('transitioning account to hosted')
        await this.waitForPassiveTasks()
        this.coexToken = ref
        if (await this.host.hasCompanionDevices()) {
            const token = await this.host.removeAllCompanions('user_initiated_pairing')
            this.coexToken = token ?? this.coexToken
        }
        await this.rotateSignalIdentity()
        await this.uploadPreKeys('hosted_transition')
        await this.host.resetAdvEpoch({ keepCoexProducts: true })
        await this.authClient.persistAdvAccountType(proto.ADVEncryptionType.HOSTED)
        await this.loginAgain()
    }

    /** Rolling back a failed pairing keeps the coex products; really leaving coex forgets them. */
    private async unpair(reason: WaCoexUnpairReason): Promise<void> {
        this.logger.info('transitioning account back to e2ee', { reason })
        await this.waitForPassiveTasks()
        await this.rotateSignalIdentity()
        if (await this.host.hasCompanionDevices()) {
            const token = await this.host.removeAllCompanions(reason)
            this.coexToken = token ?? this.coexToken
        }
        await this.uploadPreKeys('e2ee_transition')
        await this.host.resetAdvEpoch({ keepCoexProducts: reason === 'pair_request_failure' })
        await this.authClient.persistAdvAccountType(proto.ADVEncryptionType.E2EE)
        await this.loginAgain()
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

    private async uploadPreKeys(reason: 'hosted_transition' | 'e2ee_transition'): Promise<void> {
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
        const transition = this.coexToken ? { reason, coexToken: this.coexToken } : undefined
        const response = await this.queryWithContext(
            'coex.prekeys-upload',
            buildPreKeyUploadIq(registrationInfo, signedPreKey, preKeys, transition),
            COEX_IQ_TIMEOUT_MS,
            { count: preKeys.length, reason, withToken: transition !== undefined },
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

    private async exclusive<T>(task: () => Promise<T>): Promise<T> {
        this.running += 1
        try {
            return await this.lock.run(ENROLLMENT_LOCK_KEY, task)
        } finally {
            this.running -= 1
        }
    }
}
