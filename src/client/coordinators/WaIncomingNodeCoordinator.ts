import type { WaAuthCredentials, WaSuccessPersistAttributes } from '@auth/types'
import type { WaOfflineResumeCoordinator } from '@client/coordinators/WaOfflineResumeCoordinator'
import { parseChatstateNode } from '@client/events/chatstate'
import type { WaDirtyBit } from '@client/events/dirty'
import {
    buildInboundAck,
    createIncomingBaseEvent,
    createIncomingBusinessNotificationHandler,
    createIncomingCallHandler,
    createIncomingFailureHandler,
    createIncomingGroupNotificationHandler,
    createIncomingNotificationHandler,
    createIncomingPictureNotificationHandler,
    createIncomingReceiptHandler,
    createIncomingRegistrationNotificationHandler,
    createInfoBulletinNotificationEvent,
    createUnhandledIncomingNodeEvent,
    sendSafeAck
} from '@client/events/incoming'
import { parseOfflineThreadMetadata } from '@client/events/offline'
import { parsePresenceNode } from '@client/events/presence'
import { parseSuccessStaticPqKey } from '@client/events/success'
import type {
    WaAccountTakeoverNoticeEvent,
    WaBusinessEvent,
    WaGroupEvent,
    WaIncomingCallEvent,
    WaIncomingChatstateEvent,
    WaIncomingErrorStanzaEvent,
    WaIncomingFailureEvent,
    WaIncomingNodeHandler,
    WaIncomingNodeHandlerRegistration,
    WaIncomingNotificationEvent,
    WaIncomingPresenceEvent,
    WaIncomingReceiptEvent,
    WaIncomingStanzaFilter,
    WaIncomingUnhandledStanzaEvent,
    WaMexNotificationEvent,
    WaOfflineThreadMetadataEvent,
    WaPictureEvent,
    WaRegistrationCodeEvent
} from '@client/types'
import type { Logger } from '@infra/log/types'
import {
    WA_IQ_TYPES,
    WA_MESSAGE_TAGS,
    WA_MESSAGE_TYPES,
    WA_NODE_TAGS,
    WA_NOTIFICATION_TYPES,
    WA_SIGNALING
} from '@protocol/constants'
import type { WaConnectionCode, WaDisconnectReason } from '@protocol/stream'
import {
    decodeNodeContentBase64OrBytes,
    findNodeChild,
    getNodeChildren,
    getNodeChildrenByTag
} from '@transport/node/helpers'
import {
    parseStreamControlNode,
    parseSuccessPersistAttributes,
    type WaStreamControlNodeResult
} from '@transport/stream/parse'
import type { BinaryNode } from '@transport/types'
import { parseOptionalInt, toError } from '@util/primitives'

