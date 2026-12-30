import { WA_COEX_SMB_NODE_TAGS, WA_COEX_SMB_RECOVERY_NONCE_USE_CASE } from '@protocol/coex-graph'
import { WA_DEFAULTS } from '@protocol/defaults'
import { WA_NODE_TAGS } from '@protocol/nodes'
import { WA_NOTIFICATION_TYPES } from '@protocol/notification'
import { findNodeChild, getFirstNodeChild, getNodeTextContent } from '@transport/node/helpers'
import type { BinaryNode } from '@transport/types'

/**
 * Meta business session handed over by the `fb:thrift_iq` token request.
 *
 * @sensitive `accessToken` authenticates calls to Meta as the business account:
 * never log, serialize or persist it unencrypted.
 */
export interface WaSmbSession {
    readonly businessPersonId: string
    readonly accessToken: string
}

/** Reads the `status` of the nonce request answer. */
export function parseSmbNonceRequestStatus(node: BinaryNode): string | undefined {
    return findNodeChild(node, WA_COEX_SMB_NODE_TAGS.RESULT)?.attrs.status
}

/**
 * Reads the account nonce from its server `business` notification
 * (`<wa_ad_account_nonce>`) or `ib` bulletin (`<recovery_nonce use_case="547">`).
 * Returns `null` for any other node and an empty string when the nonce is missing.
 */
export function parseSmbNonce(node: BinaryNode): string | null {
    if (
        node.tag === WA_NODE_TAGS.NOTIFICATION &&
        node.attrs.type === WA_NOTIFICATION_TYPES.BUSINESS &&
        node.attrs.from === WA_DEFAULTS.HOST_DOMAIN
    ) {
        const nonceNode = findNodeChild(node, WA_COEX_SMB_NODE_TAGS.AD_ACCOUNT_NONCE)
        return nonceNode ? (getNodeTextContent(nonceNode)?.trim() ?? '') : null
    }
    if (
        node.tag === WA_NODE_TAGS.INFO_BULLETIN &&
        (node.attrs.from === undefined || node.attrs.from === WA_DEFAULTS.HOST_DOMAIN)
    ) {
        const recovery = findNodeChild(node, WA_COEX_SMB_NODE_TAGS.RECOVERY_NONCE)
        return recovery?.attrs.use_case === WA_COEX_SMB_RECOVERY_NONCE_USE_CASE
            ? (recovery.attrs.code?.trim() ?? '')
            : null
    }
    return null
}

/**
 * Parses the successful token response into a {@link WaSmbSession}. The three
 * pieces may sit directly under the `iq` or under one wrapper child. The cookies
 * must be present, but their value is neither checked nor kept.
 *
 * @throws when any of `business_person`, `access_token` or `session_cookies`
 * is missing, or when the id or the token is empty.
 */
export function parseSmbSessionResult(node: BinaryNode): WaSmbSession {
    const wrapper = getFirstNodeChild(node)
    const locate = (tag: string): BinaryNode | undefined =>
        findNodeChild(node, tag) ?? (wrapper ? findNodeChild(wrapper, tag) : undefined)

    const businessPersonId = locate(WA_COEX_SMB_NODE_TAGS.BUSINESS_PERSON)?.attrs.id
    if (!businessPersonId) {
        throw new Error('smb token response is missing business_person id')
    }
    const accessToken = getNodeTextContent(locate(WA_COEX_SMB_NODE_TAGS.ACCESS_TOKEN))?.trim()
    if (!accessToken) {
        throw new Error('smb token response is missing access_token')
    }
    if (!locate(WA_COEX_SMB_NODE_TAGS.SESSION_COOKIES)) {
        throw new Error('smb token response is missing session_cookies')
    }
    return { businessPersonId, accessToken }
}
