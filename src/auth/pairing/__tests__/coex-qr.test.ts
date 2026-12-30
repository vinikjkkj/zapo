import assert from 'node:assert/strict'
import test from 'node:test'

import {
    isCoexProviderQr,
    parseCoexPairingString,
    parseCoexProviderQr
} from '@auth/pairing/coex-qr'
import { bytesToBase64, concatBytes, uint8Equal } from '@util/bytes'

const encoder = new TextEncoder()

function varint(value: bigint): Uint8Array {
    const out: number[] = []
    let rest = BigInt.asUintN(64, value)
    do {
        let byte = Number(rest & 0x7fn)
        rest >>= 7n
        if (rest !== 0n) byte |= 0x80
        out.push(byte)
    } while (rest !== 0n)
    return Uint8Array.from(out)
}

function lenField(fieldNumber: number, payload: Uint8Array): Uint8Array {
    return concatBytes([
        varint(BigInt((fieldNumber << 3) | 2)),
        varint(BigInt(payload.length)),
        payload
    ])
}

function strField(fieldNumber: number, value: string): Uint8Array {
    return lenField(fieldNumber, encoder.encode(value))
}

function varintField(fieldNumber: number, value: bigint): Uint8Array {
    return concatBytes([varint(BigInt(fieldNumber << 3)), varint(value)])
}

function providerQr(...fields: Uint8Array[]): string {
    return `HOSTED_${bytesToBase64(concatBytes(fields))}`
}

test('parseCoexProviderQr decodes every CoexAuth field', () => {
    const qr = providerQr(
        strField(1, 'nonce-abc'),
        strField(2, 'signed-data=='),
        varintField(3, 1n),
        lenField(4, concatBytes([strField(1, 'session-1'), varintField(2, 1n)])),
        lenField(5, concatBytes([varintField(1, 1807055946647699n), strField(2, 'Acme CRM')]))
    )
    assert.deepEqual(parseCoexProviderQr(qr), {
        nonce: 'nonce-abc',
        serverSignedData: 'signed-data==',
        supportedOnboardingSurface: 1,
        loggingContext: { sessionId: 'session-1', isWaLogin: true },
        providerContext: { providerId: '1807055946647699', providerName: 'Acme CRM' }
    })
})

test('parseCoexProviderQr keeps only the required fields and defaults the rest', () => {
    const parsed = parseCoexProviderQr(providerQr(strField(1, 'n'), strField(2, 's')))
    assert.deepEqual(parsed, {
        nonce: 'n',
        serverSignedData: 's',
        supportedOnboardingSurface: 0,
        loggingContext: null,
        providerContext: null
    })
})

test('parseCoexProviderQr keeps an int64 provider id exact past 2^53', () => {
    const qr = providerQr(
        strField(1, 'n'),
        strField(2, 's'),
        lenField(5, varintField(1, 9007199254740993n))
    )
    assert.equal(parseCoexProviderQr(qr).providerContext?.providerId, '9007199254740993')
})

test('parseCoexProviderQr skips unknown fields and tolerates whitespace and url-safe base64', () => {
    const payload = concatBytes([
        varintField(9, 77n),
        strField(1, 'n?>'),
        strField(10, 'ignored'),
        strField(2, 's~~')
    ])
    const urlSafe = bytesToBase64(payload)
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '')
    const qr = ` HOSTED_${urlSafe.slice(0, 8)}\n${urlSafe.slice(8)} `
    const parsed = parseCoexProviderQr(qr)
    assert.equal(parsed.nonce, 'n?>')
    assert.equal(parsed.serverSignedData, 's~~')
})

test('parseCoexProviderQr rejects bad prefixes, payloads and missing strings', () => {
    assert.throws(() => parseCoexProviderQr('QR_abcd'), /must start with HOSTED_/)
    assert.throws(() => parseCoexProviderQr('HOSTED_'), /coexQr.payload/)
    assert.throws(() => parseCoexProviderQr('HOSTED_!!!!'))
    assert.throws(() => parseCoexProviderQr(providerQr(strField(2, 's'))), /missing nonce/)
    assert.throws(
        () => parseCoexProviderQr(providerQr(strField(1, 'n'))),
        /missing serverSignedData/
    )
    assert.throws(
        () =>
            parseCoexProviderQr(
                providerQr(lenField(1, Uint8Array.of(0xff, 0xfe)), strField(2, 's'))
            ),
        /not valid utf-8/
    )
    assert.throws(() => parseCoexProviderQr(providerQr(Uint8Array.of(0x0a, 0x09, 0x41))))
})

test('isCoexProviderQr checks the HOSTED_ prefix', () => {
    assert.equal(isCoexProviderQr('HOSTED_abc'), true)
    assert.equal(isCoexProviderQr('  HOSTED_abc'), true)
    assert.equal(isCoexProviderQr('2@abc,def'), false)
    assert.equal(isCoexProviderQr('hosted_abc'), false)
})

const PUB = Uint8Array.from({ length: 32 }, (_, i) => i + 1)
const IDENTITY = Uint8Array.from({ length: 32 }, (_, i) => 100 + i)
const ADV = Uint8Array.from({ length: 32 }, (_, i) => 200 + i)

function pairingString(prefix: string, ref: string, platform = 'j', refCert = 'cert-ref'): string {
    return `${prefix}${[
        ref,
        bytesToBase64(PUB),
        bytesToBase64(IDENTITY),
        bytesToBase64(ADV),
        platform,
        refCert
    ].join(',')}`
}