interface WaIncomingNodeRuntime {
    readonly handleStreamControlResult: (result: WaStreamControlNodeResult) => Promise<void>
    readonly persistSuccessAttributes: (attributes: WaSuccessPersistAttributes) => Promise<void>
    readonly emitSuccessNode: (node: BinaryNode) => void
    readonly updateClockSkewFromSuccess: (serverUnixSeconds: number) => void
    readonly shouldWarmupMediaConn: () => boolean
    readonly warmupMediaConn: () => Promise<void>
    readonly persistRoutingInfo: (routingInfo: Uint8Array) => Promise<void>
    readonly tryResolvePendingNode: (node: BinaryNode) => boolean
    readonly handleGenericIncomingNode: (node: BinaryNode) => Promise<boolean>
    readonly handleIncomingIqSetNode: (node: BinaryNode) => Promise<boolean>
    readonly handleLinkCodeNotificationNode: (node: BinaryNode) => Promise<boolean>
    readonly handleCompanionRegRefreshNotificationNode: (node: BinaryNode) => Promise<boolean>
    readonly handleIncomingMessageNode: (node: BinaryNode) => Promise<boolean>
    readonly sendNode: (node: BinaryNode) => Promise<void>
    readonly handleIncomingRetryReceipt: (node: BinaryNode) => Promise<void>
    readonly handleMediaRetryNotification: (node: BinaryNode) => void
    readonly trackOutboundReceipt: (node: BinaryNode) => Promise<void>
    readonly emitIncomingReceipt: (event: WaIncomingReceiptEvent) => void
    readonly emitIncomingPresence: (event: WaIncomingPresenceEvent) => void
    readonly emitIncomingChatstate: (event: WaIncomingChatstateEvent) => void
    readonly emitIncomingCall: (event: WaIncomingCallEvent) => void
    readonly getCurrentCredentials: () => WaAuthCredentials | null
    readonly emitIncomingFailure: (event: WaIncomingFailureEvent) => void
    readonly emitIncomingErrorStanza: (event: WaIncomingErrorStanzaEvent) => void
    readonly emitIncomingNotification: (event: WaIncomingNotificationEvent) => void
    readonly emitOfflineThreadMetadata: (event: WaOfflineThreadMetadataEvent) => void
    readonly emitMexNotification: (event: WaMexNotificationEvent) => void
    readonly emitRegistrationCode: (event: WaRegistrationCodeEvent) => void
    readonly emitAccountTakeoverNotice: (event: WaAccountTakeoverNoticeEvent) => void
    readonly emitGroupEvent: (event: WaGroupEvent) => void
    readonly emitBusinessEvent: (event: WaBusinessEvent) => void
    readonly emitPictureEvent: (event: WaPictureEvent) => void
    readonly emitUnhandledIncomingNode: (event: WaIncomingUnhandledStanzaEvent) => void
    readonly syncAppState: () => Promise<void>
    readonly stopComms: () => void
    readonly disconnect: (
        reason: WaDisconnectReason,
        isLogout: boolean,
        code: WaConnectionCode | null
    ) => Promise<void>
    readonly clearStoredCredentials: () => Promise<void>
    readonly parseDirtyBits: (nodes: readonly BinaryNode[]) => readonly WaDirtyBit[]
    readonly handleDirtyBits: (dirtyBits: readonly WaDirtyBit[]) => Promise<void>
}

interface WaIncomingNodeCoordinatorOptions {
    readonly logger: Logger
    readonly runtime: WaIncomingNodeRuntime
    readonly offlineResume: WaOfflineResumeCoordinator
}

const INFO_BULLETIN_CHILD_TAGS = new Set<string>([
    'offline',
    'offline_preview',
    'priority_offline_complete',
    'tos',
    'thread_metadata',
    'client_expiration'
])

const FILTER_PROTECTED_TAGS = new Set<string>([WA_NODE_TAGS.SUCCESS, 'failure'])

export class WaIncomingNodeCoordinator {
    private readonly logger: Logger
    private readonly runtime: WaIncomingNodeRuntime
    private readonly offlineResume: WaOfflineResumeCoordinator
    private readonly nodeHandlerRegistry: Map<
        string,
        { readonly subtype?: string; readonly handler: WaIncomingNodeHandler }[]
    >
    private readonly stanzaFilters: WaIncomingStanzaFilter[]
    private mediaConnWarmupPromise: Promise<void> | null

    public constructor(options: WaIncomingNodeCoordinatorOptions) {
        this.logger = options.logger
        this.runtime = options.runtime
        this.offlineResume = options.offlineResume
        this.nodeHandlerRegistry = new Map()
        this.stanzaFilters = []
        this.registerDefaultIncomingHandlers()
        this.mediaConnWarmupPromise = null
    }

