import { createReadStream, createWriteStream } from 'node:fs'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

import type { WaAbPropName } from '@abprops-spec'
import type { WaMessageDispatchCoordinator } from '@client/coordinators/WaMessageDispatchCoordinator'
import type { WaTrustedContactTokenCoordinator } from '@client/coordinators/WaTrustedContactTokenCoordinator'
import { aggregateReceiptTargets } from '@client/events/receipt'
import {
    assertReadableFile,
    downloadMediaMessage,
    isReadableStream,
    type WaUploadMediaSource
} from '@client/media'
import {
    uploadMedia,
    type UploadResult,
    type WaMediaMessageOptions
} from '@client/messaging/messages'
import type {
    WaNewsletterUploadMediaInput,
    WaNewsletterUploadMediaResult
} from '@client/newsletter/types'
import type {
    WaDownloadMediaOptions,
    WaIncomingAddonEvent,
    WaIncomingMessageEvent,
    WaSendMessageOptions
} from '@client/types'
import type { Logger } from '@infra/log/types'
import { MEDIA_UPLOAD_PATHS } from '@media/constants'
import type { WaMediaTransferClient } from '@media/transfer/WaMediaTransferClient'
import type { MediaKind } from '@media/types'
import {
    buildAddonSenderPairs,
    collectUniqueUserJids,
    decodeAddonPlaintext,
    decryptAddonPayloadWithSenderFallback,
    identifyEncryptedAddon,
    isAddonParentOurs,
    resolveAddonParentSenderFromKey,
    resolveParentMessageSecret,
    resolvePollOptionNames
} from '@message/crypto/addon-crypto'
import { unwrapMessage } from '@message/encode/content'
import { resolveMediaPayload } from '@message/encode/media-payload'
import { encodeGroupHistoryBundle } from '@message/kinds/group-history'
import type {
    WaMediaRetryRequest,
    WaMediaRetryRequester,
    WaMediaRetryResult
} from '@message/primitives/media-retry'
import type { PeerDataOperationRequester } from '@message/primitives/peer-data-operation'
import type {
    WaMessagePublishResult,
    WaSendMessageContent,
    WaSendReceiptEventOptions,
    WaSendReceiptInput,
    WaSendReceiptOptions
} from '@message/types'
import type { WaMexOperationResponses } from '@mex'
import { proto, type Proto } from '@proto'
import { applyDeviceToJid, isGroupJid, isNewsletterJid, normalizeRecipientJid } from '@protocol/jid'
import type { WaMessageSecretStore } from '@store/contracts/message-secret.store'
import type { WaMessageStore } from '@store/contracts/message.store'
import { runMexQuery, type WaMexQuerySocket } from '@transport/node/mex/client'
import { readAllBytes } from '@util/bytes'
import { resolveOptionalPositive, resolvePositive, tryAsNumber, tryAsString } from '@util/coercion'
import { longToNumber, toError } from '@util/primitives'

export interface WaMessageCoordinatorDeps {
    readonly messageDispatch: WaMessageDispatchCoordinator
    readonly mediaTransfer: WaMediaTransferClient
    /** Backs {@link WaMessageCoordinator.requestMediaReupload}. */
    readonly mediaRetry: WaMediaRetryRequester
    /** Media upload wiring shared with the send path; backs {@link WaMessageCoordinator.upload}. */
    readonly mediaUploadOptions: WaMediaMessageOptions
    readonly logger: Logger
    readonly messageStore: WaMessageStore
    readonly messageSecretStore: WaMessageSecretStore
    readonly trustedContactToken: WaTrustedContactTokenCoordinator
    readonly emitAddon: (event: WaIncomingAddonEvent) => void
    readonly mexSocket: WaMexQuerySocket
    readonly peerDataOperation: PeerDataOperationRequester
    /**
     * Server-synced `group_history_send` AB-prop. WhatsApp gates the sender
     * side per account, and rejects the stanza with SMAX_INVALID when it is
     * off, so {@link WaMessageCoordinator.shareGroupHistory} checks it before
     * spending an upload.
     */
    readonly isGroupHistorySendEnabled: () => boolean
    /**
     * Reads a server-synced numeric AB-prop, falling back to its shipped
     * default. Sole source for the group-history message-count limit, so a
     * server-side change takes effect without a release.
     */
    readonly getAbPropNumber: (name: WaAbPropName) => number
    /**
     * This account's own LID and phone-number JIDs, either of which may be
     * unknown. When the parent of an add-on (or the add-on itself) was sent
     * by this account, its author is always one of them, whatever author was
     * stored with the parent.
     */
    readonly getOwnJids: () => readonly (string | undefined)[]
    /** Plaintext newsletter upload; backs the channel path of {@link WaMessageCoordinator.sendLivePhoto}. */
    readonly uploadNewsletterMedia: (
        input: WaNewsletterUploadMediaInput
    ) => Promise<WaNewsletterUploadMediaResult>
}

/** MIME type the group-history bundle is uploaded and advertised under. */
const GROUP_HISTORY_BUNDLE_MIMETYPE = 'application/protobuf'

/** Oldest `messageTimestamp` across `messages`, in seconds; `undefined` when none carries one. */
function oldestTimestampSeconds(messages: readonly Proto.IWebMessageInfo[]): number | undefined {
    let oldest: number | undefined
    for (let index = 0; index < messages.length; index += 1) {
        const timestamp = longToNumber(messages[index].messageTimestamp)
        if (timestamp > 0 && (oldest === undefined || timestamp < oldest)) {
            oldest = timestamp
        }
    }
    return oldest
}

