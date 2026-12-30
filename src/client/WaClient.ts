import { EventEmitter } from 'node:events'

import type { WaAppStateSyncClient } from '@appstate/sync/WaAppStateSyncClient'
import type { WaAuthClient } from '@auth/WaAuthClient'
import type { WaAppStateMutationCoordinator } from '@client/coordinators/WaAppStateMutationCoordinator'
import type { WaBotCoordinator } from '@client/coordinators/WaBotCoordinator'
import type { WaBroadcastListCoordinator } from '@client/coordinators/WaBroadcastListCoordinator'
import type { WaBusinessCoordinator } from '@client/coordinators/WaBusinessCoordinator'
import type { WaEmailCoordinator } from '@client/coordinators/WaEmailCoordinator'
import type { WaGroupCoordinator } from '@client/coordinators/WaGroupCoordinator'
import type { WaLowLevelCoordinator } from '@client/coordinators/WaLowLevelCoordinator'
import type { WaMessageCoordinator } from '@client/coordinators/WaMessageCoordinator'
import type { WaMobileCoordinator } from '@client/coordinators/WaMobileCoordinator'
import type { WaNewsletterCoordinator } from '@client/coordinators/WaNewsletterCoordinator'
import type { WaPresenceCoordinator } from '@client/coordinators/WaPresenceCoordinator'
import type { WaPrivacyCoordinator } from '@client/coordinators/WaPrivacyCoordinator'
import type { WaProfileCoordinator } from '@client/coordinators/WaProfileCoordinator'
import type { WaStatusCoordinator } from '@client/coordinators/WaStatusCoordinator'
import { createIgnoreKeyFilter, validateIgnoreKey } from '@client/messaging/ignore-key'
import {
    createEphemeralObserver,
    persistIncomingEphemeralSetting
} from '@client/persistence/ephemeral-setting'
import { runGroupHistoryBundle } from '@client/persistence/group-history'
import { runHistorySyncNotification } from '@client/persistence/history-sync'
import { persistIncomingMailboxEntities } from '@client/persistence/mailbox'
import { WriteBehindPersistence } from '@client/persistence/WriteBehindPersistence'
import { installWaClientPlugins, type WaClientPluginInstallInput } from '@client/plugins/install'
import type {
    WaClientExposedFromPlugins,
    WaClientPluginDefinition,
    WaClientPluginEventsFromPlugins
} from '@client/plugins/types'
import type {
    WaClientEventMap,
    WaClientEventsWithAssignments,
    WaClientOptions,
    WaIgnoreKey,
    WaIgnoreKeyPredicate,
    WaIncomingMessageEvent,
    WaIncomingProtocolMessageEvent
} from '@client/types'
import {
    buildWaClientDependencies,
    resolveWaClientBase,
    type WaClientDependencies
} from '@client/WaClientFactory'
import { ConsoleLogger } from '@infra/log/ConsoleLogger'
import type { Logger } from '@infra/log/types'
import type { WaMediaTransferClient } from '@media/transfer/WaMediaTransferClient'
import { unwrapMessage } from '@message/encode/content'
import { proto, type Proto } from '@proto'
import { WA_DEFAULTS, WA_MESSAGE_TYPES } from '@protocol/constants'
import { normalizeDeviceJid } from '@protocol/jid'
import { WA_DISCONNECT_REASONS, WA_LOGOUT_REASONS, type WaLogoutReason } from '@protocol/stream'
import { buildRemoveCompanionDeviceIq } from '@transport/node/builders/device'
import { assertIqResult, queryWithContext as queryNodeWithContext } from '@transport/node/query'
import type { BinaryNode } from '@transport/types'
import { fetchLatestWaMobileVersion, fetchLatestWaWebVersion } from '@transport/wa-version-fetcher'
import { toError } from '@util/primitives'

type WaIncomingProtocolType = NonNullable<Proto.Message.IProtocolMessage['type']>
const SYNC_RELATED_PROTOCOL_TYPES = new Set<WaIncomingProtocolType>([
    proto.Message.ProtocolMessage.Type.APP_STATE_SYNC_KEY_REQUEST,
    proto.Message.ProtocolMessage.Type.APP_STATE_FATAL_EXCEPTION_NOTIFICATION,
    proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_MESSAGE,
    proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE
])

/** @internal Implementation backing the exported {@link WaClient}. */
class WaClientImpl extends EventEmitter {
    private readonly options!: Readonly<WaClientOptions>
    private readonly logger!: Logger
    private readonly stores!: ReturnType<WaClientOptions['store']['session']>
    private readonly deps!: WaClientDependencies
    private readonly appStateSync!: WaAppStateSyncClient
    private readonly mediaTransfer!: WaMediaTransferClient
    private readonly writeBehind!: WriteBehindPersistence
    private readonly observeEphemeralSetting!: (event: WaIncomingMessageEvent) => void
    private connectPromise: Promise<void> | null = null
    private acceptingIncomingEvents = true
    /** Bumped by every `disconnect()`: a connect that recovers a transition checks it before it opens. */
    private disconnects = 0
    private activeIncomingHandlers = 0
    private readonly incomingHandlersDrainedWaiters: Array<() => void> = []
    private disposePlugins: (() => Promise<void>) | null = null
    private readonly pluginInstallInput!: WaClientPluginInstallInput

