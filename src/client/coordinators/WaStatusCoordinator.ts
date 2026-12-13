import type {
    WaAppStateMutationCoordinator,
    WaSetStatusPrivacyInput
} from '@client/coordinators/WaAppStateMutationCoordinator'
import type { WaSendMessageOptions } from '@client/types'
import { applyContextInfo } from '@message/context-info'
import type {
    WaMessageBuildResult,
    WaMessagePublishResult,
    WaSendMediaMessage,
    WaSendMessageContent
} from '@message/types'
import { proto, type Proto } from '@proto'
import { WA_DEFAULTS } from '@protocol/defaults'
import { isGroupJid, normalizeRecipientJid } from '@protocol/jid'
import type { WaStatusDistributionSetting } from '@protocol/status'
import type { BinaryNode } from '@transport/types'

export interface WaStatusCoordinatorOptions {
    readonly appStateMutations: WaAppStateMutationCoordinator
    readonly buildMessageContent: (content: WaSendMessageContent) => Promise<WaMessageBuildResult>
    readonly publishStatusMessage: (input: {
        readonly message: Proto.IMessage
        readonly recipients: readonly string[]
        readonly statusSetting?: WaStatusDistributionSetting
        readonly options?: WaSendMessageOptions
    }) => Promise<WaMessagePublishResult>
    readonly sendMessage: (
        to: string,
        content: WaSendMessageContent,
        options?: WaSendMessageOptions
    ) => Promise<WaMessagePublishResult>
}

export interface WaSendStatusInput {
    readonly content: WaSendMessageContent
    readonly recipients: readonly string[]
    readonly statusSetting?: WaStatusDistributionSetting
    readonly options?: WaSendMessageOptions
}

/**
 * Audience marker for a group status. Both variants render with the purple
 * audience ring in receiving clients; `custom-list` additionally shows the
 * list name and emoji to viewers. The marker travels in the inner message's
 * `contextInfo.statusAudienceMetadata` - it labels the status, it does not
 * restrict delivery: the sender-key fanout still reaches every group member.
 */
export type WaGroupStatusAudience =
    | { readonly type: 'close-friends' }
    | {
          readonly type: 'custom-list'
          /** List name shown to viewers, for example `Family`. */
          readonly name: string
          /** Single emoji shown next to the list name, for example `🏠`. */
          readonly emoji: string
      }

/** Text group status, styled like a personal text status. */
export interface WaGroupStatusTextContent {
    readonly type: 'text'
    readonly text: string
    /** Background color as a packed ARGB value (`0xAARRGGBB`). */
    readonly backgroundArgb?: number
    /** Text color as a packed ARGB value (`0xAARRGGBB`). */
    readonly textArgb?: number
    readonly font?: Proto.Message.ExtendedTextMessage.FontType
}

/**
 * Content accepted by {@link WaStatusCoordinator.sendGroupStatus}: styled
 * text, or the typed image/video/audio media shapes (audio with `ptt: true`
 * posts a voice-note status). Media is encrypted and uploaded exactly like a
 * group message send.
 */
export type WaGroupStatusContent =
    | WaGroupStatusTextContent
    | Extract<WaSendMediaMessage, { readonly type: 'image' | 'video' | 'audio' }>

export interface WaSendGroupStatusOptions {
    /** Audience marker; omit for a plain group status (green ring). */
    readonly audience?: WaGroupStatusAudience
    /** Regular send options (stanza id, mentions, ...). */
    readonly options?: WaSendMessageOptions
}

function buildAudienceMetadata(
    audience: WaGroupStatusAudience | undefined
): Proto.ContextInfo.IStatusAudienceMetadata | undefined {
    if (!audience) return undefined
    if (audience.type === 'close-friends') {
        return {
            audienceType: proto.ContextInfo.StatusAudienceMetadata.AudienceType.CLOSE_FRIENDS
        }
    }
    if (!audience.name.trim() || !audience.emoji.trim()) {
        throw new Error('custom-list group status audience requires a name and an emoji')
    }
    return {
        audienceType: proto.ContextInfo.StatusAudienceMetadata.AudienceType.CUSTOM_LIST,
        listName: audience.name,
        listEmoji: audience.emoji
    }
}

function buildGroupStatusTextMessage(content: WaGroupStatusTextContent): Proto.IMessage {
    return {
        extendedTextMessage: {
            text: content.text,
            backgroundArgb: content.backgroundArgb,
            textArgb: content.textArgb,
            font: content.font
        }
    }
}

/**
 * Coordinates the status surface: distribution privacy, per-contact mute,
 * personal status send/revoke, and group status. Accessed via
 * {@link WaClient.status}.
 */