export interface WaShareGroupHistoryInput {
    /**
     * Members to share the history with. Must be current members of the group,
     * written in the group's own addressing mode - a LID-addressed group only
     * matches `@lid` entries, and a PN one only matches `@s.whatsapp.net`.
     * Anything else throws, naming the mode the group uses. Read the mode off
     * `client.group.queryGroupMetadata()`, whose participants carry both forms.
     */
    readonly toJids: readonly string[]
    /**
     * How many of the most recent messages to read from the mailbox store.
     * Defaults to WhatsApp's `group_history_message_count_limit` (100).
     * Ignored when {@link messages} is supplied - that list is bundled as-is.
     */
    readonly count?: number
    /**
     * Only read messages at or after this timestamp (ms) from the mailbox
     * store. Ignored when {@link messages} is supplied.
     */
    readonly sinceMs?: number
    /**
     * Messages to bundle, bypassing the mailbox store entirely - {@link count}
     * and {@link sinceMs} do not apply, so the caller owns the windowing.
     * Required when the `messages` store domain is `'none'` (the default),
     * since there is nothing to read back in that case.
     */
    readonly messages?: readonly Proto.IWebMessageInfo[]
    /**
     * Pinned messages older than the shared window. The receiver injects these
     * regardless of the age cutoff it applies to `messages`.
     */
    readonly outOfWindowPinnedMessages?: readonly Proto.IWebMessageInfo[]
}

export interface WaShareGroupHistoryResult {
    /** Stanza id of the bundle message, fanned out only to `historyReceivers`. */
    readonly bundleMessageId: string
    /**
     * Stanza id of the notice message, sent to the whole group. Absent when the
     * notice failed to send: the bundle still reached its receivers, so do not
     * retry the share - it would upload and deliver the history a second time.
     */
    readonly noticeMessageId?: string
    readonly messagesCount: number
    readonly historyReceivers: readonly string[]
    readonly nonHistoryReceivers: readonly string[]
}

export interface WaRequestHistorySyncInput {
    /** Chat the older messages should be fetched from. */
    readonly chatJid: string
    /**
     * Id of the oldest message currently in the local view. The server
     * pages backwards from this anchor. Omit to let the server pick its
     * own anchor (rarely useful).
     */
    readonly oldestMsgId?: string
    /** Whether {@link oldestMsgId} was sent by the current account. */
    readonly oldestMsgFromMe?: boolean
    /** Epoch ms of the oldest local message; pairs with {@link oldestMsgId}. */
    readonly oldestMsgTimestampMs?: number
    /**
     * How many older messages to request. WhatsApp Web defaults to the
     * server-side `history_sync_on_demand_message_count` AB-prop (~50);
     * passing nothing here leaves the field unset so the server applies
     * its own default.
     */
    readonly count?: number
}

/** Options for {@link WaMessageCoordinator.syncSignalSession}. */
export interface WaSyncSignalSessionOptions {
    /** Drops the session, keeping the identity, and fetches a fresh one. */
    readonly force?: boolean
    /** The identity changed: drops the session and fetches with `reason="identity"`. */
    readonly reasonIdentity?: boolean
}

export interface WaReachoutTimelock {
    readonly isActive: boolean
    readonly enforcementType: string | null
    readonly enforcementEndsAt: number | null
}

export type WaMessageCappingType = 'INDIVIDUAL_NEW_CHAT_THREAD'

export interface WaMessageCappingInfo {
    readonly totalQuota: number | null
    readonly usedQuota: number | null
    readonly cycleStartAt: number | null
    readonly cycleEndAt: number | null
    readonly serverSentAt: number | null
    readonly oteStatus: string | null
    readonly mvStatus: string | null
    readonly cappingStatus: string | null
}

function parseReachoutTimelockMexResponse(
    data: WaMexOperationResponses['FetchReachoutTimelock'] | null
): WaReachoutTimelock {
    const root = data?.xwa2_fetch_account_reachout_timelock
    return {
        isActive: root?.is_active === true,
        enforcementType: tryAsString(root?.enforcement_type),
        enforcementEndsAt: tryAsNumber(root?.time_enforcement_ends)
    }
}

function parseMessageCappingMexResponse(
    data: WaMexOperationResponses['FetchNewChatMessageCappingInfo'] | null
): WaMessageCappingInfo {
    const root = data?.xwa2_message_capping_info
    return {
        totalQuota: tryAsNumber(root?.total_quota),
        usedQuota: tryAsNumber(root?.used_quota),
        cycleStartAt: tryAsNumber(root?.cycle_start_timestamp),
        cycleEndAt: tryAsNumber(root?.cycle_end_timestamp),
        serverSentAt: tryAsNumber(root?.server_sent_timestamp),
        oteStatus: tryAsString(root?.ote_status),
        mvStatus: tryAsString(root?.mv_status),
        cappingStatus: tryAsString(root?.capping_status)
    }
}

/**
 * Media kinds accepted by {@link WaMessageCoordinator.upload}. `gif` is a
 * GIF-playback video, `ptt` a voice note, `ptv` a round video note.
 */
export type WaUploadMediaType = MediaKind | 'gif' | 'ptt'

/** Options for {@link WaMessageCoordinator.upload}. */
export interface WaUploadMediaOptions {
    /** Media type: sets the encryption context and CDN upload path. */
    readonly type: WaUploadMediaType
    /** `Content-Type` for the upload and the mimetype for the message proto. */
    readonly mimetype?: string
    /** Reuse a 32-byte media key instead of generating one. */
    readonly mediaKey?: Uint8Array
    /** Override the streaming sidecar (default on for video/ptv/audio/gif/ptt). */
    readonly sidecar?: boolean
    /** Animated-sticker first-frame length for the first-frame sidecar. */
    readonly firstFrameLength?: number
    /** Per-upload transfer timeout override (ms). */
    readonly timeoutMs?: number
    /** Cancellation signal forwarded to the CDN request. */
    readonly signal?: AbortSignal
}

/**
 * Reusable descriptor returned by {@link WaMessageCoordinator.upload}: the
 * {@link UploadResult} fields plus the media-key timestamp and echoed mimetype.
 */
export interface WaMediaUploadResult extends UploadResult {
    /** Unix seconds the media key was minted; belongs on the message proto. */
    readonly mediaKeyTimestamp: number
    /** Echo of the `mimetype` option when provided. */
    readonly mimetype?: string
}

/** Still image half of a live photo; the caption belongs here. */
export interface WaLivePhotoImageInput {
    readonly media: WaUploadMediaSource
    readonly mimetype: string
    readonly caption?: string
    readonly width?: number
    readonly height?: number
    readonly jpegThumbnail?: Uint8Array
}

