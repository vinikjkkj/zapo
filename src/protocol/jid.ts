import { WA_DEFAULTS } from '@protocol/constants'
import type { SignalAddress } from '@signal/types'

/**
 * Ordered by how often each server actually shows up in traffic, because
 * {@link internServerAt} scans it in order and stops at the first match:
 * the cost is the position of the hit, not the length of the list. LID is
 * the primary addressing mode, so `lid` leads and the phone domain follows
 * as the fallback; groups and status come next, and the rest are rare.
 * Keep new entries at the tail unless they are genuinely high-volume.
 */
const KNOWN_SERVERS: readonly string[] = [
    WA_DEFAULTS.LID_SERVER,
    WA_DEFAULTS.HOST_DOMAIN,
    WA_DEFAULTS.GROUP_SERVER,
    WA_DEFAULTS.BROADCAST_SERVER,
    WA_DEFAULTS.NEWSLETTER_SERVER,
    WA_DEFAULTS.HOSTED_SERVER,
    WA_DEFAULTS.HOSTED_LID_SERVER,
    WA_DEFAULTS.BOT_SERVER,
    WA_DEFAULTS.MSGR_SERVER,
    WA_DEFAULTS.INTEROP_SERVER
]

/**
 * Returns the canonical reference for the server segment of `jid` starting
 * at `from`, avoiding thousands of duplicate sliced copies (e.g. "lid",
 * "s.whatsapp.net") that would otherwise be created by repeated JID parsing.
 *
 * A linear scan beats a `Map` lookup here, and by a wide margin: the length
 * pre-check rejects nine of the ten candidates in one comparison, while the
 * `Map` has to hash the whole server string before it can probe. Do not
 * "optimize" this back into a hash lookup without benchmarking it. Matching
 * in place is a smaller second win – a known server allocates nothing, and
 * only an unrecognized one pays the `slice()`. Scanning a list also keeps
 * untrusted input like "toString" from resolving through the prototype
 * chain, which is why the original used a `Map` rather than an object.
 */
function internServerAt(jid: string, from: number): string {
    const length = jid.length - from
    for (let index = 0; index < KNOWN_SERVERS.length; index += 1) {
        const server = KNOWN_SERVERS[index]
        if (server.length === length && jid.startsWith(server, from)) return server
    }
    return jid.slice(from)
}

function extractDigits(input: string): string {
    let digits = ''
    for (let index = 0; index < input.length; index += 1) {
        const code = input.charCodeAt(index)
        if (code >= 48 && code <= 57) digits += input[index]
    }
    return digits
}

function findAtIndex(jid: string): number {
    const atIndex = jid.indexOf('@')
    if (atIndex < 1 || atIndex >= jid.length - 1) throw new Error(`invalid jid: ${jid}`)
    return atIndex
}

/**
 * Splits a JID into `user` and `server` parts at the `@` separator.
 * Throws if the input does not contain a valid `user@server` shape.
 */
export function splitJid(jid: string): { readonly user: string; readonly server: string } {
    const atIndex = findAtIndex(jid)
    return { user: jid.slice(0, atIndex), server: internServerAt(jid, atIndex + 1) }
}

/**
 * Normalizes a user-supplied recipient (phone number, group id, or full JID)
 * into a canonical JID. Strings already containing `@` are returned as-is;
 * dashed inputs map to `<input>@g.us` (group); pure-digit inputs map to
 * `<digits>@s.whatsapp.net`.
 */
export function normalizeRecipientJid(to: string): string {
    const input = to.trim()
    if (input.length === 0) throw new Error('recipient cannot be empty')
    let hasDash = false
    for (let index = 0; index < input.length; index += 1) {
        const code = input.charCodeAt(index)
        if (code === 64) return input
        if (code === 45) {
            hasDash = true
        }
    }
    const digits = extractDigits(input)
    if (hasDash) return `${input}@${WA_DEFAULTS.GROUP_SERVER}`
    if (digits.length === 0) throw new Error(`invalid recipient: ${to}`)
    return `${digits}@${WA_DEFAULTS.HOST_DOMAIN}`
}

