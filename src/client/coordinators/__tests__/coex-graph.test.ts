import assert from 'node:assert/strict'
import test from 'node:test'

import { WaMetaGraphError } from '@client/graph/graph-client'
import type { BinaryNode } from '@transport/types'

import {
    createHarness,
    deliverLater,
    nonceNotification,
    RESULT,
    sessionResult
} from './smb-session.harness'

test('callGraph sends the cached token and returns data', async () => {
    const harness = createHarness({
        script: ({ context }) => {
            if (context === 'smb.nonce-request') {
                deliverLater(() => harness.deliver(nonceNotification('NONCE-1')))
                return RESULT
            }
            return sessionResult('token-1')
        },
        graph: () => ({ field: 1 })
    })
    assert.deepEqual(await harness.coordinator.callGraph('123', { a: 1 }), { field: 1 })
    await harness.coordinator.callGraph('456', { b: 2 })
    assert.deepEqual(
        harness.graphRequests.map((request) => [request.docId, request.accessToken]),
        [
            ['123', 'token-1'],
            ['456', 'token-1']
        ]
    )
    assert.equal(harness.queriesFor('smb.nonce-request').length, 1)
})

test('callGraph renews the token once on OAuth error 190 and retries', async () => {
    let issued = 0
    const oauth = new WaMetaGraphError('oauth_error', 'meta graph error 190: expired', {
        errors: [{ message: 'expired', errorCode: 190 }]
    })
    const harness = createHarness({
        script: ({ context }) => {
            if (context === 'smb.nonce-request') {
                deliverLater(() => harness.deliver(nonceNotification('NONCE-1')))
                return RESULT
            }
            issued += 1
            return sessionResult(`token-${issued}`)
        },
        graph: (_request, call) => (call === 1 ? oauth : { ok: true })
    })
    assert.deepEqual(await harness.coordinator.callGraph('123', {}), { ok: true })
    assert.deepEqual(
        harness.graphRequests.map((request) => request.accessToken),
        ['token-1', 'token-2']
    )
    assert.equal((await harness.session.getSession()).accessToken, 'token-2')
})

test('callGraph does not renew a rejected token with the handshake of another account', async () => {
    const oauth = new WaMetaGraphError('oauth_error', 'meta graph error 190: expired', {
        errors: [{ message: 'expired', errorCode: 190 }]
    })
    const harness = createHarness({
        script: ({ context }) => {
            if (context === 'smb.nonce-request') {
                void deliverLater(() => harness.deliver(nonceNotification('NONCE-1')))
                return RESULT
            }
            return sessionResult('token-a')
        },
        graph: () => {
            harness.state.meJid = '5511888888888@s.whatsapp.net'
            return oauth
        }
    })

    await assert.rejects(
        () => harness.coordinator.callGraph('123', {}),
        (error: unknown) => error === oauth
    )
    assert.equal(harness.graphRequests.length, 1, 'no retry under the other account')
    assert.equal(harness.queriesFor('smb.nonce-request').length, 1)
})

test('callGraph keeps the OAuth error when the credentials were cleared during the request', async () => {
    const oauth = new WaMetaGraphError('oauth_error', 'meta graph error 190: expired', {
        errors: [{ message: 'expired', errorCode: 190 }]
    })
    const harness = createHarness({
        script: ({ context }) => {
            if (context === 'smb.nonce-request') {
                void deliverLater(() => harness.deliver(nonceNotification('NONCE-1')))
                return RESULT
            }
            return sessionResult('token-a')
        },
        graph: () => {
            harness.state.meJid = undefined
            return oauth
        }
    })

    await assert.rejects(
        () => harness.coordinator.callGraph('123', {}),
        (error: unknown) => error === oauth
    )
    assert.equal(harness.graphRequests.length, 1)
})