/** Motion video half of a live photo. */
export interface WaLivePhotoVideoInput {
    readonly media: WaUploadMediaSource
    readonly mimetype: string
    readonly seconds?: number
    readonly width?: number
    readonly height?: number
    readonly jpegThumbnail?: Uint8Array
    /**
     * Offset of the still frame inside the motion video, in milliseconds.
     * Defaults to 0 (the first frame is the still).
     */
    readonly motionPhotoPresentationOffsetMs?: number
}

/** Input for {@link WaMessageCoordinator.sendLivePhoto}. */
export interface WaSendLivePhotoInput {
    readonly image: WaLivePhotoImageInput
    readonly video: WaLivePhotoVideoInput
}

/** Publish results of both halves of a live photo, still first. */
export interface WaSendLivePhotoResult {
    readonly image: WaMessagePublishResult
    readonly video: WaMessagePublishResult
}

const SIDECAR_UPLOAD_TYPES: ReadonlySet<WaUploadMediaType> = new Set([
    'video',
    'ptv',
    'audio',
    'gif',
    'ptt'
])

async function normalizeUploadSource(source: WaUploadMediaSource): Promise<Uint8Array | Readable> {
    if (source instanceof Uint8Array) {
        return source
    }
    if (typeof source === 'string') {
        await assertReadableFile(source)
        return createReadStream(source)
    }
    if (isReadableStream(source)) {
        return source
    }
    throw new Error('media upload received unsupported source type')
}

/**
 * Coordinates outbound message sending, receipts, addon decryption, media
 * upload/download, and the related MEX account queries. Accessed via
 * {@link WaClient.message}.
 */
export class WaMessageCoordinator {
    private readonly messageDispatch: WaMessageDispatchCoordinator
    private readonly mediaTransfer: WaMediaTransferClient
    private readonly mediaRetry: WaMediaRetryRequester
    private readonly mediaUploadOptions: WaMediaMessageOptions
    private readonly logger: Logger
    private readonly messageStore: WaMessageStore
    private readonly messageSecretStore: WaMessageSecretStore
    private readonly trustedContactToken: WaTrustedContactTokenCoordinator
    private readonly emitAddon: (event: WaIncomingAddonEvent) => void
    private readonly mexSocket: WaMexQuerySocket
    private readonly peerDataOperation: PeerDataOperationRequester
    private readonly isGroupHistorySendEnabled: () => boolean
    private readonly getAbPropNumber: (name: WaAbPropName) => number
    private readonly getOwnJids: () => readonly (string | undefined)[]
    private readonly uploadNewsletterMedia: WaMessageCoordinatorDeps['uploadNewsletterMedia']

    public constructor(deps: WaMessageCoordinatorDeps) {
        this.messageDispatch = deps.messageDispatch
        this.mediaTransfer = deps.mediaTransfer
        this.mediaRetry = deps.mediaRetry
        this.mediaUploadOptions = deps.mediaUploadOptions
        this.logger = deps.logger
        this.messageStore = deps.messageStore
        this.messageSecretStore = deps.messageSecretStore
        this.trustedContactToken = deps.trustedContactToken
        this.emitAddon = deps.emitAddon
        this.mexSocket = deps.mexSocket
        this.peerDataOperation = deps.peerDataOperation
        this.isGroupHistorySendEnabled = deps.isGroupHistorySendEnabled
        this.getAbPropNumber = deps.getAbPropNumber
        this.getOwnJids = deps.getOwnJids
        this.uploadNewsletterMedia = deps.uploadNewsletterMedia
    }

    /**
     * Asks the server to backfill older messages for `chatJid` beyond what
     * arrived in the initial history-sync. Implemented as a
     * `PeerDataOperationRequestMessage` (type `HISTORY_SYNC_ON_DEMAND`)
     * sent to this account's own user JID; the response arrives later as
     * a `history_sync_chunk` event the same way the bootstrap chunks do -
     * subscribe before calling if you need to react to the chunk.
     *
     * The method returns once the request is dispatched (with the protocol
     * message id), **not** when the chunk arrives. Pair `oldestMsgId` +
     * `oldestMsgTimestampMs` + `oldestMsgFromMe` from the topmost message
     * currently visible to page backwards correctly.
     */
    public async requestHistorySync(
        input: WaRequestHistorySyncInput
    ): Promise<{ readonly messageId: string }> {
        const chatJid = normalizeRecipientJid(input.chatJid)
        const onDemandMsgCount = resolveOptionalPositive(input.count, 'count')
        if (input.oldestMsgTimestampMs !== undefined) {
            if (
                !Number.isFinite(input.oldestMsgTimestampMs) ||
                !Number.isSafeInteger(input.oldestMsgTimestampMs) ||
                input.oldestMsgTimestampMs < 0
            ) {
                throw new Error(`invalid oldestMsgTimestampMs: ${input.oldestMsgTimestampMs}`)
            }
        }
        const historySyncOnDemandRequest: Proto.Message.PeerDataOperationRequestMessage.IHistorySyncOnDemandRequest =
            {
                chatJid,
                supportInlineResponse: true,
                ...(input.oldestMsgId === undefined ? {} : { oldestMsgId: input.oldestMsgId }),
                ...(input.oldestMsgFromMe === undefined
                    ? {}
                    : { oldestMsgFromMe: input.oldestMsgFromMe }),
                ...(input.oldestMsgTimestampMs === undefined
                    ? {}
                    : { oldestMsgTimestampMs: input.oldestMsgTimestampMs }),
                ...(onDemandMsgCount === undefined ? {} : { onDemandMsgCount })
            }
        return this.peerDataOperation.send(
            proto.Message.PeerDataOperationRequestType.HISTORY_SYNC_ON_DEMAND,
            { historySyncOnDemandRequest }
        )
    }

