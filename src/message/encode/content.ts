import type {
    WaMessageKey,
    WaMessageTargetInput,
    WaSendBusinessMessage,
    WaSendEventMessage,
    WaSendEventResponseMessage,
    WaSendKeepMessage,
    WaSendMediaMessage,
    WaSendPinMessage,
    WaSendPollMessage,
    WaSendPollVoteMessage,
    WaSendReactionMessage,
    WaSendRevokeMessage,
    WaSendTextMessage,
    WaSendTypedMessage,
    WaSendUnscheduleMessage
} from '@message/types'
import { proto, type Proto } from '@proto'
import {
    WA_EDIT_ATTRS,
    WA_ENC_MEDIA_TYPES,
    WA_EVENT_META_TYPES,
    WA_POLL_META_TYPES,
    WA_STANZA_MSG_TYPES
} from '@protocol/constants'

/**
 * Content keys that carry a payload but do not end in `Message`, so the
 * substring match below would miss them.
 */
const UNSUFFIXED_CONTENT_KEYS = new Set([
    'conversation',
    'messageHistoryBundle',
    'messageHistoryNotice'
])

/**
 * Returns the content-type key of a message - `'conversation'`,
 * `'imageMessage'`, `'extendedTextMessage'`, `'messageHistoryBundle'`, etc. -
 * or `undefined` for an empty message. `senderKeyDistributionMessage` is
 * skipped so group messages report their real payload type rather than the
 * piggy-backed sender-key.
 *
 * A key that is present but holds `null`/`undefined` carries no payload and is
 * skipped, so an explicitly-cleared field cannot mask the real content.
 */
export function getContentType(
    content: Proto.IMessage | undefined
): keyof Proto.IMessage | undefined {
    if (!content) return undefined
    const key = Object.keys(content).find(
        (k) =>
            content[k as keyof Proto.IMessage] !== null &&
            content[k as keyof Proto.IMessage] !== undefined &&
            (UNSUFFIXED_CONTENT_KEYS.has(k) || k.includes('Message')) &&
            k !== 'senderKeyDistributionMessage'
    )
    return key as keyof Proto.IMessage | undefined
}

/**
 * Normalizes a reply/edit/reaction/revoke/pin target into a {@link WaMessageKey}:
 * an explicit key is returned as-is, while a received `message` event
 * ({@link WaMessageRef}, identified by its `rawNode`) yields its pre-computed
 * `key`.
 */
export function resolveMessageTarget(ref: WaMessageTargetInput): WaMessageKey {
    if (!('rawNode' in ref)) {
        return ref
    }
    const key = ref.key
    if (key === undefined || typeof key.id !== 'string') {
        throw new Error('message event used as a target is missing key.id')
    }
    return key
}

export function isSendMediaMessage(content: unknown): content is WaSendMediaMessage {
    if (!content || typeof content !== 'object' || !('type' in content)) {
        return false
    }
    if ('media' in content) {
        return true
    }
    return content.type === 'sticker-pack' && 'stickers' in content
}

export function isSendTextMessage(content: unknown): content is WaSendTextMessage {
    return (
        !!content &&
        typeof content === 'object' &&
        'type' in content &&
        content.type === 'text' &&
        'text' in content
    )
}

export function isSendReactionMessage(content: unknown): content is WaSendReactionMessage {
    return (
        !!content &&
        typeof content === 'object' &&
        'type' in content &&
        content.type === 'reaction' &&
        'target' in content
    )
}

export function isSendRevokeMessage(content: unknown): content is WaSendRevokeMessage {
    return (
        !!content &&
        typeof content === 'object' &&
        'type' in content &&
        content.type === 'revoke' &&
        'target' in content
    )
}

export function isSendUnscheduleMessage(content: unknown): content is WaSendUnscheduleMessage {
    return (
        !!content &&
        typeof content === 'object' &&
        'type' in content &&
        content.type === 'unschedule' &&
        'target' in content
    )
}

export function isSendPinMessage(content: unknown): content is WaSendPinMessage {
    if (!content || typeof content !== 'object' || !('type' in content) || !('target' in content)) {
        return false
    }
    const type = (content as { type: unknown }).type
    return type === 'pin' || type === 'unpin'
}

