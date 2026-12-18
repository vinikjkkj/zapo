import { resolveAdvAccountType } from '@auth/account-type'
import {
    buildCommsConfig,
    loadOrCreateCredentials,
    persistCredentials
} from '@auth/credentials-flow'
import { WaPairingFlow } from '@auth/pairing/WaPairingFlow'
import { WaQrFlow } from '@auth/pairing/WaQrFlow'
import { type WaShortcakeAssertionSigner, WaShortcakeFlow } from '@auth/pairing/WaShortcakeFlow'
import type {
    WaAuthClientOptions,
    WaAuthCredentials,
    WaAuthSocketOptions,
    WaSuccessPersistAttributes
} from '@auth/types'
import type { Logger } from '@infra/log/types'
import { StoreLock } from '@infra/perf/StoreLock'
import type { Proto } from '@proto'
import { resolveWaDeviceIdentity, WA_NOTIFICATION_TYPES } from '@protocol/constants'
import type { RegistrationInfo, SignedPreKeyRecord } from '@signal/types'
import type { WaAuthStore } from '@store/contracts/auth.store'
import type { WaPreKeyStore } from '@store/contracts/pre-key.store'
import type { WaSignalStore } from '@store/contracts/signal.store'
import { buildAckNode } from '@transport/node/builders/global'
import { resolveDevicePropsPlatformType } from '@transport/noise/WaClientPayload'
import type { WaNoiseRootCa } from '@transport/noise/WaNoiseCert'
import type { BinaryNode, WaCommsConfig } from '@transport/types'
import { uint8Equal } from '@util/bytes'
import { toError } from '@util/primitives'

type WaAuthClientDeps = Readonly<{
    readonly logger: Logger
    readonly authStore: WaAuthStore
    readonly signalStore: WaSignalStore
    readonly preKeyStore: WaPreKeyStore
    readonly socket: {
        readonly sendNode: (node: BinaryNode) => Promise<void>
        readonly query: (node: BinaryNode, timeoutMs?: number) => Promise<BinaryNode>
    }
    readonly isConnected?: () => boolean
    readonly callbacks?: {
        readonly onQr?: (qr: string, ttlMs: number) => void
        readonly onPairingCode?: (code: string) => void
        readonly onPairingRefresh?: (forceManual: boolean) => void
        readonly onPaired?: (credentials: WaAuthCredentials) => void
        readonly onError?: (error: Error) => void
        /** Server forced a passkey (Shortcake) prologue; `hasSigner` = a signer is configured. */
        readonly onPasskeyRequired?: (hasSigner: boolean) => void
        /** External WebAuthn signer – enables handling forced passkey (Shortcake) prologues. */
        readonly signPasskeyAssertion?: WaShortcakeAssertionSigner
    }
}>

/**
 * Owns the auth/pairing lifecycle and persistence of {@link WaAuthCredentials}.
 * Exposed as `client.auth` on a {@link WaClient}.
 *
 * Lifecycle: construct with options + dependencies, call
 * {@link loadOrCreateCredentials} to bring credentials online, then either
 * follow the QR flow (`onQr` callback) or call {@link requestPairingCode} for
 * the link-code flow.
 */
export class WaAuthClient {
    private readonly options: Readonly<WaAuthClientOptions>
    private readonly logger: Logger
    private readonly callbacks: NonNullable<WaAuthClientDeps['callbacks']>
    private readonly authStore: WaAuthStore
    private readonly signalStore: WaSignalStore
    private readonly preKeyStore: WaPreKeyStore
    private readonly isConnected?: () => boolean
    private readonly qrFlow: WaQrFlow
    private readonly pairingFlow: WaPairingFlow
    private readonly socket: WaAuthClientDeps['socket']
    private readonly shortcakeFlow: WaShortcakeFlow | null
    private credentials: WaAuthCredentials | null
    private readonly saveLock = new StoreLock()
    /** Counts the credential changes made in memory; a save covers the revision it was taken at. */
    private credentialsRevision = 0
    /** Newest revision a completed save covers; a lower one than the current is unsaved, to be saved again. */
    private savedRevision = 0
    private versionOverride: string | null = null
    private mobileAppVersionOverride: string | null = null
    /**
     * Successful logins made by this instance, advertised as
     * `connectAttemptCount`. Process-local by design – the persisted
     * counterpart is `credentials.loginCounter`.
     */
    private connectAttemptCount = 0
    private noisePqCompanionLogged = false

