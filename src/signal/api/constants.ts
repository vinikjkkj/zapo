export const SIGNAL_UPLOAD_PREKEYS_COUNT = 812
export const SIGNAL_PQ_DEFAULT_MAX_KEYS_ON_SERVER = 100
export const SIGNAL_SIGNED_PREKEY_ROTATION_INTERVAL_MS = 27 * 24 * 60 * 60 * 1_000
export const SIGNAL_SIGNED_PREKEY_SERVER_ERROR_BACKOFF_MS = 24 * 60 * 60 * 1_000
export const SIGNAL_KEY_BUNDLE_TYPE_BYTES: Readonly<Uint8Array> = new Uint8Array([5])
export const SIGNAL_KEY_BUNDLE_TYPE_LENGTH = 1

export const SIGNAL_REGISTRATION_ID_LENGTH = 4
export const SIGNAL_KEY_ID_LENGTH = 3
export const SIGNAL_KEY_DATA_LENGTH = 32
export const SIGNAL_SIGNATURE_LENGTH = 64
/** SHA-1 digest hash: classic keys only. */
export const SIGNAL_DIGEST_HASH_LENGTH = 20
/** SHA-256 digest hash: classic keys plus the post-quantum ones. */
export const SIGNAL_PQ_DIGEST_HASH_LENGTH = 32

const SIGNAL_PQ_UPLOAD_RETRY_MAX_MS = 620_000

/**
 * WA Web's `fibonacciBackoff(false)`: 10s, 10s, 11s, 12s, 14s, ... capped at
 * 620s, plus up to 10% jitter. `attempt` starts at 0.
 */
export function signalPqUploadRetryDelayMs(attempt: number): number {
    let current = 1
    let next = 1
    for (let index = 0; index < attempt; index += 1) {
        const delayMs = (9 + current) * 1_000
        if (delayMs >= SIGNAL_PQ_UPLOAD_RETRY_MAX_MS) {
            break
        }
        const following = current + next
        current = next
        next = following
    }
    const delayMs = Math.min((9 + current) * 1_000, SIGNAL_PQ_UPLOAD_RETRY_MAX_MS)
    return Math.ceil(delayMs * (1 + 0.1 * Math.random()))
}