    /**
     * @param options Client configuration (store, transport, addons, history...).
     * @param logger  Optional structured logger. Defaults to a `ConsoleLogger('info')`.
     */
    public constructor(options: WaClientOptions, logger: Logger = new ConsoleLogger('info')) {
        super()

        const base = resolveWaClientBase(options, logger)
        this.options = base.options
        this.logger = base.logger
        this.stores = base.sessionStore
        this.writeBehind = new WriteBehindPersistence(
            {
                messageStore: this.stores.messages,
                threadStore: this.stores.threads,
                contactStore: this.stores.contacts
            },
            this.logger,
            this.options.writeBehind
        )
        this.observeEphemeralSetting = createEphemeralObserver({
            logger: this.logger,
            chatMetadataStore: this.stores.chatMetadata
        })

        const dependencies = buildWaClientDependencies({
            base,
            runtime: {
                sendNode: (node) => this.deps.lowLevelCoordinator.sendNode(node),
                query: (node, timeoutMs, options) =>
                    this.deps.lowLevelCoordinator.query(node, timeoutMs, options),
                queryWithContext: this.queryWithContext.bind(this),
                syncAppState: () => this.deps.chatCoordinator.sync().then(() => {}),
                syncAppStateWithOptions: (syncOptions) =>
                    this.deps.chatCoordinator.sync(syncOptions),
                emitEvent: this.emit.bind(this),
                hasEventListener: (event) => this.listenerCount(event) > 0,
                handleIncomingMessageEvent: this.handleIncomingMessageEvent.bind(this),
                handleError: this.handleError.bind(this),
                handleIncomingFrame: this.handleIncomingFrame.bind(this),
                clearStoredState: this.clearStoredState.bind(this),
                resumeIncomingEvents: () => {
                    this.acceptingIncomingEvents = true
                },
                subscribeProtocolMessage: (handler) => {
                    this.on('message_protocol', handler)
                    return () => {
                        this.off('message_protocol', handler)
                    }
                },
                persistContact: (record) => this.writeBehind.persistContact(record)
            }
        })
        this.deps = dependencies
        this.appStateSync = dependencies.appStateSync
        this.mediaTransfer = dependencies.mediaTransfer

        this.pluginInstallInput = {
            options: this.options,
            logger: this.logger,
            stores: this.stores,
            deps: this.deps,
            queryWithContext: this.queryWithContext.bind(this)
        }
        this.installPlugins()

        this.bindNodeTransportEvents()
        this.on('connection', (event) => {
            if (event.status !== 'close') return
            this.deps.businessCoordinator.resetCatalog()
            this.deps.smbSessionCoordinator.reset()
            if (!this.options.recoverFromClientTooOld) return
            if (event.reason !== WA_DISCONNECT_REASONS.FAILURE_CLIENT_TOO_OLD) return
            this.logger.warn(
                'wa rejected the connect with client_too_old: the zapo default WA version is outdated. ' +
                    'Auto-recovering by fetching the current version from the public source – ' +
                    'please upgrade zapo so the shipped default catches up.'
            )
            void this.runClientTooOldRecover()
        })
        this.on('connection', (event) => {
            if (event.status !== 'open') return
            void this.deps.mobileCoordinator.handleConnectionOpen().catch((error) => {
                this.logger.debug('companion reconcile on connect failed', {
                    message: toError(error).message
                })
            })
        })
    }

    private installPlugins(): void {
        this.disposePlugins = installWaClientPlugins(
            this,
            this.pluginInstallInput,
            this.options.plugins ?? []
        )
    }

    private async runClientTooOldRecover(): Promise<void> {
        try {
            if (this.connectPromise) {
                await this.connectPromise.catch(() => undefined)
            }
            const mobile = this.deps.isMobilePrimary()
            const latest = mobile
                ? await fetchLatestWaMobileVersion()
                : await fetchLatestWaWebVersion()
            this.logger.info('client_too_old auto-recover: reconnecting', {
                transport: mobile ? 'mobile' : 'web',
                version: latest.version
            })
            if (mobile) {
                this.deps.authClient.setNextConnectMobileAppVersion(latest.version)
            } else {
                this.deps.authClient.setNextConnectVersion(latest.version)
            }
            await this.connect()
        } catch (error) {
            this.logger.warn('client_too_old auto-recover failed', {
                message: toError(error).message
            })
        }
    }