    /**
     * Shares recent group history with members who joined after the fact - the
     * counterpart of the `group_history_bundle` event on the receiving side.
     *
     * Sends two messages: the bundle itself, encrypted per device and fanned
     * out **only** to `toJids` (never to the whole group), followed by a hidden
     * notice addressed to everyone so other clients can render the "history was
     * shared" marker.
     *
     * WhatsApp gates the sender side per account through the `group_history_send`
     * AB-prop and rejects the stanza with SMAX_INVALID when it is off, so this
     * throws up front rather than spending an upload. Admin-only groups
     * (`memberShareGroupHistoryMode: 'admin_share'`) reject a share from a
     * regular member server-side - read `client.group.queryGroupMetadata()`
     * first if you want to check that too.
     *
     * @throws when the account is not allowed to share group history, when
     * `groupJid` is not a group, when any of `toJids` is not a current member
     * (or is this account), or when there is nothing to bundle.
     * @example
     * ```ts
     * await client.message.shareGroupHistory('12036@g.us', {
     *     toJids: ['5511999999999@s.whatsapp.net'],
     *     count: 50
     * })
     * ```
     */
    public async shareGroupHistory(
        groupJid: string,
        input: WaShareGroupHistoryInput
    ): Promise<WaShareGroupHistoryResult> {
        const normalizedGroupJid = normalizeRecipientJid(groupJid)
        if (!isGroupJid(normalizedGroupJid)) {
            throw new Error(`shareGroupHistory requires a group jid: ${normalizedGroupJid}`)
        }
        if (input.toJids.length === 0) {
            throw new Error('shareGroupHistory requires at least one recipient')
        }
        const messageLimit = resolvePositive(
            input.count,
            this.getAbPropNumber('group_history_message_count_limit'),
            'count'
        )
        if (!this.isGroupHistorySendEnabled()) {
            throw new Error(
                'shareGroupHistory is disabled for this account (group_history_send is off)'
            )
        }

        const audience = await this.messageDispatch.resolveGroupHistoryAudience(
            normalizedGroupJid,
            input.toJids
        )
        if (audience.requestedSelf) {
            throw new Error('shareGroupHistory cannot share history with this account itself')
        }
        if (audience.unknownJids.length > 0) {
            throw new Error(
                `shareGroupHistory recipients are not members of the group (addressing mode: ${audience.addressingMode}): ${audience.unknownJids.join(', ')}`
            )
        }
        if (audience.historyReceivers.length === 0) {
            throw new Error('shareGroupHistory resolved no recipients')
        }

        const messages =
            input.messages ??
            (await this.loadGroupHistoryMessages(normalizedGroupJid, messageLimit, input.sinceMs))
        if (messages.length === 0) {
            throw new Error('shareGroupHistory found no messages to share')
        }

        const { compressed } = await encodeGroupHistoryBundle(
            messages,
            input.outOfWindowPinnedMessages
        )
        const upload = await uploadMedia(this.mediaUploadOptions, {
            source: compressed,
            cryptoType: 'group-history',
            uploadPath: MEDIA_UPLOAD_PATHS['group-history'],
            contentType: GROUP_HISTORY_BUNDLE_MIMETYPE,
            sidecar: false,
            logLabel: 'group history bundle upload'
        })

        const oldestInWindow = oldestTimestampSeconds(messages)
        const oldestPin = oldestTimestampSeconds(input.outOfWindowPinnedMessages ?? [])
        const oldestInBundle =
            oldestPin === undefined
                ? oldestInWindow
                : oldestInWindow === undefined
                  ? oldestPin
                  : Math.min(oldestInWindow, oldestPin)
        const metadata: Proto.Message.IMessageHistoryMetadata = {
            historyReceivers: audience.historyReceivers as string[],
            nonHistoryReceivers: audience.nonHistoryReceivers as string[],
            messageCount: messages.length,
            oldestMessageTimestampInWindow: oldestInWindow,
            oldestMessageTimestampInBundle: oldestInBundle
        }

        const bundleResult = await this.send(normalizedGroupJid, {
            messageHistoryBundle: {
                mimetype: GROUP_HISTORY_BUNDLE_MIMETYPE,
                fileSha256: upload.fileSha256,
                fileEncSha256: upload.fileEncSha256,
                mediaKey: upload.mediaKey,
                directPath: upload.directPath,
                mediaKeyTimestamp: this.mediaUploadOptions.serverClock.nowSeconds(),
                messageHistoryMetadata: metadata
            }
        })

        let noticeMessageId: string | undefined
        try {
            noticeMessageId = (
                await this.send(normalizedGroupJid, {
                    messageHistoryNotice: { messageHistoryMetadata: metadata }
                })
            ).id
        } catch (error) {
            this.logger.warn('group history notice failed after the bundle was delivered', {
                groupJid: normalizedGroupJid,
                id: bundleResult.id,
                receiverCount: audience.historyReceivers.length,
                message: toError(error).message
            })
        }

        this.logger.debug('shared group history', {
            groupJid: normalizedGroupJid,
            id: bundleResult.id,
            messagesCount: messages.length,
            receiverCount: audience.historyReceivers.length
        })

        return {
            bundleMessageId: bundleResult.id,
            noticeMessageId,
            messagesCount: messages.length,
            historyReceivers: audience.historyReceivers,
            nonHistoryReceivers: audience.nonHistoryReceivers
        }
    }

    /**
     * Reads the most recent messages of a group back out of the mailbox store
     * and rebuilds the `WebMessageInfo` shape a bundle carries. Yields nothing
     * when the `messages` store domain is `'none'`.
     */
    private async loadGroupHistoryMessages(
        groupJid: string,
        limit: number,
        sinceMs?: number
    ): Promise<readonly Proto.IWebMessageInfo[]> {
        const records = await this.messageStore.listByThread(groupJid, limit)
        const messages: Proto.IWebMessageInfo[] = []
        for (let index = 0; index < records.length; index += 1) {
            const record = records[index]
            if (!record.messageBytes) {
                continue
            }
            if (sinceMs !== undefined && (record.timestampMs ?? 0) < sinceMs) {
                continue
            }
            messages[messages.length] = {
                key: {
                    id: record.id,
                    remoteJid: groupJid,
                    fromMe: record.fromMe,
                    participant: record.participantJid ?? record.senderJid
                },
                message: proto.Message.decode(record.messageBytes),
                messageTimestamp: Math.floor((record.timestampMs ?? 0) / 1_000)
            }
        }
        return messages
    }

