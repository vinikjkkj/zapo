import { ML_KEM_512_PUBLIC_KEY_BYTES } from '@crypto/kem/constants'
import { TEXT_ENCODER } from '@util/bytes'

export const WA_PROTO_HEADER: Readonly<Uint8Array> = new Uint8Array([87, 65, 6, 3])
export const NOISE_XX_NAME: Readonly<Uint8Array> = TEXT_ENCODER.encode(
    'Noise_XX_25519_AESGCM_SHA256\0\0\0\0'
)
export const NOISE_IK_NAME: Readonly<Uint8Array> = TEXT_ENCODER.encode(
    'Noise_IK_25519_AESGCM_SHA256\0\0\0\0'
)
export const NOISE_XX_FALLBACK_NAME: Readonly<Uint8Array> = TEXT_ENCODER.encode(
    'Noise_XXfallback_25519_AESGCM_SHA256'
)
export const NOISE_XXKEM_FS_NAME: Readonly<Uint8Array> = TEXT_ENCODER.encode(
    'Noise_XXkem-FS_25519_MLKEM512_AESGCM_SHA256'
)
export const NOISE_IKKEM_FS_NAME: Readonly<Uint8Array> = TEXT_ENCODER.encode(
    'Noise_IKkem-FS+X25519+MLKEM512+AESGCM256+SHA256'
)
export const NOISE_XXKEM_FS_FALLBACK_NAME: Readonly<Uint8Array> = TEXT_ENCODER.encode(
    'Noise_XXkem-FSfallback_25519_MLKEM512_AESGCM_SHA256'
)
/** Bytes of a TLV header: a one-byte tag and a big-endian two-byte value length. */
export const PQ_TLV_HEADER_BYTES = 3
/** TLV tag of the KEM algorithm name opening the decrypted XXkem-FS `ServerHello.payload`. */
export const PQ_TLV_TAG_KEM_ALGO = 0x01
/** TLV tag of the server's ephemeral ML-KEM-512 public key in the XXkem-FS `ServerHello.payload`. */
export const PQ_TLV_TAG_SERVER_PUB = 0x02
/** TLV tag of the client's ML-KEM-512 ciphertext in the IKkem-FS `ClientHello.extendedCiphertext`. */
export const PQ_TLV_TAG_IK_CLIENT_CT = 0x01
/** TLV tag of the client's ephemeral ML-KEM-512 public key in the IKkem-FS `ClientHello.extendedEphemeral`. */
export const PQ_TLV_TAG_IK_CLIENT_EPH = 0x03
/** TLV tag of the server's ML-KEM-512 ciphertext in the IKkem-FS `ServerHello.extendedCiphertext`. */
export const PQ_TLV_TAG_IK_SERVER_CT = 0x04
/** KEM algorithm name carried by the first TLV of the XXkem-FS `ServerHello.payload`. */
export const PQ_KEM_ALGO_MLKEM512: Readonly<Uint8Array> = TEXT_ENCODER.encode('MLKEM512')
/** Fixed prefix of the client's ephemeral ML-KEM-512 key TLV value in IKkem-FS; hashed together with the key. */
export const PQ_IK_EPH_KEY_HEADER: Readonly<Uint8Array> = new Uint8Array([0x11, 0x00])
/** Bytes ahead of the certificate chain in the XXkem-FS `ServerHello.payload`: algorithm TLV plus server key TLV. */
export const PQ_SERVER_HELLO_TLV_HEADER_BYTES =
    PQ_TLV_HEADER_BYTES +
    PQ_KEM_ALGO_MLKEM512.length +
    PQ_TLV_HEADER_BYTES +
    ML_KEM_512_PUBLIC_KEY_BYTES
export const ROOT_CA_SERIAL = 0
export const ROOT_CA_PUBLIC_KEY_HEX =
    '142375574d0a587166aae71ebe516437c4a28b73e3695c6ce1f7f9545da8ee6b'
