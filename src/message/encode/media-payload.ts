import type { MediaCryptoType } from '@media/types'
import { unwrapMessage } from '@message/encode/content'
import type { Proto } from '@proto'
import { longToNumber } from '@util/primitives'

/**
 * Decrypted media metadata pulled out of a message, carrying everything a CDN
 * download needs (see `downloadMediaMessage`). Binary fields are raw
 * `Uint8Array`s exactly as the protobuf message carried them - never base64
 * strings.
 */
export interface WaResolvedMediaPayload {
    /**
     * Crypto/HKDF domain for the kind: image, video, gif, audio, ptt, document,
     * sticker, ptv, group-history.
     */
    readonly mediaType: MediaCryptoType
    /** Server-relative path (or absolute URL) of the encrypted blob on the media CDN. */
    readonly directPath: string
    /** Media key used to derive the AES/MAC keys. Sensitive key material - do not log. */
    readonly mediaKey: Uint8Array
    /** SHA-256 of the decrypted file, when the message carried it. */
    readonly fileSha256?: Uint8Array
    /** SHA-256 of the encrypted file, when the message carried it. */
    readonly fileEncSha256?: Uint8Array
    /** Declared MIME type, when present. */
    readonly mimetype?: string
    /** Declared plaintext length in bytes, when present. */
    readonly fileLength?: number
}

interface DownloadableMediaProtoFields {
    readonly directPath?: string | null
    readonly mediaKey?: Uint8Array | string | null
    readonly fileSha256?: Uint8Array | string | null
    readonly fileEncSha256?: Uint8Array | string | null
    readonly mimetype?: string | null
    readonly fileLength?: number | { toNumber(): number } | null
}

function buildPayload(
    mediaType: MediaCryptoType,
    fields: DownloadableMediaProtoFields
): WaResolvedMediaPayload | null {
    if (!fields.directPath || !fields.mediaKey) {
        return null
    }
    const mediaKey = fields.mediaKey instanceof Uint8Array ? fields.mediaKey : null
    if (!mediaKey) {
        return null
    }
    const fileSha256 = fields.fileSha256 instanceof Uint8Array ? fields.fileSha256 : undefined
    const fileEncSha256 =
        fields.fileEncSha256 instanceof Uint8Array ? fields.fileEncSha256 : undefined
    return {
        mediaType,
        directPath: fields.directPath,
        mediaKey,
        fileSha256,
        fileEncSha256,
        mimetype: fields.mimetype ?? undefined,
        fileLength:
            fields.fileLength === null || fields.fileLength === undefined
                ? undefined
                : longToNumber(fields.fileLength)
    }
}

/**
 * Extracts the downloadable media metadata from a message, unwrapping
 * ephemeral / view-once / document-with-caption envelopes first.
 *
 * Returns `null` when `message` is absent, carries no media, or the media node
 * lacks the `directPath` / `mediaKey` needed to fetch and decrypt the blob (a
 * non-`Uint8Array` `mediaKey` also yields `null`). Supported kinds: image,
 * video (gif when `gifPlayback`), audio (ptt when `ptt`), document, sticker,
 * ptv, and the group-history bundle shared with a member after they join.
 *
 * @example
 * ```ts
 * const payload = resolveMediaPayload(event.message)
 * if (payload) {
 *     // payload.directPath, payload.mediaKey, payload.fileEncSha256, ...
 * }
 * ```
 */
export function resolveMediaPayload(
    message: Proto.IMessage | null | undefined
): WaResolvedMediaPayload | null {
    if (!message) return null
    const msg = unwrapMessage(message)

    if (msg.imageMessage) return buildPayload('image', msg.imageMessage)
    if (msg.videoMessage) {
        return buildPayload(msg.videoMessage.gifPlayback ? 'gif' : 'video', msg.videoMessage)
    }
    if (msg.audioMessage) {
        return buildPayload(msg.audioMessage.ptt ? 'ptt' : 'audio', msg.audioMessage)
    }
    if (msg.documentMessage) return buildPayload('document', msg.documentMessage)
    if (msg.stickerMessage) return buildPayload('sticker', msg.stickerMessage)
    if (msg.ptvMessage) return buildPayload('ptv', msg.ptvMessage)
    if (msg.messageHistoryBundle) return buildPayload('group-history', msg.messageHistoryBundle)
    return null
}

/**
 * Plaintext (unencrypted) media metadata pulled out of a message, as carried
 * by newsletter/channel posts: the blob sits on the media CDN exactly as
 * uploaded, with no `mediaKey` and no encrypted twin. Binary fields are raw
 * `Uint8Array`s exactly as the protobuf message carried them.
 */
