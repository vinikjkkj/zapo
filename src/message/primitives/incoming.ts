import type {
    WaIncomingDecryptedPayloadEvent,
    WaIncomingMessageEvent,
    WaIncomingMessageKey,
    WaIncomingNewsletterMessageUpdateEvent,
    WaIncomingUnavailableMessageEvent,
    WaIncomingUnhandledStanzaEvent,
    WaUnavailableMessageKind
} from '@client/types'
import type { Logger } from '@infra/log/types'
import { pickIncomingExpirationSeconds } from '@message/context-info'
import { unwrapDeviceSentMessage } from '@message/encode/device-sent'
import { unpadPkcs7 } from '@message/encode/padding'
import { processIncomingNewsletterMessage } from '@message/kinds/newsletter'
import { proto } from '@proto'
import { WA_MESSAGE_TAGS, WA_MESSAGE_TYPES, WA_NODE_TAGS } from '@protocol/constants'
import {
    canonicalizeOwnAccountJid,
    isBroadcastJid,
    isGroupJid,
    isGroupOrBroadcastJid,
    isNewsletterJid,
    isOwnAccountJid,
    isStatusBroadcastJid,
    isUserJid,
    parseJidFull,
    parseSignalAddressFromJid,
    resolveSelfLidReceiptJids,
    toUserJid
} from '@protocol/jid'
import { normalizeUsername } from '@protocol/username'
import type { WaRetryDecryptFailureContext } from '@retry/types'
import type { SenderKeyManager } from '@signal/group/SenderKeyManager'
import { toPqSessionAddress } from '@signal/session/pq-scope'
import type { SignalProtocol } from '@signal/session/SignalProtocol'
import type { SignalAddress } from '@signal/types'
import { buildAckNode, buildReceiptNode } from '@transport/node/builders/global'
import { decodeNodeContentBase64OrBytes, findNodeChild } from '@transport/node/helpers'
import type { BinaryNode } from '@transport/types'
import { longToNumber, parseOptionalInt, toError } from '@util/primitives'

interface WaIncomingMessageAckHandlerOptions {
    readonly logger: Logger
    readonly sendNode: (node: BinaryNode) => Promise<void>
    readonly getMeJid?: () => string | null | undefined
    readonly getMeLid?: () => string | null | undefined
    /**
     * LID user jid of a phone-number user when the mapping is at hand, for the `recipient` of a
     * `type="sender"` receipt; without it a phone number recipient stays one.
     */
    readonly resolvePeerLidUserJid?: (pnUserJid: string) => Promise<string | null>
    readonly signalProtocol?: SignalProtocol
    readonly senderKeyManager?: SenderKeyManager
    readonly onDecryptFailure?: (
        context: WaRetryDecryptFailureContext,
        error: unknown
    ) => Promise<boolean>
    /**
     * Asks the primary device for the plaintext of an `<unavailable/>` message.
     * Returns `true` when the request was queued.
     */
    readonly requestPlaceholderResend?: (context: WaRetryDecryptFailureContext) => boolean
    readonly emitIncomingMessage?: (event: WaIncomingMessageEvent) => void
    readonly emitNewsletterMessageUpdate?: (event: WaIncomingNewsletterMessageUpdateEvent) => void
    readonly emitUnavailableMessage?: (event: WaIncomingUnavailableMessageEvent) => void
    readonly emitUnhandledStanza?: (event: WaIncomingUnhandledStanzaEvent) => void
    readonly emitDecryptedPayload?: (build: () => WaIncomingDecryptedPayloadEvent) => void
}

interface MessageIdentityAttrs {
    readonly remoteJidAlt?: string
    readonly participantAlt?: string
    readonly senderUsername?: string
    readonly recipientJid?: string
    readonly recipientAlt?: string
    readonly recipientUsername?: string
    readonly pushName: string | undefined
}

