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
export const NOISE_XXKEM_NAME: Readonly<Uint8Array> = TEXT_ENCODER.encode(
    'Noise_XXkem_25519_MLKEM512_AESGCM_SHA256'
)
export const NOISE_XXKEM_FS_NAME: Readonly<Uint8Array> = TEXT_ENCODER.encode(
    'Noise_XXkem-FS_25519_MLKEM512_AESGCM_SHA256'
)
export const NOISE_IKKEM_NAME: Readonly<Uint8Array> = TEXT_ENCODER.encode(
    'Noise_IKkem+X25519+MLKEM512+AESGCM256+SHA256'
)
export const NOISE_IKKEM_FS_NAME: Readonly<Uint8Array> = TEXT_ENCODER.encode(
    'Noise_IKkem-FS+X25519+MLKEM512+AESGCM256+SHA256'
)
export const NOISE_XXKEM_FALLBACK_NAME: Readonly<Uint8Array> = TEXT_ENCODER.encode(
    'Noise_XXkemfallback_25519_MLKEM512_AESGCM_SHA256'
)
export const NOISE_XXKEM_FS_FALLBACK_NAME: Readonly<Uint8Array> = TEXT_ENCODER.encode(
    'Noise_XXkem-FSfallback_25519_MLKEM512_AESGCM_SHA256'
)
export const PQ_TLV_TAG_KEM_ALGO = 0x01
export const PQ_TLV_TAG_SERVER_PUB = 0x02
export const PQ_TLV_TAG_IK_CLIENT_CT = 0x01
export const PQ_TLV_TAG_IK_CLIENT_EPH = 0x03
export const PQ_TLV_TAG_IK_SERVER_CT = 0x04
export const PQ_KEM_ALGO_MLKEM512: Readonly<Uint8Array> = TEXT_ENCODER.encode('MLKEM512')
export const PQ_IK_EPH_KEY_HEADER: Readonly<Uint8Array> = new Uint8Array([0x11, 0x00])
export const PQ_SERVER_HELLO_TLV_HEADER_BYTES = 3 + 8 + 3 + 800
export const ROOT_CA_SERIAL = 0
export const ROOT_CA_PUBLIC_KEY_HEX =
    '142375574d0a587166aae71ebe516437c4a28b73e3695c6ce1f7f9545da8ee6b'
