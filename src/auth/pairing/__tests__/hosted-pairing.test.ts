import assert from 'node:assert/strict'
import test from 'node:test'

import {
    decideHostedPairing,
    toPairDeviceError,
    WaCoexError,
    type WaCoexErrorCode
} from '@auth/pairing/hosted-pairing'
import type { BinaryNode } from '@transport/types'

test('decideHostedPairing follows the hosted/QR/device table', () => {
    const decide = (accountHosted: boolean, hostedDeviceExists: boolean, hostedQr: boolean) =>
        decideHostedPairing({ accountHosted, hostedDeviceExists, hostedQr })

    assert.equal(decide(true, false, false), 'transition', 'hosted account, no device, plain QR')
    assert.equal(decide(true, false, true), 'transition', 'hosted account, no device, hosted QR')
    assert.equal(decide(true, true, true), 'reject_duplicate')
    assert.equal(decide(true, true, false), 'pair_hosted_account')
    assert.equal(decide(false, false, true), 'transition')
    assert.equal(decide(false, false, false), 'pair_e2ee')
    assert.equal(decide(false, true, false), 'pair_e2ee')
    assert.equal(decide(false, true, true), 'transition')
})

function errorIq(code: string, text = 'failure'): BinaryNode {
    return {
        tag: 'iq',
        attrs: { type: 'error' },
        content: [{ tag: 'error', attrs: { code, text } }]
    }
}

test('toPairDeviceError maps the pair-device error codes to stable typed codes', () => {
    const expected: Readonly<Record<string, WaCoexErrorCode>> = {
        '400': 'pairing_expired',
        '455': 'pairing_expired',
        '417': 'pairing_failed',
        '500': 'pairing_failed',
        '419': 'offboarding_in_progress',
        '454': 'companion_disconnected',
        '456': 'number_mismatch',
        '463': 'account_restricted',
        '503': 'service_unavailable',
        '599': 'pairing_failed'
    }
    for (const [iqCode, code] of Object.entries(expected)) {
        const error = toPairDeviceError(errorIq(iqCode), 'companion-host.pair-device')
        assert.ok(error instanceof WaCoexError)
        assert.equal(error.name, 'WaCoexError')
        assert.equal(error.code, code, `iq ${iqCode}`)
        assert.equal(error.iqCode, Number(iqCode))
        assert.equal(error.message, `companion-host.pair-device iq failed (${iqCode}: failure)`)
    }
})

test('toPairDeviceError reads an error without a numeric code as a generic failure', () => {
    const error = toPairDeviceError(
        { tag: 'iq', attrs: { type: 'error' } },
        'companion-host.pair-device'
    )
    assert.equal(error.code, 'pairing_failed')
    assert.equal(error.iqCode, undefined)
})