export interface WaStatusCoordinator {
    /** Updates the account-wide status privacy setting (see {@link WaSetStatusPrivacyInput}). */
    readonly setPrivacy: (input: WaSetStatusPrivacyInput) => Promise<void>
    /** Mutes or unmutes a specific contact's status broadcasts. */
    readonly setUserMuted: (jid: string, muted: boolean) => Promise<void>
    /** Publishes a status broadcast to the given recipients. */
    readonly send: (input: WaSendStatusInput) => Promise<WaMessagePublishResult>
    /** Revokes a previously-published status broadcast. */
    readonly revokeStatus: (input: {
        readonly messageId: string
        readonly recipients: readonly string[]
        readonly statusSetting?: WaStatusDistributionSetting
        readonly options?: WaSendMessageOptions
    }) => Promise<WaMessagePublishResult>
    /**
     * Posts a status inside a group. Only that group's members see it and it
     * expires after 24 hours, like a personal status. On the wire it is a
     * regular group message wrapped in `groupStatusMessageV2`, with
     * `contextInfo.isGroupStatus` on the inner message and a
     * `<meta is_group_status="true"/>` stanza node - the shape WhatsApp Web
     * accepts on receipt and mobile clients post.
     *
     * With `options.audience` set, the status carries the audience marker
     * (purple ring, plus list name/emoji for a custom list). The personal
     * status `status_setting` stanza attribute must never ride a group
     * stanza: the server nacks it with error 479 (SMAX_INVALID).
     *
     * @throws when `groupJid` is not a group JID, or a custom-list audience
     * is missing its name/emoji.
     * @example
     * ```ts
     * await client.status.sendGroupStatus(groupJid, {
     *     type: 'text',
     *     text: 'hello group',
     *     backgroundArgb: 0xff128c7e
     * })
     * await client.status.sendGroupStatus(
     *     groupJid,
     *     { type: 'image', media: photoBytes, mimetype: 'image/jpeg', caption: 'hi' },
     *     { audience: { type: 'custom-list', name: 'Family', emoji: '🏠' } }
     * )
     * ```
     */
    readonly sendGroupStatus: (
        groupJid: string,
        content: WaGroupStatusContent,
        options?: WaSendGroupStatusOptions
    ) => Promise<WaMessagePublishResult>
}

/** Builds a {@link WaStatusCoordinator} from its dependencies. */
export function createStatusCoordinator(options: WaStatusCoordinatorOptions): WaStatusCoordinator {
    return {
        setPrivacy: (input) => options.appStateMutations.setStatusPrivacy(input),
        setUserMuted: (jid, muted) => options.appStateMutations.setUserStatusMute(jid, muted),
        send: async (input) => {
            const built = await options.buildMessageContent(input.content)
            const message =
                built.message.conversation && !built.message.extendedTextMessage
                    ? {
                          ...built.message,
                          conversation: null,
                          extendedTextMessage: {
                              text: built.message.conversation
                          }
                      }
                    : built.message
            const published = await options.publishStatusMessage({
                message,
                recipients: input.recipients,
                statusSetting: input.statusSetting,
                options: input.options
            })
            return built.upload ? { ...published, upload: built.upload } : published
        },
        revokeStatus: async (input) => {
            const message: Proto.IMessage = {
                protocolMessage: {
                    type: proto.Message.ProtocolMessage.Type.REVOKE,
                    key: {
                        remoteJid: WA_DEFAULTS.STATUS_BROADCAST_JID,
                        fromMe: true,
                        id: input.messageId
                    }
                }
            }
            return options.publishStatusMessage({
                message,
                recipients: input.recipients,
                statusSetting: input.statusSetting,
                options: input.options
            })
        },
        sendGroupStatus: async (groupJid, content, sendOptions) => {
            const recipientJid = normalizeRecipientJid(groupJid)
            if (!isGroupJid(recipientJid)) {
                throw new Error(`sendGroupStatus requires a group jid: ${recipientJid}`)
            }
            const audienceMetadata = buildAudienceMetadata(sendOptions?.audience)
            const built =
                content.type === 'text'
                    ? { message: buildGroupStatusTextMessage(content) }
                    : await options.buildMessageContent(content)
            const inner = applyContextInfo(built.message, {
                raw: {
                    isGroupStatus: true,
                    ...(audienceMetadata ? { statusAudienceMetadata: audienceMetadata } : {})
                }
            })
            const metaNode: BinaryNode = {
                tag: 'meta',
                attrs: { is_group_status: 'true' }
            }
            const published = await options.sendMessage(
                recipientJid,
                { groupStatusMessageV2: { message: inner } },
                {
                    ...sendOptions?.options,
                    disableGroupEphemeralAutoInject: true,
                    customNodes: [metaNode, ...(sendOptions?.options?.customNodes ?? [])]
                }
            )
            return built.upload ? { ...published, upload: built.upload } : published
        }
    }
}
