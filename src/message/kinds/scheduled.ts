import { aesGcmEncrypt, randomBytesAsync } from '@crypto'
import { assertMessageSecret } from '@message/crypto/use-case-secret'
import { getContentType } from '@message/encode/content'
import type { WaSendMessageContent } from '@message/types'
import { proto, type Proto } from '@proto'
import { resolveBotFbidJid } from '@protocol/bot'
import { WA_SCHEDULED_MESSAGE } from '@protocol/constants'
import { isBroadcastJid, isNewsletterJid, toUserJid } from '@protocol/jid'
import { EMPTY_BYTES } from '@util/bytes'

// Seconds reach this in the year 2286; anything above it is a millisecond clock.
const MAX_UNIX_SECONDS = 10_000_000_000

const SCHEDULABLE_FIELDS: ReadonlySet<keyof Proto.IMessage> = new Set([
    'conversation',
    'extendedTextMessage',
    'imageMessage',
    'videoMessage'
])

function isSchedulableContent(content: WaSendMessageContent): boolean {
    if (typeof content === 'string') {
        return true
    }
    if ('type' in content) {
        return content.type === 'text' || content.type === 'image' || content.type === 'video'
    }
    const field = getContentType(content)
    return field !== undefined && SCHEDULABLE_FIELDS.has(field)
}

function isViewOnceContent(content: WaSendMessageContent): boolean {
    if (typeof content === 'string') {
        return false
    }
    if ('type' in content) {
        return 'viewOnce' in content && content.viewOnce === true
    }
    return !!(content.imageMessage?.viewOnce || content.videoMessage?.viewOnce)
}

/**
 * Refuses a send that cannot be scheduled. Runs before the content is built, so
 * a refused send never uploads media.
 */
export function assertScheduleOptions(input: {
    readonly recipientJid: string
    readonly content: WaSendMessageContent
    readonly scheduleAt?: number
    readonly revealKeyId?: string
    readonly nowSeconds: number
    readonly viewOnce?: boolean
    readonly hasEditKey: boolean
    readonly isHostedAccount: boolean
}): void {
    const { recipientJid, content, scheduleAt, revealKeyId } = input
    if (scheduleAt === undefined) {
        throw new Error('revealKeyId requires scheduleAt')
    }
    if (revealKeyId === '') {
        throw new Error('revealKeyId must not be empty')
    }
    if (!Number.isSafeInteger(scheduleAt)) {
        throw new Error('scheduleAt must be an integer Unix timestamp in seconds')
    }
    if (scheduleAt > MAX_UNIX_SECONDS) {
        throw new Error('scheduleAt looks like milliseconds, pass Unix seconds')
    }
    if (scheduleAt <= input.nowSeconds) {
        throw new Error('scheduleAt must be in the future')
    }
    if (input.isHostedAccount) {
        throw new Error('scheduled messages are not available for a hosted account')
    }
    // Meta AI is also addressed by phone number, where the server acks and never posts.
    if (
        isNewsletterJid(recipientJid) ||
        isBroadcastJid(recipientJid) ||
        resolveBotFbidJid(toUserJid(recipientJid)) !== null
    ) {
        throw new Error('scheduled messages are not available for this chat')
    }
    if (input.hasEditKey) {
        throw new Error('an edit cannot be scheduled')
    }
    if (input.viewOnce || isViewOnceContent(content)) {
        throw new Error('a view once message cannot be scheduled')
    }
    if (!isSchedulableContent(content)) {
        throw new Error('only text, image and video content can be scheduled')
    }
}

/**
 * Seals a message for a scheduled send: AES-256-GCM over the encoded message
 * under a one-off reveal key, which only the server holds until the send time.
 * The message secret stays on both the sealed and the inner message.
 */
export async function sealScheduledMessage(
    message: Proto.IMessage,
    revealKeyId: string
): Promise<{
    readonly message: Proto.IMessage
    readonly revealKey: Uint8Array
    readonly innerBytes: Uint8Array
}> {
    const messageSecret = assertMessageSecret(
        message.messageContextInfo?.messageSecret ?? EMPTY_BYTES,
        'scheduled message secret'
    )
    const [revealKey, iv] = await Promise.all([
        randomBytesAsync(WA_SCHEDULED_MESSAGE.REVEAL_KEY_BYTES),
        randomBytesAsync(WA_SCHEDULED_MESSAGE.IV_BYTES)
    ])
    const innerBytes = proto.Message.encode(message).finish()
    const { SCHEDULED_MESSAGE } =
        proto.Message.ConditionalRevealMessage.ConditionalRevealMessageType
    return {
        message: {
            conditionalRevealMessage: {
                conditionalRevealMessageType: SCHEDULED_MESSAGE,
                encIv: iv,
                encPayload: aesGcmEncrypt(revealKey, iv, innerBytes),
                revealKeyId
            },
            messageContextInfo: { messageSecret }
        },
        revealKey,
        innerBytes
    }
}