test('callGraph gives up when the renewed token is rejected too', async () => {
    const oauth = new WaMetaGraphError('oauth_error', 'meta graph error 190: expired', {
        errors: [{ message: 'expired', errorCode: 190 }]
    })
    const harness = createHarness({
        script: ({ context }) => {
            if (context === 'smb.nonce-request') {
                deliverLater(() => harness.deliver(nonceNotification('NONCE-1')))
                return RESULT
            }
            return sessionResult('token')
        },
        graph: () => oauth
    })
    await assert.rejects(
        () => harness.coordinator.callGraph('123', {}),
        (error: unknown) => error === oauth
    )
    assert.equal(harness.graphRequests.length, 2)
})

test('callGraph does not renew the token for other Graph errors', async () => {
    const failure = new WaMetaGraphError('graphql_error', 'meta graph error 417: nope', {
        errors: [{ message: 'nope', errorCode: 417 }]
    })
    const harness = createHarness({
        script: ({ context }) => {
            if (context === 'smb.nonce-request') {
                deliverLater(() => harness.deliver(nonceNotification('NONCE-1')))
                return RESULT
            }
            return sessionResult('token-1')
        },
        graph: () => failure
    })
    await assert.rejects(
        () => harness.coordinator.callGraph('123', {}),
        (error: unknown) => error === failure
    )
    assert.equal(harness.graphRequests.length, 1)
    assert.equal(harness.queriesFor('smb.nonce-request').length, 1)
})

function handshakeAnswer(context: string, deliver: () => Promise<boolean>): BinaryNode {
    if (context === 'smb.nonce-request') {
        deliverLater(deliver)
        return RESULT
    }
    return sessionResult('token-1')
}

test('processAuthChallenge calls its doc id with wire-named variables and parses the answer', async () => {
    const harness = createHarness({
        script: ({ context }) =>
            handshakeAnswer(context, () => harness.deliver(nonceNotification('NONCE-1'))),
        graph: () => ({
            xfb_whatsapp_coexistence_process_auth_challenge: {
                companion_pairing_info: ['CAPI_x,y'],
                callback_metadata: { is_critical: false }
            }
        })
    })
    const result = await harness.coordinator.processAuthChallenge({
        nonce: 'n',
        serverSignedData: 's',
        phoneNumber: '5511999999999',
        loggingContext: { sessionId: 'a', smbClientSessionId: 'b' }
    })
    assert.deepEqual(result, { companionPairingInfo: ['CAPI_x,y'], isCritical: false })
    assert.equal(harness.graphRequests[0].docId, '24543378335258478')
    assert.deepEqual(harness.graphRequests[0].variables, {
        request: {
            nonce: { sensitive_string_value: 'n' },
            server_signed_data: { sensitive_string_value: 's' },
            phone_number: '5511999999999',
            logging_context: { session_id: 'a', smb_client_session_id: 'b' }
        }
    })
})

test('setupPreOnboarding and reportPairingStatus use their own doc ids', async () => {
    const harness = createHarness({
        script: ({ context }) =>
            handshakeAnswer(context, () => harness.deliver(nonceNotification('NONCE-1'))),
        graph: (request) =>
            request.docId === '7561363953900832'
                ? { xfb_coex_pre_onboarding_setup_mutation: { success: true } }
                : { acknowledged: true }
    })
    assert.equal(
        await harness.coordinator.setupPreOnboarding({ phoneNumber: '5511999999999' }),
        true
    )
    const status = await harness.coordinator.reportPairingStatus({
        processAuthRequest: {
            nonce: 'n',
            serverSignedData: 's',
            phoneNumber: '5511999999999',
            loggingContext: { sessionId: 'a', smbClientSessionId: 'b' }
        },
        pairingStatus: 'ERROR',
        errorMessage: 'boom'
    })
    assert.deepEqual(status, { acknowledged: true })
    assert.deepEqual(
        harness.graphRequests.map((request) => request.docId),
        ['7561363953900832', '31078063165141699']
    )
    const request = harness.graphRequests[1].variables.request as Record<string, unknown>
    assert.equal(request.pairing_status, 'ERROR')
    assert.equal(request.error_message, 'boom')
})