    public async handleIncomingNode(node: BinaryNode): Promise<void> {
        this.logger.trace('wa client incoming node', {
            tag: node.tag,
            id: node.attrs.id,
            type: node.attrs.type
        })
        if (node.attrs.offline !== undefined) {
            this.offlineResume.trackOfflineStanza()
        }
        const streamControlResult = parseStreamControlNode(node)
        if (streamControlResult) {
            await this.runtime.handleStreamControlResult(streamControlResult)
            return
        }
        if (await this.applyStanzaFilters(node)) {
            return
        }
        if (await this.handleSuccessNode(node)) {
            return
        }
        if (await this.handleInfoBulletinNode(node)) {
            return
        }
        const handled = await this.dispatchIncomingNode(node)
        if (handled) {
            return
        }
        // An unrouted status is answered before it is reported, so a throwing listener cannot skip it.
        if (node.tag === WA_NODE_TAGS.STATUS) {
            const ack = buildInboundAck(node)
            if (ack) {
                await sendSafeAck(this.logger, this.runtime.sendNode, ack)
            }
        }
        this.runtime.emitUnhandledIncomingNode(createUnhandledIncomingNodeEvent(node))
    }

    public registerIncomingStanzaFilter(filter: WaIncomingStanzaFilter): () => void {
        this.stanzaFilters.push(filter)
        return () => {
            const index = this.stanzaFilters.indexOf(filter)
            if (index !== -1) {
                this.stanzaFilters.splice(index, 1)
            }
        }
    }

    private async applyStanzaFilters(node: BinaryNode): Promise<boolean> {
        if (this.stanzaFilters.length === 0 || FILTER_PROTECTED_TAGS.has(node.tag)) {
            return false
        }
        const filterLogger = this.logger.child({ tag: node.tag, id: node.attrs.id })
        for (let i = 0; i < this.stanzaFilters.length; i += 1) {
            let verdict: boolean
            try {
                verdict = await this.stanzaFilters[i](node)
            } catch (error) {
                filterLogger.warn('incoming stanza filter threw', {
                    message: toError(error).message
                })
                continue
            }
            if (!verdict) {
                continue
            }
            filterLogger.trace('incoming stanza dropped by filter', {
                type: node.attrs.type,
                from: node.attrs.from
            })
            const ack = buildInboundAck(node)
            if (ack) {
                await sendSafeAck(this.logger, this.runtime.sendNode, ack)
            }
            return true
        }
        return false
    }

    public registerIncomingHandler(registration: WaIncomingNodeHandlerRegistration): () => void {
        const handlersByTag = this.nodeHandlerRegistry.get(registration.tag)
        const entry = {
            subtype: registration.subtype,
            handler: registration.handler
        }
        if (!handlersByTag) {
            this.nodeHandlerRegistry.set(registration.tag, [entry])
        } else if (registration.prepend) {
            handlersByTag.unshift(entry)
        } else {
            handlersByTag.push(entry)
        }
        return () => {
            this.unregisterIncomingHandler(registration)
        }
    }

    public unregisterIncomingHandler(registration: WaIncomingNodeHandlerRegistration): boolean {
        const handlersByTag = this.nodeHandlerRegistry.get(registration.tag)
        if (!handlersByTag || handlersByTag.length === 0) {
            return false
        }
        const index = handlersByTag.findIndex(
            (entry) =>
                entry.subtype === registration.subtype && entry.handler === registration.handler
        )
        if (index === -1) {
            return false
        }
        handlersByTag.splice(index, 1)
        if (handlersByTag.length === 0) {
            this.nodeHandlerRegistry.delete(registration.tag)
        }
        return true
    }

    private async dispatchIncomingNode(node: BinaryNode): Promise<boolean> {
        const handlersByTag = this.nodeHandlerRegistry.get(node.tag)
        const nodeSubtype = node.attrs.type

        if (node.tag === WA_MESSAGE_TAGS.RECEIPT) {
            if (handlersByTag && handlersByTag.length > 0) {
                for (const entry of handlersByTag) {
                    if (entry.subtype !== undefined && entry.subtype !== nodeSubtype) {
                        continue
                    }
                    if (await entry.handler(node)) {
                        if (!this.isRetryReceiptType(nodeSubtype)) {
                            this.runtime.tryResolvePendingNode(node)
                        }
                        return true
                    }
                }
            }
            return this.runtime.tryResolvePendingNode(node)
        }

        if (this.runtime.tryResolvePendingNode(node)) {
            return true
        }

        const genericHandled = await this.runtime.handleGenericIncomingNode(node)
        if (genericHandled) {
            return true
        }

        if (!handlersByTag || handlersByTag.length === 0) {
            return false
        }

        for (const entry of handlersByTag) {
            if (entry.subtype !== undefined && entry.subtype !== nodeSubtype) {
                continue
            }
            if (await entry.handler(node)) {
                return true
            }
        }
        return false
    }