    /** Strongly-typed `EventEmitter#on` over {@link WaClientEventMap}. */
    public on<K extends keyof WaClientEventMap>(event: K, listener: WaClientEventMap[K]): this
    public on<K extends keyof WaClientEventsWithAssignments>(
        event: K,
        listener: WaClientEventsWithAssignments[K]
    ): this
    public on(event: string | symbol, listener: (...args: unknown[]) => void): this
    public on(event: string | symbol, listener: (...args: unknown[]) => void): this {
        return super.on(event, listener)
    }

    /** Strongly-typed `EventEmitter#once` over {@link WaClientEventMap}. */
    public once<K extends keyof WaClientEventMap>(event: K, listener: WaClientEventMap[K]): this
    public once<K extends keyof WaClientEventsWithAssignments>(
        event: K,
        listener: WaClientEventsWithAssignments[K]
    ): this
    public once(event: string | symbol, listener: (...args: unknown[]) => void): this
    public once(event: string | symbol, listener: (...args: unknown[]) => void): this {
        return super.once(event, listener)
    }

    /** Strongly-typed `EventEmitter#off` over {@link WaClientEventMap}. */
    public off<K extends keyof WaClientEventMap>(event: K, listener: WaClientEventMap[K]): this
    public off<K extends keyof WaClientEventsWithAssignments>(
        event: K,
        listener: WaClientEventsWithAssignments[K]
    ): this
    public off(event: string | symbol, listener: (...args: unknown[]) => void): this
    public off(event: string | symbol, listener: (...args: unknown[]) => void): this {
        return super.off(event, listener)
    }

    /** Strongly-typed `EventEmitter#emit` over {@link WaClientEventMap}. */
    public emit<K extends keyof WaClientEventMap>(
        event: K,
        payload: Parameters<WaClientEventMap[K]>[0]
    ): boolean
    public emit<K extends keyof WaClientEventsWithAssignments>(
        event: K,
        payload: Parameters<WaClientEventsWithAssignments[K]>[0]
    ): boolean
    public emit(event: string | symbol, ...args: unknown[]): boolean
    public emit(event: string | symbol, ...args: unknown[]): boolean {
        return super.emit(event, ...args)
    }

    /**
     * Returns the current auth state snapshot (credentials, registration,
     * connection flag) – useful for resuming or inspecting the client.
     */
    public getState() {
        const connected = this.deps.connectionManager.isConnected()
        this.logger.trace('wa client state requested', { connected })
        return this.deps.authClient.getState(connected)
    }

    /**
     * Returns the credentials persisted for the current session, or `null` if
     * the client has not been paired yet.
     */
    public getCredentials() {
        return this.deps.authClient.getCurrentCredentials()
    }

    /**
     * Returns the measured skew between the local clock and the server, in
     * milliseconds, or `null` if no handshake has completed yet.
     */
    public getClockSkewMs(): number | null {
        return this.deps.connectionManager.getClockSkewMs()
    }

    private bindNodeTransportEvents(): void {
        this.deps.nodeTransport.on('frame_in', (frame) =>
            this.emit('debug_transport_frame_in', { frame })
        )
        this.deps.nodeTransport.on('frame_out', (frame) =>
            this.emit('debug_transport_frame_out', { frame })
        )
        this.deps.nodeTransport.on('node_in', (node, frame) =>
            this.emit('debug_transport_node_in', { node, frame })
        )
        this.deps.nodeTransport.on('node_out', (node, frame) =>
            this.emit('debug_transport_node_out', { node, frame })
        )
        this.deps.nodeTransport.on('decode_error', (error, frame) => {
            this.emit('debug_transport_decode_error', { error, frame })
            this.handleError(error)
        })
    }