function isJidType(jid: string, type: string): boolean {
    const atIndex = jid.length - type.length - 1
    if (atIndex < 1 || jid.charCodeAt(atIndex) !== 64 || !jid.endsWith(type)) return false
    // Reject multi-@ JIDs (consistency with splitJid). Manual loop beats indexOf.
    for (let i = 0; i < atIndex; i += 1) {
        if (jid.charCodeAt(i) === 64) return false
    }
    return true
}

/** Returns `true` for JIDs in the `@lid` server (linked-device identity). */
export function isLidJid(jid: string): boolean {
    return isJidType(jid, WA_DEFAULTS.LID_SERVER)
}

/** Returns `true` for JIDs in the `@s.whatsapp.net` server (phone-number user JIDs). */
export function isUserJid(jid: string): boolean {
    return isJidType(jid, WA_DEFAULTS.HOST_DOMAIN)
}

/** Returns `true` for JIDs in the `@bot` server. */
export function isBotJid(jid: string): boolean {
    return isJidType(jid, WA_DEFAULTS.BOT_SERVER)
}

/** Returns `true` for JIDs in the `@g.us` server (groups). */
export function isGroupJid(jid: string): boolean {
    return isJidType(jid, WA_DEFAULTS.GROUP_SERVER)
}

/** Returns `true` for JIDs in the `@broadcast` server (broadcast lists). */
export function isBroadcastJid(jid: string): boolean {
    return isJidType(jid, WA_DEFAULTS.BROADCAST_SERVER)
}

/** Returns `true` for the special `status@broadcast` JID. */
export function isStatusBroadcastJid(jid: string): boolean {
    return jid === WA_DEFAULTS.STATUS_BROADCAST_JID
}

/** Returns `true` for JIDs in the `@newsletter` server. */
export function isNewsletterJid(jid: string): boolean {
    return isJidType(jid, WA_DEFAULTS.NEWSLETTER_SERVER)
}

/** Returns `true` for any group or broadcast JID. */
export function isGroupOrBroadcastJid(jid: string): boolean {
    return isGroupJid(jid) || isBroadcastJid(jid)
}

export interface ParsedJid {
    readonly address: SignalAddress
    readonly userJid: string
    readonly normalizedJid: string
}

/**
 * Parses a JID into a Signal-style `{ user, server, device }` address.
 * `device` is `0` when the JID has no `:device` segment.
 */
export function parseSignalAddressFromJid(jid: string): SignalAddress {
    const atIndex = findAtIndex(jid)
    const colonIndex = jid.indexOf(':', 0)
    const server = internServerAt(jid, atIndex + 1)
    if (colonIndex === -1 || colonIndex > atIndex) {
        return { user: jid.slice(0, atIndex), server, device: 0 }
    }
    if (colonIndex >= atIndex - 1) throw new Error(`invalid jid device: ${jid}`)
    let device = 0
    for (let i = colonIndex + 1; i < atIndex; i += 1) {
        const digit = jid.charCodeAt(i) - 48
        if (digit < 0 || digit > 9) throw new Error(`invalid jid device: ${jid}`)
        device = device * 10 + digit
        if (device > Number.MAX_SAFE_INTEGER) throw new Error(`invalid jid device: ${jid}`)
    }
    return { user: jid.slice(0, colonIndex), server, device }
}

/**
 * Parses a JID and returns the Signal address plus the user-only and
 * fully-normalized device JID forms in a single pass.
 */
export function parseJidFull(jid: string): ParsedJid {
    const address = parseSignalAddressFromJid(jid)
    const userJid = `${address.user}@${address.server}`
    const normalizedJid =
        address.device === 0 ? userJid : `${address.user}:${address.device}@${address.server}`
    return { address, userJid, normalizedJid }
}