test('parseCoexPairingString parses the CAPI_ form', () => {
    const parsed = parseCoexPairingString(pairingString('CAPI_', '2@ref'))
    assert.equal(parsed.ref, '2@ref')
    assert.ok(uint8Equal(parsed.noisePublicKey, PUB))
    assert.ok(uint8Equal(parsed.identityPublicKey, IDENTITY))
    assert.ok(uint8Equal(parsed.advSecretKey, ADV))
    assert.equal(parsed.platform, 'j')
    assert.equal(parsed.refCert, 'cert-ref')
    assert.equal(parsed.onboardingVariant, undefined)
})

test('parseCoexPairingString parses the CAPI-<n>_ form and reports the variant', () => {
    for (const variant of [1, 2, 4, 8]) {
        const parsed = parseCoexPairingString(pairingString(`CAPI-${variant}_`, '2@ref'))
        assert.equal(parsed.ref, '2@ref')
        assert.equal(parsed.onboardingVariant, variant)
    }
})

test('parseCoexPairingString keeps commas inside the ref', () => {
    const parsed = parseCoexPairingString(pairingString('CAPI_', 'part1,part2'))
    assert.equal(parsed.ref, 'part1,part2')
    assert.ok(uint8Equal(parsed.noisePublicKey, PUB))
})

const MEASURED_REF = `2@${'Zz9_'.repeat(25)}`
const MEASURED_REF_CERT = 'dW51c2Vk'

test('parseCoexPairingString parses the bare string the Graph answers, without a prefix', () => {
    const bare = pairingString('', MEASURED_REF, 'j', MEASURED_REF_CERT)
    assert.equal(MEASURED_REF.length, 102)
    assert.equal(bare.split(',').length, 6)

    const parsed = parseCoexPairingString(bare)

    assert.equal(parsed.ref, MEASURED_REF)
    assert.ok(uint8Equal(parsed.noisePublicKey, PUB))
    assert.ok(uint8Equal(parsed.identityPublicKey, IDENTITY))
    assert.ok(uint8Equal(parsed.advSecretKey, ADV))
    assert.equal(parsed.platform, 'j')
    assert.equal(parsed.refCert, MEASURED_REF_CERT)
    assert.equal(parsed.onboardingVariant, undefined)
})

test('the bare and the CAPI_ forms of one string parse to the same pairing', () => {
    const bare = parseCoexPairingString(pairingString('', MEASURED_REF, 'j', MEASURED_REF_CERT))
    const prefixed = parseCoexPairingString(
        pairingString('CAPI_', MEASURED_REF, 'j', MEASURED_REF_CERT)
    )
    assert.deepEqual(bare, prefixed)
})

test('parseCoexPairingString keeps commas inside the ref of a bare string', () => {
    const parsed = parseCoexPairingString(pairingString('', '2@part1,part2,part3'))
    assert.equal(parsed.ref, '2@part1,part2,part3')
    assert.ok(uint8Equal(parsed.advSecretKey, ADV))
})

test('parseCoexPairingString validates prefix, shape and fields', () => {
    assert.throws(() => parseCoexPairingString(pairingString('CAPI-x_', 'r')), /prefix must be/)
    assert.throws(() => parseCoexPairingString(pairingString('CAPI', 'r')), /prefix must be/)
    assert.throws(() => parseCoexPairingString('CAPI_a,b,c,d,e'), /at least 6/)
    assert.throws(() => parseCoexPairingString('2@ref,a,b,c,j'), /at least 6/)
    assert.throws(() => parseCoexPairingString(''), /at least 6/)
    assert.throws(() => parseCoexPairingString(pairingString('CAPI_', '')), /empty ref/)
    assert.throws(() => parseCoexPairingString(pairingString('', '')), /empty ref/)
    assert.throws(
        () => parseCoexPairingString(pairingString('CAPI_', 'r', 'k')),
        /platform must be j/
    )
    assert.throws(
        () => parseCoexPairingString(pairingString('CAPI_', 'r', 'j', '')),
        /empty refCert/
    )
    assert.throws(
        () => parseCoexPairingString(pairingString('', 'r', 'k', MEASURED_REF_CERT)),
        /platform must be j/
    )
    assert.throws(() => parseCoexPairingString(pairingString('', 'r', 'j', '')), /empty refCert/)
    assert.throws(
        () => parseCoexPairingString('CAPI_r,,AAAA,AAAA,j,cert'),
        /coexPairing.noisePublicKey/
    )
    assert.throws(() => parseCoexPairingString('CAPI_r,AAAA,AAAA,@@@@,j,cert'))
})

test('parseCoexPairingString requires 32-byte keys in both forms', () => {
    const short = bytesToBase64(PUB.subarray(0, 31))
    const long = bytesToBase64(new Uint8Array(33))
    const key = bytesToBase64(PUB)
    for (const prefix of ['', 'CAPI_']) {
        assert.throws(
            () => parseCoexPairingString(`${prefix}2@r,${short},${key},${key},j,cert`),
            /noisePublicKey must be 32 bytes, got 31/
        )
        assert.throws(
            () => parseCoexPairingString(`${prefix}2@r,${key},${long},${key},j,cert`),
            /identityPublicKey must be 32 bytes, got 33/
        )
        assert.throws(
            () => parseCoexPairingString(`${prefix}2@r,${key},${key},${short},j,cert`),
            /advSecretKey must be 32 bytes, got 31/
        )
    }
})