    private async handleIncomingMessageEvent(event: WaIncomingMessageEvent): Promise<void> {
        if (!this.tryEnterIncomingHandler()) {
            return
        }
        try {
            this.emit('message', event)
            this.observeEphemeralSetting(event)
            void persistIncomingMailboxEntities({
                logger: this.logger,
                writeBehind: this.writeBehind,
                messageSecretStore: this.stores.messageSecret,
                persistAllSecrets: this.options.addons?.persistAllSecrets === true,
                event
            })
            if (this.options.addons?.autoDecrypt !== false && event.message) {
                void this.deps.messageCoordinator.tryDecryptAddon(event).catch((err) => {
                    this.logger.warn('addon auto-decrypt failed', {
                        id: event.key.id,
                        message: toError(err).message
                    })
                })
            }
            // Decode unconditionally – chunks whose parent prompt we never sent
            // are skipped by the secret-store lookup downstream.
            if (event.message) {
                void this.deps.botCoordinator.tryDecryptChunk(event).catch((err) => {
                    this.logger.warn('bot chunk auto-decrypt failed', {
                        id: event.key.id,
                        message: toError(err).message
                    })
                })
            }
            if (this.options.history?.groupBundles === true && event.message && !event.key.fromMe) {
                this.tryProcessGroupHistoryBundle(event)
            }
            const protocolMessage = event.message?.protocolMessage
            if (!protocolMessage) {
                return
            }
            const protocolEvent: WaIncomingProtocolMessageEvent = {
                ...event,
                protocolMessage
            }
            this.emit('message_protocol', protocolEvent)

            const protocolType = protocolMessage.type
            if (protocolType === null || protocolType === undefined) {
                this.logger.debug('incoming protocol message without type', {
                    id: event.key.id,
                    from: event.key.remoteJid
                })
                return
            }

            if (protocolType === proto.Message.ProtocolMessage.Type.APP_STATE_SYNC_KEY_REQUEST) {
                await this.appStateSync.handleIncomingKeyRequest(event.key, protocolMessage)
                return
            }

            if (protocolType === proto.Message.ProtocolMessage.Type.APP_STATE_SYNC_KEY_SHARE) {
                await this.appStateSync.handleIncomingKeyShare(event.key, protocolMessage)
                return
            }

            if (protocolType === proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION) {
                if (!protocolMessage.historySyncNotification) {
                    return
                }
                const peerRemoteJid = event.key.remoteJid
                const peerStanzaId = event.key.id
                const sendHistSyncReceipt =
                    peerRemoteJid && peerStanzaId
                        ? async () => {
                              try {
                                  await this.message.sendReceipt(peerRemoteJid, peerStanzaId, {
                                      type: WA_MESSAGE_TYPES.RECEIPT_TYPE_HISTORY_SYNC
                                  })
                              } catch (err) {
                                  this.logger.warn('failed to send hist_sync receipt', {
                                      id: peerStanzaId,
                                      to: peerRemoteJid,
                                      message: toError(err).message
                                  })
                              }
                          }
                        : undefined

                if (this.options.history?.enabled !== false) {
                    await runHistorySyncNotification(
                        {
                            logger: this.logger,
                            mediaTransfer: this.mediaTransfer,
                            chatMetadataStore: this.stores.chatMetadata,
                            writeBehind: this.writeBehind,
                            chunkId: event.key.id,
                            sink: this.options.history?.sink,
                            emitEvent: this.emit.bind(this),
                            onPrivacyTokens: (conversations) =>
                                this.deps.trustedContactToken.hydrateFromHistorySync(conversations),
                            onNctSalt: (salt) =>
                                this.deps.trustedContactToken.hydrateNctSaltFromHistorySync(salt),
                            onProcessed: sendHistSyncReceipt,
                            meJid: this.deps.authClient.getCurrentCredentials()?.meJid
                        },
                        protocolMessage.historySyncNotification
                    )
                } else if (sendHistSyncReceipt) {
                    await sendHistSyncReceipt()
                }
                return
            }

            if (protocolType === proto.Message.ProtocolMessage.Type.EPHEMERAL_SETTING) {
                persistIncomingEphemeralSetting({
                    logger: this.logger,
                    writeBehind: this.writeBehind,
                    chatMetadataStore: this.stores.chatMetadata,
                    event,
                    protocolMessage
                })
                return
            }

            if (SYNC_RELATED_PROTOCOL_TYPES.has(protocolType)) {
                this.logger.info('incoming sync-related protocol message', {
                    id: event.key.id,
                    from: event.key.remoteJid,
                    protocolType
                })
                return
            }

            this.logger.debug('incoming protocol message received', {
                id: event.key.id,
                from: event.key.remoteJid,
                protocolType
            })
        } finally {
            this.leaveIncomingHandler()
        }
    }

    /**
     * Kicks off the group-history bundle download when the incoming message
     * carries one. Fire-and-forget: the blob can be large, and the incoming
     * handler must not stall behind a CDN fetch.
     *
     * The download outlives the handler that started it, so it takes a slot of
     * its own in the drain accounting - `disconnect()` and `clearStoredState()`
     * must not flush or wipe the stores while a bundle is still writing.
     */
    private tryProcessGroupHistoryBundle(event: WaIncomingMessageEvent): void {
        const bundle = unwrapMessage(event.message ?? {}).messageHistoryBundle
        const groupJid = event.key.remoteJid
        if (!bundle || !groupJid) {
            return
        }
        if (!this.tryEnterIncomingHandler()) {
            return
        }
        const credentials = this.deps.authClient.getCurrentCredentials()
        void runGroupHistoryBundle(
            {
                logger: this.logger,
                mediaTransfer: this.mediaTransfer,
                writeBehind: this.writeBehind,
                emitEvent: this.emit.bind(this),
                meJid: credentials?.meJid,
                meLid: credentials?.meLid,
                getAbPropNumber: (name) => this.deps.abPropsCoordinator.getConfigValue<number>(name)
            },
            {
                bundle,
                groupJid,
                senderJid: event.key.participant ?? undefined,
                bundleMessageId: event.key.id,
                sentAtSeconds: event.timestampSeconds
            }
        ).finally(() => {
            this.leaveIncomingHandler()
        })
    }