    public constructor(options: WaAuthClientOptions, deps: WaAuthClientDeps) {
        const device = resolveWaDeviceIdentity(options)
        this.options = Object.freeze({
            ...options,
            deviceBrowser: device.browser,
            deviceOsDisplayName: device.osDisplayName,
            deviceOsVersion: device.osVersion ?? undefined,
            devicePlatform: device.platform,
            requireFullSync: options.requireFullSync
        })
        this.logger = deps.logger
        this.callbacks = deps.callbacks ?? {}
        this.authStore = deps.authStore
        this.signalStore = deps.signalStore
        this.preKeyStore = deps.preKeyStore
        this.isConnected = deps.isConnected
        this.credentials = null

        this.qrFlow = new WaQrFlow({
            logger: this.logger,
            getCredentials: () => this.credentials,
            getDevicePlatform: () => device.platform,
            emitQr: (qr, ttlMs) => this.callbacks.onQr?.(qr, ttlMs)
        })
        this.pairingFlow = new WaPairingFlow({
            logger: this.logger,
            auth: {
                getCredentials: () => this.credentials,
                updateCredentials: this.updateCredentials.bind(this)
            },
            socket: deps.socket,
            qrFlow: this.qrFlow,
            device,
            callbacks: {
                emitPairingCode: (code) => this.callbacks.onPairingCode?.(code),
                emitPairingRefresh: (forceManual) => this.callbacks.onPairingRefresh?.(forceManual),
                emitPaired: (credentials) => this.callbacks.onPaired?.(credentials)
            },
            dangerous: options.dangerous
        })

        this.socket = deps.socket
        const signAssertion = deps.callbacks?.signPasskeyAssertion
        this.shortcakeFlow = signAssertion
            ? new WaShortcakeFlow({
                  logger: this.logger,
                  socket: {
                      sendNode: deps.socket.sendNode,
                      query: (node, timeoutMs) => deps.socket.query(node, timeoutMs)
                  },
                  signAssertion,
                  auth: {
                      getCredentials: () => this.credentials,
                      updateCredentials: this.updateCredentials.bind(this)
                  },
                  deviceType: resolveDevicePropsPlatformType(device.browser)
              })
            : null
    }

    /**
     * Returns a snapshot of auth readiness flags (connection, registration,
     * pending QR/pairing prompts).
     */
    public getState(connected = false) {
        return {
            connected,
            registered: this.credentials?.meJid !== null && this.credentials?.meJid !== undefined,
            hasQr: this.qrFlow.hasQr(),
            hasPairingCode: this.pairingFlow.hasPairingSession()
        }
    }

    /** Returns the currently-loaded credentials, or `null` before initialization. */
    public getCurrentCredentials(): WaAuthCredentials | null {
        return this.credentials
    }

    /**
     * Loads persisted credentials from the auth store, or generates a fresh
     * set when none exist. Must be called before connecting.
     */
    public async loadOrCreateCredentials(): Promise<WaAuthCredentials> {
        return this.runHandled(async () => {
            this.logger.debug('auth client loadOrCreateCredentials start')
            this.credentials = await loadOrCreateCredentials({
                logger: this.logger,
                authStore: this.authStore,
                signalStore: this.signalStore,
                preKeyStore: this.preKeyStore,
                skipSignedPreKeySignatureVerification:
                    this.options.dangerous?.disableSignedPreKeySignatureVerification
            })
            this.logger.info('auth client credentials ready', {
                registered:
                    this.credentials?.meJid !== null && this.credentials?.meJid !== undefined
            })
            return this.credentials
        })
    }