export function isSendKeepMessage(content: unknown): content is WaSendKeepMessage {
    if (!content || typeof content !== 'object' || !('type' in content) || !('target' in content)) {
        return false
    }
    const type = (content as { type: unknown }).type
    return type === 'keep' || type === 'unkeep'
}

export function isSendPollMessage(content: unknown): content is WaSendPollMessage {
    return (
        !!content &&
        typeof content === 'object' &&
        'type' in content &&
        content.type === 'poll' &&
        'name' in content &&
        'options' in content
    )
}

export function isSendPollVoteMessage(content: unknown): content is WaSendPollVoteMessage {
    return (
        !!content &&
        typeof content === 'object' &&
        'type' in content &&
        content.type === 'poll-vote' &&
        'poll' in content &&
        'selectedOptionNames' in content
    )
}

export function isSendEventMessage(content: unknown): content is WaSendEventMessage {
    return (
        !!content &&
        typeof content === 'object' &&
        'type' in content &&
        content.type === 'event' &&
        'name' in content &&
        'startTime' in content
    )
}

export function isSendEventResponseMessage(
    content: unknown
): content is WaSendEventResponseMessage {
    return (
        !!content &&
        typeof content === 'object' &&
        'type' in content &&
        content.type === 'event-response' &&
        'event' in content &&
        'response' in content
    )
}

/** Recognizes typed interactive/business content by its discriminator. */
export function isSendBusinessMessage(content: unknown): content is WaSendBusinessMessage {
    if (!content || typeof content !== 'object' || !('type' in content)) return false
    switch (content.type) {
        case 'buttons':
        case 'interactive':
        case 'list':
        case 'carousel':
        case 'native-form':
        case 'payment':
        case 'charge':
        case 'catalog':
        case 'product':
            return true
        default:
            return false
    }
}

export function isSendTypedMessage(content: unknown): content is WaSendTypedMessage {
    return (
        isSendBusinessMessage(content) ||
        isSendTextMessage(content) ||
        isSendReactionMessage(content) ||
        isSendRevokeMessage(content) ||
        isSendUnscheduleMessage(content) ||
        isSendPinMessage(content) ||
        isSendKeepMessage(content) ||
        isSendPollMessage(content) ||
        isSendPollVoteMessage(content) ||
        isSendEventMessage(content) ||
        isSendEventResponseMessage(content) ||
        isSendMediaMessage(content)
    )
}

export function isSendAddonCryptoMessage(
    content: unknown
): content is WaSendPollVoteMessage | WaSendEventResponseMessage {
    return isSendPollVoteMessage(content) || isSendEventResponseMessage(content)
}

const VIEW_ONCE_MEDIA_FIELDS = [
    'imageMessage',
    'videoMessage',
    'ptvMessage',
    'audioMessage'
] as const

export function supportsViewOnce(message: Proto.IMessage): boolean {
    return VIEW_ONCE_MEDIA_FIELDS.some((field) => message[field])
}

/** `true` when a view-once marker sits on any envelope layer or on the media inside it. */
export function isViewOnceMessage(message: Proto.IMessage): boolean {
    for (let layer: Proto.IMessage | null = message; layer; layer = unwrapMessageOnce(layer)) {
        if (layer.viewOnceMessage || layer.viewOnceMessageV2 || layer.viewOnceMessageV2Extension) {
            return true
        }
        for (const field of VIEW_ONCE_MEDIA_FIELDS) {
            if (layer[field]?.viewOnce === true) return true
        }
    }
    return false
}

export function wrapAsViewOnce(message: Proto.IMessage): Proto.IMessage {
    if (message.viewOnceMessage || message.viewOnceMessageV2) {
        return message
    }
    for (const field of VIEW_ONCE_MEDIA_FIELDS) {
        const media = message[field]
        if (media) return { ...message, [field]: { ...media, viewOnce: true } }
    }
    return message
}

/** Inner message of a single envelope layer, or `null` when `msg` is not wrapped. */
export function unwrapMessageOnce(msg: Proto.IMessage): Proto.IMessage | null {
    return (
        msg.ephemeralMessage?.message ??
        msg.groupMentionedMessage?.message ??
        msg.botInvokeMessage?.message ??
        msg.deviceSentMessage?.message ??
        msg.viewOnceMessage?.message ??
        msg.viewOnceMessageV2?.message ??
        msg.documentWithCaptionMessage?.message ??
        msg.groupStatusMessage?.message ??
        msg.groupStatusMessageV2?.message ??
        msg.botForwardedMessage?.message ??
        msg.lottieStickerMessage?.message ??
        msg.audioStickerMessage?.message ??
        null
    )
}

