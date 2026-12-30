import { randomBytes } from 'node:crypto'

import { uploadNewsletterMedia } from '@client/newsletter/content'
import { runMex, type WaNewsletterMexDeps } from '@client/newsletter/mex'
import { parseAdminCapabilities } from '@client/newsletter/parse'
import type {
    WaNewsletterSendStatusOptions,
    WaNewsletterSendStatusResult,
    WaNewsletterStatusContent,
    WaNewsletterUploadMediaResult
} from '@client/newsletter/types'
import type { WaMediaTransferClient } from '@media/transfer/WaMediaTransferClient'
import type { WaMediaConn } from '@media/types'
import type { WaMessagePublishOptions, WaMessagePublishResult } from '@message/types'
import { proto, type Proto } from '@proto'
import { buildNewsletterStatusNode } from '@transport/node/builders/newsletter'
import type { BinaryNode } from '@transport/types'

export interface WaNewsletterStatusDeps extends WaNewsletterMexDeps {
    readonly publishMessageNode: (
        node: BinaryNode,
        options?: WaMessagePublishOptions
    ) => Promise<WaMessagePublishResult>
    readonly generateStanzaId: () => Promise<string>
    readonly mediaTransfer?: WaMediaTransferClient
    readonly getMediaConn?: () => Promise<WaMediaConn>
}

/**
 * `StatusAttribution.Type.NEWSLETTER_STATUS` in `spec/proto/WAProto.proto`.
 * The server only renders a channel status when this attribution is present.
 */
const NEWSLETTER_STATUS_ATTRIBUTION_TYPE = 9

/**
 * Thrown when a newsletter status publish fails after its media was already
 * uploaded. Carries the upload descriptor so a retry can pass it back as the
 * content's `upload` and reuse it instead of uploading the same media again.
 */
export class WaNewsletterSendStatusError extends Error {
    public readonly upload?: WaNewsletterUploadMediaResult
    public readonly cause?: unknown

    public constructor(
        message: string,
        upload?: WaNewsletterUploadMediaResult,
        cause?: unknown
    ) {
        super(message)
        this.name = 'WaNewsletterSendStatusError'
        this.upload = upload
        this.cause = cause
    }
}

function buildStatusContextInfo(): Proto.IContextInfo {
    return {
        forwardingScore: 0,
        statusAttributions: [{ type: NEWSLETTER_STATUS_ATTRIBUTION_TYPE }],
        featureEligibilities: {
            cannotBeRanked: false,
            canBeReshared: true,
            canReceiveMultiReact: true
        }
    }
}

async function assertStatusCapability(
    deps: WaNewsletterStatusDeps,
    newsletterJid: string
): Promise<void> {
    const data = await runMex(deps, 'FetchNewsletterAdminCapabilities', {
        newsletter_id: newsletterJid
    })
    const capabilities = parseAdminCapabilities(data)
    if (!capabilities.has('CHANNEL_STATUS_PRODUCER')) {
        throw new Error(
            `newsletter ${newsletterJid} does not have CHANNEL_STATUS_PRODUCER capability`
        )
    }
}

function buildTextPlaintext(
    content: Extract<WaNewsletterStatusContent, { type: 'text' }>
): Uint8Array {
    return proto.Message.encode({
        extendedTextMessage: {
            text: content.text,
            textArgb: content.textArgb ?? 0xffffffff,
            backgroundArgb: content.backgroundArgb ?? 0xff7059de,
            font: content.font ?? 0,
            previewType: 0,
            inviteLinkGroupTypeV2: 0,
            contextInfo: {
                ...buildStatusContextInfo(),
                statusSourceType: 4
            }
        },
        messageContextInfo: {
            messageSecret: randomBytes(32)
        }
    }).finish()
}