    /**
     * Builds a {@link WaCommsConfig} from the current credentials and the
     * runtime device/transport options – feeds {@link WaComms}.
     */
    public async buildCommsConfig(
        socketOptions: WaAuthSocketOptions,
        overrides: {
            readonly noiseTrustedRootCa?: WaNoiseRootCa
            readonly disableNoiseCertificateChainVerification?: boolean
        } = {}
    ): Promise<WaCommsConfig> {
        this.logger.trace('auth client building comms config')
        const override = this.versionOverride
        this.versionOverride = null
        const mobileAppVersionOverride = this.mobileAppVersionOverride
        this.mobileAppVersionOverride = null
        const config = await buildCommsConfig(
            this.logger,
            this.requireCredentials(),
            socketOptions,
            {
                connectAttemptCount: this.connectAttemptCount,
                deviceBrowser: this.options.deviceBrowser,
                deviceOsDisplayName: this.options.deviceOsDisplayName,
                deviceOsVersion: this.options.deviceOsVersion,
                requireFullSync: this.options.requireFullSync,
                version: override ?? this.options.version,
                mobileTransport: this.options.mobileTransport,
                mobileAppVersionOverride: mobileAppVersionOverride ?? undefined,
                noisePq: this.options.noisePq,
                noiseTrustedRootCa: overrides.noiseTrustedRootCa,
                disableNoiseCertificateChainVerification:
                    overrides.disableNoiseCertificateChainVerification ??
                    this.options.dangerous?.disableNoiseCertificateChainVerification
            }
        )
        if (
            config.noise.pqMode !== undefined &&
            config.rawWebSocketConstructor === undefined &&
            !this.noisePqCompanionLogged
        ) {
            this.noisePqCompanionLogged = true
            this.logger.warn(
                'noisePq on a companion: the web client does not use post-quantum noise'
            )
        }
        return config
    }

    /**
     * One-shot override for the next {@link buildCommsConfig} call: takes
     * precedence over the user-supplied `version` option, then clears. Used
     * by the `recoverFromClientTooOld` auto-retry to inject a fresh version
     * string fetched from `web.whatsapp.com` without mutating the user's
     * options.
     */
    public setNextConnectVersion(version: string): void {
        this.versionOverride = version
    }

    /**
     * One-shot override for the mobile `deviceInfo.appVersion` on the next
     * {@link buildCommsConfig} call, then clears. The mobile transport reads
     * its version from `deviceInfo.appVersion` (the login payload), not the
     * `version` string, so {@link setNextConnectVersion} has no effect on a
     * mobile session. Used by the `recoverFromClientTooOld` auto-retry to
     * inject a fresh Android app version without mutating the user's options.
     */
    public setNextConnectMobileAppVersion(appVersion: string): void {
        this.mobileAppVersionOverride = appVersion
    }

    /** Clears the in-memory QR and pairing sessions without touching storage. */
    // eslint-disable-next-line @typescript-eslint/require-await
    public async clearTransientState(): Promise<void> {
        this.logger.trace('auth client clear transient state')
        this.qrFlow.clear()
        this.pairingFlow.clearSession()
        this.shortcakeFlow?.clearSession()
    }

    /**
     * Wipes credentials from memory **and** from the auth store. Does
     * **not** touch the other store domains (signal, app-state, ...) -
     * those are cleared separately when {@link WaClient.logout} triggers
     * the server-side logout path, honoring `options.logoutStoreClear`.
     * Call this manually only when you want to force a re-pair without
     * going through the server logout IQ.
     */
    public async clearStoredCredentials(): Promise<void> {
        this.logger.warn('auth client clearing stored credentials')
        this.credentials = null
        await Promise.all([
            // In the save queue, or a save still waiting there would write the credentials back.
            this.saveLock.run('credentials', () => this.authStore.clear()),
            this.clearTransientState()
        ])
    }

    /**
     * Stores the server's noise static key for subsequent handshakes. A different
     * key drops the stored post-quantum key, which belongs to the previous one.
     */
    public async persistServerStaticKey(serverStaticKey: Uint8Array): Promise<void> {
        this.logger.debug('persisting server static key', {
            keyLength: serverStaticKey.byteLength
        })
        await this.patchCredentials((credentials) => ({
            ...credentials,
            serverStaticKey,
            serverStaticPqKey:
                credentials.serverStaticKey &&
                uint8Equal(credentials.serverStaticKey, serverStaticKey)
                    ? credentials.serverStaticPqKey
                    : undefined
        }))
    }

    /** Stores the "server holds prekeys" flag; persists only when the value changes. */
    public async persistServerHasPreKeys(serverHasPreKeys: boolean): Promise<void> {
        await this.patchCredentials(
            (credentials) => ({
                ...credentials,
                serverHasPreKeys
            }),
            {
                shouldPersist: (current) => current.serverHasPreKeys !== serverHasPreKeys,
                onPersist: () => {
                    this.logger.debug('persisting serverHasPreKeys', {
                        serverHasPreKeys
                    })
                }
            }
        )
    }

