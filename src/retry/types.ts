import type { WA_MESSAGE_TYPES } from '@protocol/message'
import type { BinaryNode } from '@transport/types'

export type WaRetryReceiptType =
    | typeof WA_MESSAGE_TYPES.RECEIPT_TYPE_RETRY
    | typeof WA_MESSAGE_TYPES.RECEIPT_TYPE_ENC_REKEY_RETRY
export type WaRetryOutboundMode = 'plaintext' | 'encrypted' | 'opaque_node'
export type WaRetryOutboundState = 'pending' | 'delivered' | 'read' | 'played' | 'ineligible'

export interface WaRetryKey {
    readonly id: number
    readonly publicKey: Uint8Array
    readonly signature?: Uint8Array
}

export interface WaRetryKeyBundle {
    readonly identity: Uint8Array
    readonly deviceIdentity?: Uint8Array
    readonly key?: WaRetryKey
    readonly skey: WaRetryKey
    /** Post-quantum pre-key: the requester's last-resort Kyber key. */
    readonly kyberKey?: Required<WaRetryKey>
}

export interface WaParsedRetryRequest {
    readonly type: WaRetryReceiptType
    readonly stanzaId: string
    readonly from: string
    readonly participant?: string
    readonly recipient?: string
    readonly offline: boolean
    readonly isLid: boolean
    readonly originalMsgId: string
    readonly retryCount: number
    readonly retryReason?: number
    readonly t?: string
    readonly regId: number
    readonly keyBundle?: WaRetryKeyBundle
}

export interface WaRetryDecryptFailureContext {
    readonly messageNode: BinaryNode
    readonly stanzaId: string
    readonly from: string
    readonly participant?: string
    readonly recipient?: string
    readonly t?: string
}

export interface WaRetryPlaintextReplayPayload {
    readonly mode: 'plaintext'
    readonly to: string
    readonly type: string
    readonly plaintext: Uint8Array
    // status@broadcast routing metadata to echo on retry; preserves the
    // original audience (contacts / allowlist / denylist / close_friends).
    readonly statusSetting?: string
    // group status routing marker to echo on retry; without it the resent
    // stanza loses <meta is_group_status="true"/> and renders as a plain
    // group message.
    readonly isGroupStatus?: boolean
}

export interface WaRetryEncryptedReplayPayload {
    readonly mode: 'encrypted'
    readonly to: string
    readonly type: string
    readonly encType: 'msg' | 'pkmsg' | 'skmsg'
    readonly ciphertext: Uint8Array
    readonly participant?: string
}

export interface WaRetryOpaqueNodeReplayPayload {
    readonly mode: 'opaque_node'
    readonly node: Uint8Array
}

export type WaRetryReplayPayload =
    | WaRetryPlaintextReplayPayload
    | WaRetryEncryptedReplayPayload
    | WaRetryOpaqueNodeReplayPayload

export type WaRetryStoredReplayPayload = Uint8Array | WaRetryReplayPayload

export interface WaRetryOutboundMessageRecord {
    readonly messageId: string
    readonly toJid: string
    readonly eligibleRequesterDeviceJids?: readonly string[]
    readonly deliveredRequesterDeviceJids?: readonly string[]
    readonly replayMode: WaRetryOutboundMode
    readonly replayPayload: WaRetryStoredReplayPayload
    readonly state: WaRetryOutboundState
    readonly updatedAtMs: number
    readonly expiresAtMs: number
}