/**
 * Maps the hosted-account server variants (`hosted` / `hosted.lid`) back to
 * their canonical Signal server (`hostDomain` / `lid`). Other servers are
 * returned unchanged.
 */
export function canonicalizeSignalServer(
    server: string,
    hostDomain: string = WA_DEFAULTS.HOST_DOMAIN
): string {
    if (server === WA_DEFAULTS.HOSTED_SERVER) return hostDomain
    if (server === WA_DEFAULTS.HOSTED_LID_SERVER) return WA_DEFAULTS.LID_SERVER
    return server
}

/**
 * Returns the JID rewritten with its server canonicalized via
 * {@link canonicalizeSignalServer} – used to derive the address Signal
 * sessions are keyed by.
 */
export function canonicalizeSignalJid(
    jid: string,
    hostDomain: string = WA_DEFAULTS.HOST_DOMAIN
): string {
    const address = parseSignalAddressFromJid(jid)
    const server = canonicalizeSignalServer(address.server ?? WA_DEFAULTS.HOST_DOMAIN, hostDomain)
    if (address.device === 0) return `${address.user}@${server}`
    return `${address.user}:${address.device}@${server}`
}

/**
 * Returns `true` when the server segment of `jid` starting at `from` is one of
 * the hosted variants. Compares in place, so the common miss costs one length
 * check and allocates nothing. Callers that already located the `@` pass its
 * index rather than paying {@link isJidType}'s tail-anchored rescan.
 */
function isHostedServerAt(jid: string, from: number): boolean {
    const length = jid.length - from
    if (length === WA_DEFAULTS.HOSTED_SERVER.length) {
        return jid.startsWith(WA_DEFAULTS.HOSTED_SERVER, from)
    }
    if (length === WA_DEFAULTS.HOSTED_LID_SERVER.length) {
        return jid.startsWith(WA_DEFAULTS.HOSTED_LID_SERVER, from)
    }
    return false
}

/**
 * Strips the `:device` segment from a JID, returning the bare `user@server`
 * form. Set `options.canonicalizeSignalServer` to also rewrite hosted servers
 * via {@link canonicalizeSignalServer}.
 */
export function toUserJid(
    jid: string,
    options: {
        readonly canonicalizeSignalServer?: boolean
        readonly hostDomain?: string
    } = {}
): string {
    const canonicalize = options.canonicalizeSignalServer === true
    const atIndex = jid.indexOf('@')
    if (atIndex >= 1 && atIndex < jid.length - 1) {
        const colonIndex = jid.indexOf(':', 0)
        // Canonicalization only rewrites the hosted servers, so a deviceless JID
        // on any other server already is its own target form and can skip the
        // parse (which would slice the user out and allocate an address).
        if (
            (colonIndex === -1 || colonIndex > atIndex) &&
            (!canonicalize || !isHostedServerAt(jid, atIndex + 1))
        ) {
            return jid
        }
    }
    const address = parseSignalAddressFromJid(jid)
    const baseServer = address.server ?? WA_DEFAULTS.HOST_DOMAIN
    const server = canonicalize
        ? canonicalizeSignalServer(baseServer, options.hostDomain ?? WA_DEFAULTS.HOST_DOMAIN)
        : baseServer
    if (server === baseServer && jid.length === address.user.length + 1 + server.length) {
        return jid
    }
    return `${address.user}@${server}`
}

/** `toUserJid` options that fold the hosted servers back onto their account's own server. */
export const CANONICAL_USER_JID_OPTIONS = Object.freeze({ canonicalizeSignalServer: true } as const)

/**
 * True when `jid` is the account's own user, matching the `meJid` (pn) or
 * `meLid` (lid) identity device-insensitively. Mirrors WhatsApp Web's
 * `isMeAccount`, including its addressing-mode equivalence: a hosted device of
 * the account (`<user>@hosted` / `<user>@hosted.lid`) is the same account as
 * `<user>@s.whatsapp.net` / `<user>@lid`, so both sides are canonicalized
 * before comparison.
 */
