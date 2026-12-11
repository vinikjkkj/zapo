import assert from 'node:assert/strict'
import test from 'node:test'

import { buildSmbAccessTokenIq, buildSmbNonceRequestIq } from '@transport/node/builders/smb-token'

const SELF_JID = '5511999999999@s.whatsapp.net'

test('buildSmbNonceRequestIq asks for a nonce with the fb:thrift_iq id 118', () => {
    assert.deepEqual(buildSmbNonceRequestIq({ selfJid: SELF_JID }), {
        tag: 'iq',
        attrs: {
            smax_id: '118',
            from: SELF_JID,
            to: 's.whatsapp.net',
            type: 'get',
            xmlns: 'fb:thrift_iq'
        }
    })
})

test('buildSmbAccessTokenIq wraps the nonce in parameters/code with the id 104', () => {
    assert.deepEqual(buildSmbAccessTokenIq({ selfJid: SELF_JID, nonce: 'abcd1234' }), {
        tag: 'iq',
        attrs: {
            smax_id: '104',
            from: SELF_JID,
            to: 's.whatsapp.net',
            type: 'get',
            xmlns: 'fb:thrift_iq'
        },
        content: [
            {
                tag: 'parameters',
                attrs: {},
                content: [{ tag: 'code', attrs: {}, content: 'abcd1234' }]
            }
        ]
    })
})

test('buildSmbAccessTokenIq accepts nonces of 4 to 64 characters only', () => {
    assert.doesNotThrow(() => buildSmbAccessTokenIq({ selfJid: SELF_JID, nonce: 'a'.repeat(4) }))
    assert.doesNotThrow(() => buildSmbAccessTokenIq({ selfJid: SELF_JID, nonce: 'a'.repeat(64) }))
    assert.throws(
        () => buildSmbAccessTokenIq({ selfJid: SELF_JID, nonce: 'a'.repeat(3) }),
        /nonce length must be 4-64, got 3/
    )
    assert.throws(
        () => buildSmbAccessTokenIq({ selfJid: SELF_JID, nonce: 'a'.repeat(65) }),
        /nonce length must be 4-64, got 65/
    )
})