// Addressing fields use conditional includes so they're absent (not own-undefined) when
// the source attr isn't present — the `...keyIdentity` spread then only injects defined
// keys into the event's `key`. `pushName` is destructured straight to the event top-level
// and stays present-as-undefined there.
function extractMessageIdentityAttrs(attrs: BinaryNode['attrs']): MessageIdentityAttrs {
    const rawRemoteJidAlt = attrs.sender_pn ?? attrs.sender_lid
    const rawParticipantAlt = attrs.participant_pn ?? attrs.participant_lid
    const rawRecipientAlt = attrs.peer_recipient_pn ?? attrs.peer_recipient_lid
    const rawRecipient = attrs.recipient
    const rawSenderUsername = attrs.participant_username ?? attrs.username
    const rawRecipientUsername = attrs.recipient_username ?? attrs.peer_recipient_username
    const senderUsername =
        rawSenderUsername !== undefined ? normalizeUsername(rawSenderUsername) : undefined
    const recipientUsername =
        rawRecipientUsername !== undefined ? normalizeUsername(rawRecipientUsername) : undefined
    return {
        ...(rawRemoteJidAlt ? { remoteJidAlt: toUserJid(rawRemoteJidAlt) } : {}),
        ...(rawParticipantAlt ? { participantAlt: toUserJid(rawParticipantAlt) } : {}),
        ...(senderUsername !== undefined ? { senderUsername } : {}),
        ...(rawRecipient ? { recipientJid: toUserJid(rawRecipient) } : {}),
        ...(rawRecipientAlt ? { recipientAlt: toUserJid(rawRecipientAlt) } : {}),
        ...(recipientUsername !== undefined ? { recipientUsername } : {}),
        pushName: attrs.notify
    }
}

type MessageKeyIdentity = Omit<MessageIdentityAttrs, 'pushName'>

/**
 * Self-authored 1:1 chat is the recipient, so its alternate addressing is the
 * `recipient*` attrs (the `sender*` attrs describe me). Promotes `recipientAlt`
 * to `remoteJidAlt` and drops the stale sender/recipient fields. Applied
 * whenever the stanza is self-authored 1:1, even when the chat itself did not
 * resolve: the sender attrs always describe the own account there, so letting
 * them through would address the message to the connection's own number.
 * `senderUsername` goes with them; the peer's is in `recipientUsername`.
 */
function promoteRecipientAddressing(identity: MessageKeyIdentity): MessageKeyIdentity {
    return {
        ...(identity.recipientAlt ? { remoteJidAlt: identity.recipientAlt } : {}),
        ...(identity.recipientUsername !== undefined
            ? { recipientUsername: identity.recipientUsername }
            : {})
    }
}

/**
 * Resolves the {@link WaIncomingMessageKey} for a decrypted stanza. `remoteJid`
 * is the chat: the `from`, or the recipient (`recipient` attr, then the
 * deviceSentMessage `destinationJid`) when the message is `fromMe`.
 */
function buildIncomingMessageKey(
    node: BinaryNode,
    sender: { readonly userJid: string; readonly device: number } | null,
    options: WaIncomingMessageAckHandlerOptions,
    destinationJid?: string
): { readonly key: WaIncomingMessageKey; readonly pushName: string | undefined } {
    const fromUserJid = node.attrs.from ? toUserJid(node.attrs.from) : node.attrs.from
    const isGroup = fromUserJid ? isGroupJid(fromUserJid) : false
    const isBroadcast = fromUserJid ? isBroadcastJid(fromUserJid) : false
    const fromMe = sender
        ? isOwnAccountJid(sender.userJid, options.getMeJid?.(), options.getMeLid?.())
        : false
    const isSelfSentDirect = fromMe && !isGroup && !isBroadcast
    const selfSentChat = isSelfSentDirect
        ? (node.attrs.recipient ?? destinationJid ?? undefined)
        : undefined
    const chatJid = selfSentChat ? toUserJid(selfSentChat) : fromUserJid
    const { pushName, ...identity } = extractMessageIdentityAttrs(node.attrs)
    const keyIdentity = isSelfSentDirect ? promoteRecipientAddressing(identity) : identity
    return {
        pushName,
        key: {
            remoteJid: chatJid ?? '',
            id: node.attrs.id ?? '',
            fromMe,
            isGroup,
            isBroadcast,
            isNewsletter: false,
            ...keyIdentity,
            senderDevice: sender?.device ?? 0,
            ...((isGroup || isBroadcast) && sender ? { participant: sender.userJid } : {})
        }
    }
}

function pickNextRetryCount(node: BinaryNode): number {
    const retryNode = findNodeChild(node, 'retry')
    const parsed = parseOptionalInt(retryNode?.attrs.count)
    if (!parsed || parsed < 1) {
        return 1
    }
    return parsed + 1
}

