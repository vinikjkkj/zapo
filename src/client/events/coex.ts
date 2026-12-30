import { WA_NODE_TAGS } from '@protocol/nodes'
import {
    findNodeChild,
    getFirstNodeChild,
    getNodeBytesContent,
    getNodeChildren,
    getNodeTextContent
} from '@transport/node/helpers'
import type { BinaryNode } from '@transport/types'
import { parseOptionalInt } from '@util/primitives'

/**
 * Reads the `<coex_token>` the server attaches to a `remove-companion-device`
 * result, a `devices` notification or an `account_sync`. The node may sit on the
 * stanza itself or one level down, inside the action child or the `<devices>` list.
 * Its content is ASCII text, returned as is so the upload sends the same bytes back.
 */
export function parseCoexToken(node: BinaryNode): string | null {
    const direct = readToken(node)
    if (direct) {
        return direct
    }
    for (const child of getNodeChildren(node)) {
        const nested = readToken(child)
        if (nested) {
            return nested
        }
    }
    return null
}

function readToken(parent: BinaryNode): string | null {
    const token = getNodeTextContent(findNodeChild(parent, WA_NODE_TAGS.COEX_TOKEN))
    return token && token.length > 0 ? token : null
}

/** Fields of the server's answer to a `pair-device` upload. */
export interface PairDeviceResult {
    readonly deviceJid: string | null
    /** `DeviceProps` bytes of the companion, when the server echoes them. */
    readonly companionPropsBytes: Uint8Array | null
    /** Timestamp the server wants the ADV identity re-signed with. */
    readonly retryTimestampSeconds: number | null
    /** `true` when the answer carries a `<retry-ts>` whose value is no timestamp. */
    readonly malformedRetryTimestamp: boolean
}

/**
 * Parses the result of a `pair-device` upload. The nodes may sit on the IQ or
 * inside a wrapper child, so both levels are searched.
 */
export function parsePairDeviceResult(result: BinaryNode): PairDeviceResult {
    const wrapper = getFirstNodeChild(result)
    const find = (tag: string): BinaryNode | undefined =>
        findNodeChild(result, tag) ?? (wrapper ? findNodeChild(wrapper, tag) : undefined)
    const retryNode = find(WA_NODE_TAGS.RETRY_TS)
    const retryTimestampSeconds = parseOptionalInt(retryNode?.attrs.ts) ?? null
    return {
        deviceJid: find(WA_NODE_TAGS.DEVICE)?.attrs.jid ?? null,
        companionPropsBytes: getNodeBytesContent(find(WA_NODE_TAGS.COMPANION_PROPS)) ?? null,
        retryTimestampSeconds,
        malformedRetryTimestamp: retryNode !== undefined && retryTimestampSeconds === null
    }
}
