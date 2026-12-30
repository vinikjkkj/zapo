import type { WaButtonAddonKind, WaNativeFlowExtensionsMetadata } from '@message/encode/content'
import {
    WA_MESSAGE_TAGS,
    WA_MESSAGE_TYPES,
    WA_NODE_TAGS,
    WA_SCHEDULED_MESSAGE
} from '@protocol/constants'
import { SIGNAL_PQXDH_VERSION } from '@signal/constants'
import type { BinaryNode } from '@transport/types'

interface EncryptedParticipant {
    readonly jid: string
    readonly encType?: 'msg' | 'pkmsg'
    readonly ciphertext?: Uint8Array
}

type DirectMessageFanoutInput = {
    readonly to: string
    readonly type: string
    readonly id?: string
    readonly edit?: string
    readonly participants: readonly EncryptedParticipant[]
    readonly deviceIdentity?: Uint8Array
    readonly customNodes?: readonly BinaryNode[]
    readonly mediatype?: string
    readonly decryptFail?: string
    // 1:1 only: PN counterpart stamped as `peer_recipient_pn` when `to` is a LID.
    readonly peerRecipientPn?: string
    readonly additionalAttributes?: Readonly<Record<string, string>>
}

type GroupMessageFanoutInput = DirectMessageFanoutInput & {
    readonly phash?: string
    readonly addressingMode?: 'pn' | 'lid'
    // `<bot>` sidecar for group bot mentions; direct 1:1 routes the bot
    // device through `<participants>` instead.
    readonly botParticipants?: readonly EncryptedParticipant[]
}

type GroupSenderKeyMessageInput = GroupMessageFanoutInput & {
    readonly groupCiphertext: Uint8Array
}

type GroupRetryMessageInput = {
    readonly to: string
    readonly type: string
    readonly id: string
    readonly requesterJid: string
    // omit `addressing_mode` for status@broadcast retries.
    readonly addressingMode?: 'pn' | 'lid'
    readonly encType: 'msg' | 'pkmsg'
    readonly ciphertext: Uint8Array
    readonly retryCount: number
    readonly deviceIdentity?: Uint8Array
    readonly mediatype?: string
    readonly decryptFail?: string
    readonly metaNode?: BinaryNode
}

/**
 * `session_type` for an `<enc>` payload: `pq` when the Signal ciphertext was
 * written by a post-quantum session (version nibble 4), otherwise `undefined`.
 */
export function resolveEncSessionType(
    encType: string,
    ciphertext: Uint8Array | undefined
): 'pq' | undefined {
    if (encType === 'skmsg' || !ciphertext || ciphertext.length === 0) {
        return undefined
    }
    return ciphertext[0] >>> 4 === SIGNAL_PQXDH_VERSION ? 'pq' : undefined
}

function buildEncAttrs(
    encType: string,
    mediatype?: string,
    retryCount?: number,
    decryptFail?: string,
    ciphertext?: Uint8Array
): Record<string, string> {
    const attrs: Record<string, string> = {
        v: WA_MESSAGE_TYPES.ENC_VERSION,
        type: encType
    }
    const sessionType = resolveEncSessionType(encType, ciphertext)
    if (sessionType) {
        attrs.session_type = sessionType
    }
    if (mediatype) {
        attrs.mediatype = mediatype
    }
    if (retryCount !== undefined && retryCount > 0) {
        attrs.count = String(Math.trunc(retryCount))
    }
    if (decryptFail) {
        attrs['decrypt-fail'] = decryptFail
    }
    return attrs
}

function buildMessageAttrs(input: {
    readonly to: string
    readonly type: string
    readonly id?: string
    readonly edit?: string
    readonly phash?: string
    readonly addressingMode?: string
    readonly peerRecipientPn?: string
    readonly additionalAttributes?: Readonly<Record<string, string>>
}): Record<string, string> {
    const attrs: Record<string, string> = {
        to: input.to,
        type: input.type
    }
    if (input.id) {
        attrs.id = input.id
    }
    if (input.edit) {
        attrs.edit = input.edit
    }
    if (input.phash) {
        attrs.phash = input.phash
    }
    if (input.addressingMode) {
        attrs.addressing_mode = input.addressingMode
    }
    if (input.peerRecipientPn) {
        attrs.peer_recipient_pn = input.peerRecipientPn
    }
    if (input.additionalAttributes) {
        Object.assign(attrs, input.additionalAttributes)
    }
    return attrs
}