export function isOwnAccountJid(
    jid: string,
    meJid: string | null | undefined,
    meLid: string | null | undefined
): boolean {
    const candidateUser = toUserJid(jid, CANONICAL_USER_JID_OPTIONS)
    return (
        (!!meJid && toUserJid(meJid, CANONICAL_USER_JID_OPTIONS) === candidateUser) ||
        (!!meLid && toUserJid(meLid, CANONICAL_USER_JID_OPTIONS) === candidateUser)
    )
}

/**
 * Rewrites the account's own PN device JID to its LID equivalent so self traffic
 * keys one LID session instead of forking into separate PN and LID ratchets; the
 * own hosted device (id 99) lands on `<lid>:99@hosted.lid` from any of its spellings.
 * No-op for other users, already-canonical/unparseable JIDs, or unknown identity.
 */
export function canonicalizeOwnAccountJid(
    jid: string,
    meJid: string | null | undefined,
    meLid: string | null | undefined
): string {
    if (!meJid || !meLid) return jid
    let address: SignalAddress
    try {
        address = parseSignalAddressFromJid(jid)
    } catch {
        return jid
    }
    const server = address.server ?? WA_DEFAULTS.HOST_DOMAIN
    // Only a phone-number jid or an own LID hosted device has anything to canonicalize.
    if (
        server === WA_DEFAULTS.LID_SERVER
            ? !isHostedDeviceId(address.device)
            : server !== WA_DEFAULTS.HOST_DOMAIN && server !== WA_DEFAULTS.HOSTED_SERVER
    ) {
        return jid
    }
    return canonicalizeOwnAddress(jid, server, address.user, address.device, meJid, meLid)
}

function canonicalizeOwnAddress(
    jid: string,
    server: string,
    user: string,
    device: number,
    meJid: string,
    meLid: string
): string {
    let mePnUser: string
    let meLidUser: string
    try {
        mePnUser = parseSignalAddressFromJid(meJid).user
        meLidUser = parseSignalAddressFromJid(meLid).user
    } catch {
        return jid
    }
    if (user !== (server === WA_DEFAULTS.LID_SERVER ? meLidUser : mePnUser)) return jid
    if (isHostedDeviceId(device)) {
        return `${meLidUser}:${WA_DEFAULTS.HOSTED_DEVICE_ID}@${WA_DEFAULTS.HOSTED_LID_SERVER}`
    }
    if (server === WA_DEFAULTS.HOSTED_SERVER) return jid
    return device === 0
        ? `${meLidUser}@${WA_DEFAULTS.LID_SERVER}`
        : `${meLidUser}:${device}@${WA_DEFAULTS.LID_SERVER}`
}

/**
 * The JID the Signal session of a device is keyed by. The own hosted device keeps one
 * session whichever spelling a fanout, a retry or a sender carries, so every one of them
 * lands on `<lid>:99@hosted.lid` once the account LID is known; any other device keeps its JID.
 */
export function canonicalizeOwnHostedJid(
    jid: string,
    meJid: string | null | undefined,
    meLid: string | null | undefined
): string {
    return isHostedDeviceJid(jid) ? canonicalizeOwnAccountJid(jid, meJid, meLid) : jid
}

/** The Signal address of the session of `jid`, per {@link canonicalizeOwnHostedJid}. */
export function toSignalSessionAddress(
    jid: string,
    meJid: string | null | undefined,
    meLid: string | null | undefined
): SignalAddress {
    const address = parseSignalAddressFromJid(jid)
    if (
        !isHostedDeviceId(address.device) &&
        !(address.server !== undefined && isHostedServer(address.server))
    ) {
        return address
    }
    return parseSignalAddressFromJid(canonicalizeOwnAccountJid(jid, meJid, meLid))
}