/**
 * Descends every envelope layer (`ephemeralMessage`, `viewOnceMessage`,
 * `lottieStickerMessage`, `audioStickerMessage`, ...) and returns the message
 * that carries the content.
 */
export function unwrapMessage(message: Proto.IMessage): Proto.IMessage {
    let msg = message
    for (;;) {
        const inner = unwrapMessageOnce(msg)
        if (inner === null) return msg
        msg = inner
    }
}

/** `true` when the message, however wrapped, is a live-location share. */
export function isLiveLocationMessage(message: Proto.IMessage): boolean {
    return !!unwrapMessage(message).liveLocationMessage
}

export function resolveMessageTypeAttr(message: Proto.IMessage): string {
    return resolveMessageTypeAttrFrom(unwrapMessage(message))
}

function resolveMessageTypeAttrFrom(msg: Proto.IMessage): string {
    if (msg.reactionMessage || msg.encReactionMessage) {
        return WA_STANZA_MSG_TYPES.REACTION
    }

    if (
        msg.eventMessage ||
        msg.encEventResponseMessage ||
        msg.secretEncryptedMessage?.secretEncType ===
            proto.Message.SecretEncryptedMessage.SecretEncType.EVENT_EDIT
    ) {
        return WA_STANZA_MSG_TYPES.EVENT
    }

    if (
        msg.pollCreationMessage ||
        msg.pollCreationMessageV2 ||
        msg.pollCreationMessageV3 ||
        msg.pollCreationMessageV5 ||
        msg.pollCreationMessageV6 ||
        msg.pollUpdateMessage ||
        msg.secretEncryptedMessage?.secretEncType ===
            proto.Message.SecretEncryptedMessage.SecretEncType.POLL_EDIT ||
        msg.secretEncryptedMessage?.secretEncType ===
            proto.Message.SecretEncryptedMessage.SecretEncType.POLL_ADD_OPTION
    ) {
        return WA_STANZA_MSG_TYPES.POLL
    }

    if (msg.extendedTextMessage?.matchedText && msg.extendedTextMessage.matchedText.trim() !== '') {
        return WA_STANZA_MSG_TYPES.MEDIA
    }

    if (
        (msg.conversation !== undefined && msg.conversation !== null) ||
        (msg.extendedTextMessage && !msg.extendedTextMessage.matchedText) ||
        msg.protocolMessage ||
        msg.interactiveMessage ||
        msg.keepInChatMessage ||
        msg.requestPhoneNumberMessage ||
        msg.editedMessage ||
        msg.pinInChatMessage ||
        msg.encCommentMessage ||
        msg.newsletterAdminInviteMessage ||
        msg.pollResultSnapshotMessage ||
        msg.pollResultSnapshotMessageV3 ||
        msg.templateButtonReplyMessage ||
        msg.messageHistoryNotice ||
        msg.richResponseMessage ||
        msg.botForwardedMessage ||
        msg.secretEncryptedMessage?.secretEncType ===
            proto.Message.SecretEncryptedMessage.SecretEncType.MESSAGE_EDIT ||
        msg.secretEncryptedMessage?.secretEncType ===
            proto.Message.SecretEncryptedMessage.SecretEncType.MESSAGE_SCHEDULE
    ) {
        return WA_STANZA_MSG_TYPES.TEXT
    }

    return WA_STANZA_MSG_TYPES.MEDIA
}

const REVOKED_REACTION_TEXT = ''

export function resolveDecryptFailAttr(message: Proto.IMessage): 'hide' | undefined {
    return resolveDecryptFailAttrFrom(unwrapMessage(message))
}