    /**
     * Fetches the server-side "reachout" timelock that throttles cold outreach
     * to non-contacts, returning the active window when enforcement is on.
     */
    public async getReachoutTimelock(): Promise<WaReachoutTimelock> {
        const data = await runMexQuery(this.mexSocket, 'FetchReachoutTimelock', {})
        return parseReachoutTimelockMexResponse(data)
    }

    /**
     * Fetches the per-cycle message capping info applied to new-chat threads
     * (quota, used, cycle boundaries, status flags).
     */
    public async getNewChatMessageCapping(
        type: WaMessageCappingType = 'INDIVIDUAL_NEW_CHAT_THREAD'
    ): Promise<WaMessageCappingInfo> {
        const data = await runMexQuery(this.mexSocket, 'FetchNewChatMessageCappingInfo', {
            input: { type }
        })
        return parseMessageCappingMexResponse(data)
    }

    /**
     * Syncs the Signal session of the device `jid` resolves to (a user JID is
     * device 0). With no options it only ensures a session exists. `force`
     * rebuilds it, keeping the identity. `reasonIdentity` rebuilds it as an
     * identity change and reissues the trusted-contact token; it wins over
     * `force`. Throws for group JIDs and when the key-bundle fetch fails, in
     * which case the old session is already gone.
     */
    public syncSignalSession(jid: string, options?: WaSyncSignalSessionOptions): Promise<void>
    /** @deprecated Pass `{ reasonIdentity: true }` instead. */
    public syncSignalSession(jid: string, reasonIdentity: boolean): Promise<void>
    public async syncSignalSession(
        jid: string,
        options: boolean | WaSyncSignalSessionOptions = {}
    ): Promise<void> {
        const normalized = typeof options === 'boolean' ? { reasonIdentity: options } : options
        await this.messageDispatch.syncSignalSession(jid, normalized)
        if (normalized.reasonIdentity) {
            this.trustedContactToken.reissueOnIdentityChange(jid).catch((err) =>
                this.logger.warn('tc token reissue on identity change failed', {
                    jid,
                    message: toError(err).message
                })
            )
        }
    }

    /**
     * Sends a message (any {@link WaSendMessageContent} kind – text, media,
     * poll, reaction, edit, revoke, etc.) to `to` and returns the publish
     * result containing the stanza id and ack metadata.
     *
     * `to` accepts any JID accepted by {@link normalizeRecipientJid}: bare
     * digits (`'5511999999999'`), a phone JID (`'5511…@s.whatsapp.net'`),
     * a group JID (`'…@g.us'`), or a LID. See the {@link WaSendMessageContent}
     * union for the full kind list.
     *
     * **Gotchas:**
     * - The stanza id is auto-generated unless you set `options.id`. Reusing
     *   an id manually makes the send idempotent on the server but is also how
     *   internal retries (`maxAttempts`) work – don't reuse ids across
     *   logically distinct messages.
     * - Sending to a `@newsletter` JID routes through a separate code path
     *   that ignores most of `options` (no quote/forward/edit semantics).
     * - Addon-crypto kinds (poll-vote, reaction, message-edit, ...) require an
     *   authenticated session (`meJid` present) – throws otherwise.
     * - Group sends fan out to every cached member device. If your
     *   `groupMetadata` cache is empty/disabled, this triggers a metadata IQ
     *   per send (rate-limited server-side, see {@link WaCreateStoreOptions}).
     *
     * @example
     * ```ts
     * // 1. Plain text (string shorthand)
     * await client.message.send('5511999999999', 'hello!')
     *
     * // 2. Reply with mention
     * await client.message.send(groupJid, {
     *     type: 'text',
     *     text: '@5511999999999 ping',
     *     contextInfo: {
     *         mentionedJid: ['5511999999999@s.whatsapp.net'],
     *         quoted: { key: { remoteJid: groupJid, fromMe: false, id: incomingId } }
     *     }
     * })
     *
     * // 3. Image from a file path (the encoder opens + streams it for you)
     * await client.message.send(jid, {
     *     type: 'image',
     *     media: '/tmp/photo.jpg',
     *     mimetype: 'image/jpeg',
     *     caption: 'check this out'
     * })
     *
     * // 4. React to an incoming message (empty emoji = unreact)
     * await client.message.send(event.key.remoteJid, {
     *     type: 'reaction',
     *     emoji: '👍',
     *     target: event.key // or pass the whole event
     * })
     *
     * // 5. Poll
     * const result = await client.message.send(jid, {
     *     type: 'poll',
     *     name: 'lunch?',
     *     options: ['pizza', 'sushi', 'burger'],
     *     selectableCount: 1
     * })
     * console.log('sent as', result.id)
     * ```
     */
    public send(
        to: string,
        content: WaSendMessageContent,
        options: WaSendMessageOptions = {}
    ): Promise<WaMessagePublishResult> {
        return this.messageDispatch.sendMessage(to, content, options)
    }

