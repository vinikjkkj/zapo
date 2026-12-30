export const WA_USERNAME_LIMITS = Object.freeze({
    MIN_LENGTH: 3,
    MAX_LENGTH: 35,
    /**
     * Length of the older 4-digit key only.
     *
     * @deprecated keys can also be 6 characters long; use `KEY_LENGTHS` or
     * `isUsernameKey` instead.
     */
    KEY_LENGTH: 4,
    /** Every valid username key length: the 4-digit key and the 6-character key. */
    KEY_LENGTHS: Object.freeze([4, 6] as const)
} as const)

export const WA_USERNAME_VALIDATION_ERRORS = Object.freeze({
    INVALID_CHARACTER: 'INVALID_CHARACTER',
    INVALID_LENGTH: 'INVALID_LENGTH',
    INVALID_NO_LETTERS: 'INVALID_NO_LETTERS',
    INVALID_PERIODS: 'INVALID_PERIODS',
    INVALID_DOMAIN_SUFFIX: 'INVALID_DOMAIN_SUFFIX',
    INVALID_WWW_PREFIX: 'INVALID_WWW_PREFIX',
    INVALID_WORD: 'INVALID_WORD'
} as const)

export type WaUsernameValidationError =
    (typeof WA_USERNAME_VALIDATION_ERRORS)[keyof typeof WA_USERNAME_VALIDATION_ERRORS]

/**
 * `code` values of the `WaServerStatusError` a username request can throw.
 * The first three come from setting a username, the last two from resolving one
 * with a key too often, as the requester or against the same account.
 */
export const WA_USERNAME_ERROR_CODES = Object.freeze({
    NOT_AVAILABLE: 40601,
    SET_OVER_LIMIT: 40602,
    CHANGE_BLOCKED: 40603,
    KEY_REQUESTOR_RATE_LIMITED: 42901,
    KEY_REQUESTEE_RATE_LIMITED: 42902
} as const)

export type WaUsernameErrorCode =
    (typeof WA_USERNAME_ERROR_CODES)[keyof typeof WA_USERNAME_ERROR_CODES]

export type WaUsernameValidation =
    | { readonly isValid: true }
    | { readonly isValid: false; readonly errorType: WaUsernameValidationError }

const VALID_VALIDATION: WaUsernameValidation = Object.freeze({ isValid: true } as const)

const DOMAIN_SUFFIXES: readonly string[] = [
    '.com',
    '.org',
    '.net',
    '.int',
    '.edu',
    '.gov',
    '.mil',
    '.arpa',
    '.html',
    '.htm',
    '.txt',
    '.xml'
]

const RESERVED_WORDS: readonly string[] = ['whatsapp', 'instagram', 'facebook', 'oculus']

function isLetterCode(code: number): boolean {
    return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

function isAllowedCode(code: number): boolean {
    return isLetterCode(code) || (code >= 48 && code <= 57) || code === 95 || code === 46
}

function invalid(errorType: WaUsernameValidationError): WaUsernameValidation {
    return { isValid: false, errorType }
}

/** Returns the first rule a username fails, in WhatsApp Web's own order. */
export function validateUsernameLocally(username: string): WaUsernameValidation {
    for (let index = 0; index < username.length; index += 1) {
        if (!isAllowedCode(username.charCodeAt(index))) {
            return invalid(WA_USERNAME_VALIDATION_ERRORS.INVALID_CHARACTER)
        }
    }
    if (
        username.length < WA_USERNAME_LIMITS.MIN_LENGTH ||
        username.length > WA_USERNAME_LIMITS.MAX_LENGTH
    ) {
        return invalid(WA_USERNAME_VALIDATION_ERRORS.INVALID_LENGTH)
    }
    let hasLetter = false
    for (let index = 0; index < username.length; index += 1) {
        if (isLetterCode(username.charCodeAt(index))) {
            hasLetter = true
            break
        }
    }
    if (!hasLetter) return invalid(WA_USERNAME_VALIDATION_ERRORS.INVALID_NO_LETTERS)
    if (username.startsWith('.') || username.endsWith('.') || username.includes('..')) {
        return invalid(WA_USERNAME_VALIDATION_ERRORS.INVALID_PERIODS)
    }
    const lowered = username.toLowerCase()
    if (lowered.startsWith('www.')) {
        return invalid(WA_USERNAME_VALIDATION_ERRORS.INVALID_WWW_PREFIX)
    }
    for (let index = 0; index < DOMAIN_SUFFIXES.length; index += 1) {
        if (lowered.endsWith(DOMAIN_SUFFIXES[index])) {
            return invalid(WA_USERNAME_VALIDATION_ERRORS.INVALID_DOMAIN_SUFFIX)
        }
    }
    for (let index = 0; index < RESERVED_WORDS.length; index += 1) {
        if (lowered.includes(RESERVED_WORDS[index])) {
            return invalid(WA_USERNAME_VALIDATION_ERRORS.INVALID_WORD)
        }
    }
    return VALID_VALIDATION
}

export function isValidUsername(username: string): boolean {
    return validateUsernameLocally(username).isValid
}

/**
 * WhatsApp Web's default `username_key_regex` AB prop: the older 4-digit key or
 * the 6-character key of uppercase letters and digits.
 */
const USERNAME_KEY_PATTERN = /^(?:[0-9]{4}|[A-Z0-9]{6})$/

/** True for a username key (recovery PIN): 4 digits, or 6 uppercase letters and digits. */
export function isUsernameKey(key: string): boolean {
    return USERNAME_KEY_PATTERN.test(key)
}

/**
 * Strips the display-only `@` prefix. The server is not supposed to send it,
 * but WhatsApp Web tolerates and drops it, so stanza and user input alike go
 * through here first.
 */
export function normalizeUsername(username: string): string {
    return username.charCodeAt(0) === 64 ? username.slice(1) : username
}

export function displayUsername(username: string): string {
    return `@${username}`
}

export interface ParsedUsernameHandle {
    readonly username: string
    readonly usernameKey: string | null
}

/**
 * Splits `@user`, `user` or `@user:1234` into its parts without validating
 * either. Callers that need to tell apart a bad handle from a bad key start
 * here; {@link parseUsernameHandle} is the validating shorthand.
 */
export function splitUsernameHandle(input: string): ParsedUsernameHandle {
    const withoutPrefix = normalizeUsername(input.trim())
    const colonIndex = withoutPrefix.indexOf(':')
    if (colonIndex === -1) return { username: withoutPrefix, usernameKey: null }
    return {
        username: withoutPrefix.slice(0, colonIndex),
        usernameKey: withoutPrefix.slice(colonIndex + 1)
    }
}

/** Parses `@user`, `user`, `@user:1234` or `@user:AB12CD`. `null` when either part is invalid. */
export function parseUsernameHandle(input: string): ParsedUsernameHandle | null {
    const { username, usernameKey } = splitUsernameHandle(input)
    if (!isValidUsername(username)) return null
    if (usernameKey !== null && !isUsernameKey(usernameKey)) return null
    return { username, usernameKey }
}