function resolveDecryptFailAttrFrom(msg: Proto.IMessage): 'hide' | undefined {
    const secretEncType = msg.secretEncryptedMessage?.secretEncType
    if (
        msg.reactionMessage ||
        msg.encReactionMessage ||
        (msg.pollUpdateMessage &&
            msg.pollUpdateMessage.vote !== null &&
            msg.pollUpdateMessage.vote !== undefined) ||
        msg.keepInChatMessage ||
        msg.editedMessage ||
        msg.pinInChatMessage ||
        msg.encCommentMessage ||
        msg.encEventResponseMessage ||
        secretEncType === proto.Message.SecretEncryptedMessage.SecretEncType.EVENT_EDIT ||
        secretEncType === proto.Message.SecretEncryptedMessage.SecretEncType.POLL_EDIT ||
        secretEncType === proto.Message.SecretEncryptedMessage.SecretEncType.POLL_ADD_OPTION ||
        msg.messageHistoryNotice ||
        msg.conditionalRevealMessage
    ) {
        return 'hide'
    }
    if (msg.protocolMessage) {
        const protocolType = msg.protocolMessage.type
        if (
            protocolType === proto.Message.ProtocolMessage.Type.EPHEMERAL_SYNC_RESPONSE ||
            protocolType === proto.Message.ProtocolMessage.Type.REQUEST_WELCOME_MESSAGE ||
            protocolType === proto.Message.ProtocolMessage.Type.MESSAGE_UNSCHEDULE ||
            msg.protocolMessage.editedMessage
        ) {
            return 'hide'
        }
    }
    return undefined
}

export function needsSecretPersistence(message: Proto.IMessage): boolean {
    const msg = unwrapMessage(message)
    return !!(
        msg.pollCreationMessage ||
        msg.pollCreationMessageV2 ||
        msg.pollCreationMessageV3 ||
        msg.pollCreationMessageV4 ||
        msg.pollCreationMessageV5 ||
        msg.pollCreationMessageV6 ||
        msg.eventMessage ||
        // botMetadata sits on the top-level MessageContextInfo even when the
        // prompt body is wrapped (e.g. in `botInvokeMessage`); check both.
        message.messageContextInfo?.botMetadata ||
        msg.messageContextInfo?.botMetadata
    )
}

export function resolveEditAttr(message: Proto.IMessage): string | null {
    return resolveEditAttrFrom(unwrapMessage(message))
}

function resolveEditAttrFrom(msg: Proto.IMessage): string | null {
    if (msg.protocolMessage) {
        const protocolType = msg.protocolMessage.type
        if (protocolType === proto.Message.ProtocolMessage.Type.REVOKE) {
            return msg.protocolMessage.key?.fromMe === false
                ? WA_EDIT_ATTRS.ADMIN_REVOKE
                : WA_EDIT_ATTRS.SENDER_REVOKE
        }
        if (protocolType === proto.Message.ProtocolMessage.Type.MESSAGE_EDIT) {
            return WA_EDIT_ATTRS.MESSAGE_EDIT
        }
        if (protocolType === proto.Message.ProtocolMessage.Type.MESSAGE_UNSCHEDULE) {
            return WA_EDIT_ATTRS.SENDER_REVOKE
        }
        return null
    }

    if (msg.secretEncryptedMessage) {
        const encType = msg.secretEncryptedMessage.secretEncType
        if (
            encType === proto.Message.SecretEncryptedMessage.SecretEncType.EVENT_EDIT ||
            encType === proto.Message.SecretEncryptedMessage.SecretEncType.MESSAGE_EDIT
        ) {
            return WA_EDIT_ATTRS.MESSAGE_EDIT
        }
    }

    if (msg.editedMessage) {
        return WA_EDIT_ATTRS.MESSAGE_EDIT
    }

    if (msg.reactionMessage) {
        if (msg.reactionMessage.text === REVOKED_REACTION_TEXT) {
            return WA_EDIT_ATTRS.SENDER_REVOKE
        }
        return null
    }

    if (msg.keepInChatMessage) {
        if (
            msg.keepInChatMessage.key?.fromMe === true &&
            msg.keepInChatMessage.keepType === proto.KeepType.UNDO_KEEP_FOR_ALL
        ) {
            return WA_EDIT_ATTRS.SENDER_REVOKE
        }
        return null
    }

    if (msg.pinInChatMessage) {
        return WA_EDIT_ATTRS.PIN_IN_CHAT
    }

    return null
}

export function resolveEncMediaType(message: Proto.IMessage): string | null {
    return resolveEncMediaTypeFrom(unwrapMessage(message))
}