function buildIncomingEventRawNode(node: BinaryNode): BinaryNode {
    const nodeContent = node.content
    if (!Array.isArray(nodeContent) || nodeContent.length === 0) {
        return node
    }

    let children: BinaryNode[] | null = null
    for (let index = 0; index < nodeContent.length; index += 1) {
        const child = nodeContent[index]
        const shouldRedact =
            child.tag === WA_MESSAGE_TAGS.ENC &&
            (typeof child.content === 'string' || child.content instanceof Uint8Array)
        if (!shouldRedact) {
            if (children) {
                children.push(child)
            }
            continue
        }
        if (!children) {
            children = nodeContent.slice(0, index)
        }
        children.push({
            tag: child.tag,
            attrs: child.attrs
        })
    }
    if (!children) {
        return node
    }
    // Strip heavy encrypted payload from event snapshots to reduce retention.
    return {
        tag: node.tag,
        attrs: node.attrs,
        content: children
    }
}

/**
 * Resolves who authored a {@link proto.IWebMessageInfo}. The top-level
 * `participant` wins over `key.participant` - history sync carries the group
 * sender in the former and leaves the latter empty on a large share of records.
 * A self-sent group/broadcast message with neither falls back to this account,
 * preferring `originalSelfAuthorUserJidString` over `meJid` (the current account
 * user JID) so a message authored under a previous identity keeps its author.
 *
 * The participant fields are read whatever the thread type is, matching how
 * WhatsApp Web builds the author: only the self-sent fallback is gated on
 * group/broadcast. A 1:1 record normally carries neither, so this returns
 * `undefined` there and the caller supplies the thread JID instead.
 *
 * `threadJid` overrides `key.remoteJid` for carriers that know the thread out
 * of band, such as a group history bundle whose records may omit it.
 */
export function resolveWebMessageInfoAuthor(
    webMessageInfo: proto.IWebMessageInfo,
    meJid?: string | null,
    threadJid?: string
): string | undefined {
    const key = webMessageInfo.key ?? {}
    const chatJid = threadJid ?? key.remoteJid ?? undefined
    const isGroupOrBroadcast = chatJid ? isGroupJid(chatJid) || isBroadcastJid(chatJid) : false
    const rawSelfAuthor = webMessageInfo.originalSelfAuthorUserJidString ?? meJid ?? undefined
    const selfAuthor =
        key.fromMe === true && isGroupOrBroadcast && rawSelfAuthor
            ? toUserJid(rawSelfAuthor)
            : undefined
    return webMessageInfo.participant ?? key.participant ?? selfAuthor ?? undefined
}

/**
 * Rebuilds a `message` event from a recovered {@link proto.IWebMessageInfo}
 * (placeholder resend). `meJid` is the current account user JID, used as the
 * author fallback for self-sent group messages when the proto carries no
 * participant and no `originalSelfAuthorUserJidString`.
 */
export function buildRecoveredIncomingEvent(
    webMessageInfo: proto.IWebMessageInfo,
    meJid?: string | null
): WaIncomingMessageEvent {
    const key = webMessageInfo.key ?? {}
    const chatJid = key.remoteJid ?? undefined
    const fromMe = key.fromMe === true
    const isGroup = chatJid ? isGroupJid(chatJid) : false
    const isBroadcast = chatJid ? isBroadcastJid(chatJid) : false
    const participant = resolveWebMessageInfoAuthor(webMessageInfo, meJid)
    const pushName = webMessageInfo.pushName ?? undefined
    const rawSender = fromMe ? undefined : isGroup || isBroadcast ? participant : chatJid
    const sender = rawSender ? parseJidFull(rawSender) : null
    const senderDevice = sender?.address.device
    const timestampSeconds =
        webMessageInfo.messageTimestamp !== null && webMessageInfo.messageTimestamp !== undefined
            ? longToNumber(webMessageInfo.messageTimestamp)
            : undefined
    const stanzaId = key.id ?? undefined
    const message = webMessageInfo.message ?? undefined
    const expirationSeconds = pickIncomingExpirationSeconds(message)
    const rawNode: BinaryNode = {
        tag: WA_MESSAGE_TAGS.MESSAGE,
        attrs: {
            ...(stanzaId !== undefined ? { id: stanzaId } : {}),
            ...(chatJid !== undefined ? { from: chatJid } : {}),
            ...(participant !== undefined ? { participant } : {}),
            ...(pushName !== undefined ? { notify: pushName } : {})
        }
    }
    return {
        rawNode,
        key: {
            remoteJid: chatJid ?? '',
            id: stanzaId ?? '',
            fromMe,
            isGroup,
            isBroadcast,
            isNewsletter: false,
            ...(participant !== undefined ? { participant } : {}),
            senderDevice: senderDevice ?? 0
        },
        timestampSeconds,
        ...(expirationSeconds !== undefined ? { expirationSeconds } : {}),
        ...(pushName !== undefined ? { pushName } : {}),
        message
    }
}