    private isRetryReceiptType(type: string | undefined): boolean {
        return (
            type === WA_MESSAGE_TYPES.RECEIPT_TYPE_RETRY ||
            type === WA_MESSAGE_TYPES.RECEIPT_TYPE_ENC_REKEY_RETRY
        )
    }

    private registerDefaultIncomingHandlers(): void {
        const runtime = this.runtime

        this.registerIncomingHandler({
            tag: WA_NODE_TAGS.IQ,
            subtype: WA_IQ_TYPES.SET,
            handler: runtime.handleIncomingIqSetNode
        })
        this.registerIncomingHandler({
            tag: WA_NODE_TAGS.NOTIFICATION,
            handler: runtime.handleLinkCodeNotificationNode
        })
        this.registerIncomingHandler({
            tag: WA_NODE_TAGS.NOTIFICATION,
            subtype: WA_SIGNALING.COMPANION_REG_REFRESH_NOTIFICATION,
            handler: runtime.handleCompanionRegRefreshNotificationNode
        })
        this.registerIncomingHandler({
            tag: WA_NODE_TAGS.NOTIFICATION,
            subtype: WA_NOTIFICATION_TYPES.GROUP,
            handler: createIncomingGroupNotificationHandler({
                logger: this.logger,
                sendNode: runtime.sendNode,
                emitGroupEvent: runtime.emitGroupEvent,
                emitUnhandledStanza: runtime.emitUnhandledIncomingNode
            })
        })
        this.registerIncomingHandler({
            tag: WA_NODE_TAGS.NOTIFICATION,
            subtype: WA_NOTIFICATION_TYPES.BUSINESS,
            handler: createIncomingBusinessNotificationHandler({
                logger: this.logger,
                sendNode: runtime.sendNode,
                emitBusinessEvent: runtime.emitBusinessEvent,
                emitUnhandledStanza: runtime.emitUnhandledIncomingNode
            })
        })
        this.registerIncomingHandler({
            tag: WA_NODE_TAGS.NOTIFICATION,
            subtype: WA_NOTIFICATION_TYPES.PICTURE,
            handler: createIncomingPictureNotificationHandler({
                logger: this.logger,
                sendNode: runtime.sendNode,
                emitPictureEvent: runtime.emitPictureEvent,
                emitUnhandledStanza: runtime.emitUnhandledIncomingNode
            })
        })
        this.registerIncomingHandler({
            tag: WA_NODE_TAGS.NOTIFICATION,
            subtype: WA_NOTIFICATION_TYPES.REGISTRATION,
            handler: createIncomingRegistrationNotificationHandler({
                logger: this.logger,
                sendNode: runtime.sendNode,
                emitRegistrationCode: runtime.emitRegistrationCode,
                emitAccountTakeoverNotice: runtime.emitAccountTakeoverNotice
            })
        })
        this.registerIncomingHandler({
            tag: WA_NODE_TAGS.NOTIFICATION,
            handler: createIncomingNotificationHandler({
                logger: this.logger,
                sendNode: runtime.sendNode,
                emitIncomingNotification: runtime.emitIncomingNotification,
                emitMexNotification: runtime.emitMexNotification,
                emitUnhandledStanza: runtime.emitUnhandledIncomingNode,
                syncAppState: runtime.syncAppState,
                handleMediaRetryNotification: runtime.handleMediaRetryNotification
            })
        })
        this.registerIncomingHandler({
            tag: WA_MESSAGE_TAGS.MESSAGE,
            handler: runtime.handleIncomingMessageNode
        })
        this.registerIncomingHandler({
            tag: WA_NODE_TAGS.STATUS,
            handler: runtime.handleIncomingMessageNode
        })
        this.registerIncomingHandler({
            tag: WA_MESSAGE_TAGS.RECEIPT,
            handler: createIncomingReceiptHandler({
                logger: this.logger,
                sendNode: runtime.sendNode,
                handleIncomingRetryReceipt: runtime.handleIncomingRetryReceipt,
                trackOutboundReceipt: runtime.trackOutboundReceipt,
                emitIncomingReceipt: runtime.emitIncomingReceipt
            })
        })
        this.registerIncomingHandler({
            tag: WA_NODE_TAGS.PRESENCE,
            // eslint-disable-next-line @typescript-eslint/require-await
            handler: async (node) => {
                runtime.emitIncomingPresence({
                    ...createIncomingBaseEvent(node),
                    ...parsePresenceNode(node)
                })
                return true
            }
        })
        this.registerIncomingHandler({
            tag: WA_NODE_TAGS.CHATSTATE,
            // eslint-disable-next-line @typescript-eslint/require-await
            handler: async (node) => {
                const parsed = parseChatstateNode(node)
                if (!parsed) {
                    return false
                }
                runtime.emitIncomingChatstate({
                    ...createIncomingBaseEvent(node),
                    ...parsed
                })
                return true
            }
        })
        this.registerIncomingHandler({
            tag: WA_NODE_TAGS.CALL,
            handler: createIncomingCallHandler({
                logger: this.logger,
                sendNode: runtime.sendNode,
                emitIncomingCall: runtime.emitIncomingCall,
                getCurrentCredentials: runtime.getCurrentCredentials
            })
        })
        this.registerIncomingHandler({
            tag: 'failure',
            handler: createIncomingFailureHandler({
                logger: this.logger,
                emitIncomingFailure: runtime.emitIncomingFailure,
                stopComms: runtime.stopComms,
                disconnect: runtime.disconnect,
                clearStoredCredentials: runtime.clearStoredCredentials
            })
        })
        this.registerIncomingHandler({
            tag: WA_NODE_TAGS.ERROR,
            // eslint-disable-next-line @typescript-eslint/require-await
            handler: async (node) => {
                runtime.emitIncomingErrorStanza({
                    ...createIncomingBaseEvent(node),
                    code: parseOptionalInt(node.attrs.code),
                    text: node.attrs.text
                })
                return true
            }
        })
    }