    private async queryWithContext(
        context: string,
        node: BinaryNode,
        timeoutMs: number = this.options.iqTimeoutMs ?? WA_DEFAULTS.IQ_TIMEOUT_MS,
        contextData: Readonly<Record<string, unknown>> = {},
        options: { readonly useSystemId?: boolean } = {}
    ): Promise<BinaryNode> {
        return queryNodeWithContext(
            async (queryNode, queryTimeoutMs) =>
                this.deps.lowLevelCoordinator.query(queryNode, queryTimeoutMs, options),
            this.logger,
            context,
            node,
            timeoutMs,
            contextData
        )
    }

    private async handleIncomingFrame(frame: Uint8Array): Promise<void> {
        try {
            await this.deps.nodeTransport.dispatchIncomingFrame(frame, async (node) =>
                this.deps.incomingNode.handleIncomingNode(node)
            )
        } catch (error) {
            this.handleError(toError(error))
        }
    }

    /**
     * Opens the transport and runs the noise/auth handshake. If a connection
     * is already in flight, the in-flight promise is reused. Resolves once the
     * client is fully ready; pairing prompts are surfaced via the `auth_qr`
     * and `auth_pairing_code` events while this awaits.
     *
     * **First-time pairing:** the promise stays pending until the user scans a
     * QR or types the pairing code. Subscribe to `auth_qr` / `auth_pairing_code`
     * *before* awaiting – they fire while `connect()` is still running.
     *
     * @example
     * ```ts
     * // QR pairing (default – works headless)
     * client.on('auth_qr', ({ qr }) => console.log('scan:', qr))
     * client.on('auth_paired', ({ credentials }) => console.log('paired:', credentials.meJid))
     * await client.connect()
     *
     * // Link-code pairing – call requestPairingCode while connect() is running
     * void client.connect()
     * await new Promise((r) => client.once('auth_pairing_required', r))
     * const code = await client.auth.requestPairingCode('5511999999999')
     * console.log('enter code on phone:', code)
     * ```
     */
    public async connect(): Promise<void> {
        if (this.connectPromise) {
            this.logger.trace('wa client connect already in-flight')
            return this.connectPromise
        }

        if (!this.disposePlugins) {
            this.installPlugins()
        }

        this.writeBehind.restart()

        this.acceptingIncomingEvents = true
        const disconnects = this.disconnects
        this.connectPromise = this.deps.connectionManager
            .connect((frame) => this.handleIncomingFrame(frame))
            .then(() => {
                if (!this.deps.authClient.getCurrentCredentials()?.meJid) {
                    return
                }
                const recovery = this.deps.mobileCoordinator.recoverBeforeOpen()
                if (!recovery) {
                    this.emitConnected()
                    return
                }
                return recovery.then(
                    () => {
                        if (disconnects !== this.disconnects) {
                            throw new Error('connect superseded by disconnect')
                        }
                        this.emitConnected()
                    },
                    async (error: unknown) => {
                        if (disconnects === this.disconnects) {
                            await this.deps.connectionManager.disconnect()
                        }
                        throw error
                    }
                )
            })
            .finally(() => {
                this.connectPromise = null
            })
        return this.connectPromise
    }

    private emitConnected(): void {
        this.emit('connection', {
            status: 'open',
            reason: 'connected',
            code: null,
            isLogout: false,
            isNewLogin: false
        })
    }

    /**
     * Closes the transport gracefully: pauses incoming events, flushes the
     * write-behind persistence queue, disposes installed plugins, and emits a
     * `connection` close event with reason `client_disconnected`. Does not
     * clear stored credentials - call {@link connect} again to resume the same
     * session, which reinstalls the plugins. There is no built-in
     * auto-reconnect; subscribe to `connection: { status: 'close' }` and decide
     * your own backoff.
     */
    public async disconnect(): Promise<void> {
        this.disconnects += 1
        this.deps.privacyCoordinator.stopAccountSyncRefresh()
        await this.pauseIncomingEventsAndWaitDrain()
        const writeBehindFlush = await this.writeBehind.flush(
            this.options.writeBehind?.flushTimeoutMs
        )
        if (writeBehindFlush.remaining > 0) {
            this.logger.warn('disconnect continuing with pending write-behind entries', {
                remaining: writeBehindFlush.remaining
            })
        }
        if (this.disposePlugins) {
            const dispose = this.disposePlugins
            this.disposePlugins = null
            await dispose()
        }
        await this.deps.connectionManager.disconnect()
        this.emit('connection', {
            status: 'close',
            reason: 'client_disconnected',
            code: null,
            isLogout: false,
            isNewLogin: false
        })
    }

