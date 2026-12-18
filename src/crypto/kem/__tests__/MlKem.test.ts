import assert from 'node:assert/strict'
import test from 'node:test'

import {
    ML_KEM_1024_CIPHERTEXT_BYTES,
    ML_KEM_1024_PUBLIC_KEY_BYTES,
    ML_KEM_1024_SHARED_SECRET_BYTES,
    ML_KEM_512_CIPHERTEXT_BYTES,
    ML_KEM_512_PUBLIC_KEY_BYTES,
    ML_KEM_512_SHARED_SECRET_BYTES
} from '@crypto/kem/constants'
import {
    generateKem512KeyPair,
    generateKemKeyPair,
    isMlKem512Supported,
    isMlKemSupported,
    kem512Decapsulate,
    kem512Encapsulate,
    kemDecapsulate,
    kemEncapsulate
} from '@crypto/kem/MlKem'
import { uint8Equal } from '@util/bytes'

const skip = !isMlKemSupported()
const skip512 = !isMlKem512Supported()

test('ml-kem-1024 keygen yields a raw 1568-byte public key', { skip }, async () => {
    const pair = await generateKemKeyPair()
    assert.equal(pair.pubKey.length, ML_KEM_1024_PUBLIC_KEY_BYTES)
    assert.ok(pair.privKey.length > 0)
})

test('ml-kem-1024 encapsulate/decapsulate agree on the shared secret', { skip }, async () => {
    const pair = await generateKemKeyPair()
    const { ciphertext, sharedSecret } = kemEncapsulate(pair.pubKey)

    assert.equal(ciphertext.length, ML_KEM_1024_CIPHERTEXT_BYTES)
    assert.equal(sharedSecret.length, ML_KEM_1024_SHARED_SECRET_BYTES)

    const recovered = kemDecapsulate(pair.privKey, ciphertext)
    assert.ok(uint8Equal(sharedSecret, recovered))
})

test('ml-kem-1024 rejects a tampered ciphertext with a different secret', { skip }, async () => {
    const pair = await generateKemKeyPair()
    const { ciphertext, sharedSecret } = kemEncapsulate(pair.pubKey)

    const tampered = ciphertext.slice()
    tampered[0] ^= 0xff

    const recovered = kemDecapsulate(pair.privKey, tampered)
    assert.ok(!uint8Equal(sharedSecret, recovered))
})

test('ml-kem-1024 encapsulate validates the public key length', { skip }, () => {
    assert.throws(() => kemEncapsulate(new Uint8Array(10)), /ml-kem public key/)
})

test('ml-kem-512 keygen yields a raw 800-byte public key', { skip: skip512 }, async () => {
    const pair = await generateKem512KeyPair()
    assert.equal(pair.pubKey.length, ML_KEM_512_PUBLIC_KEY_BYTES)
    assert.ok(pair.privKey.length > 0)
})

test(
    'ml-kem-512 encapsulate/decapsulate agree on the shared secret',
    { skip: skip512 },
    async () => {
        const pair = await generateKem512KeyPair()
        const { ciphertext, sharedSecret } = kem512Encapsulate(pair.pubKey)

        assert.equal(ciphertext.length, ML_KEM_512_CIPHERTEXT_BYTES)
        assert.equal(sharedSecret.length, ML_KEM_512_SHARED_SECRET_BYTES)

        const recovered = kem512Decapsulate(pair.privKey, ciphertext)
        assert.ok(uint8Equal(sharedSecret, recovered))
    }
)

test(
    'ml-kem-512 rejects a tampered ciphertext with a different secret',
    { skip: skip512 },
    async () => {
        const pair = await generateKem512KeyPair()
        const { ciphertext, sharedSecret } = kem512Encapsulate(pair.pubKey)

        const tampered = ciphertext.slice()
        tampered[0] ^= 0xff

        const recovered = kem512Decapsulate(pair.privKey, tampered)
        assert.ok(!uint8Equal(sharedSecret, recovered))
    }
)

test('ml-kem-512 encapsulate validates the public key length', { skip: skip512 }, () => {
    assert.throws(() => kem512Encapsulate(new Uint8Array(10)), /ml-kem-512 public key/)
})

function embedInLargerBuffer(bytes: Uint8Array): Uint8Array {
    const backing = new Uint8Array(bytes.length + 11).fill(0xa5)
    backing.set(bytes, 7)
    return backing.subarray(7, 7 + bytes.length)
}

test(
    'ml-kem-1024 accepts keys and ciphertexts that are views into a larger buffer',
    { skip },
    async () => {
        const pair = await generateKemKeyPair()
        const { ciphertext, sharedSecret } = kemEncapsulate(embedInLargerBuffer(pair.pubKey))
        const recovered = kemDecapsulate(
            embedInLargerBuffer(pair.privKey),
            embedInLargerBuffer(ciphertext)
        )
        assert.ok(uint8Equal(sharedSecret, recovered))
    }
)

test(
    'ml-kem-512 accepts keys and ciphertexts that are views into a larger buffer',
    { skip: skip512 },
    async () => {
        const pair = await generateKem512KeyPair()
        const { ciphertext, sharedSecret } = kem512Encapsulate(embedInLargerBuffer(pair.pubKey))
        const recovered = kem512Decapsulate(
            embedInLargerBuffer(pair.privKey),
            embedInLargerBuffer(ciphertext)
        )
        assert.ok(uint8Equal(sharedSecret, recovered))
    }
)