export interface WaResolvedPlaintextMediaPayload {
    /** Media kind: image, video, gif, audio, ptt, document, sticker, or ptv. */
    readonly mediaType: MediaCryptoType
    /**
     * Server-relative path of the plaintext blob on the media CDN, when
     * present. May instead be an absolute https WhatsApp media URL (stored in
     * canonical form) when the message carried one in `directPath`.
     */
    readonly directPath?: string
    /** Absolute CDN URL of the plaintext blob, when present. */
    readonly url?: string
    /** SHA-256 of the plaintext file, when the message carried it. */
    readonly fileSha256?: Uint8Array
    /** Declared MIME type, when present. */
    readonly mimetype?: string
    /** Declared plaintext length in bytes, when present. */
    readonly fileLength?: number
}

interface PlaintextMediaProtoFields extends DownloadableMediaProtoFields {
    readonly url?: string | null
}

function canonicalWhatsAppMediaUrl(value: string): string | undefined {
    try {
        const parsed = new URL(value)
        return parsed.protocol === 'https:' && parsed.hostname.endsWith('.whatsapp.net')
            ? parsed.href
            : undefined
    } catch {
        return undefined
    }
}

function resolvePlaintextDirectPath(value: string | null | undefined): string | undefined {
    if (!value) {
        return undefined
    }
    // URL parsers strip tabs/newlines anywhere and leading C0 controls, so
    // detect absolute forms after the same normalization. Any scheme or
    // scheme-relative prefix is absolute and must pass the WhatsApp https
    // check; only genuinely relative paths pass through unchanged.
    const compact = value.replace(/[\t\r\n]/g, '')
    return /^[\u0000-\u0020]*(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(compact)
        ? canonicalWhatsAppMediaUrl(compact)
        : value
}

function buildPlaintextPayload(
    mediaType: MediaCryptoType,
    fields: PlaintextMediaProtoFields
): WaResolvedPlaintextMediaPayload | null {
    if (fields.mediaKey) {
        return null
    }
    const url = fields.url ? canonicalWhatsAppMediaUrl(fields.url) : undefined
    const directPath = resolvePlaintextDirectPath(fields.directPath)
    if (!directPath && !url) {
        return null
    }
    const fileSha256 = fields.fileSha256 instanceof Uint8Array ? fields.fileSha256 : undefined
    return {
        mediaType,
        directPath,
        url,
        fileSha256,
        mimetype: fields.mimetype ?? undefined,
        fileLength:
            fields.fileLength === null || fields.fileLength === undefined
                ? undefined
                : longToNumber(fields.fileLength)
    }
}

/**
 * Extracts the plaintext media metadata from a message, unwrapping envelopes
 * first. This is the newsletter/channel counterpart of
 * {@link resolveMediaPayload}: channel media is stored unencrypted, so the
 * proto carries `url`/`directPath`/`fileSha256` and no `mediaKey`.
 *
 * Returns `null` when `message` is absent, carries no media, carries a
 * `mediaKey` (encrypted media belongs to {@link resolveMediaPayload}), or
 * lacks both `directPath` and `url`, or carries only absolute URLs (any
 * scheme, or scheme-relative) that are not https WhatsApp media hosts
 * (message-carried URLs are never fetched blindly). Validated absolute URLs
 * are stored in canonical form; relative
 * `directPath` values pass through unchanged.
 * Supported kinds mirror
 * {@link resolveMediaPayload} minus the group-history bundle, which is always
 * encrypted.
 *
 * @example
 * ```ts
 * const payload = resolvePlaintextMediaPayload(event.message)
 * if (payload) {
 *     // payload.directPath, payload.url, payload.fileSha256, ...
 * }
 * ```
 */
export function resolvePlaintextMediaPayload(
    message: Proto.IMessage | null | undefined
): WaResolvedPlaintextMediaPayload | null {
    if (!message) return null
    const msg = unwrapMessage(message)

    if (msg.imageMessage) return buildPlaintextPayload('image', msg.imageMessage)
    if (msg.videoMessage) {
        return buildPlaintextPayload(
            msg.videoMessage.gifPlayback ? 'gif' : 'video',
            msg.videoMessage
        )
    }
    if (msg.audioMessage) {
        return buildPlaintextPayload(msg.audioMessage.ptt ? 'ptt' : 'audio', msg.audioMessage)
    }
    if (msg.documentMessage) return buildPlaintextPayload('document', msg.documentMessage)
    if (msg.stickerMessage) return buildPlaintextPayload('sticker', msg.stickerMessage)
    if (msg.ptvMessage) return buildPlaintextPayload('ptv', msg.ptvMessage)
    return null
}