    /**
     * Records the ADV account type of a mobile-primary account. Called by the
     * coex enrollment flow when the number gains or loses the Cloud API link;
     * persists only when the type actually changes, so an unflagged account
     * keeps reading as `E2EE` without a write.
     */
    public async persistAdvAccountType(advAccountType: Proto.ADVEncryptionType): Promise<void> {
        await this.patchCredentials(
            (credentials) => ({
                ...credentials,
                advAccountType
            }),
            {
                shouldPersist: (current) => resolveAdvAccountType(current) !== advAccountType,
                onPersist: () => {
                    this.logger.info('persisting adv account type', { advAccountType })
                }
            }
        )
    }

    /**
     * Swaps the Signal identity (registration id, identity key, signed prekey) of a
     * mobile-primary session and marks the server as holding no prekeys for it. The
     * credentials are saved first and mirrored into the signal store afterwards, so
     * a crash in between is repaired by the signal-store restore on the next load.
     * The caller clears sessions, prekeys, sender keys and device lists first: this
     * method leaves them untouched, and a new identity beside old sessions does not recover.
     */
    public async persistSignalIdentity(
        registrationInfo: RegistrationInfo,
        signedPreKey: SignedPreKeyRecord
    ): Promise<void> {
        await this.patchCredentials((credentials) => ({
            ...credentials,
            registrationInfo,
            signedPreKey,
            serverHasPreKeys: false
        }))
        await this.mirrorSignalIdentity()
        this.logger.info('persisted rotated signal identity', {
            registrationId: registrationInfo.registrationId,
            signedPreKeyId: signedPreKey.keyId
        })
    }

    /**
     * Writes the identity of the saved credentials into the signal stores, saving the
     * credentials first when their last save failed. Run it again to repair a mirror a failed
     * write left half done, before anything reads the stores.
     */
    public async mirrorSignalIdentity(): Promise<void> {
        const credentials = this.requireCredentials()
        if (this.savedRevision !== this.credentialsRevision) {
            await this.updateCredentials(credentials)
        }
        await Promise.all([
            this.signalStore.setRegistrationInfo(credentials.registrationInfo),
            this.signalStore.setSignedPreKey(credentials.signedPreKey),
            this.preKeyStore.setServerHasPreKeys(credentials.serverHasPreKeys === true)
        ])
    }

    /**
     * Stores the routing-info blob received from the server. Skips persistence
     * when the value matches the one already on disk.
     */
    public async persistRoutingInfo(routingInfo: Uint8Array): Promise<void> {
        this.logger.trace('persisting routing info', {
            byteLength: routingInfo.byteLength
        })
        await this.patchCredentials(
            (credentials) => ({
                ...credentials,
                routingInfo
            }),
            {
                shouldPersist: (current) => {
                    if (current.routingInfo && uint8Equal(current.routingInfo, routingInfo)) {
                        this.logger.trace('routing info unchanged, skipping persistence')
                        return false
                    }
                    return true
                }
            }
        )
    }

    /** Clears the persisted routing-info blob (used after a routing error). */
    public async clearRoutingInfo(): Promise<WaAuthCredentials> {
        return this.patchCredentials(
            (credentials) => ({
                ...credentials,
                routingInfo: undefined
            }),
            {
                shouldPersist: (current) => current.routingInfo !== undefined,
                onPersist: () => {
                    this.logger.warn('clearing persisted routing info')
                }
            }
        )
    }