function pickSenderKeyDistributionPayload(
    message: proto.IMessage
): { readonly groupId: string; readonly payload: Uint8Array } | null {
    const direct = pickDirectSenderKeyDistributionPayload(message)
    if (direct) {
        return direct
    }

    const nestedMessage = message.deviceSentMessage?.message ?? undefined
    if (nestedMessage) {
        return pickSenderKeyDistributionPayload(nestedMessage)
    }

    return null
}

function pickDirectSenderKeyDistributionPayload(
    message: proto.IMessage
): { readonly groupId: string; readonly payload: Uint8Array } | null {
    const senderKeyDistribution = message.senderKeyDistributionMessage
    if (
        senderKeyDistribution?.groupId &&
        senderKeyDistribution.axolotlSenderKeyDistributionMessage
    ) {
        return {
            groupId: senderKeyDistribution.groupId,
            payload: senderKeyDistribution.axolotlSenderKeyDistributionMessage
        }
    }

    const fastRatchetSenderKeyDistribution = message.fastRatchetKeySenderKeyDistributionMessage
    if (
        fastRatchetSenderKeyDistribution?.groupId &&
        fastRatchetSenderKeyDistribution.axolotlSenderKeyDistributionMessage
    ) {
        return {
            groupId: fastRatchetSenderKeyDistribution.groupId,
            payload: fastRatchetSenderKeyDistribution.axolotlSenderKeyDistributionMessage
        }
    }

    return null
}

function shouldEmitIncomingMessage(message: proto.IMessage): boolean {
    if (!pickDirectSenderKeyDistributionPayload(message)) {
        return true
    }
    const messageRecord = message as Record<string, unknown>
    for (const field in messageRecord) {
        if (
            field === 'senderKeyDistributionMessage' ||
            field === 'fastRatchetKeySenderKeyDistributionMessage' ||
            field === 'messageContextInfo' ||
            field === '$$unknownFieldCount'
        ) {
            continue
        }
        const value = messageRecord[field]
        if (value === null || value === undefined) {
            continue
        }
        return true
    }
    return false
}

async function sendRetryReceiptForDecryptFailure(
    node: BinaryNode,
    options: WaIncomingMessageAckHandlerOptions,
    error: unknown,
    encType: string
): Promise<boolean> {
    const stanzaId = node.attrs.id
    const from = node.attrs.from
    if (!stanzaId || !from) {
        return false
    }

    const retryContext: WaRetryDecryptFailureContext = {
        messageNode: node,
        stanzaId,
        from,
        participant: node.attrs.participant,
        recipient: node.attrs.recipient,
        t: node.attrs.t
    }

    if (options.onDecryptFailure) {
        return options.onDecryptFailure(retryContext, error)
    }

    const retryReceiptNode = buildReceiptNode({
        kind: 'retry',
        node,
        id: stanzaId,
        to: from,
        retryCount: pickNextRetryCount(node)
    })
    try {
        await options.sendNode(retryReceiptNode)
        options.logger.trace('sent retry receipt for undecryptable incoming message', {
            id: stanzaId,
            to: from,
            participant: retryReceiptNode.attrs.participant,
            encType
        })
        return true
    } catch (retryError) {
        options.logger.warn('failed to send retry receipt for incoming message', {
            id: stanzaId,
            from,
            participant: node.attrs.participant,
            encType,
            message: toError(retryError).message
        })
        return false
    }
}

interface DecryptEncNodeResult {
    readonly success: boolean
    readonly encType: string
    readonly error?: unknown
}

