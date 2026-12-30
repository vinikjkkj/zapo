import { WaAppStateSyncClient } from '@appstate/sync/WaAppStateSyncClient'
import type { WaAppStateSyncOptions, WaAppStateSyncResult } from '@appstate/types'
import { isHostedAdvAccount } from '@auth/account-type'
import type { WaAuthCredentials } from '@auth/types'
import { WaAuthClient } from '@auth/WaAuthClient'
import { WaConnectionManager } from '@client/connection/WaConnectionManager'
import { WaReceiptQueue } from '@client/connection/WaReceiptQueue'
import { WaAbPropsCoordinator } from '@client/coordinators/WaAbPropsCoordinator'
import { WaAppStateMutationCoordinator } from '@client/coordinators/WaAppStateMutationCoordinator'
import { createBotCoordinator, type WaBotCoordinator } from '@client/coordinators/WaBotCoordinator'
import {
    createBroadcastListCoordinator,
    type WaBroadcastListCoordinator
} from '@client/coordinators/WaBroadcastListCoordinator'
import {
    createBusinessCoordinator,
    type WaBusinessCoordinatorRuntime
} from '@client/coordinators/WaBusinessCoordinator'
import { WaCoexGraphCoordinator } from '@client/coordinators/WaCoexGraphCoordinator'
import {
    createEmailCoordinator,
    type WaEmailCoordinator
} from '@client/coordinators/WaEmailCoordinator'
import {
    createGroupCoordinator,
    type WaGroupCoordinator
} from '@client/coordinators/WaGroupCoordinator'
import { WaIncomingNodeCoordinator } from '@client/coordinators/WaIncomingNodeCoordinator'
import {
    createLowLevelCoordinator,
    type WaLowLevelCoordinator
} from '@client/coordinators/WaLowLevelCoordinator'
import { WaMessageCoordinator } from '@client/coordinators/WaMessageCoordinator'
import { WaMessageDispatchCoordinator } from '@client/coordinators/WaMessageDispatchCoordinator'
import { WaMobileCoordinator } from '@client/coordinators/WaMobileCoordinator'
import {
    createNewsletterCoordinator,
    type WaNewsletterCoordinator
} from '@client/coordinators/WaNewsletterCoordinator'
import { WaOfflineResumeCoordinator } from '@client/coordinators/WaOfflineResumeCoordinator'
import { WaPassiveTasksCoordinator } from '@client/coordinators/WaPassiveTasksCoordinator'
import {
    createPresenceCoordinator,
    type WaOwnPresenceCoordinator,
    type WaPresenceCoordinator
} from '@client/coordinators/WaPresenceCoordinator'
import {
    createPrivacyCoordinator,
    type WaPrivacyCoordinatorRuntime
} from '@client/coordinators/WaPrivacyCoordinator'
import {
    createProfileCoordinator,
    type WaProfileCoordinator
} from '@client/coordinators/WaProfileCoordinator'
import { WaRetryCoordinator } from '@client/coordinators/WaRetryCoordinator'
import { WaSmbSessionCoordinator } from '@client/coordinators/WaSmbSessionCoordinator'
import {
    createStatusCoordinator,
    type WaStatusCoordinator
} from '@client/coordinators/WaStatusCoordinator'
import {
    createStreamControlHandler,
    type WaStreamControlHandler
} from '@client/coordinators/WaStreamControlCoordinator'
import { WaTrustedContactTokenCoordinator } from '@client/coordinators/WaTrustedContactTokenCoordinator'
import { DEVICE_NOTIFICATION_ACTIONS, parseDeviceNotification } from '@client/events/devices'
import { handleDirtyBits, parseDirtyBits } from '@client/events/dirty'
import { parseIdentityChangeNotification } from '@client/events/identity'
import { parsePrivacyTokenNotification } from '@client/events/privacy-token'
import { parseOwnUsernameNotification } from '@client/events/username'
import { WaMetaGraphClient } from '@client/graph/graph-client'
import { createStoreCoexHistorySource } from '@client/messaging/coex-history'
import { createDeviceFanoutResolver } from '@client/messaging/fanout'
import { createGroupMetadataCache } from '@client/messaging/group-metadata'
import { createAppStateSyncKeyProtocol } from '@client/messaging/key-protocol'
import { resolveLinkPreview, type WaLinkPreviewSurface } from '@client/messaging/link-preview'
import {
    buildMediaMessageContent,
    getMediaConn as getClientMediaConn,
    uploadMedia,
    type WaMediaMessageOptions
} from '@client/messaging/messages'
import {
    collectMexUsernameUpdates,
    createContactUsernameWriter,
    type WaContactFlushResult,
    type WaContactUsernameUpdate,
    type WaContactUsernameWriter
} from '@client/persistence/username'
import type {
    WaClientEventMap,
    WaClientOptions,
    WaIncomingDecryptedPayloadEvent,
    WaIncomingMessageEvent,
    WaIncomingProtocolMessageEvent,
    WaIncomingUnhandledStanzaEvent,
    WaNewsletterEventAction
} from '@client/types'
import type { Logger } from '@infra/log/types'
import { MEDIA_UPLOAD_PATHS } from '@media/constants'
import { WaMediaTransferClient } from '@media/transfer/WaMediaTransferClient'
import type { WaMediaConn } from '@media/types'
import { createDefaultLinkPreviewFetcher } from '@message/addons/link-preview/fetcher'
import { processNewsletterLiveUpdates } from '@message/kinds/newsletter'
import { handleIncomingMessageAck } from '@message/primitives/incoming'
import {
    createMediaRetryRequester,
    type WaMediaRetryRequester
} from '@message/primitives/media-retry'
import {
    createPeerDataOperationRequester,
    type PeerDataOperationRequester
} from '@message/primitives/peer-data-operation'
import type { WaSendTextMessage } from '@message/types'
import { WaMessageClient } from '@message/WaMessageClient'
import { WA_CATALOG } from '@protocol/catalog'
import {
    resolveWaDeviceIdentity,
    WA_DEFAULTS,
    WA_DISCONNECT_REASONS,
    WA_NEWSLETTER_NOTIFICATION_TAGS,
    WA_NODE_TAGS,
    WA_NOTIFICATION_TYPES,
    WA_PRIVACY_TOKEN_NOTIFICATION_TYPE
} from '@protocol/constants'
import {
    canonicalizeOwnHostedJid,
    isHostedDeviceId,
    isLidJid,
    isNewsletterJid,
    isOwnAccountJid,
    parseSignalAddressFromJid,
    toSignalSessionAddress,
    toUserJid
} from '@protocol/jid'
import type { WaConnectionCode, WaConnectionOpenReason, WaDisconnectReason } from '@protocol/stream'
import { createOutboundRetryTracker } from '@retry/tracker'
import type { WaRetryDecryptFailureContext } from '@retry/types'
import { SignalDeviceSyncApi } from '@signal/api/SignalDeviceSyncApi'
import { SignalDigestSyncApi } from '@signal/api/SignalDigestSyncApi'
import { SignalIdentitySyncApi } from '@signal/api/SignalIdentitySyncApi'
import { SignalRotateKeyApi } from '@signal/api/SignalRotateKeyApi'
import { SignalSessionSyncApi } from '@signal/api/SignalSessionSyncApi'
import { SenderKeyManager } from '@signal/group/SenderKeyManager'
import { createSignalPqPolicy, deleteSessionScopes } from '@signal/session/pq-scope'
import { createSignalSessionResolver, type SignalSessionResolver } from '@signal/session/resolver'
import { SignalProtocol } from '@signal/session/SignalProtocol'
import type { WaContactUpsert } from '@store/contracts/contact.store'
import { WaKeepAlive } from '@transport/keepalive/WaKeepAlive'
import { buildAckNode } from '@transport/node/builders/global'
import { findNodeChild, getFirstNodeChild } from '@transport/node/helpers'
import { createUsyncSidGenerator } from '@transport/node/usync'
import { WaNodeOrchestrator } from '@transport/node/WaNodeOrchestrator'
import { WaNodeTransport } from '@transport/node/WaNodeTransport'
import { isProxyTransport, toProxyAgent } from '@transport/proxy'
import type { BinaryNode } from '@transport/types'
import { createServerClock } from '@util/clock'
import { toError } from '@util/primitives'

interface WaClientBase {
    readonly options: Readonly<WaClientOptions>
    readonly logger: Logger
    readonly sessionStore: ReturnType<WaClientOptions['store']['session']>
}

