import assert from 'node:assert/strict'
import test from 'node:test'

import { Ed25519 } from '@crypto/curves/Ed25519'
import {
    clampCurvePrivateKeyInPlace,
    isCanonicalCurvePublicKey,
    montgomeryToEdwardsPublic,
    X25519
} from '@crypto/curves/X25519'

test('x25519 scalar multiplication is symmetric between peers', async () => {
    const alice = await X25519.generateKeyPair()
    const bob = await X25519.generateKeyPair()

    const sharedA = await X25519.scalarMult(alice.privKey, bob.pubKey)
    const sharedB = await X25519.scalarMult(bob.privKey, alice.pubKey)

    assert.deepEqual(sharedA, sharedB)
    assert.equal(sharedA.length, 32)
})

test('x25519 key derivation from private key is stable', async () => {
    const pair = await X25519.generateKeyPair()
    const derived = X25519.keyPairFromPrivateKey(pair.privKey)

    assert.deepEqual(derived.privKey, pair.privKey)
    assert.deepEqual(derived.pubKey, pair.pubKey)

    const privateKey = new Uint8Array(32).fill(255)
    const clamped = clampCurvePrivateKeyInPlace(privateKey)
    assert.equal(clamped[0] & 0b111, 0)
    assert.equal(clamped[31] & 0b0100_0000, 0b0100_0000)
})

test('montgomeryToEdwardsPublic rejects p-1 with and without high bit', () => {
    // p-1 canonical: 0xEC, 0xFF×30, 0x7F
    const canonical = new Uint8Array(32)
    canonical[0] = 0xec
    canonical.fill(0xff, 1, 31)
    canonical[31] = 0x7f
    assert.throws(() => montgomeryToEdwardsPublic(canonical, 0), /low-order/)

    // p-1 non-canonical: same but with bit 255 set (byte 31 = 0xFF)
    const nonCanonical = new Uint8Array(canonical)
    nonCanonical[31] = 0xff
    assert.throws(() => montgomeryToEdwardsPublic(nonCanonical, 0), /low-order/)
})

test('montgomeryToEdwardsPublic converts known test vector', () => {
    // Curve25519 basepoint u=9 -> Ed25519 y coordinate
    const baseU = new Uint8Array(32)
    baseU[0] = 9
    const result = montgomeryToEdwardsPublic(baseU, 0)
    // Expected: (9-1)/(9+1) = 4/5 mod p, little-endian
    const expected = new Uint8Array([
        0x58, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66,
        0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66,
        0x66, 0x66
    ])
    assert.deepEqual(result, expected)
    // Deterministic
    const result2 = montgomeryToEdwardsPublic(baseU, 0)
    assert.deepEqual(result, result2)
})

test('ed25519 signs and verifies messages', async () => {
    const pair = await Ed25519.generateKeyPair()
    const message = new Uint8Array([1, 2, 3, 4])

    const signature = await Ed25519.sign(message, pair.privKey)
    assert.equal(signature.length, 64)

    const verified = await Ed25519.verify(message, signature, pair.pubKey)
    assert.equal(verified, true)

    const notVerified = await Ed25519.verify(new Uint8Array([9]), signature, pair.pubKey)
    assert.equal(notVerified, false)
})

const P = 2n ** 255n - 19n
const L = 2n ** 252n + 27742317777372353535851937790883648493n
const mod = (value: bigint): bigint => ((value % P) + P) % P

function pow(base: bigint, exponent: bigint): bigint {
    let result = 1n
    let factor = mod(base)
    for (let bits = exponent; bits > 0n; bits >>= 1n) {
        if (bits & 1n) result = (result * factor) % P
        factor = (factor * factor) % P
    }
    return result
}

const inverse = (value: bigint): bigint => pow(value, P - 2n)

function toU(value: bigint): Uint8Array {
    const out = new Uint8Array(32)
    for (let index = 0; index < 32; index += 1) {
        out[index] = Number((value >> BigInt(8 * index)) & 0xffn)
    }
    return out
}

type Point = readonly [bigint, bigint] | null

/** Affine curve25519 addition, independent from the ladder under test. */
function addPoints(a: Point, b: Point): Point {
    if (!a) return b
    if (!b) return a
    const [x1, y1] = a
    const [x2, y2] = b
    if (x1 === x2 && mod(y1 + y2) === 0n) return null
    const slope =
        x1 === x2
            ? mod((3n * x1 * x1 + 2n * 486662n * x1 + 1n) * inverse(2n * y1))
            : mod((y2 - y1) * inverse(mod(x2 - x1)))
    const x3 = mod(slope * slope - 486662n - x1 - x2)
    return [x3, mod(slope * (x1 - x3) - y1)]
}

/** `null` when `u` is on the twist. */
function liftU(u: bigint): Point {
    const square = mod(u * u * u + 486662n * u * u + u)
    let y = pow(square, (P + 3n) / 8n)
    if (mod(y * y) !== square) y = mod(y * pow(2n, (P - 1n) / 4n))
    return mod(y * y) === square ? [u, y] : null
}

function hasPrimeOrder(u: bigint): boolean {
    let power = liftU(u)
    if (!power) return false
    let sum: Point = null
    for (let bits = L; bits > 0n; bits >>= 1n) {
        if (bits & 1n) sum = addPoints(sum, power)
        power = addPoints(power, power)
    }
    return sum === null
}

test('isCanonicalCurvePublicKey accepts every generated key', async () => {
    assert.equal(isCanonicalCurvePublicKey(toU(9n)), true)
    for (let index = 0; index < 20; index += 1) {
        const { pubKey } = await X25519.generateKeyPair()
        assert.equal(isCanonicalCurvePublicKey(pubKey), true)
    }
})

test('isCanonicalCurvePublicKey rejects encodings that are not reduced', async () => {
    const { pubKey } = await X25519.generateKeyPair()
    const highBit = pubKey.slice()
    highBit[31] |= 0x80

    assert.equal(isCanonicalCurvePublicKey(highBit), false)
    assert.equal(isCanonicalCurvePublicKey(toU(P + 9n)), false)
    assert.equal(isCanonicalCurvePublicKey(toU(P)), false)
    assert.equal(isCanonicalCurvePublicKey(new Uint8Array(32).fill(0xff)), false)
    assert.equal(isCanonicalCurvePublicKey(pubKey.subarray(0, 31)), false)
})

test('isCanonicalCurvePublicKey rejects points with a torsion component', async () => {
    for (const smallOrder of [0n, 1n, P - 1n]) {
        assert.equal(isCanonicalCurvePublicKey(toU(smallOrder)), false)
    }
    // adding the order-2 point maps u to 1/u and leaves the X25519 output unchanged
    const { pubKey } = await X25519.generateKeyPair()
    const u = BigInt(`0x${Buffer.from(pubKey).reverse().toString('hex')}`)
    const shifted = toU(inverse(u))
    const peer = await X25519.generateKeyPair()
    assert.deepEqual(
        await X25519.scalarMult(peer.privKey, shifted),
        await X25519.scalarMult(peer.privKey, pubKey)
    )
    assert.equal(isCanonicalCurvePublicKey(shifted), false)
})

test('isCanonicalCurvePublicKey agrees with affine arithmetic', () => {
    let accepted = 0
    for (let u = 2n; u < 60n; u += 1n) {
        const expected = hasPrimeOrder(u)
        accepted += expected ? 1 : 0
        assert.equal(isCanonicalCurvePublicKey(toU(u)), expected, `u=${u}`)
    }
    assert.ok(accepted > 0)
})