    /**
     * Drops matching inbound stanzas before any handler runs. Server still
     * gets the ack so it stops re-delivering. Returns an `unregister` function.
     *
     * Accepts either a declarative descriptor or a predicate. The descriptor
     * matches by `remoteJid`/`fromMe`/`id`/`participant` (PN ↔ LID alt-attrs
     * resolved automatically) and throws when no match field is given or
     * arrays are empty. The predicate receives a parsed
     * {@link WaIgnoreKeyContext} and returns `true` to drop the stanza.
     *
     * `category='peer'` messages from our own account (app-state key share,
     * history sync, PDO responses) are never dropped: they are protocol
     * traffic between our own devices, not chat messages.
     *
     * @example
     * ```ts
     * client.ignoreKey({ remoteJid: spammerJid })
     * client.ignoreKey({ fromMe: true, only: ['message'] })
     * client.ignoreKey((m) => m.kind === 'message' && isGroupJid(m.remoteJid ?? ''))
     * ```
     */
    public ignoreKey(input: WaIgnoreKey | WaIgnoreKeyPredicate): () => void {
        if (typeof input !== 'function') {
            validateIgnoreKey(input)
        }
        const filter = createIgnoreKeyFilter(input, () =>
            this.deps.authClient.getCurrentCredentials()
        )
        return this.deps.incomingNode.registerIncomingStanzaFilter(filter)
    }

    /** Auth client: pairing, credentials, registration state. */
    public get auth(): WaAuthClient {
        return this.deps.authClient
    }
    /** Message coordinator: send/receive, receipts, addons, media upload/download. */
    public get message(): WaMessageCoordinator {
        return this.deps.messageCoordinator
    }
    /** Presence coordinator: own/peer presence subscriptions. */
    public get presence(): WaPresenceCoordinator {
        return this.deps.presenceCoordinator
    }
    /** Low-level coordinator: raw node send/query escape hatch. */
    public get lowlevel(): WaLowLevelCoordinator {
        return this.deps.lowLevelCoordinator
    }
    /** App-state mutation coordinator: chat-side settings (mute, pin, etc.). */
    public get chat(): WaAppStateMutationCoordinator {
        return this.deps.chatCoordinator
    }
    /** Group coordinator: create/query/manage WhatsApp groups and communities. */
    public get group(): WaGroupCoordinator {
        return this.deps.groupCoordinator
    }
    /** Status coordinator: status broadcast send and reactions. */
    public get status(): WaStatusCoordinator {
        return this.deps.statusCoordinator
    }
    /**
     * Broadcast-list coordinator: list management and broadcast sends.
     * **Business-only** - the underlying app-state schema rejects regular
     * accounts. See {@link WaBroadcastListCoordinator}.
     */
    public get broadcastList(): WaBroadcastListCoordinator {
        return this.deps.broadcastListCoordinator
    }
    /** Newsletter coordinator: create/query/follow/admin/send for channels. */
    public get newsletter(): WaNewsletterCoordinator {
        return this.deps.newsletterCoordinator
    }
    /** Privacy coordinator: privacy categories, blocklist, disallowed list. */
    public get privacy(): WaPrivacyCoordinator {
        return this.deps.privacyCoordinator
    }
    /** Profile coordinator: own/peer profile fields (picture, status, username). */
    public get profile(): WaProfileCoordinator {
        return this.deps.profileCoordinator
    }
    /**
     * Business coordinator: business profile, verified-name lookups and catalog
     * reads (`getCatalog`, `getProduct`). Reads work from any account; **writes (`editBusinessProfile`,
     * `updateCoverPhoto`, `deleteCoverPhoto`) are business-only** and throw
     * on regular accounts. See {@link WaBusinessCoordinator}.
     */
    public get business(): WaBusinessCoordinator {
        return this.deps.businessCoordinator
    }
    /** Bot coordinator: Meta-AI bot profiles, prompt/chunk decryption. */
    public get bot(): WaBotCoordinator {
        return this.deps.botCoordinator
    }
    /**
     * Email coordinator: bind/unbind/verify email on the account.
     * **Mobile-only** - every method throws unless the client is connected
     * via `options.mobileTransport`. See {@link WaEmailCoordinator}.
     */
    public get email(): WaEmailCoordinator {
        return this.deps.emailCoordinator
    }
    /**
     * Mobile coordinator: host and manage companion devices linked to this
     * mobile-primary account (link via QR or pairing code, list, revoke).
     * Requires a registered primary session. See {@link WaMobileCoordinator}.
     */
    public get mobile(): WaMobileCoordinator {
        return this.deps.mobileCoordinator
    }

