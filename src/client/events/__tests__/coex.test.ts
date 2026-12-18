import assert from 'node:assert/strict'
import test from 'node:test'

import { parseCoexToken, parsePairDeviceResult } from '@client/events/coex'
import type { BinaryNode } from '@transport/types'
import { TEXT_ENCODER } from '@util/bytes'

test('parseCoexToken reads the token from the stanza or one level down', () => {
    const direct: BinaryNode = {
        tag: 'iq',
        attrs: { type: 'result' },
        content: [{ tag: 'coex_token', attrs: {}, content: 'token-direct' }]
    }
    const nested: BinaryNode = {
        tag: 'notification',
        attrs: { type: 'devices' },
        content: [
            {
                tag: 'remove',
                attrs: {},
                content: [{ tag: 'coex_token', attrs: {}, content: TEXT_ENCODER.encode('tok') }]
            }
        ]
    }
    assert.equal(parseCoexToken(direct), 'token-direct')
    assert.equal(parseCoexToken(nested), 'tok')
    assert.equal(parseCoexToken({ tag: 'iq', attrs: { type: 'result' } }), null)
    assert.equal(
        parseCoexToken({
            tag: 'iq',
            attrs: {},
            content: [{ tag: 'coex_token', attrs: {}, content: '' }]
        }),
        null,
        'an empty token is no token'
    )
})

test('parseCoexToken reads the ASCII token an account_sync carries inside <devices>', () => {
    const token = `${'AbCd0123+/'.repeat(9)}AbCd012345`
    const accountSync: BinaryNode = {
        tag: 'notification',
        attrs: { type: 'account_sync', id: 'n1', from: '5511999999999:99@hosted' },
        content: [
            {
                tag: 'devices',
                attrs: { dhash: '2:abc' },
                content: [
                    { tag: 'coex_token', attrs: {}, content: TEXT_ENCODER.encode(token) },
                    { tag: 'device', attrs: { jid: '5511999999999@s.whatsapp.net' } },
                    { tag: 'key-index-list', attrs: { ts: '1' }, content: new Uint8Array(3) }
                ]
            }
        ]
    }

    assert.equal(token.length, 100)
    assert.equal(parseCoexToken(accountSync), token)
    assert.deepEqual(
        [...TEXT_ENCODER.encode(parseCoexToken(accountSync)!)],
        [...TEXT_ENCODER.encode(token)]
    )
})

test('parsePairDeviceResult finds the device, its props and a retry timestamp', () => {
    const props = new Uint8Array([1, 2, 3])
    const direct = parsePairDeviceResult({
        tag: 'iq',
        attrs: { type: 'result' },
        content: [
            { tag: 'device', attrs: { jid: '5511999999999:99@hosted' } },
            { tag: 'companion-props', attrs: {}, content: props }
        ]
    })
    assert.equal(direct.deviceJid, '5511999999999:99@hosted')
    assert.deepEqual([...direct.companionPropsBytes!], [1, 2, 3])
    assert.equal(direct.retryTimestampSeconds, null)

    const wrapped = parsePairDeviceResult({
        tag: 'iq',
        attrs: { type: 'result' },
        content: [
            {
                tag: 'pair-device',
                attrs: {},
                content: [{ tag: 'device', attrs: { jid: '5511999999999:12@s.whatsapp.net' } }]
            }
        ]
    })
    assert.equal(wrapped.deviceJid, '5511999999999:12@s.whatsapp.net')
    assert.equal(wrapped.companionPropsBytes, null)

    const retry = parsePairDeviceResult({
        tag: 'iq',
        attrs: { type: 'result' },
        content: [{ tag: 'retry-ts', attrs: { ts: '1700000123' } }]
    })
    assert.equal(retry.deviceJid, null)
    assert.equal(retry.retryTimestampSeconds, 1_700_000_123)
})

test('parsePairDeviceResult flags a retry-ts that holds no timestamp', () => {
    for (const ts of ['soon', '-5', '12.5']) {
        const parsed = parsePairDeviceResult({
            tag: 'iq',
            attrs: { type: 'result' },
            content: [{ tag: 'retry-ts', attrs: { ts } }]
        })
        assert.equal(parsed.retryTimestampSeconds, null, ts)
        assert.equal(parsed.malformedRetryTimestamp, true, ts)
    }
    const missing = parsePairDeviceResult({ tag: 'iq', attrs: { type: 'result' } })
    assert.equal(missing.malformedRetryTimestamp, false)
    const noTs = parsePairDeviceResult({
        tag: 'iq',
        attrs: { type: 'result' },
        content: [{ tag: 'retry-ts', attrs: {} }]
    })
    assert.equal(noTs.retryTimestampSeconds, null)
    assert.equal(noTs.malformedRetryTimestamp, true, 'a retry-ts without ts is malformed')
})