    private async handleSuccessNode(node: BinaryNode): Promise<boolean> {
        if (node.tag !== WA_NODE_TAGS.SUCCESS) {
            return false
        }

        const persistAttributes: WaSuccessPersistAttributes = {
            ...parseSuccessPersistAttributes(node, (error) => {
                this.logger.warn('invalid companion_enc_static in success node', {
                    message: error.message
                })
            }),
            serverStaticPqKey: parseSuccessStaticPqKey(node.attrs.static_pq_key, (reason) => {
                this.logger.debug('ignoring invalid static_pq_key in success node', { reason })
            })
        }
        this.logger.info('received success node', {
            t: node.attrs.t,
            props: node.attrs.props,
            abprops: node.attrs.abprops,
            location: node.attrs.location,
            hasCompanionEncStatic: persistAttributes.companionEncStatic !== undefined,
            hasServerStaticPqKey: persistAttributes.serverStaticPqKey !== undefined,
            meLid: persistAttributes.meLid,
            meDisplayName: persistAttributes.meDisplayName
        })
        this.runtime.emitSuccessNode(node)
        if (persistAttributes.lastSuccessTs !== undefined) {
            this.runtime.updateClockSkewFromSuccess(persistAttributes.lastSuccessTs)
        }
        await this.runtime.persistSuccessAttributes(persistAttributes)
        this.scheduleMediaConnWarmup()
        return true
    }

    private scheduleMediaConnWarmup(): void {
        if (this.mediaConnWarmupPromise) {
            return
        }
        this.mediaConnWarmupPromise = (async () => {
            try {
                if (!this.runtime.shouldWarmupMediaConn()) {
                    return
                }
                await this.runtime.warmupMediaConn()
                this.logger.debug('post-login media_conn warmup completed')
            } catch (error) {
                this.logger.warn('post-login media_conn warmup failed', {
                    message: toError(error).message
                })
            } finally {
                this.mediaConnWarmupPromise = null
            }
        })()
    }

