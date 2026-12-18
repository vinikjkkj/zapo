import { ML_KEM_512_PUBLIC_KEY_BYTES } from '@crypto/kem/constants'
import { base64ToBytes } from '@util/bytes'
import { toError } from '@util/primitives'

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/

/**
 * Decodes the `static_pq_key` attribute of the `success` node (base64, padded or
 * not) into the server's 800-byte ML-KEM-512 public key. Anything else is
 * reported through `onInvalid` and ignored.
 */
export function parseSuccessStaticPqKey(
    value: string | undefined,
    onInvalid?: (reason: string) => void
): Uint8Array | undefined {
    if (!value) {
        return undefined
    }
    if (!BASE64_PATTERN.test(value)) {
        onInvalid?.('not base64')
        return undefined
    }
    let key: Uint8Array
    try {
        key = base64ToBytes(value.padEnd(Math.ceil(value.length / 4) * 4, '='))
    } catch (error) {
        onInvalid?.(toError(error).message)
        return undefined
    }
    if (key.byteLength !== ML_KEM_512_PUBLIC_KEY_BYTES) {
        onInvalid?.(`expected ${ML_KEM_512_PUBLIC_KEY_BYTES} bytes, got ${key.byteLength}`)
        return undefined
    }
    return key
}