interface WaClientBuildRuntime {
    readonly sendNode: (node: BinaryNode) => Promise<void>
    readonly query: (
        node: BinaryNode,
        timeoutMs?: number,
        options?: { readonly useSystemId?: boolean }
    ) => Promise<BinaryNode>
    readonly queryWithContext: (
        context: string,
        node: BinaryNode,
        timeoutMs?: number,
        contextData?: Readonly<Record<string, unknown>>,
        options?: { readonly useSystemId?: boolean }
    ) => Promise<BinaryNode>
    readonly syncAppState: () => Promise<void>
    readonly syncAppStateWithOptions: (
        options?: WaAppStateSyncOptions
    ) => Promise<WaAppStateSyncResult>
    readonly emitEvent: <K extends keyof WaClientEventMap>(
        event: K,
        ...args: Parameters<WaClientEventMap[K]>
    ) => void
    /** Whether anything is subscribed, for events whose payload costs something to build. */
    readonly hasEventListener: (event: keyof WaClientEventMap) => boolean
    readonly handleIncomingMessageEvent: (event: WaIncomingMessageEvent) => Promise<void>
    readonly handleError: (error: Error) => void
    readonly handleIncomingFrame: (frame: Uint8Array) => Promise<void>
    readonly clearStoredState: () => Promise<void>
    readonly resumeIncomingEvents: () => void
    readonly subscribeProtocolMessage: (
        handler: (event: WaIncomingProtocolMessageEvent) => void
    ) => () => void
    /**
     * Sink for address-book contact rows synced over app-state. Wired by
     * `WaClient` to {@link WriteBehindPersistence.persistContact} so Contact
     * mutations land in the contact store at pair-time (snapshot) and on
     * every incremental sync.
     */
    readonly persistContact: (record: WaContactUpsert) => void
    /** Waits for the queued contact writes to reach the contact store. */
    readonly flushContacts?: () => Promise<WaContactFlushResult>
}

/**
 * Internal coordinator graph wired by {@link buildWaClientDependencies}. Exposed
 * to {@link WaClientPluginContext.deps} for plugin authors – advanced API; new
 * coordinators may appear in minor releases.
 */
export interface WaClientDependencies {
    /** Applies contact username changes in order; drained before write-behind shuts down. */
    readonly contactUsernames: WaContactUsernameWriter
    readonly nodeTransport: WaNodeTransport
    readonly nodeOrchestrator: WaNodeOrchestrator
    readonly keepAlive: WaKeepAlive
    readonly mediaTransfer: WaMediaTransferClient
    readonly mediaMessageBuildOptions: WaMediaMessageOptions
    readonly messageClient: WaMessageClient
    readonly senderKeyManager: SenderKeyManager
    readonly signalProtocol: SignalProtocol
    readonly signalDigestSync: SignalDigestSyncApi
    readonly signalDeviceSync: SignalDeviceSyncApi
    readonly signalIdentitySync: SignalIdentitySyncApi
    readonly signalRotateKey: SignalRotateKeyApi
    readonly signalSessionSync: SignalSessionSyncApi
    readonly sessionResolver: SignalSessionResolver
    readonly authClient: WaAuthClient
    readonly messageDispatch: WaMessageDispatchCoordinator
    readonly messageCoordinator: WaMessageCoordinator
    readonly presenceCoordinator: WaPresenceCoordinator
    readonly retryCoordinator: WaRetryCoordinator
    readonly appStateSync: WaAppStateSyncClient
    readonly chatCoordinator: WaAppStateMutationCoordinator
    readonly streamControl: WaStreamControlHandler
    readonly incomingNode: WaIncomingNodeCoordinator
    readonly lowLevelCoordinator: WaLowLevelCoordinator
    readonly passiveTasks: WaPassiveTasksCoordinator
    readonly groupCoordinator: WaGroupCoordinator
    readonly statusCoordinator: WaStatusCoordinator
    readonly broadcastListCoordinator: WaBroadcastListCoordinator
    readonly newsletterCoordinator: WaNewsletterCoordinator
    readonly privacyCoordinator: WaPrivacyCoordinatorRuntime
    readonly profileCoordinator: WaProfileCoordinator
    readonly businessCoordinator: WaBusinessCoordinatorRuntime
    readonly botCoordinator: WaBotCoordinator
    readonly emailCoordinator: WaEmailCoordinator
    readonly receiptQueue: WaReceiptQueue
    readonly connectionManager: WaConnectionManager
    readonly trustedContactToken: WaTrustedContactTokenCoordinator
    readonly abPropsCoordinator: WaAbPropsCoordinator
    readonly peerDataOperation: PeerDataOperationRequester
    readonly mobileCoordinator: WaMobileCoordinator
    /** Internal: Meta Graph operations of the coexistence onboarding. */
    readonly coexGraphCoordinator: WaCoexGraphCoordinator
    /** Internal: Meta access token shared by the coexistence and catalog calls. */
    readonly smbSessionCoordinator: WaSmbSessionCoordinator
    readonly isMobilePrimary: () => boolean
    /** `true` for a mobile-primary session whose account is flagged hosted (coex). */
    readonly isHostedPrimary: () => boolean
}

function assertProxyTransport(value: unknown, path: string): void {
    if (value === undefined) {
        return
    }
    if (!isProxyTransport(value)) {
        throw new Error(
            `${path} must be a proxy transport instance (dispatcher with dispatch(...) or agent with addRequest(...))`
        )
    }
}

function validateProxyOptions(options: WaClientOptions): void {
    const rawProxy = options.proxy as unknown
    if (rawProxy === undefined) {
        return
    }
    if (typeof rawProxy !== 'object' || rawProxy === null || Array.isArray(rawProxy)) {
        throw new Error('proxy must be an object with optional ws/mediaUpload/mediaDownload')
    }
    const proxy = rawProxy as {
        readonly ws?: unknown
        readonly mediaUpload?: unknown
        readonly mediaDownload?: unknown
        readonly graph?: unknown
    }
    assertProxyTransport(proxy?.ws, 'proxy.ws')
    assertProxyTransport(proxy?.mediaUpload, 'proxy.mediaUpload')
    assertProxyTransport(proxy?.mediaDownload, 'proxy.mediaDownload')
    assertProxyTransport(proxy?.graph, 'proxy.graph')
}

export function resolveWaClientBase(options: WaClientOptions, logger: Logger): WaClientBase {
    validateProxyOptions(options)

    const device = resolveWaDeviceIdentity(options)
    const sessionId = options.sessionId.trim()
    if (sessionId.length === 0) {
        throw new Error('sessionId must be a non-empty string')
    }

    const sessionStore = options.store.session(sessionId)
    const normalizedOptions = Object.freeze({
        ...options,
        sessionId,
        deviceBrowser: device.browser,
        deviceOsDisplayName: device.osDisplayName,
        deviceOsVersion: device.osVersion ?? undefined,
        devicePlatform: device.platform,
        urls: options.urls ?? options.chatSocketUrls ?? WA_DEFAULTS.CHAT_SOCKET_URLS,
        iqTimeoutMs: options.iqTimeoutMs ?? WA_DEFAULTS.IQ_TIMEOUT_MS,
        nodeQueryTimeoutMs: options.nodeQueryTimeoutMs ?? WA_DEFAULTS.NODE_QUERY_TIMEOUT_MS,
        keepAliveIntervalMs: options.keepAliveIntervalMs ?? WA_DEFAULTS.HEALTH_CHECK_INTERVAL_MS,
        deadSocketTimeoutMs: options.deadSocketTimeoutMs ?? WA_DEFAULTS.DEAD_SOCKET_TIMEOUT_MS,
        mediaTimeoutMs: options.mediaTimeoutMs ?? WA_DEFAULTS.MEDIA_TIMEOUT_MS,
        appStateSyncTimeoutMs:
            options.appStateSyncTimeoutMs ?? WA_DEFAULTS.APP_STATE_SYNC_TIMEOUT_MS,
        signalFetchKeyBundlesTimeoutMs:
            options.signalFetchKeyBundlesTimeoutMs ??
            WA_DEFAULTS.SIGNAL_FETCH_KEY_BUNDLES_TIMEOUT_MS,
        messageAckTimeoutMs: options.messageAckTimeoutMs ?? WA_DEFAULTS.MESSAGE_ACK_TIMEOUT_MS,
        messageMaxAttempts: options.messageMaxAttempts ?? WA_DEFAULTS.MESSAGE_MAX_ATTEMPTS,
        messageRetryDelayMs: options.messageRetryDelayMs ?? WA_DEFAULTS.MESSAGE_RETRY_DELAY_MS
    })

    return {
        options: normalizedOptions,
        logger,
        sessionStore
    }
}

