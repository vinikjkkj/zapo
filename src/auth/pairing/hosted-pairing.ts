import { parseIqError } from '@transport/node/query'
import type { BinaryNode } from '@transport/types'

/** What a pairing attempt has to do given the account state and the QR kind. */
export type HostedPairingDecision =
    | 'transition'
    | 'reject_duplicate'
    | 'pair_hosted_account'
    | 'pair_e2ee'

/**
 * Picks the path for a pairing from the account's ADV type, whether a hosted device is
 * already linked, and whether the QR is a hosted one. A hosted account with no hosted
 * device transitions even for a plain QR.
 */
export function decideHostedPairing(input: {
    readonly accountHosted: boolean
    readonly hostedDeviceExists: boolean
    readonly hostedQr: boolean
}): HostedPairingDecision {
    if (input.accountHosted) {
        if (!input.hostedDeviceExists) {
            return 'transition'
        }
        return input.hostedQr ? 'reject_duplicate' : 'pair_hosted_account'
    }
    return input.hostedQr ? 'transition' : 'pair_e2ee'
}

export type WaCoexErrorCode =
    | 'pairing_expired'
    | 'pairing_failed'
    | 'offboarding_in_progress'
    | 'companion_disconnected'
    | 'number_mismatch'
    | 'account_restricted'
    | 'service_unavailable'
    | 'retry_timestamp'
    | 'duplicate_hosted_pairing_request'
    | 'prekey_upload_failed'
    | 'identity_diverged'
    | 'remove_companions_failed'
    | 'reconnect_failed'
    | 'graph_not_configured'
    | 'missing_pairing_info'
    | 'unknown_onboarding_surface'
    | 'not_business_primary'

const PAIR_DEVICE_ERROR_CODES: Readonly<Record<number, WaCoexErrorCode>> = Object.freeze({
    400: 'pairing_expired',
    455: 'pairing_expired',
    417: 'pairing_failed',
    500: 'pairing_failed',
    419: 'offboarding_in_progress',
    454: 'companion_disconnected',
    456: 'number_mismatch',
    463: 'account_restricted',
    503: 'service_unavailable'
})

/** Typed failure of the coexistence enrollment; `code` is stable across releases. */
export class WaCoexError extends Error {
    public readonly code: WaCoexErrorCode
    /** Numeric IQ error code when the failure came from a server error stanza. */
    public readonly iqCode?: number
    /** Timestamp the server asked the ADV to be re-signed with (`retry_timestamp`). */
    public readonly retryTimestampSeconds?: number

    public constructor(
        code: WaCoexErrorCode,
        message: string,
        details: { readonly iqCode?: number; readonly retryTimestampSeconds?: number } = {}
    ) {
        super(message)
        this.name = 'WaCoexError'
        this.code = code
        if (details.iqCode !== undefined) {
            this.iqCode = details.iqCode
        }
        if (details.retryTimestampSeconds !== undefined) {
            this.retryTimestampSeconds = details.retryTimestampSeconds
        }
    }
}

/**
 * Turns an error stanza answering a `pair-device` upload into a typed
 * {@link WaCoexError}; unknown codes read as `pairing_failed`.
 */
export function toPairDeviceError(node: BinaryNode, context: string): WaCoexError {
    const failure = parseIqError(node)
    const code =
        failure.numericCode !== undefined
            ? (PAIR_DEVICE_ERROR_CODES[failure.numericCode] ?? 'pairing_failed')
            : 'pairing_failed'
    return new WaCoexError(code, `${context} iq failed (${failure.code}: ${failure.text})`, {
        ...(failure.numericCode !== undefined ? { iqCode: failure.numericCode } : {})
    })
}
