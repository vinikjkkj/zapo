import assert from 'node:assert/strict'
import test from 'node:test'

import { parseSuccessStaticPqKey } from '@client/events/success'
import { bytesToBase64 } from '@util/bytes'

function syntheticKey(length: number): Uint8Array {
    const key = new Uint8Array(length)
    for (let i = 0; i < length; i += 1) {
        key[i] = (i * 7 + 3) & 0xff
    }
    return key
}

test('success static_pq_key parser decodes a padded 800-byte key', () => {
    const key = syntheticKey(800)
    const encoded = bytesToBase64(key)
    assert.equal(encoded.endsWith('='), true)

    const reasons: string[] = []
    const parsed = parseSuccessStaticPqKey(encoded, (reason) => reasons.push(reason))

    assert.deepEqual(parsed, key)
    assert.deepEqual(reasons, [])
})

test('success static_pq_key parser accepts the key without base64 padding', () => {
    const key = syntheticKey(800)
    const unpadded = bytesToBase64(key).replace(/=+$/, '')
    assert.notEqual(unpadded.length % 4, 0)

    assert.deepEqual(parseSuccessStaticPqKey(unpadded), key)
})

test('success static_pq_key parser ignores a key of the wrong length', () => {
    const reasons: string[] = []
    for (const length of [32, 799, 801, 1568]) {
        const parsed = parseSuccessStaticPqKey(bytesToBase64(syntheticKey(length)), (reason) =>
            reasons.push(reason)
        )
        assert.equal(parsed, undefined)
    }
    assert.equal(reasons.length, 4)
    assert.match(reasons[1], /expected 800 bytes, got 799/)
})

test('success static_pq_key parser ignores a payload that is not base64', () => {
    const reasons: string[] = []
    const parsed = parseSuccessStaticPqKey('$$$not-base64$$$', (reason) => reasons.push(reason))

    assert.equal(parsed, undefined)
    assert.equal(reasons.length, 1)
})

test('success static_pq_key parser rejects padding characters inside the data', () => {
    const encoded = bytesToBase64(syntheticKey(800))
    const middle = encoded.length >> 1
    const corrupted = [
        encoded[0] + '=' + encoded.slice(2),
        encoded.slice(0, middle) + '=' + encoded.slice(middle + 1),
        '=' + encoded,
        encoded.slice(0, -3) + '=' + encoded.slice(-2)
    ]

    for (const value of corrupted) {
        const reasons: string[] = []
        const parsed = parseSuccessStaticPqKey(value, (reason) => reasons.push(reason))

        assert.equal(parsed, undefined)
        assert.deepEqual(reasons, ['not base64'])
    }
})

test('success static_pq_key parser leaves an absent attribute alone', () => {
    const reasons: string[] = []
    assert.equal(
        parseSuccessStaticPqKey(undefined, (reason) => reasons.push(reason)),
        undefined
    )
    assert.equal(
        parseSuccessStaticPqKey('', (reason) => reasons.push(reason)),
        undefined
    )
    assert.deepEqual(reasons, [])
})