    /**
     * Sends a live photo (motion photo): the still image first, then the
     * motion video bound to it with a `MOTION_PHOTO` message association, so
     * receiving clients render one press-and-hold photo instead of two
     * messages. Works in 1:1 chats, groups, and newsletters/channels; the
     * caption belongs on the still.
     *
     * The two halves are two publishes: if the video half fails, the still is
     * already delivered as a plain photo and the error propagates - retrying
     * the whole call would post the still twice.
     *
     * @example
     * ```ts
     * await client.message.sendLivePhoto(jid, {
     *     image: { media: stillBytes, mimetype: 'image/jpeg', caption: 'hi' },
     *     video: { media: motionBytes, mimetype: 'video/mp4', seconds: 3 }
     * })
     * ```
     */
    public async sendLivePhoto(
        to: string,
        input: WaSendLivePhotoInput,
        options: WaSendMessageOptions = {}
    ): Promise<WaSendLivePhotoResult> {
        const recipientJid = normalizeRecipientJid(to)
        // The motion video is the same post as the still, so it carries the
        // same view-once / disappearing settings. Message-specific options
        // (id, editKey, quote, forward, mentions, ...) stay on the still.
        const videoOptions: WaSendMessageOptions = {
            ...(options.viewOnce !== undefined ? { viewOnce: options.viewOnce } : {}),
            ...(options.expirationSeconds !== undefined
                ? { expirationSeconds: options.expirationSeconds }
                : {}),
            ...(options.ephemeralSettingTimestamp !== undefined
                ? { ephemeralSettingTimestamp: options.ephemeralSettingTimestamp }
                : {}),
            ...(options.disappearingModeTrigger !== undefined
                ? { disappearingModeTrigger: options.disappearingModeTrigger }
                : {}),
            ...(options.disableGroupEphemeralAutoInject !== undefined
                ? { disableGroupEphemeralAutoInject: options.disableGroupEphemeralAutoInject }
                : {}),
            ...(options.disableDirectEphemeralAutoInject !== undefined
                ? { disableDirectEphemeralAutoInject: options.disableDirectEphemeralAutoInject }
                : {})
        }
        const imageContent = {
            type: 'image' as const,
            media: input.image.media,
            mimetype: input.image.mimetype,
            caption: input.image.caption,
            width: input.image.width,
            height: input.image.height,
            jpegThumbnail: input.image.jpegThumbnail
        }
        if (isNewsletterJid(recipientJid)) {
            // Channels have no view-once or disappearing messages; reject
            // before uploading so neither half is published without them.
            const unsupported: string[] = []
            if (options.viewOnce) unsupported.push('viewOnce')
            if (options.expirationSeconds) unsupported.push('expirationSeconds')
            if (options.ephemeralSettingTimestamp !== undefined) {
                unsupported.push('ephemeralSettingTimestamp')
            }
            if (options.disappearingModeTrigger !== undefined) {
                unsupported.push('disappearingModeTrigger')
            }
            if (unsupported.length > 0) {
                throw new Error(`newsletter sends do not support: ${unsupported.join(', ')}`)
            }
            const upload = await this.uploadNewsletterMedia({
                type: 'video',
                media: input.video.media,
                mimetype: input.video.mimetype
            })
            if (!upload.handle) {
                throw new Error(
                    'newsletter live photo upload returned no media handle; ' +
                        'the motion video cannot be published without media_id'
                )
            }
            const image = await this.send(recipientJid, imageContent, options)
            const video = await this.send(
                recipientJid,
                {
                    videoMessage: {
                        url: upload.url,
                        directPath: upload.directPath,
                        fileSha256: upload.fileSha256,
                        fileLength: upload.fileLength,
                        mimetype: input.video.mimetype,
                        seconds: input.video.seconds,
                        width: input.video.width,
                        height: input.video.height,
                        jpegThumbnail: input.video.jpegThumbnail,
                        motionPhotoPresentationOffsetMs:
                            input.video.motionPhotoPresentationOffsetMs ?? 0
                    },
                    messageContextInfo: {
                        messageAssociation: {
                            associationType: proto.MessageAssociation.AssociationType.MOTION_PHOTO,
                            parentMessageKey: {
                                remoteJid: recipientJid,
                                id: image.id,
                                fromMe: true
                            }
                        }
                    }
                },
                { ...videoOptions, additionalAttributes: { media_id: upload.handle } }
            )
            return { image, video }
        }
        const image = await this.send(recipientJid, imageContent, options)
        const parentMessageKey: Proto.IMessageKey = {
            remoteJid: recipientJid,
            id: image.id,
            fromMe: true,
            ...(isGroupJid(recipientJid)
                ? {
                      participant: this.getOwnJids().find((jid) => jid?.endsWith('@lid'))
                  }
                : {})
        }
        const video = await this.send(
            recipientJid,
            {
                type: 'video',
                media: input.video.media,
                mimetype: input.video.mimetype,
                seconds: input.video.seconds,
                width: input.video.width,
                height: input.video.height,
                jpegThumbnail: input.video.jpegThumbnail,
                motionPhotoPresentationOffsetMs: input.video.motionPhotoPresentationOffsetMs ?? 0,
                messageContextInfo: {
                    messageAssociation: {
                        associationType: proto.MessageAssociation.AssociationType.MOTION_PHOTO,
                        parentMessageKey
                    }
                }
            },
            videoOptions
        )
        return { image, video }
    }

    /**
     * Sends a receipt (delivery / read / played / inactive). Overloads:
     * - Pass one or many `WaIncomingMessageEvent` to auto-derive chat/sender
     *   metadata and batch ids by chat.
     * - Pass an explicit `(jid, ids, options)` triple for manual control.
     *
     * **You usually don't need to call this for `'delivery'`** - the library
     * already auto-ACKs delivery on every incoming `<message>` it decrypts
     * successfully. Use this manually for `'read'`/`'played'` (read receipts
     * the user explicitly toggled) or for `'inactive'`/retry receipts.
     */
    public sendReceipt(
        target: WaIncomingMessageEvent | readonly WaIncomingMessageEvent[],
        options?: WaSendReceiptEventOptions
    ): Promise<void>
    public sendReceipt(
        jid: string,
        ids: string | readonly string[],
        options?: WaSendReceiptOptions
    ): Promise<void>
    public async sendReceipt(
        first: string | WaIncomingMessageEvent | readonly WaIncomingMessageEvent[],
        second?: string | readonly string[] | WaSendReceiptEventOptions,
        third?: WaSendReceiptOptions
    ): Promise<void> {
        if (typeof first === 'string') {
            const ids = second as string | readonly string[]
            await this.dispatchReceipt(first, ids, third ?? {})
            return
        }
        const events = Array.isArray(first) ? first : [first as WaIncomingMessageEvent]
        const options = (second as WaSendReceiptEventOptions | undefined) ?? {}
        const targets = events.map((event: WaIncomingMessageEvent) => {
            if (!event.key.remoteJid || !event.key.id) {
                throw new Error('sendReceipt event is missing key.remoteJid or key.id')
            }
            const senderJid = event.key.participant ?? event.key.remoteJid
            return {
                chatJid: event.key.remoteJid,
                id: event.key.id,
                senderJid: senderJid
                    ? applyDeviceToJid(senderJid, event.key.senderDevice)
                    : undefined,
                isGroupChat: event.key.isGroup,
                isBroadcastChat: event.key.isBroadcast
            }
        })
        for (const group of aggregateReceiptTargets(targets)) {
            await this.dispatchReceipt(group.jid, group.ids, {
                ...options,
                participant: group.participant
            })
        }
    }