function buildEncryptedToNode(
    p: EncryptedParticipant,
    mediatype?: string,
    decryptFail?: string
): BinaryNode {
    // Status broadcast viewers without an encrypted payload get a bare `<to jid>`.
    if (!p.encType && !p.ciphertext) {
        return { tag: 'to', attrs: { jid: p.jid } }
    }
    if (!p.encType || !p.ciphertext) {
        throw new Error(`invalid encrypted participant payload for ${p.jid}`)
    }
    return {
        tag: 'to',
        attrs: { jid: p.jid },
        content: [
            {
                tag: WA_MESSAGE_TAGS.ENC,
                attrs: buildEncAttrs(p.encType, mediatype, undefined, decryptFail, p.ciphertext),
                content: p.ciphertext
            }
        ]
    }
}

function buildEncryptedToNodes(
    participants: readonly EncryptedParticipant[],
    mediatype?: string,
    decryptFail?: string
): BinaryNode[] {
    const nodes = new Array<BinaryNode>(participants.length)
    for (let index = 0; index < participants.length; index += 1) {
        nodes[index] = buildEncryptedToNode(participants[index], mediatype, decryptFail)
    }
    return nodes
}

function pushOptionalNodes(
    content: BinaryNode[],
    input: {
        readonly deviceIdentity?: Uint8Array
        readonly customNodes?: readonly BinaryNode[]
        readonly botParticipants?: readonly EncryptedParticipant[]
        readonly mediatype?: string
    }
): void {
    if (input.deviceIdentity) {
        content.push({
            tag: WA_NODE_TAGS.DEVICE_IDENTITY,
            attrs: {},
            content: input.deviceIdentity
        })
    }
    if (input.customNodes) {
        for (const node of input.customNodes) {
            content.push(node)
        }
    }
    if (input.botParticipants && input.botParticipants.length > 0) {
        content.push({
            tag: WA_NODE_TAGS.BOT,
            attrs: {},
            content: buildEncryptedToNodes(input.botParticipants, input.mediatype)
        })
    }
}

export function buildButtonAddonNode(
    kind: WaButtonAddonKind,
    extensionsMetadata?: WaNativeFlowExtensionsMetadata | null
): BinaryNode {
    if (kind === 'list') {
        return {
            tag: WA_NODE_TAGS.BIZ,
            attrs: {},
            content: [
                {
                    tag: WA_NODE_TAGS.LIST,
                    attrs: { type: 'product_list', v: '2' },
                    content: undefined
                }
            ]
        }
    }

    const nativeFlowName = kind === 'interactive' ? 'mixed' : kind
    const nativeFlowAttrs: Record<string, string> =
        nativeFlowName === 'mixed' ? { v: '9', name: 'mixed' } : { name: nativeFlowName }

    return {
        tag: WA_NODE_TAGS.BIZ,
        attrs: {},
        content: [
            {
                tag: WA_NODE_TAGS.INTERACTIVE,
                attrs: { type: WA_NODE_TAGS.NATIVE_FLOW, v: '1' },
                content: [
                    {
                        tag: WA_NODE_TAGS.NATIVE_FLOW,
                        attrs: nativeFlowAttrs,
                        content: extensionsMetadata
                            ? [
                                  {
                                      tag: WA_NODE_TAGS.EXTENSIONS_METADATA,
                                      attrs: {
                                          well_version: extensionsMetadata.well_version,
                                          flow_message_version:
                                              extensionsMetadata.flow_message_version
                                      },
                                      content: undefined
                                  }
                              ]
                            : undefined
                    }
                ]
            }
        ]
    }
}

export function buildDirectMessageFanoutNode(input: GroupMessageFanoutInput): BinaryNode {
    if (input.participants.length === 0) {
        throw new Error('direct message fanout requires at least one participant')
    }

    const attrs = buildMessageAttrs(input)
    const content: BinaryNode[] = [
        {
            tag: WA_NODE_TAGS.PARTICIPANTS,
            attrs: {},
            content: buildEncryptedToNodes(input.participants, input.mediatype, input.decryptFail)
        }
    ]
    pushOptionalNodes(content, input)

    return {
        tag: WA_MESSAGE_TAGS.MESSAGE,
        attrs,
        content
    }
}

