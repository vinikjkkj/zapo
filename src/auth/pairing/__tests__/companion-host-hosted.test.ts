import assert from 'node:assert/strict'
import test from 'node:test'

import { buildSignedCompanionIdentity, buildSignedKeyIndexList } from '@auth/pairing/companion-host'
import { hmacSha256Sign, toRawPubKey, X25519 } from '@crypto'
import { proto } from '@proto'
import {
    ADV_PREFIX_ACCOUNT_KEY_INDEX,
    ADV_PREFIX_HOSTED_ACCOUNT_SIGNATURE,
    computeAdvIdentityHmac,
    verifyDeviceIdentityAccountSignature,
    verifyKeyIndexListSignature
} from '@signal'
import { concatBytes, uint8Equal } from '@util/bytes'

const RAW_ID = 12_345
const KEY_INDEX = 1
const TIMESTAMP = 1_700_000_000

async function fixture() {
    const accountIdentityKeyPair = await X25519.generateKeyPair()
    const companionIdentityKeyPair = await X25519.generateKeyPair()
    const advSecretKey = (await X25519.generateKeyPair()).privKey
    return {
        accountIdentityKeyPair,
        companionIdentityPublicKey: companionIdentityKeyPair.pubKey,
        advSecretKey
    }
}

function decodeIdentity(deviceIdentityBytes: Uint8Array) {
    const wrapped = proto.ADVSignedDeviceIdentityHMAC.decode(deviceIdentityBytes)
    const signed = proto.ADVSignedDeviceIdentity.decode(wrapped.details!)
    const details = proto.ADVDeviceIdentity.decode(signed.details!)
    return { wrapped, signed, details }
}

test('an E2EE account keeps the identity bytes it always produced', async () => {
    const { accountIdentityKeyPair, companionIdentityPublicKey, advSecretKey } = await fixture()

    const { deviceIdentityBytes, keyIndexListBytes } = await buildSignedCompanionIdentity({
        accountIdentityKeyPair,
        companionIdentityPublicKey,
        advSecretKey,
        rawId: RAW_ID,
        keyIndex: KEY_INDEX,
        timestampSeconds: TIMESTAMP,
        validIndexes: [0, 1]
    })

    const { wrapped, signed } = decodeIdentity(deviceIdentityBytes)
    assert.ok(
        uint8Equal(
            signed.details!,
            proto.ADVDeviceIdentity.encode({
                rawId: RAW_ID,
                timestamp: TIMESTAMP,
                keyIndex: KEY_INDEX
            }).finish()
        ),
        'no account or device type is written for E2EE'
    )
    assert.ok(
        uint8Equal(
            deviceIdentityBytes,
            proto.ADVSignedDeviceIdentityHMAC.encode({
                details: wrapped.details!,
                hmac: wrapped.hmac!
            }).finish()
        ),
        'the envelope carries no account type'
    )
    assert.ok(
        uint8Equal(wrapped.hmac!, hmacSha256Sign(advSecretKey, wrapped.details!)),
        'the HMAC has no prefix'
    )
    assert.equal(
        await verifyDeviceIdentityAccountSignature(
            signed.details!,
            signed.accountSignature!,
            companionIdentityPublicKey,
            signed.accountSignatureKey!
        ),
        true
    )

    const signedList = proto.ADVSignedKeyIndexList.decode(keyIndexListBytes)
    assert.ok(
        uint8Equal(
            signedList.details!,
            proto.ADVKeyIndexList.encode({
                rawId: RAW_ID,
                timestamp: TIMESTAMP,
                currentIndex: KEY_INDEX,
                validIndexes: [0, 1]
            }).finish()
        )
    )
    assert.ok(
        uint8Equal(
            keyIndexListBytes,
            proto.ADVSignedKeyIndexList.encode({
                details: signedList.details!,
                accountSignature: signedList.accountSignature!
            }).finish()
        ),
        'no account signature key is added for E2EE'
    )
})