    /** Handles built-in bulletin children independently of private recovery-handler failures. */
    private async handleInfoBulletinNode(node: BinaryNode): Promise<boolean> {
        if (node.tag !== WA_NODE_TAGS.INFO_BULLETIN) {
            return false
        }
        let handled = false

        const children = getNodeChildren(node)
        const recoveryNonce = findNodeChild(node, 'recovery_nonce')
        let publicNode = node
        if (recoveryNonce && children.length > 1) {
            // Dispatch private recovery data separately before public bulletin events.
            try {
                await this.dispatchIncomingNode({ ...node, content: [recoveryNonce] })
            } catch (error) {
                this.logger.warn('recovery nonce dispatch failed', {
                    message: toError(error).message
                })
            }
            publicNode = {
                ...node,
                content: children.filter((child) => child.tag !== 'recovery_nonce')
            }
        }
        for (const child of children) {
            if (INFO_BULLETIN_CHILD_TAGS.has(child.tag)) {
                this.runtime.emitIncomingNotification(
                    createInfoBulletinNotificationEvent(publicNode, child.tag, {
                        count: parseOptionalInt(child.attrs.count),
                        message: parseOptionalInt(child.attrs.message),
                        receipt: parseOptionalInt(child.attrs.receipt),
                        notification: parseOptionalInt(child.attrs.notification),
                        t: parseOptionalInt(child.attrs.t)
                    })
                )
                if (child.tag === 'offline_preview') {
                    this.offlineResume.handleOfflinePreview(
                        parseOptionalInt(child.attrs.count) ?? 0
                    )
                }
                if (child.tag === 'offline') {
                    this.offlineResume.handleOfflineComplete(
                        parseOptionalInt(child.attrs.count) ?? 0
                    )
                }
                if (child.tag === 'thread_metadata') {
                    this.runtime.emitOfflineThreadMetadata(parseOfflineThreadMetadata(child))
                }
                handled = true
            }
        }

        const edgeRoutingNode = findNodeChild(node, WA_NODE_TAGS.EDGE_ROUTING)
        if (edgeRoutingNode) {
            const routingInfoNode = findNodeChild(edgeRoutingNode, WA_NODE_TAGS.ROUTING_INFO)
            if (routingInfoNode) {
                try {
                    const routingInfo = decodeNodeContentBase64OrBytes(
                        routingInfoNode.content,
                        `ib.${WA_NODE_TAGS.EDGE_ROUTING}.${WA_NODE_TAGS.ROUTING_INFO}`
                    )
                    await this.runtime.persistRoutingInfo(routingInfo)
                    this.logger.debug('updated routing info from info bulletin', {
                        byteLength: routingInfo.byteLength
                    })
                } catch (error) {
                    this.logger.warn('failed to process routing info from info bulletin', {
                        message: toError(error).message
                    })
                }
            }
            handled = true
        }

        const dirtyNodes = getNodeChildrenByTag(node, WA_NODE_TAGS.DIRTY)
        const dirtyBits = this.runtime.parseDirtyBits(dirtyNodes)
        if (dirtyBits.length > 0) {
            void this.runtime.handleDirtyBits(dirtyBits).catch((error) => {
                this.logger.warn('dirty bits sync failed', {
                    message: toError(error).message
                })
            })
            handled = true
        }
        if (publicNode !== node) {
            // The private nonce is consumed; report siblings only, without the nonce.
            if (!handled) {
                let dispatched = false
                try {
                    dispatched = await this.dispatchIncomingNode(publicNode)
                } catch (error) {
                    this.logger.warn('info bulletin sibling dispatch failed', {
                        message: toError(error).message
                    })
                }
                if (!dispatched) {
                    this.runtime.emitUnhandledIncomingNode(
                        createUnhandledIncomingNodeEvent(publicNode)
                    )
                }
            }
            return true
        }
        return handled
    }
}