function processMsmsgEncNode(
    node: BinaryNode,
    encNode: BinaryNode,
    senderJid: string | undefined,
    options: WaIncomingMessageAckHandlerOptions
): DecryptEncNodeResult {
    try {
        const payload = decodeNodeContentBase64OrBytes(encNode.content, 'message.enc')
        const decoded = proto.MessageSecretMessage.decode(payload)
        if (!decoded.encIv || !decoded.encPayload) {
            options.logger.warn('msmsg payload missing encIv/encPayload', {
                id: node.attrs.id,
                from: node.attrs.from
            })
            options.emitUnhandledStanza?.({
                rawNode: buildIncomingEventRawNode(node),
                stanzaId: node.attrs.id,
                chatJid: node.attrs.from,
                stanzaType: node.attrs.type,
                offline: node.attrs.offline !== undefined,
                reason: 'message.msmsg.missing_payload'
            })
            return { success: false, encType: 'msmsg' }
        }
        const message: proto.IMessage = {
            secretEncryptedMessage: {
                encIv: decoded.encIv,
                encPayload: decoded.encPayload
            }
        }
        const sender = senderJid ? parseJidFull(senderJid) : null
        const { key, pushName } = buildIncomingMessageKey(
            node,
            sender ? { userJid: sender.userJid, device: sender.address.device } : null,
            options
        )
        options.emitIncomingMessage?.({
            rawNode: buildIncomingEventRawNode(node),
            key,
            stanzaType: node.attrs.type,
            offline: node.attrs.offline !== undefined,
            timestampSeconds: parseOptionalInt(node.attrs.t),
            pushName,
            message
        })
        return { success: true, encType: 'msmsg' }
    } catch (error) {
        options.logger.warn('failed to decode msmsg payload', {
            id: node.attrs.id,
            from: node.attrs.from,
            message: toError(error).message
        })
        options.emitUnhandledStanza?.({
            rawNode: buildIncomingEventRawNode(node),
            stanzaId: node.attrs.id,
            chatJid: node.attrs.from,
            stanzaType: node.attrs.type,
            offline: node.attrs.offline !== undefined,
            reason: 'message.msmsg.decode_failed'
        })
        return { success: false, encType: 'msmsg', error }
    }
}

/**
 * Hand a decrypted payload to the observer, before the library decodes it.
 *
 * Separate from the decrypt path in three ways that all matter. It hands over a
 * builder rather than an event, so the copy below is only paid where something
 * is subscribed. It swallows the observer's failures, because a listener that
 * throws would otherwise land in the decrypt `catch` and send a message that
 * decrypted perfectly into retry handling. And it copies the plaintext, because
 * the caller hands the same buffer to `decode` on the next line: an observer
 * that trimmed it in place would change the message the library delivers.
 */
function emitDecryptedPayload(
    node: BinaryNode,
    options: WaIncomingMessageAckHandlerOptions,
    encIndex: number,
    encType: string,
    plaintext: Uint8Array
): void {
    if (options.emitDecryptedPayload === undefined) {
        return
    }
    try {
        options.emitDecryptedPayload(() => ({
            rawNode: buildIncomingEventRawNode(node),
            stanzaId: node.attrs.id,
            chatJid: node.attrs.from,
            stanzaType: node.attrs.type,
            offline: node.attrs.offline !== undefined,
            encIndex,
            encType,
            plaintext: plaintext.slice()
        }))
    } catch (error) {
        options.logger.warn('decrypted payload observer threw', {
            id: node.attrs.id,
            encType,
            message: toError(error).message
        })
    }
}

