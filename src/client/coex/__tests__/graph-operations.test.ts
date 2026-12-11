import assert from 'node:assert/strict'
import test from 'node:test'

import {
    buildPairingStatusCallbackVariables,
    buildPreOnboardingSetupVariables,
    buildProcessAuthChallengeVariables,
    parsePreOnboardingSetupData,
    parseProcessAuthChallengeData,
    type WaCoexProcessAuthChallengeInput
} from '@client/coex/graph-operations'
import { WA_COEX_GRAPH_DOC_IDS } from '@protocol/coex-graph'

const AUTH_INPUT: WaCoexProcessAuthChallengeInput = {
    nonce: 'nonce-1',
    serverSignedData: 'signed-1',
    phoneNumber: '5511999999999',
    loggingContext: { sessionId: 'session-1', smbClientSessionId: 'smb-session-1' }
}

const AUTH_REQUEST = {
    nonce: { sensitive_string_value: 'nonce-1' },
    server_signed_data: { sensitive_string_value: 'signed-1' },
    phone_number: '5511999999999',
    logging_context: { session_id: 'session-1', smb_client_session_id: 'smb-session-1' }
}

test('doc ids are integer literals that a Number cannot hold', () => {
    for (const docId of Object.values(WA_COEX_GRAPH_DOC_IDS)) {
        assert.match(docId, /^[1-9]\d{15,16}$/)
    }
    assert.notEqual(
        String(Number(WA_COEX_GRAPH_DOC_IDS.PROCESS_AUTH_CHALLENGE)),
        '24543378335258478'
    )
})

test('buildProcessAuthChallengeVariables uses snake_case wire names', () => {
    assert.deepEqual(buildProcessAuthChallengeVariables(AUTH_INPUT), { request: AUTH_REQUEST })
})

test('buildPairingStatusCallbackVariables nests the auth request and drops unset fields', () => {
    assert.deepEqual(
        buildPairingStatusCallbackVariables({
            processAuthRequest: AUTH_INPUT,
            pairingStatus: 'PAIRED'
        }),
        { request: { process_auth_request: AUTH_REQUEST, pairing_status: 'PAIRED' } }
    )
    assert.deepEqual(
        buildPairingStatusCallbackVariables({
            processAuthRequest: AUTH_INPUT,
            pairingStatus: 'ERROR',
            errorMessage: 'pair-device failed',
            aeaState: 'state-1'
        }),
        {
            request: {
                process_auth_request: AUTH_REQUEST,
                pairing_status: 'ERROR',
                error_message: 'pair-device failed',
                aea_state: 'state-1'
            }
        }
    )
})

test('buildPreOnboardingSetupVariables wraps the digits in request.phone_number', () => {
    assert.deepEqual(buildPreOnboardingSetupVariables({ phoneNumber: '5511999999999' }), {
        request: { phone_number: '5511999999999' }
    })
})

test('phone numbers must be digits only', () => {
    for (const phoneNumber of ['', '+5511999999999', '55 11 99999', '5511-9999']) {
        assert.throws(() => buildPreOnboardingSetupVariables({ phoneNumber }), /digits only/)
        assert.throws(
            () => buildProcessAuthChallengeVariables({ ...AUTH_INPUT, phoneNumber }),
            /digits only/
        )
    }
})

test('parseProcessAuthChallengeData reads the pairing strings and is_critical', () => {
    const data = {
        xfb_whatsapp_coexistence_process_auth_challenge: {
            companion_pairing_info: ['CAPI_a,b', 'CAPI-1_c,d'],
            callback_metadata: { is_critical: true }
        }
    }
    assert.deepEqual(parseProcessAuthChallengeData(data), {
        companionPairingInfo: ['CAPI_a,b', 'CAPI-1_c,d'],
        isCritical: true
    })
})

test('parseProcessAuthChallengeData hands a bare pairing string through untouched', () => {
    const bare = `2@${'Zz9_'.repeat(25)},pub,identity,adv,j,dW51c2Vk`
    const data = {
        xfb_whatsapp_coexistence_process_auth_challenge: { companion_pairing_info: [bare] }
    }
    assert.deepEqual(parseProcessAuthChallengeData(data).companionPairingInfo, [bare])
})

test('parseProcessAuthChallengeData defaults is_critical to false', () => {
    const data = {
        xfb_whatsapp_coexistence_process_auth_challenge: {
            companion_pairing_info: ['CAPI_a,b'],
            callback_metadata: null
        }
    }
    assert.equal(parseProcessAuthChallengeData(data).isCritical, false)
})

test('parseProcessAuthChallengeData rejects a malformed answer', () => {
    assert.throws(() => parseProcessAuthChallengeData({}), /missing xfb_whatsapp_coexistence/)
    assert.throws(
        () =>
            parseProcessAuthChallengeData({
                xfb_whatsapp_coexistence_process_auth_challenge: { companion_pairing_info: 'x' }
            }),
        /companion_pairing_info/
    )
    assert.throws(
        () =>
            parseProcessAuthChallengeData({
                xfb_whatsapp_coexistence_process_auth_challenge: {
                    companion_pairing_info: ['ok', 5]
                }
            }),
        /companion_pairing_info/
    )
})

test('parsePreOnboardingSetupData reads success from the mutation root or the data itself', () => {
    assert.equal(
        parsePreOnboardingSetupData({ xfb_coex_pre_onboarding_setup_mutation: { success: true } }),
        true
    )
    assert.equal(parsePreOnboardingSetupData({ success: false }), false)
    assert.throws(
        () => parsePreOnboardingSetupData({ xfb_coex_pre_onboarding_setup_mutation: {} }),
        /no success flag/
    )
})