function createIncomingNodeRuntime(input: {
    readonly logger: Logger
    readonly emitEvent: <K extends keyof WaClientEventMap>(
        event: K,
        ...args: Parameters<WaClientEventMap[K]>
    ) => void
    readonly authClient: WaAuthClient
    readonly connectionManager: WaConnectionManager
    readonly nodeOrchestrator: WaNodeOrchestrator
    readonly streamControl: WaStreamControlHandler
    readonly mediaMessageBuildOptions: WaMediaMessageOptions
    readonly retryCoordinator: WaRetryCoordinator
    readonly mediaRetryRequester: WaMediaRetryRequester
    readonly messageDispatch: WaMessageDispatchCoordinator
    readonly sendNode: (node: BinaryNode) => Promise<void>
    readonly syncAppState: () => Promise<void>
    readonly disconnect: (
        reason: WaDisconnectReason,
        isLogout: boolean,
        code: WaConnectionCode | null
    ) => Promise<void>
    readonly clearStoredCredentials: () => Promise<void>
    readonly getCurrentCredentials: () => WaAuthCredentials | null
    readonly handleClientDirtyBits: (
        dirtyBits: Parameters<typeof handleDirtyBits>[1]
    ) => Promise<void>
    readonly incomingMessageAckOptions: Parameters<typeof handleIncomingMessageAck>[1]
    readonly storeContactUsernames: (updates: readonly WaContactUsernameUpdate[]) => void
}): ConstructorParameters<typeof WaIncomingNodeCoordinator>[0]['runtime'] {
    const {
        logger,
        emitEvent,
        authClient,
        connectionManager,
        nodeOrchestrator,
        streamControl,
        mediaMessageBuildOptions,
        retryCoordinator,
        mediaRetryRequester,
        messageDispatch,
        sendNode,
        syncAppState,
        disconnect,
        clearStoredCredentials,
        getCurrentCredentials,
        handleClientDirtyBits,
        incomingMessageAckOptions,
        storeContactUsernames
    } = input

    return {
        handleStreamControlResult: streamControl.handleStreamControlResult,
        persistSuccessAttributes: (attributes) =>
            authClient.persistSuccessAttributes(attributes, { countsAsLogin: true }),
        emitSuccessNode: (node) => {
            connectionManager.markLoginSuccess()
            emitEvent('debug_connection_success', { node })
        },
        updateClockSkewFromSuccess: (serverUnixSeconds) =>
            connectionManager.updateClockSkewFromSuccess(serverUnixSeconds),
        shouldWarmupMediaConn: () =>
            !!(getCurrentCredentials()?.meJid && connectionManager.isConnected()),
        warmupMediaConn: async () => {
            await getClientMediaConn(mediaMessageBuildOptions, true)
        },
        persistRoutingInfo: (routingInfo) => authClient.persistRoutingInfo(routingInfo),
        tryResolvePendingNode: (node) => nodeOrchestrator.tryResolvePending(node),
        handleGenericIncomingNode: (node) => nodeOrchestrator.handleIncomingNode(node),
        handleIncomingIqSetNode: (node) => authClient.handleIncomingIqSet(node),
        handleLinkCodeNotificationNode: (node) => authClient.handleLinkCodeNotification(node),
        handleCompanionRegRefreshNotificationNode: (node) =>
            authClient.handleCompanionRegRefreshNotification(node),
        handleIncomingMessageNode: (node) =>
            handleIncomingMessageAck(node, incomingMessageAckOptions),
        sendNode,
        handleIncomingRetryReceipt: (node) => retryCoordinator.handleIncomingRetryReceipt(node),
        handleMediaRetryNotification: (node) => mediaRetryRequester.handleNotification(node),
        trackOutboundReceipt: (node) => retryCoordinator.trackOutboundReceipt(node),
        emitIncomingReceipt: (event) => emitEvent('receipt', event),
        emitIncomingPresence: (event) => emitEvent('presence', event),
        emitIncomingChatstate: (event) => emitEvent('chatstate', event),
        emitIncomingCall: (event) => emitEvent('call', event),
        getCurrentCredentials,
        emitIncomingFailure: (event) => emitEvent('stream_failure', event),
        emitIncomingErrorStanza: (event) => emitEvent('stanza_error', event),
        emitIncomingNotification: (event) => emitEvent('debug_notification', event),
        emitOfflineThreadMetadata: (event) => emitEvent('offline_thread_metadata', event),
        emitMexNotification: (event) => {
            storeContactUsernames(
                collectMexUsernameUpdates(event, getCurrentCredentials()?.meLid ?? null)
            )
            emitEvent('mex_notification', event)
        },
        emitRegistrationCode: (event) => emitEvent('mobile_registration_code', event),
        emitAccountTakeoverNotice: (event) => emitEvent('mobile_account_takeover_notice', event),
        emitGroupEvent: (event) => {
            // Register the cache mutation before emitting so a handler that
            // sends synchronously sees the fresh participants, not the stale ones.
            void messageDispatch.mutateGroupMetadataCacheFromGroupEvent(event).catch((error) => {
                logger.warn('failed to mutate group metadata cache from group event', {
                    action: event.action,
                    groupJid: event.groupJid,
                    contextGroupJid: event.contextGroupJid,
                    message: toError(error).message
                })
            })
            emitEvent('group', event)
        },
        emitBusinessEvent: (event) => emitEvent('business', event),
        emitPictureEvent: (event) => emitEvent('picture', event),
        emitUnhandledIncomingNode: (event) => emitEvent('debug_unhandled_stanza', event),
        syncAppState,
        stopComms: () => {
            void connectionManager.getComms()?.stopComms()
        },
        disconnect,
        clearStoredCredentials,
        parseDirtyBits: (nodes) => parseDirtyBits(nodes, logger),
        handleDirtyBits: (dirtyBits) => handleClientDirtyBits(dirtyBits)
    }
}

function createPassiveTasksRuntime(input: {
    readonly queryWithContext: (
        context: string,
        node: BinaryNode,
        timeoutMs?: number,
        contextData?: Readonly<Record<string, unknown>>,
        options?: { readonly useSystemId?: boolean }
    ) => Promise<BinaryNode>
    readonly authClient: WaAuthClient
    readonly nodeOrchestrator: WaNodeOrchestrator
    readonly receiptQueue: WaReceiptQueue
    readonly getCurrentCredentials: () => ReturnType<WaAuthClient['getCurrentCredentials']>
    readonly abPropsCoordinator: WaAbPropsCoordinator
    readonly offlineResume: WaOfflineResumeCoordinator
    readonly presenceCoordinator: WaOwnPresenceCoordinator
    readonly isIdentityUploadOwed: () => boolean | Promise<boolean>
}): ConstructorParameters<typeof WaPassiveTasksCoordinator>[0]['runtime'] {
    const {
        queryWithContext,
        authClient,
        nodeOrchestrator,
        receiptQueue,
        getCurrentCredentials,
        abPropsCoordinator,
        offlineResume,
        presenceCoordinator,
        isIdentityUploadOwed
    } = input

    return {
        queryWithContext,
        getCurrentCredentials,
        persistServerHasPreKeys: (serverHasPreKeys) =>
            authClient.persistServerHasPreKeys(serverHasPreKeys),
        sendNodeDirect: (node) => nodeOrchestrator.sendNode(node),
        takeDanglingReceipts: () => receiptQueue.take(),
        requeueDanglingReceipt: (node) => receiptQueue.enqueue(node),
        shouldQueueDanglingReceipt: (node, error) => receiptQueue.shouldQueue(node, error),
        syncAbProps: () => abPropsCoordinator.sync(),
        waitForAbPropsSync: () => abPropsCoordinator.waitForSync(),
        getAbPropNumber: (name) => abPropsCoordinator.getConfigValue<number>(name),
        waitForOfflineDeliveryEnd: () => offlineResume.waitForCompletion(),
        isIdentityUploadOwed,
        sendInitialPresence: () => presenceCoordinator.sendInitial()
    }
}