    /**
     * Unpairs this companion device by removing it server-side. Requires an
     * authenticated session; throws when no `meJid` is present.
     *
     * **Does not** disconnect the socket or clear local stores by itself -
     * the server initiates the close after accepting the IQ, which surfaces
     * via a `connection` event with `isLogout: true`. That close handler is
     * what wipes the persisted state, honoring `options.logoutStoreClear`.
     * The {@link WaClient} instance is single-shot after logout: create a
     * fresh one (with a fresh `sessionId` or pre-cleared store) to re-pair.
     */
    public async logout(reason: WaLogoutReason = WA_LOGOUT_REASONS.USER_INITIATED): Promise<void> {
        const meJid = this.deps.authClient.getCurrentCredentials()?.meJid
        if (!meJid) {
            throw new Error('cannot logout: client is not authenticated')
        }
        const deviceJid = normalizeDeviceJid(meJid)
        const node = buildRemoveCompanionDeviceIq(deviceJid, reason)
        const result = await this.queryWithContext('client.logout', node, undefined, {
            jid: deviceJid,
            reason
        })
        assertIqResult(result, 'client.logout')
    }

    private async clearStoredState(): Promise<void> {
        await this.pauseIncomingEventsAndWaitDrain()
        const writeBehindDestroy = await this.writeBehind.destroy(
            this.options.writeBehind?.flushTimeoutMs
        )
        if (writeBehindDestroy.remaining > 0) {
            throw new Error(
                `clear stored state aborted: write-behind did not fully drain (remaining=${writeBehindDestroy.remaining})`
            )
        }
        const danglingReceipts = this.deps.receiptQueue.take()
        if (danglingReceipts.length > 0) {
            this.logger.debug('cleared dangling receipts while clearing stored state', {
                count: danglingReceipts.length
            })
        }

        const s = this.options.logoutStoreClear
        const isMailbox = (key: keyof NonNullable<typeof s>): boolean =>
            key === 'messages' || key === 'threads' || key === 'contacts'
        const shouldClear = (key: keyof NonNullable<typeof s>): boolean => {
            const explicit = s?.[key]
            if (explicit !== undefined) return explicit
            return !isMailbox(key)
        }

        if (shouldClear('auth')) await this.deps.authClient.clearStoredCredentials()
        if (shouldClear('appState')) {
            this.deps.chatCoordinator.resetAssignments()
            await this.stores.appState.clear()
        }
        if (shouldClear('contacts')) await this.stores.contacts.clear()
        if (shouldClear('messages')) await this.stores.messages.clear()
        if (shouldClear('messageSecret')) await this.stores.messageSecret.clear()
        if (shouldClear('groupMetadata')) await this.stores.groupMetadata.clear()
        if (shouldClear('chatMetadata')) await this.stores.chatMetadata.clear()
        if (shouldClear('deviceList')) await this.stores.deviceList.clear()
        if (shouldClear('retry')) await this.stores.retry.clear()
        if (shouldClear('signal')) await this.stores.signal.clear()
        if (shouldClear('preKey')) await this.stores.preKey.clear()
        if (shouldClear('session')) await this.stores.session.clear()
        if (shouldClear('identity')) await this.stores.identity.clear()
        if (shouldClear('senderKey')) await this.stores.senderKey.clear()
        if (shouldClear('threads')) await this.stores.threads.clear()
        if (shouldClear('privacyToken')) await this.stores.privacyToken.clear()
    }

    private tryEnterIncomingHandler(): boolean {
        if (!this.acceptingIncomingEvents) {
            return false
        }
        this.activeIncomingHandlers += 1
        if (this.acceptingIncomingEvents) {
            return true
        }
        this.leaveIncomingHandler()
        return false
    }

    private leaveIncomingHandler(): void {
        if (this.activeIncomingHandlers <= 0) {
            return
        }
        this.activeIncomingHandlers -= 1
        if (this.activeIncomingHandlers === 0) {
            this.notifyIncomingHandlersDrained()
        }
    }

    private async pauseIncomingEventsAndWaitDrain(): Promise<void> {
        this.acceptingIncomingEvents = false
        if (this.activeIncomingHandlers === 0) {
            return
        }
        await new Promise<void>((resolve) => {
            this.incomingHandlersDrainedWaiters[this.incomingHandlersDrainedWaiters.length] =
                resolve
        })
    }

    private notifyIncomingHandlersDrained(): void {
        if (this.incomingHandlersDrainedWaiters.length === 0) {
            return
        }
        const waitersLength = this.incomingHandlersDrainedWaiters.length
        for (let index = 0; index < waitersLength; index += 1) {
            this.incomingHandlersDrainedWaiters[index]()
        }
        this.incomingHandlersDrainedWaiters.length = 0
    }

    private handleError(error: Error): void {
        this.logger.error('wa client error', { message: error.message })
        this.emit('debug_client_error', { error })
    }
}