async function decryptAndProcessEncNode(
    node: BinaryNode,
    encNode: BinaryNode,
    encType: string,
    encIndex: number,
    senderJid: string,
    options: WaIncomingMessageAckHandlerOptions,
    decrypt: (ciphertext: Uint8Array, senderAddress: SignalAddress) => Promise<Uint8Array>
): Promise<DecryptEncNodeResult> {
    const logContext = (): { id?: string; from?: string; participant?: string } => ({
        id: node.attrs.id,
        from: node.attrs.from,
        participant: node.attrs.participant
    })
    try {
        const senderAddress = parseSignalAddressFromJid(senderJid)
        const decryptedPayload = await decrypt(
            decodeNodeContentBase64OrBytes(encNode.content, 'message.enc'),
            senderAddress
        )
        const unpaddedPlaintext = unpadPkcs7(decryptedPayload)
        emitDecryptedPayload(node, options, encIndex, encType, unpaddedPlaintext)
        const decodedMessage = proto.Message.decode(unpaddedPlaintext)
        const message = unwrapDeviceSentMessage(decodedMessage) ?? decodedMessage
        const senderKeyDistribution = pickSenderKeyDistributionPayload(message)
        if (senderKeyDistribution && options.senderKeyManager) {
            try {
                await options.senderKeyManager.processSenderKeyDistributionPayload(
                    senderKeyDistribution.groupId,
                    senderAddress,
                    senderKeyDistribution.payload
                )
                options.logger.trace('processed incoming sender key distribution', {
                    ...logContext(),
                    groupId: senderKeyDistribution.groupId
                })
            } catch (error) {
                options.logger.warn('failed to process incoming sender key distribution', {
                    ...logContext(),
                    groupId: senderKeyDistribution.groupId,
                    message: toError(error).message
                })
            }
        }
        if (shouldEmitIncomingMessage(message)) {
            const { key, pushName } = buildIncomingMessageKey(
                node,
                {
                    userJid: `${senderAddress.user}@${senderAddress.server}`,
                    device: senderAddress.device
                },
                options,
                decodedMessage.deviceSentMessage?.destinationJid ?? undefined
            )
            const expirationSeconds = pickIncomingExpirationSeconds(message)
            options.emitIncomingMessage?.({
                rawNode: buildIncomingEventRawNode(node),
                key,
                stanzaType: node.attrs.type,
                offline: node.attrs.offline !== undefined,
                timestampSeconds: parseOptionalInt(node.attrs.t),
                ...(expirationSeconds !== undefined ? { expirationSeconds } : {}),
                pushName,
                message
            })
        }
        return { success: true, encType }
    } catch (error) {
        options.logger.warn('failed to decrypt incoming message', {
            ...logContext(),
            encType,
            message: toError(error).message
        })
        options.emitUnhandledStanza?.({
            rawNode: buildIncomingEventRawNode(node),
            stanzaId: node.attrs.id,
            chatJid: node.attrs.from,
            stanzaType: node.attrs.type,
            offline: node.attrs.offline !== undefined,
            reason: `message.decrypt_failed.${encType}`
        })
        return { success: false, encType, error }
    }
}

/**
 * Classifies a message stanza carrying `<unavailable/>`, or returns `null` when
 * it has none. Priority: bot, hosted, then the `type` attribute.
 */
export function resolveUnavailableMessageKind(node: BinaryNode): WaUnavailableMessageKind | null {
    const unavailable = findNodeChild(node, 'unavailable')
    if (!unavailable) {
        return null
    }
    if (findNodeChild(node, 'bot')) {
        return 'bot'
    }
    if (unavailable.attrs.hosted === 'true') {
        return 'hosted'
    }
    const type = unavailable.attrs.type
    switch (type) {
        case 'view_once':
        case 'sender_drop':
            return type
        default:
            return 'other'
    }
}

/**
 * `status@broadcast`, or a group status: a `<status>` from the group, or a
 * group `<message>` flagged with `<meta is_group_status="true">`.
 */
export function isStatusStanza(node: BinaryNode, from: string): boolean {
    if (isStatusBroadcastJid(from)) return true
    if (!isGroupJid(from)) return false
    return (
        node.tag === WA_NODE_TAGS.STATUS ||
        findNodeChild(node, 'meta')?.attrs.is_group_status === 'true'
    )
}

/** Class of an ack or nack: `status` only for a `<status>` stanza, a `<message>` always gets `message`. */
export function isStatusAck(node: BinaryNode): boolean {
    return node.tag === WA_NODE_TAGS.STATUS
}

function buildFallbackAck(
    node: BinaryNode,
    id: string,
    from: string,
    options: WaIncomingMessageAckHandlerOptions
): BinaryNode {
    return isStatusAck(node)
        ? buildAckNode({ kind: 'status', node, id, to: from })
        : buildAckNode({ kind: 'message', node, id, to: from, from: options.getMeJid?.() })
}

/**
 * Decrypts, emits and answers an inbound `<message>`, or a `<status>` update
 * through the same pipeline. Returns `false` for another tag and for a
 * `<status>` it cannot take (newsletter, or missing `id`/`from`/`type`).
 */