test('the hosted device is signed with the hosted prefixes and both types set', async () => {
    const { accountIdentityKeyPair, companionIdentityPublicKey, advSecretKey } = await fixture()

    const { deviceIdentityBytes } = await buildSignedCompanionIdentity({
        accountIdentityKeyPair,
        companionIdentityPublicKey,
        advSecretKey,
        rawId: RAW_ID,
        keyIndex: KEY_INDEX,
        timestampSeconds: TIMESTAMP,
        validIndexes: [0, 1],
        accountType: proto.ADVEncryptionType.HOSTED,
        isHostedDevice: true
    })

    const { wrapped, signed, details } = decodeIdentity(deviceIdentityBytes)
    assert.equal(details.deviceType, proto.ADVEncryptionType.HOSTED)
    assert.equal(details.accountType, proto.ADVEncryptionType.HOSTED)
    assert.equal(details.keyIndex, KEY_INDEX)
    assert.equal(wrapped.accountType, proto.ADVEncryptionType.HOSTED)
    assert.ok(
        uint8Equal(
            wrapped.hmac!,
            computeAdvIdentityHmac(
                advSecretKey,
                concatBytes([ADV_PREFIX_HOSTED_ACCOUNT_SIGNATURE, wrapped.details!])
            )
        ),
        'the HMAC is prefixed with [6,5]'
    )
    assert.ok(uint8Equal(signed.accountSignatureKey!, toRawPubKey(accountIdentityKeyPair.pubKey)))
    assert.equal(
        await verifyDeviceIdentityAccountSignature(
            signed.details!,
            signed.accountSignature!,
            companionIdentityPublicKey,
            signed.accountSignatureKey!,
            true
        ),
        true,
        'the account signature uses [6,5]'
    )
    assert.equal(
        await verifyDeviceIdentityAccountSignature(
            signed.details!,
            signed.accountSignature!,
            companionIdentityPublicKey,
            signed.accountSignatureKey!,
            false
        ),
        false
    )
    assert.equal(signed.deviceSignature ?? null, null, 'no device signature is included')
})

test('a plain companion on a hosted account keeps [6,0] but carries the hosted account type', async () => {
    const { accountIdentityKeyPair, companionIdentityPublicKey, advSecretKey } = await fixture()

    const { deviceIdentityBytes } = await buildSignedCompanionIdentity({
        accountIdentityKeyPair,
        companionIdentityPublicKey,
        advSecretKey,
        rawId: RAW_ID,
        keyIndex: 2,
        timestampSeconds: TIMESTAMP,
        validIndexes: [0, 1, 2],
        accountType: proto.ADVEncryptionType.HOSTED
    })

    const { wrapped, signed, details } = decodeIdentity(deviceIdentityBytes)
    assert.equal(details.accountType, proto.ADVEncryptionType.HOSTED)
    assert.equal(details.deviceType ?? proto.ADVEncryptionType.E2EE, proto.ADVEncryptionType.E2EE)
    assert.equal(wrapped.accountType, proto.ADVEncryptionType.HOSTED)
    assert.ok(
        uint8Equal(
            wrapped.hmac!,
            computeAdvIdentityHmac(
                advSecretKey,
                concatBytes([ADV_PREFIX_HOSTED_ACCOUNT_SIGNATURE, wrapped.details!])
            )
        ),
        'the HMAC prefix follows the account type, not the device type'
    )
    assert.equal(
        await verifyDeviceIdentityAccountSignature(
            signed.details!,
            signed.accountSignature!,
            companionIdentityPublicKey,
            signed.accountSignatureKey!,
            false
        ),
        true,
        'the account signature stays on [6,0]'
    )
})

test('the key-index list is signed with [6,2] on every account type', async () => {
    const accountIdentityKeyPair = await X25519.generateKeyPair()
    const accountSignatureKey = toRawPubKey(accountIdentityKeyPair.pubKey)

    for (const accountType of [undefined, proto.ADVEncryptionType.HOSTED]) {
        const bytes = await buildSignedKeyIndexList({
            accountIdentityKeyPair,
            rawId: RAW_ID,
            currentIndex: 1,
            timestampSeconds: TIMESTAMP,
            validIndexes: [0, 1],
            accountType
        })
        const signedList = proto.ADVSignedKeyIndexList.decode(bytes)
        assert.equal(
            await verifyKeyIndexListSignature(
                signedList.details!,
                signedList.accountSignature!,
                accountSignatureKey
            ),
            true
        )
        const list = proto.ADVKeyIndexList.decode(signedList.details!)
        if (accountType === undefined) {
            assert.equal(signedList.accountSignatureKey ?? null, null)
            assert.equal(
                list.accountType ?? proto.ADVEncryptionType.E2EE,
                proto.ADVEncryptionType.E2EE
            )
        } else {
            assert.equal(list.accountType, proto.ADVEncryptionType.HOSTED)
            assert.ok(uint8Equal(signedList.accountSignatureKey!, accountSignatureKey))
        }
    }
    assert.deepEqual([...ADV_PREFIX_ACCOUNT_KEY_INDEX], [6, 2])
})