export function buildGroupSenderKeyMessageNode(input: GroupSenderKeyMessageInput): BinaryNode {
    const attrs = buildMessageAttrs(input)
    const content: BinaryNode[] = []

    if (input.participants.length > 0) {
        content.push({
            tag: WA_NODE_TAGS.PARTICIPANTS,
            attrs: {},
            content: buildEncryptedToNodes(input.participants, input.mediatype, input.decryptFail)
        })
    }
    content.push({
        tag: WA_MESSAGE_TAGS.ENC,
        attrs: buildEncAttrs('skmsg', input.mediatype, undefined, input.decryptFail),
        content: input.groupCiphertext
    })
    pushOptionalNodes(content, input)

    return {
        tag: WA_MESSAGE_TAGS.MESSAGE,
        attrs,
        content
    }
}

export function buildGroupRetryMessageNode(input: GroupRetryMessageInput): BinaryNode {
    const content: BinaryNode[] = []
    if (input.metaNode) {
        content.push(input.metaNode)
    }
    content.push({
        tag: WA_MESSAGE_TAGS.ENC,
        attrs: buildEncAttrs(
            input.encType,
            input.mediatype,
            input.retryCount,
            input.decryptFail,
            input.ciphertext
        ),
        content: input.ciphertext
    })
    if (input.deviceIdentity) {
        content.push({
            tag: WA_NODE_TAGS.DEVICE_IDENTITY,
            attrs: {},
            content: input.deviceIdentity
        })
    }

    const attrs: Record<string, string> = {
        to: input.to,
        type: input.type,
        id: input.id,
        participant: input.requesterJid
    }
    if (input.addressingMode) {
        attrs.addressing_mode = input.addressingMode
    }
    return {
        tag: WA_MESSAGE_TAGS.MESSAGE,
        attrs,
        content
    }
}

export function buildMetaNode(attrs: Record<string, string>): BinaryNode {
    return {
        tag: 'meta',
        attrs,
        content: undefined
    }
}

/**
 * Sets `attrs` on the `<meta>` node among `nodes` and folds any further ones into it,
 * or puts a new one first when there is none, so a stanza never carries two `<meta>` children.
 * The children of the folded nodes are kept.
 */
export function mergeMetaNodeAttrs(
    nodes: readonly BinaryNode[],
    attrs: Record<string, string>
): BinaryNode[] {
    const metaIndex = nodes.findIndex((node) => node.tag === 'meta')
    if (metaIndex === -1) {
        return [buildMetaNode(attrs), ...nodes]
    }
    const metaNodes = nodes.filter((node) => node.tag === 'meta')
    const mergedAttrs = Object.assign({}, ...metaNodes.map((node) => node.attrs), attrs)
    const children = metaNodes.flatMap((node) => (Array.isArray(node.content) ? node.content : []))
    const merged = nodes.filter((node, index) => node.tag !== 'meta' || index === metaIndex)
    merged[metaIndex] = {
        ...buildMetaNode(mergedAttrs),
        content: children.length > 0 ? children : undefined
    }
    return merged
}

/**
 * Builds the `<meta type="scheduled_message">` node. Pass `schedule` when
 * scheduling; leave it out to cancel, which carries only the reveal key id.
 */
export function buildScheduledMessageMetaNode(input: {
    readonly revealKeyId: string
    readonly schedule?: { readonly revealKey: Uint8Array; readonly scheduleAt: number }
}): BinaryNode {
    const { revealKeyId, schedule } = input
    const attrs: Record<string, string> = { type: WA_SCHEDULED_MESSAGE.META_TYPE }
    if (schedule) {
        attrs.st = String(schedule.scheduleAt)
    }
    return {
        tag: WA_NODE_TAGS.META,
        attrs,
        content: [
            { tag: WA_NODE_TAGS.KEY, attrs: { rkid: revealKeyId }, content: schedule?.revealKey }
        ]
    }
}