function resolveEncMediaTypeFrom(msg: Proto.IMessage): string | null {
    if (msg.imageMessage) return WA_ENC_MEDIA_TYPES.IMAGE
    if (msg.stickerMessage) return WA_ENC_MEDIA_TYPES.STICKER
    if (msg.stickerPackMessage) return WA_ENC_MEDIA_TYPES.STICKER_PACK
    if (msg.lottieStickerMessage || msg.audioStickerMessage) return WA_ENC_MEDIA_TYPES.STICKER
    if (msg.locationMessage) {
        return msg.locationMessage.isLive
            ? WA_ENC_MEDIA_TYPES.LIVE_LOCATION
            : WA_ENC_MEDIA_TYPES.LOCATION
    }
    if (msg.contactMessage) return WA_ENC_MEDIA_TYPES.VCARD
    if (msg.contactsArrayMessage) return WA_ENC_MEDIA_TYPES.CONTACT_ARRAY
    if (msg.documentMessage) return WA_ENC_MEDIA_TYPES.DOCUMENT
    if (msg.audioMessage) {
        return msg.audioMessage.ptt ? WA_ENC_MEDIA_TYPES.PTT : WA_ENC_MEDIA_TYPES.AUDIO
    }
    if (msg.videoMessage) {
        return msg.videoMessage.gifPlayback ? WA_ENC_MEDIA_TYPES.GIF : WA_ENC_MEDIA_TYPES.VIDEO
    }
    if (msg.ptvMessage) return WA_ENC_MEDIA_TYPES.PTV
    if (msg.buttonsMessage) return WA_ENC_MEDIA_TYPES.BUTTON
    if (msg.buttonsResponseMessage) return WA_ENC_MEDIA_TYPES.BUTTON_RESPONSE
    if (msg.listMessage) return WA_ENC_MEDIA_TYPES.LIST
    if (msg.listResponseMessage) return WA_ENC_MEDIA_TYPES.LIST_RESPONSE
    if (msg.orderMessage) return WA_ENC_MEDIA_TYPES.ORDER
    if (msg.productMessage) return WA_ENC_MEDIA_TYPES.PRODUCT
    if (msg.groupInviteMessage) return WA_ENC_MEDIA_TYPES.URL
    if (msg.interactiveResponseMessage) return WA_ENC_MEDIA_TYPES.NATIVE_FLOW_RESPONSE
    if (msg.messageHistoryBundle) return WA_ENC_MEDIA_TYPES.GROUP_HISTORY
    if (msg.albumMessage) return WA_ENC_MEDIA_TYPES.COLLECTION
    if (msg.extendedTextMessage?.matchedText && msg.extendedTextMessage.matchedText.trim() !== '') {
        return WA_ENC_MEDIA_TYPES.URL
    }
    return null
}

/** Companion business node kind for list and native-flow messages. */
export type WaButtonAddonKind =
    | 'list'
    | 'interactive'
    | 'payment_info'
    | 'order_details'
    | 'form_message'
    | 'catalog_message'
    | 'cta_catalog'

export function resolveButtonAddonKind(message: Proto.IMessage): WaButtonAddonKind | null {
    return resolveButtonAddonKindFrom(unwrapMessage(message))
}

function resolveNativeFlowAddonKind(
    nativeFlow: Proto.Message.InteractiveMessage.INativeFlowMessage
): WaButtonAddonKind {
    const firstButtonName = nativeFlow.buttons?.[0]?.name
    if (firstButtonName === 'payment_info') return 'payment_info'
    if (firstButtonName === 'review_and_pay') return 'order_details'
    if (firstButtonName === 'catalog_message') return 'catalog_message'
    if (firstButtonName === 'cta_catalog') return 'cta_catalog'
    if (firstButtonName === 'form_message') return 'form_message'
    return 'interactive'
}

function resolveButtonAddonKindFrom(msg: Proto.IMessage): WaButtonAddonKind | null {
    if (msg.listMessage) return 'list'
    if (msg.buttonsMessage || msg.interactiveMessage?.carouselMessage) return 'interactive'
    const nativeFlow = msg.interactiveMessage?.nativeFlowMessage
    if (nativeFlow) return resolveNativeFlowAddonKind(nativeFlow)
    return null
}

/** `<extensions_metadata>` attrs Android adds under a galaxy_message `<native_flow>`. */
export interface WaNativeFlowExtensionsMetadata {
    readonly well_version: string
    readonly flow_message_version: string
}

