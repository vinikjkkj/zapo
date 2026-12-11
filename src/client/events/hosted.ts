import type { WaHostedNotificationEvent, WaIncomingUnhandledStanzaEvent } from '@client/types'
import { WA_HOSTED_NOTIFICATION_TAGS, WA_NOTIFICATION_TYPES } from '@protocol/constants'
import { findNodeChild, getNodeChildren, getNodeTextContent } from '@transport/node/helpers'
import type { BinaryNode } from '@transport/types'
import { parseOptionalInt } from '@util/primitives'

interface WaParseHostedNotificationResult {
    readonly events: readonly WaHostedNotificationEvent[]
    readonly unhandled: readonly WaIncomingUnhandledStanzaEvent[]
}

type WaHostedChildParser = (child: BinaryNode, node: BinaryNode) => WaHostedNotificationEvent | null

type WaHostedSurfaceBase = ReturnType<typeof buildBase> & { readonly productSurface: string }

function buildBase(node: BinaryNode) {
    return {
        rawNode: node,
        stanzaId: node.attrs.id,
        chatJid: node.attrs.from,
        stanzaType: node.attrs.type,
        offline: node.attrs.offline !== undefined
    }
}

/** Wraps a parser of a child that names its product surface; a child without one is malformed. */
function surfaceBound(
    parse: (child: BinaryNode, base: WaHostedSurfaceBase) => WaHostedNotificationEvent | null
): WaHostedChildParser {
    return (child, node) => {
        const productSurface = child.attrs.product_surface
        return productSurface ? parse(child, { ...buildBase(node), productSurface }) : null
    }
}

function nonEmptyText(node: BinaryNode | undefined): string | null {
    const text = getNodeTextContent(node)
    return text !== undefined && text.length > 0 ? text : null
}

function parseOnboarding(
    child: BinaryNode,
    base: WaHostedSurfaceBase
): WaHostedNotificationEvent | null {
    const nonceInfo = findNodeChild(child, WA_HOSTED_NOTIFICATION_TAGS.NONCE_INFO)
    const hints = nonceInfo && findNodeChild(nonceInfo, WA_HOSTED_NOTIFICATION_TAGS.HINTS)
    const nonceNode = nonceInfo && findNodeChild(nonceInfo, WA_HOSTED_NOTIFICATION_TAGS.NONCE)
    const provider = findNodeChild(child, WA_HOSTED_NOTIFICATION_TAGS.PROVIDER_INFO)
    if (!hints || !nonceNode || !provider) {
        return null
    }
    const creationTimestampMs = parseOptionalInt(hints.attrs.creation_ts_ms)
    const validForMs = parseOptionalInt(hints.attrs.valid_for_ms)
    const version = parseOptionalInt(nonceNode.attrs.v)
    const requestId = nonceNode.attrs.request_id
    const nonce = nonEmptyText(nonceNode)
    const providerLogoUrl = nonEmptyText(
        findNodeChild(provider, WA_HOSTED_NOTIFICATION_TAGS.LOGO_URL)
    )
    const providerName = nonEmptyText(findNodeChild(provider, WA_HOSTED_NOTIFICATION_TAGS.NAME))
    if (
        creationTimestampMs === undefined ||
        validForMs === undefined ||
        version === undefined ||
        !requestId ||
        nonce === null ||
        providerLogoUrl === null ||
        providerName === null
    ) {
        return null
    }
    return {
        ...base,
        kind: 'onboarding',
        creationTimestampMs,
        validForMs,
        requestId,
        version,
        nonce,
        providerLogoUrl,
        providerName
    }
}

function parseOnboardingStatus(
    child: BinaryNode,
    base: WaHostedSurfaceBase
): WaHostedNotificationEvent | null {
    if (!child.attrs.status) {
        return null
    }
    const provider = findNodeChild(child, WA_HOSTED_NOTIFICATION_TAGS.PROVIDER_INFO)
    const providerId = provider
        ? nonEmptyText(findNodeChild(provider, WA_HOSTED_NOTIFICATION_TAGS.ID))
        : null
    return {
        ...base,
        kind: 'onboarding_status',
        status: child.attrs.status,
        ...(providerId !== null ? { providerId } : {})
    }
}