    /**
     * Persists the per-connection success attributes from the server (LID,
     * display name, companion key, server PQ key, last-success ts, props versions, ...). Only
     * persists when at least one attribute actually changed.
     *
     * Pass `countsAsLogin` only for the server `success` node: it advances the
     * login counters advertised as `lc` / `connectAttemptCount`. Callers that
     * merely reuse this to persist a single attribute (a push-name change, for
     * instance) must leave it unset.
     */
    public async persistSuccessAttributes(
        attributes: WaSuccessPersistAttributes,
        { countsAsLogin = false }: { readonly countsAsLogin?: boolean } = {}
    ): Promise<void> {
        if (countsAsLogin) {
            this.connectAttemptCount += 1
        }
        let persistDiff: Record<string, boolean> | undefined
        const computeDiff = (current: WaAuthCredentials, next: WaAuthCredentials) => ({
            loginCounterChanged: next.loginCounter !== current.loginCounter,
            lidChanged: next.meLid !== current.meLid,
            displayNameChanged: next.meDisplayName !== current.meDisplayName,
            companionChanged:
                (current.companionEncStatic === undefined) !==
                    (next.companionEncStatic === undefined) ||
                (current.companionEncStatic !== undefined &&
                    next.companionEncStatic !== undefined &&
                    !uint8Equal(current.companionEncStatic, next.companionEncStatic)),
            serverStaticPqKeyChanged:
                (current.serverStaticPqKey === undefined) !==
                    (next.serverStaticPqKey === undefined) ||
                (current.serverStaticPqKey !== undefined &&
                    next.serverStaticPqKey !== undefined &&
                    !uint8Equal(current.serverStaticPqKey, next.serverStaticPqKey)),
            lastSuccessTsChanged: next.lastSuccessTs !== current.lastSuccessTs,
            propsVersionChanged: next.propsVersion !== current.propsVersion,
            abPropsVersionChanged: next.abPropsVersion !== current.abPropsVersion,
            connectionLocationChanged: next.connectionLocation !== current.connectionLocation,
            accountCreationTsChanged: next.accountCreationTs !== current.accountCreationTs
        })
        await this.patchCredentials(
            (credentials) => ({
                ...credentials,
                meLid: attributes.meLid ?? credentials.meLid,
                meDisplayName: attributes.meDisplayName ?? credentials.meDisplayName,
                companionEncStatic: attributes.companionEncStatic ?? credentials.companionEncStatic,
                serverStaticPqKey: attributes.serverStaticPqKey ?? credentials.serverStaticPqKey,
                lastSuccessTs: attributes.lastSuccessTs ?? credentials.lastSuccessTs,
                loginCounter: countsAsLogin
                    ? (credentials.loginCounter ?? 0) + 1
                    : credentials.loginCounter,
                propsVersion: attributes.propsVersion ?? credentials.propsVersion,
                abPropsVersion: attributes.abPropsVersion ?? credentials.abPropsVersion,
                connectionLocation: attributes.connectionLocation ?? credentials.connectionLocation,
                accountCreationTs: attributes.accountCreationTs ?? credentials.accountCreationTs
            }),
            {
                shouldPersist: (current, next) => {
                    persistDiff = computeDiff(current, next)
                    return Object.values(persistDiff).some(Boolean)
                },
                onPersist: () => {
                    this.logger.debug('persisting success attributes', persistDiff)
                }
            }
        )
    }

    /**
     * Requests an 8-character pairing code for `phoneNumber` (link-code flow).
     * Pass `customCode` to suggest a specific code; the server still validates
     * and may return a different one.
     *
     * The client must already be connected – kick off `WaClient.connect()` in
     * parallel, wait for the `auth_pairing_required` event (or any QR), then
     * call this. The user then enters the returned code in WhatsApp on their
     * phone under *Linked Devices → Link with phone number instead*.
     *
     * The server binds the code to the connection that requested it. If the
     * socket drops and reconnects first, the client registers the same code on
     * the new connection; if that fails, `auth_pairing_required` fires with
     * `forceManual: true` and a new code must be requested.
     *
     * @example
     * ```ts
     * // Start the handshake; do NOT await – connect() resolves only after pairing
     * void client.connect()
     *
     * // Wait until the pairing screen is ready on the server side
     * await new Promise<void>((resolve) => client.once('auth_pairing_required', () => resolve()))
     *
     * // Phone number in international format, digits only
     * const code = await client.auth.requestPairingCode('5511999999999')
     * console.log(`enter this on your phone: ${code.match(/.{1,4}/g)!.join('-')}`)
     *
     * // The `connect()` promise resolves after the user types the code:
     * await new Promise<void>((resolve) => client.once('auth_paired', () => resolve()))
     * ```
     */
    public async requestPairingCode(
        phoneNumber: string,
        shouldShowPushNotification = true,
        customCode?: string
    ): Promise<string> {
        this.requireConnected()
        this.requireCredentials()
        this.logger.debug('auth client requesting pairing code')
        return this.runHandled(() =>
            this.pairingFlow.requestPairingCode(phoneNumber, shouldShowPushNotification, customCode)
        )
    }

    /** Fetches the ISO country code the server resolved for the current account. */
    public async fetchPairingCountryCodeIso(): Promise<string> {
        this.requireConnected()
        this.requireCredentials()
        this.logger.trace('auth client fetching pairing country code ISO')
        return this.runHandled(() => this.pairingFlow.fetchPairingCountryCodeIso())
    }