/** Reads the first galaxy_message button's params like the Android sender; `null` otherwise. */
export function resolveNativeFlowExtensionsMetadata(
    message: Proto.IMessage
): WaNativeFlowExtensionsMetadata | null {
    const button = unwrapMessage(message).interactiveMessage?.nativeFlowMessage?.buttons?.[0]
    if (button?.name !== 'galaxy_message') return null
    let params: unknown
    try {
        params = JSON.parse(button.buttonParamsJson || '{}')
    } catch {
        return { well_version: '', flow_message_version: '' }
    }
    const record = params && typeof params === 'object' ? (params as Record<string, unknown>) : {}
    const wellVersion = record.well_version
    const flowMessageVersion = record.flow_message_version
    return {
        well_version: typeof wellVersion === 'string' ? wellVersion.replace(/v/gi, '') : '',
        flow_message_version: typeof flowMessageVersion === 'string' ? flowMessageVersion : ''
    }
}

export interface MessageMetaAttrs {
    readonly polltype?: string
    readonly event_type?: string
    readonly view_once?: string
}

export interface WaOutboundMessageAttrs {
    readonly buttonAddonKind: WaButtonAddonKind | null
    readonly typeAttr: string
    readonly edit: string | null
    readonly mediatype: string | null
    readonly metaAttrs: MessageMetaAttrs | null
    readonly decryptFail: 'hide' | undefined
}

/**
 * Resolves every outbound stanza attribute derived from the message body in
 * one pass, unwrapping the envelope (`ephemeralMessage`, `viewOnceMessage`,
 * `deviceSentMessage`, ...) a single time instead of once per resolver.
 * Equivalent to calling the individual `resolve*` helpers on `message`.
 */
export function resolveOutboundMessageAttrs(message: Proto.IMessage): WaOutboundMessageAttrs {
    const msg = unwrapMessage(message)
    return {
        buttonAddonKind: resolveButtonAddonKindFrom(msg),
        typeAttr: resolveMessageTypeAttrFrom(msg),
        edit: resolveEditAttrFrom(msg),
        mediatype: resolveEncMediaTypeFrom(msg),
        metaAttrs: resolveMetaAttrsFrom(message, msg),
        decryptFail: resolveDecryptFailAttrFrom(msg)
    }
}

export function resolveMetaAttrs(message: Proto.IMessage): MessageMetaAttrs | null {
    return resolveMetaAttrsFrom(message, unwrapMessage(message))
}

function resolveMetaAttrsFrom(
    message: Proto.IMessage,
    msg: Proto.IMessage
): MessageMetaAttrs | null {
    let polltype: string | undefined
    let eventType: string | undefined
    let viewOnce: string | undefined

    if (
        msg.pollCreationMessage ||
        msg.pollCreationMessageV2 ||
        msg.pollCreationMessageV3 ||
        msg.pollCreationMessageV5 ||
        msg.pollCreationMessageV6
    ) {
        polltype = WA_POLL_META_TYPES.CREATION
    } else if (msg.pollUpdateMessage) {
        polltype = WA_POLL_META_TYPES.VOTE
    } else if (
        msg.secretEncryptedMessage?.secretEncType ===
        proto.Message.SecretEncryptedMessage.SecretEncType.POLL_EDIT
    ) {
        polltype = WA_POLL_META_TYPES.EDIT
    } else if (
        msg.secretEncryptedMessage?.secretEncType ===
        proto.Message.SecretEncryptedMessage.SecretEncType.POLL_ADD_OPTION
    ) {
        polltype = WA_POLL_META_TYPES.EDIT
    }

    if (msg.eventMessage) {
        eventType = WA_EVENT_META_TYPES.CREATION
    } else if (msg.encEventResponseMessage) {
        eventType = WA_EVENT_META_TYPES.RESPONSE
    } else if (
        msg.secretEncryptedMessage?.secretEncType ===
        proto.Message.SecretEncryptedMessage.SecretEncType.EVENT_EDIT
    ) {
        eventType = WA_EVENT_META_TYPES.EDIT
    }

    if (
        message.viewOnceMessage ||
        message.viewOnceMessageV2 ||
        VIEW_ONCE_MEDIA_FIELDS.some((field) => msg[field]?.viewOnce)
    ) {
        viewOnce = 'true'
    }

    if (!polltype && !eventType && !viewOnce) {
        return null
    }

    const attrs: Record<string, string> = {}
    if (polltype) attrs.polltype = polltype
    if (eventType) attrs.event_type = eventType
    if (viewOnce) attrs.view_once = viewOnce
    return attrs
}
