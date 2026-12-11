import type { WA_COEX_PAIRING_STATUS } from '@protocol/coex-graph'
import { tryAsRecord } from '@util/coercion'

const PHONE_DIGITS_PATTERN = /^\d+$/

const PROCESS_AUTH_CHALLENGE_ROOT = 'xfb_whatsapp_coexistence_process_auth_challenge'
const PRE_ONBOARDING_SETUP_ROOT = 'xfb_coex_pre_onboarding_setup_mutation'

export type WaCoexPairingStatus =
    (typeof WA_COEX_PAIRING_STATUS)[keyof typeof WA_COEX_PAIRING_STATUS]

export interface WaCoexLoggingContext {
    readonly sessionId: string
    readonly smbClientSessionId: string
}

/**
 * Provider challenge the primary exchanges for a hosted pairing string.
 *
 * @sensitive `nonce` and `serverSignedData` authorize the onboarding: never
 * log or persist them.
 */
export interface WaCoexProcessAuthChallengeInput {
    readonly nonce: string
    readonly serverSignedData: string
    /** Account phone number as digits only (no `+`). */
    readonly phoneNumber: string
    readonly loggingContext: WaCoexLoggingContext
}

export interface WaCoexProcessAuthChallengeResult {
    /** Hosted pairing strings, bare or `CAPI_`-prefixed; see `parseCoexPairingString`. */
    readonly companionPairingInfo: readonly string[]
    readonly isCritical: boolean
}

/** @sensitive Carries the provider challenge; see {@link WaCoexProcessAuthChallengeInput}. */
export interface WaCoexPairingStatusCallbackInput {
    readonly processAuthRequest: WaCoexProcessAuthChallengeInput
    readonly pairingStatus: WaCoexPairingStatus
    readonly errorMessage?: string
    readonly aeaState?: string
}

export type WaCoexGraphData = Readonly<Record<string, unknown>>

/** Builds the `variables` of `CoexistenceProcessAuthChallenge`. */
export function buildProcessAuthChallengeVariables(
    input: WaCoexProcessAuthChallengeInput
): Record<string, unknown> {
    return { request: buildProcessAuthRequest(input) }
}

/** Builds the `variables` of `CoexCompanionPairingStatusCallback`. */
export function buildPairingStatusCallbackVariables(
    input: WaCoexPairingStatusCallbackInput
): Record<string, unknown> {
    const request: Record<string, unknown> = {
        process_auth_request: buildProcessAuthRequest(input.processAuthRequest),
        pairing_status: input.pairingStatus
    }
    if (input.errorMessage !== undefined) {
        request.error_message = input.errorMessage
    }
    if (input.aeaState !== undefined) {
        request.aea_state = input.aeaState
    }
    return { request }
}

/** Builds the `variables` of the pre-onboarding setup mutation. */
export function buildPreOnboardingSetupVariables(input: {
    readonly phoneNumber: string
}): Record<string, unknown> {
    return { request: { phone_number: assertPhoneDigits(input.phoneNumber) } }
}

/**
 * Reads the pairing strings and the `is_critical` flag out of a
 * `CoexistenceProcessAuthChallenge` answer.
 *
 * @throws when the root field or `companion_pairing_info` is missing or malformed.
 */
export function parseProcessAuthChallengeData(
    data: WaCoexGraphData
): WaCoexProcessAuthChallengeResult {
    const root = tryAsRecord(data[PROCESS_AUTH_CHALLENGE_ROOT])
    if (!root) {
        throw new Error(`process auth challenge answer is missing ${PROCESS_AUTH_CHALLENGE_ROOT}`)
    }
    const info = root.companion_pairing_info
    if (!Array.isArray(info) || info.some((entry) => typeof entry !== 'string')) {
        throw new Error('process auth challenge answer has no companion_pairing_info list')
    }
    const metadata = tryAsRecord(root.callback_metadata)
    return {
        companionPairingInfo: info as string[],
        isCritical: metadata?.is_critical === true
    }
}

/**
 * Reads the `success` flag of the pre-onboarding setup mutation.
 *
 * @throws when the answer carries no boolean `success`.
 */
export function parsePreOnboardingSetupData(data: WaCoexGraphData): boolean {
    const root = tryAsRecord(data[PRE_ONBOARDING_SETUP_ROOT]) ?? data
    if (typeof root.success !== 'boolean') {
        throw new Error('pre-onboarding setup answer has no success flag')
    }
    return root.success
}

function buildProcessAuthRequest(input: WaCoexProcessAuthChallengeInput): Record<string, unknown> {
    return {
        nonce: { sensitive_string_value: input.nonce },
        server_signed_data: { sensitive_string_value: input.serverSignedData },
        phone_number: assertPhoneDigits(input.phoneNumber),
        logging_context: {
            session_id: input.loggingContext.sessionId,
            smb_client_session_id: input.loggingContext.smbClientSessionId
        }
    }
}

function assertPhoneDigits(phoneNumber: string): string {
    if (!PHONE_DIGITS_PATTERN.test(phoneNumber)) {
        throw new Error('phoneNumber must be digits only (no "+", spaces or separators)')
    }
    return phoneNumber
}