async function buildMediaPlaintext(
    deps: WaNewsletterStatusDeps,
    content: Extract<WaNewsletterStatusContent, { type: 'image' | 'video' }>
): Promise<{ plaintext: Uint8Array; upload: WaNewsletterUploadMediaResult }> {
    let upload = content.upload
    if (!upload) {
        if (!content.media) {
            throw new Error(
                'newsletter sendStatus media requires media or a pre-uploaded upload descriptor'
            )
        }
        if (!deps.mediaTransfer || !deps.getMediaConn) {
            throw new Error(
                'newsletter sendStatus media requires mediaTransfer and getMediaConn dependencies'
            )
        }
        const mediaConn = await deps.getMediaConn()
        upload = await uploadNewsletterMedia(
            { mediaTransfer: deps.mediaTransfer, logger: deps.logger },
            {
                mediaKind: content.type,
                media: content.media,
                mimetype: content.mimetype,
                mediaConn
            }
        )
    }
    const common = {
        url: upload.url,
        directPath: upload.directPath,
        mimetype: content.mimetype,
        caption: content.caption,
        fileSha256: upload.fileSha256,
        fileLength: upload.fileLength,
        width: content.width,
        height: content.height,
        jpegThumbnail: content.jpegThumbnail,
        thumbnailDirectPath: upload.thumbnailDirectPath,
        thumbnailSha256: upload.thumbnailSha256,
        contextInfo: {
            ...buildStatusContextInfo(),
            pairedMediaType: 0
        }
    }
    const message: Proto.IMessage =
        content.type === 'video'
            ? {
                  videoMessage: {
                      ...common,
                      seconds: content.seconds,
                      gifPlayback: content.gifPlayback
                  }
              }
            : { imageMessage: common }
    return { plaintext: proto.Message.encode(message).finish(), upload }
}

/**
 * Publishes a newsletter status (channel status) and awaits the
 * `<ack class="status">` reply through the regular publish path, which
 * resolves on the response node carrying the stanza id. Throws when the ack
 * has no `server_id` - the server's silent-drop signal for channels without
 * the `CHANNEL_STATUS_PRODUCER` capability.
 */
export async function sendNewsletterStatus(
    deps: WaNewsletterStatusDeps,
    newsletterJid: string,
    content: WaNewsletterStatusContent,
    options: WaNewsletterSendStatusOptions = {}
): Promise<WaNewsletterSendStatusResult> {
    if (options.checkCapability) {
        await assertStatusCapability(deps, newsletterJid)
    }
    const stanzaId = options.stanzaId ?? (await deps.generateStanzaId())

    let node: BinaryNode
    let upload: WaNewsletterUploadMediaResult | undefined
    if (content.type === 'text') {
        node = buildNewsletterStatusNode({
            kind: 'text',
            to: newsletterJid,
            id: stanzaId,
            plaintext: buildTextPlaintext(content),
            additionalAttributes: options.additionalAttributes
        })
    } else {
        const built = await buildMediaPlaintext(deps, content)
        upload = built.upload
        node = buildNewsletterStatusNode({
            kind: 'media',
            to: newsletterJid,
            id: stanzaId,
            plaintext: built.plaintext,
            mediaType: content.type,
            mediaHandle: upload.handle,
            additionalAttributes: options.additionalAttributes
        })
    }

    let result: WaMessagePublishResult
    try {
        result = await deps.publishMessageNode(node, {
            ackTimeoutMs: options.ackTimeoutMs
        })
    } catch (error) {
        if (upload && error instanceof Error) {
            throw new WaNewsletterSendStatusError(error.message, upload, error)
        }
        throw error
    }
    const serverId = result.ackNode.attrs.server_id
    if (!serverId) {
        throw new WaNewsletterSendStatusError(
            `newsletter status publish ack missing server_id (ack class=${result.ackNode.attrs.class ?? 'unknown'}); ` +
                'the channel may not have CHANNEL_STATUS_PRODUCER capability',
            upload
        )
    }
    return {
        id: result.id,
        serverId,
        t: result.ack.t,
        attempts: result.attempts,
        upload
    }
}