/** The addressing mode of a jid: phone number (`@s.whatsapp.net`, `@hosted`), LID, or neither. */
function addressingModeOf(jid: string): 'pn' | 'lid' | null {
    try {
        const server = parseSignalAddressFromJid(jid).server
        if (server === WA_DEFAULTS.HOST_DOMAIN || server === WA_DEFAULTS.HOSTED_SERVER) return 'pn'
        if (server === WA_DEFAULTS.LID_SERVER || server === WA_DEFAULTS.HOSTED_LID_SERVER) {
            return 'lid'
        }
    } catch {
        // an unparseable jid has no mode and is left as it is
    }
    return null
}

/**
 * Addressing of the `to` and `recipient` of a `type="sender"` receipt, as WhatsApp Web
 * writes them: the account's own phone number becomes its LID when that is known, and so
 * does the peer's when the caller has the mapping (`recipientLid`). When the two ends then
 * sit in different addressing modes (one phone number, one LID) the receipt keeps the
 * addressing the message came with. `to` is the author device, an own one.
 */
export function resolveSelfLidReceiptJids(input: {
    readonly to: string
    readonly recipient?: string
    readonly meJid: string | null | undefined
    readonly meLid: string | null | undefined
    /** The LID user jid of `recipient` when `recipient` is a phone number whose LID is known. */
    readonly recipientLid?: string | null
}): { readonly to: string; readonly recipient: string | undefined } {
    const original = { to: input.to, recipient: input.recipient }
    const to = canonicalizeOwnAccountJid(input.to, input.meJid, input.meLid)
    const recipient = input.recipient
        ? resolveSelfLidReceiptRecipient(input.recipient, input)
        : input.recipient
    if (recipient === undefined) {
        return { to, recipient }
    }
    const toMode = addressingModeOf(to)
    const recipientMode = addressingModeOf(recipient)
    return toMode !== null && recipientMode !== null && toMode !== recipientMode
        ? original
        : { to, recipient }
}

function resolveSelfLidReceiptRecipient(
    recipient: string,
    input: {
        readonly to: string
        readonly meJid: string | null | undefined
        readonly meLid: string | null | undefined
        readonly recipientLid?: string | null
    }
): string {
    if (addressingModeOf(recipient) !== 'pn') return recipient
    if (input.meJid && isOwnAccountJid(recipient, input.meJid, null)) {
        return input.meLid ? toUserJid(input.meLid) : recipient
    }
    const isRegularPn = parseSignalAddressFromJid(recipient).server === WA_DEFAULTS.HOST_DOMAIN
    if (isRegularPn && isOwnAccountJid(input.to, input.meJid, input.meLid)) {
        return input.recipientLid ?? recipient
    }
    return recipient
}

/**
 * Returns the JID in its full device form. JIDs with `device === 0` lose the
 * device segment (`user@server`); all others keep `user:device@server`.
 */
export function normalizeDeviceJid(jid: string): string {
    const address = parseSignalAddressFromJid(jid)
    if (address.device === 0) return `${address.user}@${address.server}`
    return `${address.user}:${address.device}@${address.server}`
}

/**
 * Appends `:device` to a bare user JID. A falsy `device` returns the input
 * unchanged.
 */
export function applyDeviceToJid(userJid: string, device: number | undefined): string {
    if (!device) return userJid
    const address = parseSignalAddressFromJid(userJid)
    return buildDeviceJid(address.user, address.server ?? WA_DEFAULTS.HOST_DOMAIN, device)
}

/** Returns `true` when `deviceId` matches the WhatsApp hosted-device id. */
export function isHostedDeviceId(deviceId: number): boolean {
    return deviceId === WA_DEFAULTS.HOSTED_DEVICE_ID
}

/** Returns `true` for the hosted server variants (`hosted` and `hosted.lid`). */
export function isHostedServer(server: string): boolean {
    return server === WA_DEFAULTS.HOSTED_SERVER || server === WA_DEFAULTS.HOSTED_LID_SERVER
}