function parseAuthChallengeMetadata(
    child: BinaryNode,
    base: WaHostedSurfaceBase
): WaHostedNotificationEvent | null {
    const signed = nonEmptyText(
        findNodeChild(child, WA_HOSTED_NOTIFICATION_TAGS.SERVER_SIGNED_DATA)
    )
    const context = findNodeChild(child, WA_HOSTED_NOTIFICATION_TAGS.LOGGING_CONTEXT)
    const sessionId = context
        ? nonEmptyText(findNodeChild(context, WA_HOSTED_NOTIFICATION_TAGS.SESSION_ID))
        : null
    const provider = findNodeChild(child, WA_HOSTED_NOTIFICATION_TAGS.PROVIDER_INFO)
    const providerId = provider
        ? nonEmptyText(findNodeChild(provider, WA_HOSTED_NOTIFICATION_TAGS.ID))
        : null
    const providerName = provider
        ? nonEmptyText(findNodeChild(provider, WA_HOSTED_NOTIFICATION_TAGS.NAME))
        : null
    const expirationTimestampMs = parseOptionalInt(child.attrs.expiration_ts_ms)
    if (
        signed === null ||
        sessionId === null ||
        providerId === null ||
        providerName === null ||
        expirationTimestampMs === undefined
    ) {
        return null
    }
    return {
        ...base,
        kind: 'auth_challenge_metadata',
        expirationTimestampMs,
        serverSignedData: signed,
        sessionId,
        providerId,
        providerName
    }
}

const HOSTED_CHILD_PARSERS: ReadonlyMap<string, WaHostedChildParser> = new Map([
    [WA_HOSTED_NOTIFICATION_TAGS.ONBOARDING, surfaceBound(parseOnboarding)],
    [
        WA_HOSTED_NOTIFICATION_TAGS.OFFBOARDING,
        surfaceBound((_child, base) => ({ ...base, kind: 'offboarding' }))
    ],
    [WA_HOSTED_NOTIFICATION_TAGS.ONBOARDING_STATUS, surfaceBound(parseOnboardingStatus)],
    [WA_HOSTED_NOTIFICATION_TAGS.AUTH_CHALLENGE_METADATA, surfaceBound(parseAuthChallengeMetadata)],
    [WA_HOSTED_NOTIFICATION_TAGS.SYNC, (_child, node) => ({ ...buildBase(node), kind: 'sync' })]
])

/**
 * Parses a `<notification type="hosted">` into one typed event per known child
 * (`onboarding`, `offboarding`, `onboarding_status`, `auth_challenge_metadata`,
 * `sync`). A known child missing a required field is reported as unhandled;
 * unknown children are skipped and stay readable on the stanza's `rawNode`.
 */
export function parseHostedNotificationEvents(node: BinaryNode): WaParseHostedNotificationResult {
    if (node.attrs.type !== WA_NOTIFICATION_TYPES.HOSTED) {
        return { events: [], unhandled: [] }
    }
    const events: WaHostedNotificationEvent[] = []
    const unhandled: WaIncomingUnhandledStanzaEvent[] = []
    for (const child of getNodeChildren(node)) {
        const parse = HOSTED_CHILD_PARSERS.get(child.tag)
        if (!parse) {
            continue
        }
        const event = parse(child, node)
        if (event) {
            events.push(event)
        } else {
            unhandled.push({
                rawNode: node,
                stanzaId: node.attrs.id,
                chatJid: node.attrs.from,
                stanzaType: node.attrs.type,
                offline: node.attrs.offline !== undefined,
                reason: `notification.${WA_NOTIFICATION_TYPES.HOSTED}.${child.tag}.parse_failed`
            })
        }
    }
    return { events, unhandled }
}