    /** Dispatcher: returns `true` when `node` is a pairing-related IQ-set we handled. */
    public async handleIncomingIqSet(node: BinaryNode): Promise<boolean> {
        this.logger.trace('auth client handleIncomingIqSet', { id: node.attrs.id })
        return this.runHandled(() => this.pairingFlow.handleIncomingIqSet(node))
    }

    /** Dispatcher: returns `true` when `node` is a link-code companion notification. */
    public async handleLinkCodeNotification(node: BinaryNode): Promise<boolean> {
        const type = node.attrs.type
        if (
            type === WA_NOTIFICATION_TYPES.PASSKEY_PROLOGUE_REQUEST ||
            type === WA_NOTIFICATION_TYPES.CRSC_CONTINUATION
        ) {
            return this.runHandled(() => this.handleShortcakeNotification(node))
        }
        this.logger.trace('auth client handleLinkCodeNotification', { id: node.attrs.id })
        return this.runHandled(() => this.pairingFlow.handleLinkCodeNotification(node))
    }

    /**
     * Handles the server-forced passkey (Shortcake) prologue. With a configured
     * `signPasskeyAssertion` the full handshake runs; without one we just ack
     * and warn instead of silently stalling – which is what happens today when
     * the server demands a passkey after a successful pairing-code
     * `companion_finish`.
     */
    private async handleShortcakeNotification(node: BinaryNode): Promise<boolean> {
        if (node.attrs.type === WA_NOTIFICATION_TYPES.PASSKEY_PROLOGUE_REQUEST) {
            this.callbacks.onPasskeyRequired?.(this.shortcakeFlow !== null)
        }
        if (this.shortcakeFlow) {
            return this.shortcakeFlow.handleIncomingNotification(node)
        }
        if (node.attrs.type === WA_NOTIFICATION_TYPES.PASSKEY_PROLOGUE_REQUEST) {
            this.logger.warn(
                'auth client: server requested passkey prologue but no signPasskeyAssertion configured',
                { id: node.attrs.id }
            )
            await this.socket.sendNode(buildAckNode({ kind: 'notification', node }))
            return true
        }
        return false
    }

    /** Dispatcher: returns `true` when `node` is a companion-registration refresh notification. */
    public async handleCompanionRegRefreshNotification(node: BinaryNode): Promise<boolean> {
        this.logger.trace('auth client handleCompanionRegRefreshNotification', {
            id: node.attrs.id
        })
        return this.runHandled(() => this.pairingFlow.handleCompanionRegRefreshNotification(node))
    }

    private async patchCredentials(
        buildNext: (current: WaAuthCredentials) => WaAuthCredentials,
        options: {
            readonly shouldPersist?: (
                current: WaAuthCredentials,
                next: WaAuthCredentials
            ) => boolean
            readonly onPersist?: (current: WaAuthCredentials, next: WaAuthCredentials) => void
        } = {}
    ): Promise<WaAuthCredentials> {
        const current = this.requireCredentials()
        const next = buildNext(current)
        if (
            options.shouldPersist &&
            this.savedRevision === this.credentialsRevision &&
            !options.shouldPersist(current, next)
        ) {
            return current
        }
        options.onPersist?.(current, next)
        await this.updateCredentials(next)
        return next
    }

    private async runHandled<T>(action: () => Promise<T>): Promise<T> {
        try {
            return await action()
        } catch (error) {
            this.handleError(toError(error))
            throw error
        }
    }

    private async updateCredentials(credentials: WaAuthCredentials): Promise<void> {
        this.logger.trace('auth client update credentials', {
            registered: !!credentials?.meJid
        })
        this.credentials = credentials
        this.credentialsRevision += 1
        const revision = this.credentialsRevision
        await this.saveLock.run('credentials', () =>
            persistCredentials(
                {
                    logger: this.logger,
                    authStore: this.authStore,
                    signalStore: this.signalStore,
                    preKeyStore: this.preKeyStore
                },
                credentials
            )
        )
        this.savedRevision = Math.max(this.savedRevision, revision)
    }

    private requireConnected(): void {
        if (this.isConnected && !this.isConnected()) {
            throw new Error('client is not connected')
        }
    }

    private requireCredentials(): WaAuthCredentials {
        if (!this.credentials) {
            throw new Error('credentials are not initialized')
        }
        return this.credentials
    }

    private handleError(error: Error): void {
        this.logger.error('wa auth client error', { message: error.message })
        this.callbacks.onError?.(error)
    }
}