export async function handleIncomingMessageAck(
    node: BinaryNode,
    options: WaIncomingMessageAckHandlerOptions
): Promise<boolean> {
    const isStatusTag = node.tag === WA_NODE_TAGS.STATUS
    if (node.tag !== WA_MESSAGE_TAGS.MESSAGE && !isStatusTag) {
        return false
    }

    const from = node.attrs.from
    if (isStatusTag && (!node.attrs.id || !from || !node.attrs.type || isNewsletterJid(from))) {
        return false
    }
    if (from && isNewsletterJid(from)) {
        return handleIncomingNewsletterMessage(node, options)
    }
    const isStatus = from !== undefined && isStatusStanza(node, from)

    let shouldSendStandardReceipt = true
    const nodeContent = node.content
    if (Array.isArray(nodeContent) && nodeContent.length > 0) {
        const senderJid = node.attrs.participant ?? node.attrs.from
        let hasSuccessfulDecrypt = false
        let firstDecryptFailure: DecryptEncNodeResult | null = null
        let skmsgFailure: DecryptEncNodeResult | null = null
        let encCount = 0
        let firstEncType: string | undefined
        const postQuantum = nodeContent.some(
            (child) => child.tag === WA_MESSAGE_TAGS.ENC && child.attrs.session_type === 'pq'
        )

        for (const child of nodeContent) {
            if (child.tag !== WA_MESSAGE_TAGS.ENC) {
                continue
            }
            encCount += 1
            if (firstEncType === undefined) {
                firstEncType = child.attrs.type
            }
            let result: DecryptEncNodeResult | null = null
            switch (child.attrs.type) {
                case 'skmsg': {
                    if (!senderJid || !node.attrs.from || !options.senderKeyManager) {
                        options.emitUnhandledStanza?.({
                            rawNode: buildIncomingEventRawNode(node),
                            stanzaId: node.attrs.id,
                            chatJid: node.attrs.from,
                            stanzaType: node.attrs.type,
                            offline: node.attrs.offline !== undefined,
                            reason: 'message.skmsg.missing_group_context'
                        })
                        continue
                    }
                    const groupId = node.attrs.from
                    result = await decryptAndProcessEncNode(
                        node,
                        child,
                        'skmsg',
                        encCount - 1,
                        senderJid,
                        options,
                        (ciphertext, senderAddress) =>
                            options.senderKeyManager!.decryptGroupMessage({
                                groupId,
                                sender: senderAddress,
                                ciphertext
                            })
                    )
                    break
                }
                case 'msg':
                case 'pkmsg': {
                    if (!senderJid || !options.signalProtocol) {
                        continue
                    }
                    const encType: 'msg' | 'pkmsg' = child.attrs.type === 'msg' ? 'msg' : 'pkmsg'
                    result = await decryptAndProcessEncNode(
                        node,
                        child,
                        encType,
                        encCount - 1,
                        senderJid,
                        options,
                        (ciphertext, senderAddress) => {
                            const sessionJid = canonicalizeOwnAccountJid(
                                senderJid,
                                options.getMeJid?.(),
                                options.getMeLid?.()
                            )
                            const sessionAddress =
                                sessionJid === senderJid
                                    ? senderAddress
                                    : parseSignalAddressFromJid(sessionJid)
                            return options.signalProtocol!.decryptMessage(
                                postQuantum
                                    ? (toPqSessionAddress(sessionAddress) ?? sessionAddress)
                                    : sessionAddress,
                                {
                                    type: encType,
                                    ciphertext
                                }
                            )
                        }
                    )
                    break
                }
                case 'msmsg': {
                    // Bot streaming chunk: payload is a MessageSecretMessage proto
                    // (encIv + encPayload), not a Signal envelope. The actual
                    // decryption uses the parent prompt's messageSecret and is
                    // performed downstream by `tryDecryptBotChunk`.
                    result = processMsmsgEncNode(node, child, senderJid, options)
                    break
                }
                default:
                    continue
            }
            if (result.success) {
                hasSuccessfulDecrypt = true
            } else {
                firstDecryptFailure ??= result
                if (child.attrs.type === 'skmsg') skmsgFailure ??= result
            }
        }

        if (encCount > 1 && firstEncType === 'skmsg') {
            options.logger.warn('incoming message enc order is unexpected: skmsg first', {
                id: node.attrs.id,
                from: node.attrs.from,
                participant: node.attrs.participant,
                encCount
            })
        }
        const decryptFailure = skmsgFailure ?? firstDecryptFailure
        if (decryptFailure && (!hasSuccessfulDecrypt || skmsgFailure)) {
            await sendRetryReceiptForDecryptFailure(
                node,
                options,
                decryptFailure.error,
                decryptFailure.encType
            )
            shouldSendStandardReceipt = false
        }
    }

    const id = node.attrs.id
    if (!id || !from) {
        options.logger.warn('incoming message missing required attrs for ack/receipt', {
            hasId: Boolean(id),
            hasFrom: Boolean(from),
            type: node.attrs.type
        })
        return true
    }

    if (node.attrs.type === WA_MESSAGE_TYPES.MEDIA_NOTIFY) {
        const ackNode = buildFallbackAck(node, id, from, options)
        options.logger.trace('sending inbound message ack', {
            id,
            to: from,
            type: ackNode.attrs.type,
            participant: ackNode.attrs.participant
        })
        await options.sendNode(ackNode)
        return true
    }

    const kind = resolveUnavailableMessageKind(node)
    if (kind) {
        const senderJid = node.attrs.participant ?? node.attrs.from
        const sender = senderJid ? parseJidFull(senderJid) : null
        const { key, pushName } = buildIncomingMessageKey(
            node,
            sender ? { userJid: sender.userJid, device: sender.address.device } : null,
            options
        )
        const resendRequested =
            options.requestPlaceholderResend?.({
                messageNode: node,
                stanzaId: id,
                from,
                participant: node.attrs.participant,
                recipient: node.attrs.recipient,
                t: node.attrs.t
            }) === true
        options.emitUnavailableMessage?.({
            rawNode: buildIncomingEventRawNode(node),
            key,
            kind,
            resendRequested,
            stanzaType: node.attrs.type,
            offline: node.attrs.offline !== undefined,
            timestampSeconds: parseOptionalInt(node.attrs.t),
            pushName
        })
        const ackNode = buildFallbackAck(node, id, from, options)
        options.logger.trace('acking unavailable incoming message', {
            id,
            to: from,
            type: ackNode.attrs.type,
            participant: ackNode.attrs.participant,
            unavailableKind: kind,
            resendRequested
        })
        await options.sendNode(ackNode)
        return true
    }

    if (!shouldSendStandardReceipt) {
        return true
    }

    const author = isGroupOrBroadcastJid(from) ? node.attrs.participant : from
    const fromOwnDevice =
        !!author && isOwnAccountJid(author, options.getMeJid?.(), options.getMeLid?.())
    const sender =
        fromOwnDevice && !isGroupOrBroadcastJid(from)
            ? await resolveSenderReceiptAddressing(from, node.attrs.recipient, options)
            : undefined
    const receiptNode = buildReceiptNode({
        kind: 'delivery',
        node,
        id,
        to: sender?.to ?? from,
        isStatus,
        fromOwnDevice,
        recipient: sender?.recipient
    })
    options.logger.trace('sending inbound message receipt', {
        id,
        to: from,
        type: receiptNode.attrs.type,
        participant: receiptNode.attrs.participant
    })
    await options.sendNode(receiptNode)
    return true
}