export function buildWaClientDependencies(input: {
    readonly base: WaClientBase
    readonly runtime: WaClientBuildRuntime
}): WaClientDependencies {
    const { base, runtime } = input
    const { options, logger, sessionStore } = base

    const receiptQueue = new WaReceiptQueue()

    let connectionManager: WaConnectionManager | null = null
    let passiveTasks: WaPassiveTasksCoordinator | null = null
    let mediaConnCacheFallback: WaMediaConn | null = null
    let awaitServerRestartAfterPairing: () => void = () => undefined

    const serverClock = createServerClock(() => connectionManager?.getClockSkewMs() ?? null)

    const nodeTransport = new WaNodeTransport(logger)
    const nodeOrchestrator = new WaNodeOrchestrator({
        sendNode: async (node) => nodeTransport.sendNode(node),
        logger,
        defaultTimeoutMs: options.nodeQueryTimeoutMs,
        hostDomain: WA_DEFAULTS.HOST_DOMAIN,
        mobileIqIdFormat: () => isMobilePrimary()
    })
    const keepAlive = new WaKeepAlive({
        logger,
        nodeOrchestrator,
        getComms: () => connectionManager?.getComms() ?? null,
        intervalMs: options.keepAliveIntervalMs,
        getIntervalMs: () =>
            abPropsCoordinator.getConfigValue<number>('heartbeat_interval_s') * 1_000,
        timeoutMs: options.deadSocketTimeoutMs,
        hostDomain: WA_DEFAULTS.HOST_DOMAIN,
        onClockSkewMs: (clockSkewMs) => connectionManager?.setClockSkewMs(clockSkewMs, 'keepalive')
    })

    const mediaTransfer = new WaMediaTransferClient({
        logger,
        defaultTimeoutMs: options.mediaTimeoutMs,
        defaultUploadAgent: toProxyAgent(options.proxy?.mediaUpload),
        defaultDownloadAgent: toProxyAgent(options.proxy?.mediaDownload),
        skipMacVerification: options.dangerous?.disableMediaMacVerification
    })
    const linkPreviewOptions = options.linkPreview ?? {}
    const linkPreviewFetcher =
        linkPreviewOptions.fetcher ??
        createDefaultLinkPreviewFetcher({
            mediaTransfer,
            userAgent: linkPreviewOptions.userAgent,
            fetchTimeoutMs: linkPreviewOptions.fetchTimeoutMs,
            maxHtmlBytes: linkPreviewOptions.maxHtmlBytes,
            maxThumbnailBytes: linkPreviewOptions.maxThumbnailBytes,
            allowPrivateHosts: linkPreviewOptions.allowPrivateHosts,
            proxy: linkPreviewOptions.proxy ?? options.proxy?.linkPreview
        })
    const createLinkPreviewResolver =
        (surface?: WaLinkPreviewSurface) => (content: WaSendTextMessage) =>
            resolveLinkPreview(content.text, content.linkPreview, {
                logger,
                mediaTransfer,
                getMediaConn: () => getClientMediaConn(mediaMessageBuildOptions),
                fetcher: linkPreviewFetcher,
                options: linkPreviewOptions,
                serverClock,
                surface
            })
    const mediaMessageBuildOptions: WaMediaMessageOptions = {
        logger,
        mediaTransfer,
        iqTimeoutMs: options.iqTimeoutMs,
        queryWithContext: runtime.queryWithContext,
        getMediaConnCache: () => {
            if (connectionManager) {
                return connectionManager.getMediaConnCache()
            }
            return mediaConnCacheFallback
        },
        setMediaConnCache: (mediaConn) => {
            mediaConnCacheFallback = mediaConn
            connectionManager?.setMediaConnCache(mediaConn)
        },
        serverClock,
        media: options.media,
        linkPreviewResolver: createLinkPreviewResolver()
    }

    const messageClient = new WaMessageClient({
        logger,
        sendNode: runtime.sendNode,
        query: runtime.query,
        defaultAckTimeoutMs: options.messageAckTimeoutMs,
        defaultMaxAttempts: options.messageMaxAttempts,
        defaultRetryDelayMs: options.messageRetryDelayMs
    })
    const senderKeyManager = new SenderKeyManager(sessionStore.senderKey, {
        getFutureMessagesMax: () =>
            abPropsCoordinator.getConfigValue('web_signal_future_messages_max'),
        skipSignatureVerification: options.dangerous?.disableSenderKeySignatureVerification
    })
    const pqPolicy = createSignalPqPolicy(
        (name) => abPropsCoordinator.getConfigValue<boolean>(name),
        sessionStore.preKey
    )
    const signalProtocol = new SignalProtocol(
        {
            signal: sessionStore.signal,
            preKey: sessionStore.preKey,
            session: sessionStore.session,
            identity: sessionStore.identity
        },
        logger
    )
    const signalSystemQuery: WaClientBuildRuntime['query'] = (node, timeoutMs) =>
        runtime.query(node, timeoutMs, { useSystemId: true })

    const signalDigestSync = new SignalDigestSyncApi({
        logger,
        query: signalSystemQuery,
        signalStore: sessionStore.signal,
        preKeyStore: sessionStore.preKey,
        defaultTimeoutMs: options.signalFetchKeyBundlesTimeoutMs
    })
    const generateUsyncSid = createUsyncSidGenerator()
    const signalDeviceSync = new SignalDeviceSyncApi({
        logger,
        query: runtime.query,
        deviceListStore: sessionStore.deviceList,
        defaultTimeoutMs: options.signalFetchKeyBundlesTimeoutMs,
        generateSid: generateUsyncSid
    })
    const signalIdentitySync = new SignalIdentitySyncApi({
        logger,
        query: signalSystemQuery,
        identityStore: sessionStore.identity,
        defaultTimeoutMs: options.signalFetchKeyBundlesTimeoutMs
    })
    const signalRotateKey = new SignalRotateKeyApi({
        logger,
        query: signalSystemQuery,
        signalStore: sessionStore.signal,
        defaultTimeoutMs: options.signalFetchKeyBundlesTimeoutMs
    })
    const signalSessionSync = new SignalSessionSyncApi({
        logger,
        query: signalSystemQuery,
        defaultTimeoutMs: options.signalFetchKeyBundlesTimeoutMs
    })

    const authClient = new WaAuthClient(
        {
            deviceBrowser: options.deviceBrowser,
            deviceOsDisplayName: options.deviceOsDisplayName,
            deviceOsVersion: options.deviceOsVersion,
            devicePlatform: options.devicePlatform,
            requireFullSync: options.history?.requireFullSync ?? options.requireFullSync,
            version: options.version,
            dangerous: options.dangerous,
            mobileTransport: options.mobileTransport,
            noisePq: options.noisePq
        },
        {
            logger,
            authStore: sessionStore.auth,
            signalStore: sessionStore.signal,
            preKeyStore: sessionStore.preKey,
            socket: {
                sendNode: runtime.sendNode,
                query: runtime.query
            },
            isConnected: () => connectionManager?.isConnected() ?? false,
            callbacks: {
                onQr: (qr, ttlMs) => runtime.emitEvent('auth_qr', { qr, ttlMs }),
                onPairingCode: (code) => runtime.emitEvent('auth_pairing_code', { code }),
                onPairingRefresh: (forceManual) =>
                    runtime.emitEvent('auth_pairing_required', { forceManual }),
                onPaired: (credentials) => {
                    runtime.emitEvent('auth_paired', { credentials })
                    awaitServerRestartAfterPairing()
                },
                onError: (error) => runtime.handleError(error),
                onPasskeyRequired: (hasSigner) =>
                    runtime.emitEvent('auth_passkey_required', { hasSigner }),
                signPasskeyAssertion: options.signPasskeyAssertion
            }
        }
    )

    const getCurrentCredentials = authClient.getCurrentCredentials.bind(authClient)

    const isMobilePrimary = (): boolean =>
        options.mobileTransport !== undefined || Boolean(getCurrentCredentials()?.deviceInfo)

    const isHostedPrimary = (): boolean =>
        isMobilePrimary() && isHostedAdvAccount(getCurrentCredentials())

    const contactUsernames = createContactUsernameWriter({
        contactStore: sessionStore.contacts,
        persistContact: runtime.persistContact,
        flushContacts: runtime.flushContacts,
        logger
    })
    const storeContactUsernames = contactUsernames.write

    const groupCoordinator = createGroupCoordinator({
        queryWithContext: runtime.queryWithContext,
        mexSocket: { query: runtime.query },
        storeContactUsernames
    })

    const newsletterCoordinator = createNewsletterCoordinator({
        mexSocket: { query: runtime.query },
        sendNode: runtime.sendNode,
        publishMessageNode: (node, opts) => messageDispatch.publishMessageNode(node, opts),
        queryWithContext: runtime.queryWithContext,
        generateStanzaId: () => messageDispatch.generateOutgoingMessageId(),
        mediaTransfer,
        getMediaConn: () => getClientMediaConn(mediaMessageBuildOptions),
        linkPreviewResolver: createLinkPreviewResolver('newsletter'),
        getAbPropString: (name) => abPropsCoordinator.getConfigValue<string>(name),
        logger
    })

    const privacyCoordinator = createPrivacyCoordinator({
        logger,
        contactStore: sessionStore.contacts,
        isUsernamePrivacyListIdentifierEnabled: () =>
            abPropsCoordinator.getConfigValue<boolean>(
                'username_contact_privacy_setting_allow_uncontact_set_enable'
            ),
        queryWithContext: runtime.queryWithContext,
        resolveUserJidPair: (userJid) => signalDeviceSync.resolveUserJidPair(userJid),
        getSelfLid: () => getCurrentCredentials()?.meLid ?? null,
        emitPrivacy: (event) => runtime.emitEvent('privacy', event)
    })

    const smbSessionCoordinator = new WaSmbSessionCoordinator({
        logger,
        authClient,
        queryWithContext: runtime.queryWithContext,
        sendNode: runtime.sendNode,
        isMobilePrimary
    })

    const graphProxy =
        options.proxy?.graph ??
        options.proxy?.ws ??
        options.proxy?.mediaUpload ??
        options.proxy?.mediaDownload

    const businessCoordinator = createBusinessCoordinator({
        smbSession: smbSessionCoordinator,
        isOwnJid: (jid) => {
            const credentials = getCurrentCredentials()
            return isOwnAccountJid(jid, credentials?.meJid, credentials?.meLid)
        },
        isConnected: () => connectionManager?.isConnected() ?? false,
        catalogGraph: new WaMetaGraphClient({
            logger,
            proxy: graphProxy,
            headers: { accept: 'application/json' },
            timeoutMs: WA_CATALOG.QUERY_TIMEOUT_MS,
            maxResponseBytes: WA_CATALOG.MAX_RESPONSE_BYTES
        }),
        queryWithContext: runtime.queryWithContext,
        mediaTransfer,
        getMediaConn: () => getClientMediaConn(mediaMessageBuildOptions),
        logger,
        generateSid: generateUsyncSid
    })

    const emailCoordinator = createEmailCoordinator({
        queryWithContext: runtime.queryWithContext
    })

    const retryTracker = createOutboundRetryTracker({
        retryStore: sessionStore.retry,
        logger
    })
    const sessionResolver = createSignalSessionResolver({
        signalProtocol,
        sessionStore: sessionStore.session,
        identityStore: sessionStore.identity,
        signalIdentitySync,
        signalSessionSync,
        logger,
        pqPolicy,
        toSessionJid: (jid) => {
            const credentials = getCurrentCredentials()
            return canonicalizeOwnHostedJid(jid, credentials?.meJid, credentials?.meLid)
        }
    })
    const fanoutResolver = createDeviceFanoutResolver({
        signalDeviceSync,
        getCurrentCredentials,
        logger,
        isHostedPrimary
    })
    const groupMetadataCache = createGroupMetadataCache({
        groupMetadataStore: sessionStore.groupMetadata,
        queryGroupMetadata: async (groupJid) => {
            const metadata = await groupCoordinator.queryGroupMetadata(groupJid)
            const participantJids = new Array<string>(metadata.participants.length)
            for (let index = 0; index < metadata.participants.length; index += 1) {
                participantJids[index] = metadata.participants[index].jid
            }
            return {
                participants: participantJids,
                ephemeral: metadata.ephemeral,
                ephemeralTrigger: metadata.ephemeralTrigger
            }
        },
        logger
    })

    const trustedContactToken = new WaTrustedContactTokenCoordinator({
        logger,
        store: sessionStore.privacyToken,
        runtime: {
            queryWithContext: runtime.queryWithContext,
            emitEvent: runtime.emitEvent,
            getCurrentCredentials
        },
        serverClock,
        durationS: options.privacyToken?.tcTokenDurationS,
        numBuckets: options.privacyToken?.tcTokenNumBuckets,
        senderDurationS: options.privacyToken?.tcTokenSenderDurationS,
        senderNumBuckets: options.privacyToken?.tcTokenSenderNumBuckets,
        maxDurationS: options.privacyToken?.tcTokenMaxDurationS,
        getConfigOverrides: () => ({
            durationS: abPropsCoordinator.getConfigValue<number>('tctoken_duration'),
            numBuckets: abPropsCoordinator.getConfigValue<number>('tctoken_num_buckets'),
            senderDurationS: abPropsCoordinator.getConfigValue<number>('tctoken_duration_sender'),
            senderNumBuckets: abPropsCoordinator.getConfigValue<number>(
                'tctoken_num_buckets_sender'
            )
        })
    })

    const abPropsCoordinator = new WaAbPropsCoordinator({
        logger,
        runtime: {
            queryWithContext: runtime.queryWithContext
        }
    })

    let messageDispatch!: WaMessageDispatchCoordinator

    const appStateSyncKeyProtocol = createAppStateSyncKeyProtocol({
        publishProtocolMessageToDevice: (deviceJid, protocolMessage, opts) =>
            messageDispatch.publishProtocolMessageToDevice(deviceJid, protocolMessage, opts),
        fanoutResolver,
        getCurrentCredentials,
        logger
    })

    messageDispatch = new WaMessageDispatchCoordinator({
        logger,
        emitMessageSend: (event) => runtime.emitEvent('message_send', event),
        messageClient,
        retryTracker,
        sessionResolver,
        fanoutResolver,
        groupMetadataCache,
        appStateSyncKeyProtocol,
        buildMessageContent: async (content, ctx) =>
            buildMediaMessageContent(mediaMessageBuildOptions, content, ctx),
        senderKeyManager,
        signalProtocol,
        signalStore: sessionStore.signal,
        sessionStore: sessionStore.session,
        identityStore: sessionStore.identity,
        deviceListStore: sessionStore.deviceList,
        threadStore: sessionStore.threads,
        chatMetadataStore: sessionStore.chatMetadata,
        signalDeviceSync,
        messageSecretStore: sessionStore.messageSecret,
        persistAllMessageSecrets: options.addons?.persistAllSecrets === true,
        getCurrentCredentials,
        resolvePrivacyTokenNode: (recipientJid) =>
            trustedContactToken.resolveTokenForMessage(recipientJid),
        onDirectMessageSent: (recipientJid) => {
            trustedContactToken.maybeIssueSenderToken(recipientJid).catch((err) =>
                logger.warn('sender token issue failed', {
                    to: recipientJid,
                    message: toError(err).message
                })
            )
        },
        sendNewsletterMessage: (newsletterJid, content, sendOptions, contextInfo) =>
            newsletterCoordinator.send(newsletterJid, content, {
                stanzaId: sendOptions.id,
                contextInfo,
                additionalAttributes: sendOptions.additionalAttributes
            }),
        getIcdcHashLength: () => abPropsCoordinator.getConfigValue('md_icdc_hash_length'),
        mobileMessageIdFormat: isMobilePrimary,
        isHostedPrimary,
        isCoexSenderIntentEnabled: () =>
            abPropsCoordinator.getConfigValue<boolean>('backfill_supports_coex_companion'),
        serverClock
    })

    const presenceCoordinator = createPresenceCoordinator({
        markOnlineOnConnect: options.markOnlineOnConnect ?? false,
        sendNode: (node) => nodeOrchestrator.sendNode(node, false),
        getCurrentCredentials,
        resolvePrivacyTokenNode: (jid) => trustedContactToken.resolveReceiverTokenNode(jid)
    })

    const peerDataOperation = createPeerDataOperationRequester({
        logger,
        publishProtocolMessageToDevice: (deviceJid, protocolMessage, opts) =>
            messageDispatch.publishProtocolMessageToDevice(deviceJid, protocolMessage, opts),
        getCurrentCredentials,
        generateOutgoingMessageId: () => messageDispatch.generateOutgoingMessageId(),
        subscribeToProtocolMessage: runtime.subscribeProtocolMessage
    })

    const mediaRetryRequester = createMediaRetryRequester({
        logger,
        sendNode: (node) => nodeOrchestrator.sendNode(node, false),
        getCurrentCredentials
    })

    const messageCoordinator = new WaMessageCoordinator({
        messageDispatch,
        mediaTransfer,
        mediaRetry: mediaRetryRequester,
        mediaUploadOptions: mediaMessageBuildOptions,
        logger,
        messageStore: sessionStore.messages,
        messageSecretStore: sessionStore.messageSecret,
        trustedContactToken,
        emitAddon: (event) => runtime.emitEvent('message_addon', event),
        mexSocket: { query: runtime.query },
        peerDataOperation,
        isGroupHistorySendEnabled: () =>
            abPropsCoordinator.getConfigValue<boolean>('group_history_send'),
        getAbPropNumber: (name) => abPropsCoordinator.getConfigValue<number>(name),
        getOwnJids: () => {
            const credentials = getCurrentCredentials()
            return [credentials?.meLid, credentials?.meJid]
        }
    })

    const retryCoordinator = new WaRetryCoordinator({
        logger,
        retryStore: sessionStore.retry,
        signalStore: sessionStore.signal,
        preKeyStore: sessionStore.preKey,
        sessionStore: sessionStore.session,
        senderKeyStore: sessionStore.senderKey,
        signalProtocol,
        sessionResolver,
        signalDeviceSync,
        messageClient,
        sendNode: runtime.sendNode,
        getCurrentCredentials,
        resolveUserIcdc: (userJid) => messageDispatch.resolveUserIcdc(userJid),
        resolvePrivacyTokenNode: (recipientJid) =>
            trustedContactToken.resolveTokenForMessage(recipientJid),
        // Placeholder resend asks the primary phone (a peer) for the plaintext.
        peerDataOperation,
        emitIncomingMessage: (event) => {
            void runtime
                .handleIncomingMessageEvent(event)
                .catch((err) => runtime.handleError(toError(err)))
        },
        isMobilePrimary,
        isHostedPrimary,
        getAbPropNumber: (name) => abPropsCoordinator.getConfigValue<number>(name),
        pqPolicy
    })

    const botCoordinator = createBotCoordinator({
        logger,
        queryWithContext: runtime.queryWithContext,
        buildMessageContent: async (content) =>
            buildMediaMessageContent(mediaMessageBuildOptions, content),
        sendMessage: (to, content, sendOptions) =>
            messageDispatch.sendMessage(to, content, sendOptions ?? {}),
        messageStore: sessionStore.messages,
        messageSecretStore: sessionStore.messageSecret,
        getCurrentCredentials,
        emitBotChunk: (event) => runtime.emitEvent('message_bot_chunk', event),
        generateSid: generateUsyncSid
    })

    const appStateSync = new WaAppStateSyncClient({
        logger,
        query: runtime.query,
        getCurrentMeJid: () => getCurrentCredentials()?.meJid,
        defaultTimeoutMs: options.appStateSyncTimeoutMs,
        store: sessionStore.appState,
        serverClock,
        onMissingKeys: async ({ keyIds }) => {
            await messageDispatch.requestAppStateSyncKeys(keyIds)
        },
        skipMacVerification: options.dangerous?.disableAppStateMacVerification,
        mobilePrimary: isMobilePrimary,
        isOwnAccountDevice: (deviceJid) => {
            const credentials = getCurrentCredentials()
            if (!credentials) return false
            return isOwnAccountJid(deviceJid, credentials.meJid, credentials.meLid)
        },
        sendKeyShare: (toDeviceJid, keys, missingKeyIds) =>
            messageDispatch.sendAppStateSyncKeyShare(toDeviceJid, keys, missingKeyIds),
        triggerSync: async () => {
            await runtime.syncAppState()
        }
    })

    // Persists a pushName change and re-broadcasts presence carrying it (how the
    // name reaches peers on primary connections), keeping the announced
    // availability. No-op when unchanged, which also collapses the app-state
    // echo of our own SettingPushName write.
    const applyOwnPushName = async (name: string): Promise<void> => {
        if (getCurrentCredentials()?.meDisplayName === name) {
            return
        }
        await authClient.persistSuccessAttributes({ meDisplayName: name })
        if (connectionManager?.isConnected()) {
            await presenceCoordinator.sendPushNameUpdate()
        }
    }

    const appStateMutations = new WaAppStateMutationCoordinator({
        logger,
        messageStore: sessionStore.messages,
        appStateSync,
        mediaTransfer,
        isConnected: () => connectionManager?.isConnected() ?? false,
        serverClock,
        emitSnapshotMutations: options.chatEvents?.emitSnapshotMutations === true,
        emitMutation: (event) => runtime.emitEvent('mutation', event),
        emitMutationSend: (event) => runtime.emitEvent('mutation_send', event),
        nctSaltSink: (salt) => trustedContactToken.handleNctSaltSync(salt),
        contactSink: runtime.persistContact,
        pushNameSink: (name) => {
            void applyOwnPushName(name).catch((error) =>
                logger.debug('apply own pushName from app-state sync failed', {
                    message: toError(error).message
                })
            )
        }
    })

    const profileCoordinator = createProfileCoordinator({
        queryWithContext: runtime.queryWithContext,
        generateSid: generateUsyncSid,
        mexSocket: { query: runtime.query },
        queryLidsByPhoneJids: (phoneJids) => signalDeviceSync.queryLidsByPhoneJids(phoneJids),
        mutations: appStateMutations,
        applyOwnPushName,
        resolvePrivacyTokenNode: (jid) => trustedContactToken.resolveReceiverTokenNode(jid),
        // WhatsApp Web's handleUsernameSync never deletes the own account's handle.
        storeContactUsernames: (updates) => {
            const credentials = getCurrentCredentials()
            storeContactUsernames(
                updates.filter(
                    (update) =>
                        update.username !== null ||
                        !isOwnAccountJid(update.jid, credentials?.meJid, credentials?.meLid)
                )
            )
        },
        logger
    })

    const statusCoordinator = createStatusCoordinator({
        appStateMutations,
        buildMessageContent: async (content) =>
            buildMediaMessageContent(mediaMessageBuildOptions, content),
        publishStatusMessage: (input) => messageDispatch.publishStatusMessage(input)
    })

    const broadcastListCoordinator = createBroadcastListCoordinator({
        appStateMutations,
        buildMessageContent: async (content) =>
            buildMediaMessageContent(mediaMessageBuildOptions, content),
        publishBroadcastListMessage: (input) => messageDispatch.publishBroadcastListMessage(input)
    })

    connectionManager = new WaConnectionManager({
        logger,
        options,
        authClient,
        keepAlive,
        nodeOrchestrator,
        nodeTransport,
        getPassiveTasks: () => passiveTasks,
        clearStoredCredentials: runtime.clearStoredState,
        onCommsLost: () => {
            runtime.emitEvent('connection', {
                status: 'close',
                reason: WA_DISCONNECT_REASONS.COMMS_STOPPED,
                code: null,
                isLogout: false,
                isNewLogin: false
            })
        },
        onPostPairReconnected: () => {
            runtime.emitEvent('connection', {
                status: 'open',
                reason: 'connected',
                code: null,
                isLogout: false,
                isNewLogin: true
            })
        }
    })

    if (mediaConnCacheFallback !== null) {
        connectionManager.setMediaConnCache(mediaConnCacheFallback)
    }
    awaitServerRestartAfterPairing = () => connectionManager?.awaitServerRestartAfterPairing()

    const disconnectWithClientSideEffects = async (
        reason: WaDisconnectReason,
        isLogout: boolean,
        code: WaConnectionCode | null
    ): Promise<void> => {
        abPropsCoordinator.reset()
        offlineResume.reset()
        privacyCoordinator.stopAccountSyncRefresh()
        await connectionManager?.disconnect()
        runtime.emitEvent('connection', {
            status: 'close',
            reason,
            code,
            isLogout,
            isNewLogin: false
        })
    }

    const connectWithClientSideEffects = async (reason: WaConnectionOpenReason): Promise<void> => {
        runtime.resumeIncomingEvents()
        await connectionManager?.connect(runtime.handleIncomingFrame)
        if (!authClient.getCurrentCredentials()?.meJid) {
            return
        }
        runtime.emitEvent('connection', {
            status: 'open',
            reason,
            code: null,
            isLogout: false,
            isNewLogin: false
        })
    }

    const clearStoredCredentialsWithClientSideEffects = async (): Promise<void> => {
        await connectionManager?.clearStoredCredentials()
    }

    const streamControl = createStreamControlHandler({
        logger,
        getComms: () => connectionManager?.getComms() ?? null,
        clearPendingQueries: (error) => nodeOrchestrator.clearPending(error),
        clearMediaConnCache: () => {
            mediaConnCacheFallback = null
            connectionManager?.setMediaConnCache(null)
        },
        disconnect: disconnectWithClientSideEffects,
        clearStoredCredentials: clearStoredCredentialsWithClientSideEffects,
        connect: connectWithClientSideEffects,
        handlePairingRestart: () => connectionManager?.handleServerRestartRequest() ?? false
    })

    const incomingMessageAckOptions: Parameters<typeof handleIncomingMessageAck>[1] = {
        logger,
        sendNode: runtime.sendNode,
        getMeJid: () => getCurrentCredentials()?.meJid,
        getMeLid: () => getCurrentCredentials()?.meLid,
        resolvePeerLidUserJid: async (pnUserJid) => {
            const snapshot = await sessionStore.deviceList.findByAnyUserJid(pnUserJid)
            const lidUserJid = [snapshot?.userJid, snapshot?.altUserJid].find(
                (candidate) => candidate !== undefined && isLidJid(candidate)
            )
            return lidUserJid ?? null
        },
        signalProtocol,
        senderKeyManager,
        onDecryptFailure: (context: WaRetryDecryptFailureContext, error: unknown) =>
            retryCoordinator.onDecryptFailure(context, error),
        requestPlaceholderResend: (context: WaRetryDecryptFailureContext) =>
            retryCoordinator.onUnavailableMessage(context),
        emitIncomingMessage: (event: WaIncomingMessageEvent) => {
            void runtime
                .handleIncomingMessageEvent(event)
                .catch((err) => runtime.handleError(toError(err)))
        },
        emitNewsletterMessageUpdate: (event) =>
            runtime.emitEvent('newsletter_message_update', event),
        emitUnavailableMessage: (event) => runtime.emitEvent('message_unavailable', event),
        emitUnhandledStanza: (event: WaIncomingUnhandledStanzaEvent) =>
            runtime.emitEvent('debug_unhandled_stanza', event),
        emitDecryptedPayload: (build: () => WaIncomingDecryptedPayloadEvent) => {
            // Built only if someone is subscribed: the payload carries a copy of
            // the plaintext and a redacted node, and this runs per `<enc>`.
            if (!runtime.hasEventListener('debug_decrypted_payload')) {
                return
            }
            runtime.emitEvent('debug_decrypted_payload', build())
        }
    }

    const handleClientDirtyBits = (dirtyBits: Parameters<typeof handleDirtyBits>[1]) =>
        handleDirtyBits(
            {
                logger,
                queryWithContext: runtime.queryWithContext,
                getCurrentCredentials,
                syncAppState: runtime.syncAppState,
                generateUsyncSid,
                syncAccountPrivacy: async () => {
                    await privacyCoordinator.refreshFromAccountSync()
                },
                emitBlocklist: (blocklist) => runtime.emitEvent('blocklist', blocklist),
                newsletterListSubscribed: () => newsletterCoordinator.listSubscribed()
            },
            dirtyBits
        )

    const offlineResume = new WaOfflineResumeCoordinator({
        logger,
        runtime: {
            sendNode: (node) => nodeOrchestrator.sendNode(node, false),
            emitOfflineResume: (event) => runtime.emitEvent('offline_resume', event)
        }
    })

    const incomingNode = new WaIncomingNodeCoordinator({
        logger,
        offlineResume,
        runtime: createIncomingNodeRuntime({
            logger,
            emitEvent: runtime.emitEvent,
            authClient,
            connectionManager,
            nodeOrchestrator,
            streamControl,
            mediaMessageBuildOptions,
            retryCoordinator,
            mediaRetryRequester,
            messageDispatch,
            sendNode: runtime.sendNode,
            syncAppState: runtime.syncAppState,
            disconnect: disconnectWithClientSideEffects,
            clearStoredCredentials: clearStoredCredentialsWithClientSideEffects,
            getCurrentCredentials,
            handleClientDirtyBits,
            incomingMessageAckOptions,
            storeContactUsernames
        })
    })

    incomingNode.registerIncomingHandler({
        tag: WA_NODE_TAGS.NOTIFICATION,
        subtype: WA_NOTIFICATION_TYPES.BUSINESS,
        prepend: true,
        handler: (node) => smbSessionCoordinator.handleNonceNode(node)
    })
    incomingNode.registerIncomingHandler({
        tag: WA_NODE_TAGS.INFO_BULLETIN,
        prepend: true,
        handler: (node) => smbSessionCoordinator.handleNonceNode(node)
    })

    incomingNode.registerIncomingHandler({
        tag: WA_NODE_TAGS.NOTIFICATION,
        subtype: WA_NOTIFICATION_TYPES.NEWSLETTER,
        prepend: true,
        // eslint-disable-next-line @typescript-eslint/require-await
        handler: async (node) => {
            const newsletterJid = node.attrs.from
            if (!newsletterJid || !isNewsletterJid(newsletterJid)) {
                return false
            }
            const firstChild = getFirstNodeChild(node)
            const childTag = firstChild?.tag
            const action: WaNewsletterEventAction =
                childTag === WA_NEWSLETTER_NOTIFICATION_TAGS.LIVE_UPDATES
                    ? 'live_updates'
                    : 'unknown'
            runtime.emitEvent('newsletter', {
                rawNode: node,
                stanzaId: node.attrs.id,
                chatJid: newsletterJid,
                stanzaType: node.attrs.type,
                offline: node.attrs.offline !== undefined,
                newsletterJid,
                action,
                subType: childTag
            })
            if (action === 'live_updates') {
                processNewsletterLiveUpdates(node, {
                    logger,
                    emitIncomingMessage: incomingMessageAckOptions.emitIncomingMessage,
                    emitNewsletterMessageUpdate:
                        incomingMessageAckOptions.emitNewsletterMessageUpdate,
                    emitUnhandledStanza: incomingMessageAckOptions.emitUnhandledStanza
                })
            }
            return false
        }
    })

    incomingNode.registerIncomingHandler({
        tag: WA_NODE_TAGS.NOTIFICATION,
        subtype: WA_NOTIFICATION_TYPES.ENCRYPT,
        prepend: true,
        handler: async (node) => {
            const firstChild = getFirstNodeChild(node)
            if (!firstChild) {
                return false
            }

            const childTag = firstChild.tag
            const hasCount = findNodeChild(node, 'count') !== undefined
            const hasPqCount = !hasCount && findNodeChild(node, WA_NODE_TAGS.PQ_COUNT) !== undefined

            // <pq_count value="N"/> – server post-quantum prekeys running low
            if (hasPqCount) {
                runtime.emitEvent('debug_notification', {
                    rawNode: node,
                    stanzaId: node.attrs.id,
                    chatJid: node.attrs.from,
                    stanzaType: WA_NOTIFICATION_TYPES.ENCRYPT,
                    offline: node.attrs.offline !== undefined,
                    notificationType: WA_NOTIFICATION_TYPES.ENCRYPT,
                    classification: 'core',
                    details: { firstChildTag: childTag }
                })

                const ackNode = buildAckNode({
                    kind: 'notification',
                    node,
                    includeType: false
                })
                await runtime.sendNode(ackNode)

                await passiveTasks?.handlePqPreKeyLowNotification().catch((error) => {
                    logger.warn('encrypt-pq-count: prekey replenish failed', {
                        message: toError(error).message
                    })
                })
                return true
            }

            // <count value="N"/> – server prekeys running low
            if (hasCount) {
                const ackNode = buildAckNode({
                    kind: 'notification',
                    node,
                    includeType: false
                })
                await runtime.sendNode(ackNode)

                const tasks = passiveTasks
                if (!tasks) {
                    logger.warn('encrypt-count: passive tasks not available')
                    return true
                }
                await tasks.handlePreKeyLowNotification().catch((error) => {
                    logger.warn('encrypt-count: prekey upload failed', {
                        message: toError(error).message
                    })
                })
                return true
            }

            // <digest/> – digest key sync
            if (childTag === 'digest') {
                const ackNode = buildAckNode({
                    kind: 'notification',
                    node,
                    includeType: false
                })
                await runtime.sendNode(ackNode)

                const tasks = passiveTasks
                if (!tasks) {
                    logger.warn('encrypt-digest: passive tasks not available')
                    return true
                }
                await tasks.handleDigestNotification().catch((error) => {
                    logger.warn('encrypt-digest: digest sync failed', {
                        message: toError(error).message
                    })
                })
                return true
            }

            // <identity/> – contact identity key changed
            if (childTag === 'identity') {
                const parsed = parseIdentityChangeNotification(node)
                if (!parsed) {
                    return false
                }

                const ackNode = buildAckNode({
                    kind: 'notification',
                    node,
                    includeType: false
                })
                await runtime.sendNode(ackNode)

                const address = parseSignalAddressFromJid(parsed.fromJid)

                if (address.device !== 0) {
                    logger.debug('identity-change: ignoring companion device', {
                        jid: parsed.fromJid
                    })
                    return true
                }

                const meJid = getCurrentCredentials()?.meJid
                if (meJid) {
                    const meUser = toUserJid(meJid)
                    const fromUser = toUserJid(parsed.fromJid)
                    if (meUser === fromUser) {
                        logger.error('self primary identity changed, disconnecting')
                        void connectionManager?.getComms()?.stopComms()
                        await disconnectWithClientSideEffects(
                            WA_DISCONNECT_REASONS.PRIMARY_IDENTITY_KEY_CHANGE,
                            true,
                            null
                        )
                        await clearStoredCredentialsWithClientSideEffects()
                        return true
                    }
                }

                const oldIdentity = await sessionStore.identity.getRemoteIdentity(address)

                if (oldIdentity) {
                    logger.info('identity-change: clearing session', {
                        jid: parsed.fromJid
                    })
                    await deleteSessionScopes(sessionStore.session, address)

                    const userJid = toUserJid(parsed.fromJid)
                    await trustedContactToken.reissueOnIdentityChange(userJid).catch((error) => {
                        logger.warn('identity-change: reissue tc token failed', {
                            message: toError(error).message
                        })
                    })
                }

                runtime.emitEvent('debug_notification', {
                    rawNode: node,
                    stanzaId: parsed.stanzaId,
                    chatJid: parsed.fromJid,
                    stanzaType: WA_NOTIFICATION_TYPES.ENCRYPT,
                    offline: node.attrs.offline !== undefined,
                    notificationType: WA_NOTIFICATION_TYPES.ENCRYPT,
                    classification: 'core',
                    details: {
                        kind: 'identity_change',
                        displayName: parsed.displayName,
                        lid: parsed.lid,
                        hadPreviousIdentity: !!oldIdentity
                    }
                })

                return true
            }

            return false
        }
    })

    incomingNode.registerIncomingHandler({
        tag: WA_NODE_TAGS.NOTIFICATION,
        subtype: WA_NOTIFICATION_TYPES.ACCOUNT_SYNC,
        prepend: true,
        /**
         * The stanza carries the changed `<category>` inline, but it is a
         * trigger only: the payload is a partial view, so the whole set is
         * refetched instead. Observer only - returning false keeps the
         * generic notification handler responsible for the ack and the
         * `debug_notification` emit, leaving wire behavior unchanged.
         */
        // eslint-disable-next-line @typescript-eslint/require-await
        handler: async (node) => {
            if (findNodeChild(node, WA_NODE_TAGS.PRIVACY)) {
                privacyCoordinator.scheduleAccountSyncRefresh()
            }
            const usernameEvent = parseOwnUsernameNotification(node)
            if (usernameEvent) {
                runtime.emitEvent('own_username', usernameEvent)
            }
            return false
        }
    })

    incomingNode.registerIncomingHandler({
        tag: WA_NODE_TAGS.NOTIFICATION,
        subtype: WA_NOTIFICATION_TYPES.DEVICES,
        prepend: true,
        handler: async (node) => {
            const parsed = parseDeviceNotification(node)
            if (!parsed) {
                return false
            }

            const ackNode = buildAckNode({
                kind: 'notification',
                node,
                includeType: false
            })
            await runtime.sendNode(ackNode)

            const userJid = toUserJid(parsed.fromJid)

            if (parsed.action === DEVICE_NOTIFICATION_ACTIONS.REMOVE) {
                const baseAddress = parseSignalAddressFromJid(parsed.fromJid)
                const credentials = getCurrentCredentials()
                for (const device of parsed.devices) {
                    const address = isHostedDeviceId(device.deviceId)
                        ? toSignalSessionAddress(
                              `${baseAddress.user}:${device.deviceId}@${baseAddress.server}`,
                              credentials?.meJid,
                              credentials?.meLid
                          )
                        : {
                              user: baseAddress.user,
                              server: baseAddress.server,
                              device: device.deviceId
                          }
                    await deleteSessionScopes(sessionStore.session, address).catch((error) => {
                        logger.warn('devices-notification: delete session failed', {
                            message: toError(error).message
                        })
                    })
                }
            }

            if (sessionStore.deviceList) {
                await sessionStore.deviceList.deleteUserDevices(userJid).catch((error) => {
                    logger.warn('devices-notification: invalidate cache failed', {
                        message: toError(error).message
                    })
                })
            }

            if (parsed.action === DEVICE_NOTIFICATION_ACTIONS.UPDATE) {
                signalDeviceSync.syncDeviceList([userJid]).catch((error) => {
                    logger.warn('devices-notification: sync device list failed', {
                        message: toError(error).message
                    })
                })
            }

            runtime.emitEvent('debug_notification', {
                rawNode: node,
                stanzaId: parsed.stanzaId,
                chatJid: parsed.fromJid,
                stanzaType: WA_NOTIFICATION_TYPES.DEVICES,
                offline: node.attrs.offline !== undefined,
                notificationType: WA_NOTIFICATION_TYPES.DEVICES,
                classification: 'core',
                details: {
                    kind: 'device_list_change',
                    action: parsed.action,
                    devices: parsed.devices
                }
            })

            return true
        }
    })

    incomingNode.registerIncomingHandler({
        tag: WA_NODE_TAGS.NOTIFICATION,
        subtype: WA_PRIVACY_TOKEN_NOTIFICATION_TYPE,
        prepend: true,
        handler: async (node) => {
            const fromJid = node.attrs.from ?? node.attrs.sender_lid
            if (!fromJid) {
                return false
            }
            const tokens = parsePrivacyTokenNotification(node)
            if (tokens.length === 0) {
                return false
            }
            await trustedContactToken.handleIncomingToken(fromJid, tokens)
            const ackNode = buildAckNode({
                kind: 'notification',
                node,
                typeOverride: WA_PRIVACY_TOKEN_NOTIFICATION_TYPE
            })
            await runtime.sendNode(ackNode)
            return true
        }
    })

    incomingNode.registerIncomingHandler({
        tag: WA_NODE_TAGS.NOTIFICATION,
        subtype: WA_NOTIFICATION_TYPES.SERVER,
        prepend: true,
        handler: async (node) => {
            const firstChild = getFirstNodeChild(node)
            if (!firstChild || firstChild.tag !== WA_NODE_TAGS.ABPROPS) {
                return false
            }
            const ackNode = buildAckNode({
                kind: 'notification',
                node,
                includeType: false
            })
            await runtime.sendNode(ackNode)
            abPropsCoordinator.sync()
            return true
        }
    })

    passiveTasks = new WaPassiveTasksCoordinator({
        logger,
        signalStore: sessionStore.signal,
        preKeyStore: sessionStore.preKey,
        signalDigestSync,
        signalRotateKey,
        runtime: createPassiveTasksRuntime({
            queryWithContext: runtime.queryWithContext,
            authClient,
            nodeOrchestrator,
            receiptQueue,
            getCurrentCredentials,
            abPropsCoordinator,
            offlineResume,
            presenceCoordinator,
            isIdentityUploadOwed: () => mobileCoordinator.isIdentityUploadOwed()
        }),
        mobilePrimary: isMobilePrimary,
        appStateSync,
        pqPolicy
    })

    const lowLevelCoordinator = createLowLevelCoordinator({
        logger,
        nodeOrchestrator,
        incomingNode,
        receiptQueue,
        isConnected: () => connectionManager?.isConnected() ?? false,
        defaultIqTimeoutMs: options.iqTimeoutMs
    })

    const coexGraphCoordinator = new WaCoexGraphCoordinator({
        logger,
        authClient,
        smbSession: smbSessionCoordinator,
        graphClient: new WaMetaGraphClient({ logger, proxy: graphProxy })
    })

    const mobileCoordinator = new WaMobileCoordinator({
        logger,
        authClient,
        messageDispatch,
        chatCoordinator: appStateMutations,
        deviceSync: signalDeviceSync,
        appStateStore: sessionStore.appState,
        queryWithContext: runtime.queryWithContext,
        emitEvent: runtime.emitEvent,
        registerIncomingHandler: (registration) =>
            incomingNode.registerIncomingHandler(registration),
        isMobilePrimary,
        isBusinessPrimary: () =>
            (options.mobileTransport?.deviceInfo ?? getCurrentCredentials()?.deviceInfo)
                ?.business === true,
        subscribeProtocolMessage: runtime.subscribeProtocolMessage,
        stores: sessionStore,
        waitForPassiveTasks: () => passiveTasks.whenIdle(),
        holdPrekeyWork: () => passiveTasks.holdPrekeyWork(),
        reconnect: async () => {
            await connectionManager?.restartComms()
        },
        persistence: options.companionHost?.persistence,
        includePem: options.companionHost?.includePem,
        coex: {
            graph: options.companionHost?.coex?.graph ?? coexGraphCoordinator,
            parsePairingInfo: options.companionHost?.coex?.parsePairingInfo,
            prekeyUploadRetry: options.companionHost?.coex?.prekeyUploadRetry
        },
        coexHistorySource:
            options.companionHost?.coexHistorySource ??
            createStoreCoexHistorySource({
                threads: sessionStore.threads,
                messages: sessionStore.messages
            }),
        uploadCoexHistoryBlob: async (deflated) => {
            const upload = await uploadMedia(mediaMessageBuildOptions, {
                source: deflated,
                cryptoType: 'md-msg-hist',
                uploadPath: MEDIA_UPLOAD_PATHS['md-msg-hist'],
                sidecar: false,
                logLabel: 'coex history blob upload'
            })
            return {
                directPath: upload.directPath,
                mediaKey: upload.mediaKey,
                fileSha256: upload.fileSha256,
                fileEncSha256: upload.fileEncSha256,
                fileLength: upload.fileLength
            }
        },
        now: () => serverClock.nowMs()
    })

    return {
        nodeTransport,
        nodeOrchestrator,
        keepAlive,
        mediaTransfer,
        mediaMessageBuildOptions,
        messageClient,
        senderKeyManager,
        signalProtocol,
        signalDigestSync,
        signalDeviceSync,
        signalIdentitySync,
        signalRotateKey,
        signalSessionSync,
        sessionResolver,
        authClient,
        messageDispatch,
        messageCoordinator,
        presenceCoordinator,
        retryCoordinator,
        appStateSync,
        chatCoordinator: appStateMutations,
        streamControl,
        incomingNode,
        lowLevelCoordinator,
        passiveTasks,
        groupCoordinator,
        statusCoordinator,
        broadcastListCoordinator,
        newsletterCoordinator,
        privacyCoordinator,
        profileCoordinator,
        businessCoordinator,
        botCoordinator,
        emailCoordinator,
        receiptQueue,
        connectionManager,
        trustedContactToken,
        abPropsCoordinator,
        peerDataOperation,
        mobileCoordinator,
        coexGraphCoordinator,
        smbSessionCoordinator,
        isMobilePrimary,
        isHostedPrimary,
        contactUsernames
    }
}