    /**
     * Encrypts and uploads standalone media to the WhatsApp CDN and returns the
     * reusable descriptor, without sending a message - pre-upload once and
     * reference it across sends, or build custom protos. Needs a connected
     * session (the host token comes from a `media_conn` IQ). `source` is bytes,
     * a file path, or a `Readable`. To send the result, spread its fields onto
     * the matching proto message and pass that to {@link send}.
     *
     * @throws when `source` is unsupported, the file is unreadable, or the upload fails.
     * @example
     * ```ts
     * const media = await client.message.upload(await readFile('photo.jpg'), {
     *     type: 'image',
     *     mimetype: 'image/jpeg'
     * })
     * await client.message.send(jid, {
     *     imageMessage: {
     *         url: media.url,
     *         directPath: media.directPath,
     *         mediaKey: media.mediaKey,
     *         fileSha256: media.fileSha256,
     *         fileEncSha256: media.fileEncSha256,
     *         fileLength: media.fileLength,
     *         mediaKeyTimestamp: media.mediaKeyTimestamp,
     *         mimetype: media.mimetype
     *     }
     * })
     * ```
     */
    public async upload(
        source: WaUploadMediaSource,
        options: WaUploadMediaOptions
    ): Promise<WaMediaUploadResult> {
        const uploadPath = MEDIA_UPLOAD_PATHS[options.type as keyof typeof MEDIA_UPLOAD_PATHS]
        if (!uploadPath) {
            throw new Error(`unknown media upload type: ${String(options.type)}`)
        }
        const result = await uploadMedia(this.mediaUploadOptions, {
            source: await normalizeUploadSource(source),
            cryptoType: options.type,
            uploadPath,
            contentType: options.mimetype,
            mediaKey: options.mediaKey,
            sidecar: options.sidecar ?? SIDECAR_UPLOAD_TYPES.has(options.type),
            firstFrameLength: options.firstFrameLength,
            timeoutMs: options.timeoutMs,
            signal: options.signal,
            logLabel: 'user media upload'
        })
        return {
            ...result,
            mediaKeyTimestamp: this.mediaUploadOptions.serverClock.nowSeconds(),
            mimetype: options.mimetype
        }
    }

    /**
     * Resolves the media payload inside `source` and returns a `Readable`
     * stream of the decrypted bytes. Throws when the message has no
     * downloadable media.
     *
     * **Caller owns the stream** - pipe it somewhere or call `.destroy()` to
     * release the underlying socket; an unconsumed stream leaks the connection.
     * MAC + SHA-256 verification runs **as bytes are consumed**, so if you
     * abort mid-read you've consumed unverified bytes. Pass `options.signal`
     * to cancel cleanly, or use {@link downloadBytes} / {@link downloadToFile}
     * for one-shot verified downloads.
     */
    public async download(
        source: WaIncomingMessageEvent | Proto.IMessage,
        options: WaDownloadMediaOptions = {}
    ): Promise<Readable> {
        return downloadMediaMessage(source, { ...options, transfer: this.mediaTransfer })
    }

    /**
     * Convenience wrapper around {@link download} that streams the decrypted
     * media directly to `filePath`. On failure the **partial file is not
     * cleaned up** - delete it yourself in the error handler if you don't
     * want to leak corrupted artifacts.
     */
    public async downloadToFile(
        source: WaIncomingMessageEvent | Proto.IMessage,
        filePath: string,
        options: WaDownloadMediaOptions = {}
    ): Promise<void> {
        const stream = await this.download(source, options)
        await pipeline(stream, createWriteStream(filePath))
    }

    /**
     * Convenience wrapper around {@link download} that buffers the decrypted
     * media into a single `Uint8Array`. Use only for small media – caps via
     * `options.maxBytes`.
     */
    public async downloadBytes(
        source: WaIncomingMessageEvent | Proto.IMessage,
        options: WaDownloadMediaOptions = {}
    ): Promise<Uint8Array> {
        const stream = await this.download(source, options)
        return readAllBytes(stream, { maxBytes: options.maxBytes })
    }

    /**
     * Asks the sender's primary device to re-upload a message's media, for when
     * the CDN answers `404`/`410` because the blob expired - typically old
     * media surfaced by a history sync. Sends a `server-error` receipt carrying
     * the sealed request and resolves once the server answers with a
     * `mediaretry` notification, usually within a couple of seconds.
     *
     * On `result: 'success'` the media key, hashes, and length of the original
     * message normally stay valid, so patch the fresh `directPath` into the
     * message and download again. A second call for a message already in
     * flight joins the first request instead of sending another receipt.
     *
     * A `success` is not a guarantee that the original key still opens the
     * blob. Some primaries re-encrypt the file on every re-upload, and the
     * re-served bytes then fail `fileEncSha256` and make `downloadBytes()`
     * throw a MAC mismatch. Nothing in the round-trip carries key material for
     * the new ciphertext, so the message cannot be recovered through this API
     * and requesting another reupload will not help.
     *
     * The other three `result` values are answers too, not thrown errors:
     * `not_found` means the sender no longer holds the file and nothing can
     * recover it, `decryption_error` that it could not open its own copy, and
     * `general_error` anything else including a result code this version does
     * not recognize.
     *
     * Requires the message's media key, so it only works for media you received
     * or sent, never for a bare message id. Newsletter messages are rejected -
     * channel media has no per-message key to seal the request with. Pass an
     * explicit `WaMediaRetryRequest` instead of an event when you hold the
     * message id, chat jid, and media key but not the decoded message.
     *
     * @throws when the message carries no downloadable media, is a newsletter
     * message, the session is not paired, the stanza cannot be sent, or no
     * notification arrives before `options.timeoutMs`. It does **not** throw on
     * a `not_found` / `general_error` answer - check `result`.
     * @example
     * ```ts
     * const image = event.message?.imageMessage
     * try {
     *     return await client.message.downloadBytes(event)
     * } catch {
     *     const retry = await client.message.requestMediaReupload(event)
     *     if (retry.result !== 'success') throw new Error(`reupload ${retry.result}`)
     *     return await client.message.downloadBytes({
     *         imageMessage: { ...image, directPath: retry.directPath }
     *     })
     * }
     * ```
     */
    public requestMediaReupload(
        event: WaIncomingMessageEvent,
        options?: { readonly timeoutMs?: number }
    ): Promise<WaMediaRetryResult>
    public requestMediaReupload(request: WaMediaRetryRequest): Promise<WaMediaRetryResult>
    public requestMediaReupload(
        source: WaIncomingMessageEvent | WaMediaRetryRequest,
        options?: { readonly timeoutMs?: number }
    ): Promise<WaMediaRetryResult> {
        if (!('key' in source)) {
            return this.mediaRetry.request(source)
        }
        const key = source.key
        if (!key.id || !key.remoteJid) {
            throw new Error('requestMediaReupload event is missing key.remoteJid or key.id')
        }
        if (key.isNewsletter) {
            throw new Error('requestMediaReupload is not supported on newsletter messages')
        }
        const payload = resolveMediaPayload(source.message)
        if (!payload) {
            throw new Error('message has no downloadable media')
        }
        return this.mediaRetry.request({
            messageId: key.id,
            chatJid: key.remoteJid,
            mediaKey: payload.mediaKey,
            fromMe: key.fromMe,
            participant: key.participant,
            timeoutMs: options?.timeoutMs
        })
    }