/** `to` and `recipient` of the sender receipt of a 1:1 message from another own device. */
async function resolveSenderReceiptAddressing(
    from: string,
    recipient: string | undefined,
    options: WaIncomingMessageAckHandlerOptions
): Promise<{ readonly to: string; readonly recipient: string | undefined }> {
    const meJid = options.getMeJid?.()
    const meLid = options.getMeLid?.()
    let recipientLid: string | null = null
    // Only a phone number other than the account's own is ever mapped to a lid.
    const mapsToLid =
        !!recipient && isUserJid(recipient) && !(meJid && isOwnAccountJid(recipient, meJid, null))
    if (recipient && mapsToLid && options.resolvePeerLidUserJid) {
        try {
            recipientLid = await options.resolvePeerLidUserJid(toUserJid(recipient))
        } catch (error) {
            options.logger.debug('sender receipt could not resolve the recipient lid', {
                message: toError(error).message
            })
        }
    }
    return resolveSelfLidReceiptJids({ to: from, recipient, meJid, meLid, recipientLid })
}

async function handleIncomingNewsletterMessage(
    node: BinaryNode,
    options: WaIncomingMessageAckHandlerOptions
): Promise<boolean> {
    processIncomingNewsletterMessage(node, {
        logger: options.logger,
        emitIncomingMessage: options.emitIncomingMessage,
        emitNewsletterMessageUpdate: options.emitNewsletterMessageUpdate,
        emitUnhandledStanza: options.emitUnhandledStanza
    })

    const id = node.attrs.id
    const from = node.attrs.from
    if (!id || !from) {
        options.logger.warn('incoming newsletter message missing required attrs for ack', {
            hasId: Boolean(id),
            hasFrom: Boolean(from),
            type: node.attrs.type
        })
        return true
    }

    const ackNode = buildAckNode({
        kind: 'message',
        node,
        id,
        to: from
    })
    options.logger.trace('sending inbound newsletter message ack', {
        id,
        to: from,
        type: ackNode.attrs.type
    })
    await options.sendNode(ackNode)
    return true
}