/**
 * Returns `true` when the JID refers to a hosted device – either by server
 * (`@hosted` / `@hosted.lid`) or by a `:HOSTED_DEVICE_ID@…` device segment.
 */
export function isHostedDeviceJid(jid: string): boolean {
    const atIndex = jid.indexOf('@')
    if (atIndex < 1 || atIndex >= jid.length - 1) return false
    if (isHostedServerAt(jid, atIndex + 1)) return true
    const colonIndex = jid.indexOf(':')
    if (colonIndex < 0 || colonIndex >= atIndex - 1) return false
    let deviceId = 0
    for (let i = colonIndex + 1; i < atIndex; i += 1) {
        const digit = jid.charCodeAt(i) - 48
        if (digit < 0 || digit > 9) return false
        deviceId = deviceId * 10 + digit
        if (deviceId > Number.MAX_SAFE_INTEGER) return false
    }
    return isHostedDeviceId(deviceId)
}

/**
 * Builds a device JID from its parts. When `options.isHosted` is set, the
 * hosted-server variant is selected (preserving LID vs phone) and the canonical
 * hosted device id is used.
 */
export function buildDeviceJid(
    user: string,
    normalizedServer: string,
    deviceId: number,
    options: {
        readonly rawServer?: string
        readonly isHosted?: boolean
    } = {}
): string {
    if (options.isHosted === true) {
        if (!isHostedDeviceId(deviceId)) {
            return `${user}:${deviceId}@${normalizedServer}`
        }
        const hostedServer =
            options.rawServer === WA_DEFAULTS.HOSTED_LID_SERVER ||
            normalizedServer === WA_DEFAULTS.LID_SERVER
                ? WA_DEFAULTS.HOSTED_LID_SERVER
                : WA_DEFAULTS.HOSTED_SERVER
        return `${user}:${WA_DEFAULTS.HOSTED_DEVICE_ID}@${hostedServer}`
    }
    if (deviceId === 0) {
        return `${user}@${normalizedServer}`
    }
    return `${user}:${deviceId}@${normalizedServer}`
}

/**
 * Extracts the numeric username and device id from the authenticated user's
 * own JID. Throws when either segment is missing, non-numeric, or out of the
 * safe-integer range.
 */
export function getLoginIdentity(meJid: string): {
    readonly username: number
    readonly device: number
} {
    const atIndex = findAtIndex(meJid)
    const colonIndex = meJid.indexOf(':', 0)
    const dotIndex = meJid.indexOf('.', 0)
    const hasColon = colonIndex !== -1 && colonIndex < atIndex
    const hasDot =
        dotIndex !== -1 && dotIndex < atIndex && (colonIndex === -1 || dotIndex < colonIndex)
    const userEndIndex = hasDot ? dotIndex : hasColon ? colonIndex : atIndex
    const username = Number.parseInt(meJid.slice(0, userEndIndex), 10)
    const device = hasColon ? Number.parseInt(meJid.slice(colonIndex + 1, atIndex), 10) : 0
    if (!Number.isSafeInteger(username) || username <= 0)
        throw new Error(`invalid numeric username from ${meJid}`)
    if (!Number.isSafeInteger(device) || device < 0) throw new Error(`invalid device from ${meJid}`)
    return { username, device }
}

/**
 * Builds a `<digits>@s.whatsapp.net` JID from a free-form phone number,
 * stripping non-digit characters. Throws when no digits are found.
 */
export function parsePhoneJid(input: string): string {
    const digits = extractDigits(input)
    if (!digits) throw new Error('phone number is empty after normalization')
    return `${digits}@${WA_DEFAULTS.HOST_DOMAIN}`
}

/**
 * Returns a stable `user|server|device` key for a Signal address, suitable
 * as a Map/Set key.
 */
export function signalAddressKey(address: SignalAddress): string {
    const server = address.server ?? WA_DEFAULTS.HOST_DOMAIN
    return `${address.user}|${server}|${address.device}`
}