/**
 * A WhatsApp client instance: per-feature coordinator getters ({@link message},
 * {@link group}, {@link newsletter}, ...) plus typed `on`/`once`/`off`/`emit`.
 *
 * `TPluginEvents` carries the events of the plugins installed on this client.
 * Prefer deriving the precise type from the construction site (e.g.
 * `type AppClient = ReturnType<typeof createClient>`) over the bare `WaClient`,
 * which only knows the core events and no plugin getters.
 */
export interface WaClient<TPluginEvents = {}> extends WaClientImpl {
    on<K extends keyof (WaClientEventMap & TPluginEvents)>(
        event: K,
        listener: (WaClientEventMap & TPluginEvents)[K]
    ): this
    on<K extends keyof (WaClientEventsWithAssignments & TPluginEvents)>(
        event: K,
        listener: (WaClientEventsWithAssignments & TPluginEvents)[K]
    ): this
    once<K extends keyof (WaClientEventMap & TPluginEvents)>(
        event: K,
        listener: (WaClientEventMap & TPluginEvents)[K]
    ): this
    once<K extends keyof (WaClientEventsWithAssignments & TPluginEvents)>(
        event: K,
        listener: (WaClientEventsWithAssignments & TPluginEvents)[K]
    ): this
    off<K extends keyof (WaClientEventMap & TPluginEvents)>(
        event: K,
        listener: (WaClientEventMap & TPluginEvents)[K]
    ): this
    off<K extends keyof (WaClientEventsWithAssignments & TPluginEvents)>(
        event: K,
        listener: (WaClientEventsWithAssignments & TPluginEvents)[K]
    ): this
    emit<K extends keyof (WaClientEventMap & TPluginEvents)>(
        event: K,
        payload: Parameters<
            Extract<(WaClientEventMap & TPluginEvents)[K], (...args: never[]) => unknown>
        >[0]
    ): boolean
    emit<K extends keyof (WaClientEventsWithAssignments & TPluginEvents)>(
        event: K,
        payload: Parameters<
            Extract<
                (WaClientEventsWithAssignments & TPluginEvents)[K],
                (...args: never[]) => unknown
            >
        >[0]
    ): boolean
}

/**
 * Constructor surface for {@link WaClient}. `new WaClient({ plugins })` infers the
 * exposed plugin getters (e.g. `client.voip`) from the plugin values passed:
 * no global type augmentation, so a getter exists only when its plugin is installed.
 */
export interface WaClientConstructor {
    new <const P extends readonly WaClientPluginDefinition[] = []>(
        options: Omit<WaClientOptions, 'plugins'> & { readonly plugins?: P },
        logger?: Logger
    ): WaClient<WaClientPluginEventsFromPlugins<P>> & WaClientExposedFromPlugins<P>
}

/**
 * Top-level WhatsApp client. Owns the transport, auth, signal, and per-feature
 * coordinators (accessible via getters such as {@link message}, {@link group},
 * {@link newsletter}, etc.) and re-emits every {@link WaClientEventMap} event.
 *
 * Lifecycle: construct with {@link WaClientOptions}, call {@link connect} to
 * open the socket, react to `connection`/`auth_qr`/`auth_pairing_code` events,
 * then use the coordinator getters to drive the session. Call {@link disconnect}
 * to shut down cleanly or {@link logout} to remove the companion device.
 *
 * Pass `plugins` to expose plugin getters and events on the returned client,
 * typed from the values you pass: e.g. `plugins: [voipPlugin()]` adds
 * `client.voip` and the `voip_*` events, and only then. See
 * {@link WaClientConstructor}.
 *
 * @example
 * ```ts
 * import { createPinoLogger, createStore, WaClient } from 'zapo-js'
 * import { createSqliteStore } from '@zapo-js/store-sqlite'
 *
 * const store = createStore({
 *     backends: { sqlite: createSqliteStore({ path: '.auth/state.sqlite' }) },
 *     providers: {
 *         auth: 'sqlite',
 *         signal: 'sqlite',
 *         preKey: 'sqlite',
 *         session: 'sqlite',
 *         identity: 'sqlite',
 *         senderKey: 'sqlite',
 *         appState: 'sqlite',
 *         privacyToken: 'sqlite',
 *         messages: 'sqlite',
 *         threads: 'sqlite',
 *         contacts: 'sqlite'
 *     }
 * })
 *
 * const client = new WaClient(
 *     { store, sessionId: 'default' },
 *     await createPinoLogger({ level: 'info', pretty: true })
 * )
 *
 * client.on('auth_qr', ({ qr, ttlMs }) => console.log('scan:', qr, ttlMs))
 * client.on('connection', (event) => console.log('connection', event))
 * client.on('message', async (event) => {
 *     if (event.message?.conversation === 'ping') {
 *         await client.message.send(event.chatJid!, 'pong')
 *     }
 * })
 *
 * await client.connect()
 * ```
 */
export const WaClient = WaClientImpl as unknown as WaClientConstructor