    /**
     * Attempts to decrypt an addon payload (poll vote, reaction, edit, ...)
     * attached to `event` and, on success, emits a typed
     * `WaIncomingAddonEvent`. Silently returns when the parent message
     * secret is missing or the payload is not an addon.
     *
     * Called automatically by the client unless `options.addons.autoDecrypt`
     * is explicitly `false` - you rarely need to invoke it directly. The
     * parent secret is looked up in the in-memory `messageSecret` cache
     * first, then in the `messages` store. If both are `'none'`/missing,
     * decryption fails and the event never fires; failures are logged at
     * `warn` for `secretEncryptedMessage` addons (whose parent can be
     * any message type, so the secret is only available when the
     * `messages` mailbox is active) and at `debug` for the dedicated
     * addon types (reactions, poll votes, event responses, comments)
     * whose parent always carries a persisted secret or is itself
     * short-lived.
     */
    public async tryDecryptAddon(event: WaIncomingMessageEvent): Promise<void> {
        const message = event.message
        if (!message) return

        const addon = identifyEncryptedAddon(message)
        if (!addon) return

        const targetMessageId = addon.targetMessageKey.id
        if (!targetMessageId) return

        const parentEntry = await resolveParentMessageSecret(
            targetMessageId,
            this.messageSecretStore,
            this.messageStore
        )
        if (!parentEntry) {
            const logCtx = {
                id: event.key.id,
                targetId: targetMessageId,
                kind: addon.kind
            }
            if (unwrapMessage(message).secretEncryptedMessage) {
                this.logger.warn(
                    'addon parent message secret not found - enable the `messages` mailbox to support decryption of secretEncryptedMessage addons on arbitrary parents',
                    logCtx
                )
            } else {
                this.logger.debug('addon parent message secret not found', logCtx)
            }
            return
        }

        const modificationSenderRaw = event.key.participant ?? event.key.remoteJid
        if (!modificationSenderRaw) return

        const modificationSenderCandidates = collectUniqueUserJids(
            event.key.fromMe ? event.rawNode.attrs.from : undefined,
            modificationSenderRaw,
            event.key.participantAlt,
            event.key.remoteJidAlt,
            event.rawNode.attrs.participant_pn,
            event.rawNode.attrs.sender_pn,
            event.rawNode.attrs.participant,
            event.key.isGroup ? undefined : event.rawNode.attrs.from
        )

        const keyParentSender = resolveAddonParentSenderFromKey(
            addon.targetMessageKey,
            event.key.isGroup
        )
        const parentMsgOriginalSenderCandidates = collectUniqueUserJids(
            keyParentSender,
            parentEntry.senderJid
        )
        const ownJids = collectUniqueUserJids(...this.getOwnJids())
        const parentIsOurs = isAddonParentOurs({
            targetMessageKey: addon.targetMessageKey,
            addonFromMe: event.key.fromMe,
            isGroupOrBroadcast: event.key.isGroup || event.key.isBroadcast,
            ownJids
        })
        const senderPairs = buildAddonSenderPairs({
            parentCandidates: parentMsgOriginalSenderCandidates,
            modificationCandidates: modificationSenderCandidates,
            ownParentCandidates: parentIsOurs ? ownJids : undefined,
            ownModificationCandidates: event.key.fromMe ? ownJids : undefined
        })

        const plaintext = await decryptAddonPayloadWithSenderFallback({
            messageSecret: parentEntry.secret,
            stanzaId: targetMessageId,
            senderPairs,
            modificationType: addon.modificationType,
            ciphertext: addon.encPayload,
            iv: addon.encIv
        })

        let decrypted = decodeAddonPlaintext(addon.kind, plaintext)
        if (decrypted.kind === 'poll_vote' && decrypted.pollVote.selectedOptions) {
            const names = await resolvePollOptionNames(
                decrypted.pollVote.selectedOptions,
                targetMessageId,
                this.messageStore
            )
            if (names) {
                decrypted = { ...decrypted, selectedOptionNames: names }
            }
        }
        this.emitAddon({
            rawNode: event.rawNode,
            key: event.key,
            stanzaType: event.stanzaType,
            offline: event.offline,
            kind: addon.kind,
            targetMessageId,
            decrypted,
            raw: message
        })
    }

    private dispatchReceipt(
        jid: string,
        ids: string | readonly string[],
        options: WaSendReceiptOptions
    ): Promise<void> {
        const idArray = typeof ids === 'string' ? [ids] : ids
        if (idArray.length === 0) {
            throw new Error('sendReceipt requires at least one message id')
        }
        const input: WaSendReceiptInput = {
            ...options,
            to: jid,
            id: idArray[0],
            listIds: idArray.length > 1 ? idArray : undefined
        }
        return this.messageDispatch.sendReceipt(input)
    }
}
