import assert from 'node:assert/strict'
import test from 'node:test'

import {
    isSmbNonceRequestAccepted,
    parseSmbNonceNotification,
    parseSmbRecoveryNonceBulletin,
    parseSmbSessionResult
} from '@client/events/smb-token'
import type { BinaryNode } from '@transport/types'

test('isSmbNonceRequestAccepted requires <result status="Success"/>', () => {
    const answer = (content?: BinaryNode[]): BinaryNode => ({
        tag: 'iq',
        attrs: { type: 'result' },
        ...(content ? { content } : {})
    })
    assert.equal(
        isSmbNonceRequestAccepted(answer([{ tag: 'result', attrs: { status: 'Success' } }])),
        true
    )
    assert.equal(
        isSmbNonceRequestAccepted(answer([{ tag: 'result', attrs: { status: 'Failure' } }])),
        false
    )
    assert.equal(isSmbNonceRequestAccepted(answer()), false)
})

function businessNotification(children: readonly BinaryNode[], type = 'business'): BinaryNode {
    return {
        tag: 'notification',
        attrs: { type, id: 'n1', from: 's.whatsapp.net' },
        content: children
    }
}

test('parseSmbNonceNotification reads wa_ad_account_nonce from a business notification', () => {
    const node = businessNotification([
        { tag: 'wa_ad_account_nonce', attrs: {}, content: ' NONCE-1234 ' }
    ])
    assert.equal(parseSmbNonceNotification(node), 'NONCE-1234')
})

test('parseSmbNonceNotification accepts byte content', () => {
    const node = businessNotification([
        { tag: 'wa_ad_account_nonce', attrs: {}, content: new TextEncoder().encode('NONCE-1234') }
    ])
    assert.equal(parseSmbNonceNotification(node), 'NONCE-1234')
})

test('parseSmbNonceNotification ignores other notifications and empty nonces', () => {
    assert.equal(
        parseSmbNonceNotification(
            businessNotification(
                [{ tag: 'wa_ad_account_nonce', attrs: {}, content: 'ABCD' }],
                'devices'
            )
        ),
        null
    )
    assert.equal(
        parseSmbNonceNotification(businessNotification([{ tag: 'profile', attrs: { hash: 'h' } }])),
        null
    )
    assert.equal(
        parseSmbNonceNotification(
            businessNotification([{ tag: 'wa_ad_account_nonce', attrs: {}, content: '  ' }])
        ),
        null
    )
    assert.equal(parseSmbNonceNotification({ tag: 'iq', attrs: { type: 'business' } }), null)
})

test('parseSmbRecoveryNonceBulletin reads the code of use case 547', () => {
    const node: BinaryNode = {
        tag: 'ib',
        attrs: {},
        content: [{ tag: 'recovery_nonce', attrs: { code: 'REC-NONCE', use_case: '547' } }]
    }
    assert.equal(parseSmbRecoveryNonceBulletin(node), 'REC-NONCE')
})

test('parseSmbRecoveryNonceBulletin leaves other use cases and bulletins alone', () => {
    const otherUseCase: BinaryNode = {
        tag: 'ib',
        attrs: {},
        content: [{ tag: 'recovery_nonce', attrs: { code: 'REC-NONCE', use_case: '12' } }]
    }
    assert.equal(parseSmbRecoveryNonceBulletin(otherUseCase), null)
    const noCode: BinaryNode = {
        tag: 'ib',
        attrs: {},
        content: [{ tag: 'recovery_nonce', attrs: { use_case: '547' } }]
    }
    assert.equal(parseSmbRecoveryNonceBulletin(noCode), null)
    const dirty: BinaryNode = {
        tag: 'ib',
        attrs: {},
        content: [{ tag: 'dirty', attrs: { type: 'groups' } }]
    }
    assert.equal(parseSmbRecoveryNonceBulletin(dirty), null)
    assert.equal(
        parseSmbRecoveryNonceBulletin({
            tag: 'notification',
            attrs: {},
            content: [{ tag: 'recovery_nonce', attrs: { code: 'X', use_case: '547' } }]
        }),
        null
    )
})

const SESSION_CHILDREN: readonly BinaryNode[] = [
    { tag: 'business_person', attrs: { id: '1234567890' } },
    { tag: 'access_token', attrs: {}, content: 'EAAG-token' },
    { tag: 'session_cookies', attrs: {}, content: '[{"name":"c_user"},{"name":"xs"}]' }
]

test('parseSmbSessionResult reads the three pieces under the iq', () => {
    const node: BinaryNode = { tag: 'iq', attrs: { type: 'result' }, content: SESSION_CHILDREN }
    assert.deepEqual(parseSmbSessionResult(node), {
        businessPersonId: '1234567890',
        accessToken: 'EAAG-token'
    })
})

test('parseSmbSessionResult reads the pieces under a single wrapper child', () => {
    const node: BinaryNode = {
        tag: 'iq',
        attrs: { type: 'result' },
        content: [{ tag: 'result', attrs: {}, content: SESSION_CHILDREN }]
    }
    assert.equal(parseSmbSessionResult(node).accessToken, 'EAAG-token')
})

test('parseSmbSessionResult fails when any piece is missing or empty', () => {
    const without = (tag: string): BinaryNode => ({
        tag: 'iq',
        attrs: { type: 'result' },
        content: SESSION_CHILDREN.filter((child) => child.tag !== tag)
    })
    assert.throws(() => parseSmbSessionResult(without('business_person')), /business_person/)
    assert.throws(() => parseSmbSessionResult(without('access_token')), /access_token/)
    assert.throws(() => parseSmbSessionResult(without('session_cookies')), /session_cookies/)
    const emptyToken: BinaryNode = {
        tag: 'iq',
        attrs: { type: 'result' },
        content: [
            { tag: 'business_person', attrs: { id: '1' } },
            { tag: 'access_token', attrs: {}, content: '' },
            { tag: 'session_cookies', attrs: {}, content: '[]' }
        ]
    }
    assert.throws(() => parseSmbSessionResult(emptyToken), /access_token/)
})

test('parseSmbSessionResult trims the token and rejects a blank one', () => {
    const withToken = (token: string): BinaryNode => ({
        tag: 'iq',
        attrs: { type: 'result' },
        content: [
            { tag: 'business_person', attrs: { id: '1' } },
            { tag: 'access_token', attrs: {}, content: token },
            { tag: 'session_cookies', attrs: {}, content: '[]' }
        ]
    })
    assert.equal(parseSmbSessionResult(withToken('  EAAG-token\n')).accessToken, 'EAAG-token')
    assert.throws(() => parseSmbSessionResult(withToken('  \n')), /access_token/)
})
