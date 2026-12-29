import assert from 'node:assert/strict'
import test from 'node:test'

import { X25519 } from '@crypto'
import { generatePreKeyPair, generateRegistrationInfo, generateSignedPreKey } from '@signal'
import { buildPairDeviceIq } from '@transport/node/builders/mobile'
import { buildPreKeyUploadIq } from '@transport/node/builders/prekeys'
import { getFirstNodeChild, getNodeChildren } from '@transport/node/helpers'

async function uploadInputs() {
    const registrationInfo = await generateRegistrationInfo()
    const signedPreKey = await generateSignedPreKey(1, registrationInfo.identityKeyPair.privKey)
    const preKeys = [await generatePreKeyPair(1), await generatePreKeyPair(2)]
    return { registrationInfo, signedPreKey, preKeys }
}

test('prekey upload without a transition keeps the plain stanza', async () => {
    const { registrationInfo, signedPreKey, preKeys } = await uploadInputs()
    const iq = buildPreKeyUploadIq(registrationInfo, signedPreKey, preKeys)
    assert.deepEqual(
        getNodeChildren(iq).map((child) => child.tag),
        ['identity', 'registration', 'type', 'list', 'skey']
    )
})

test('prekey upload under a transition puts <op> with the coex token before <identity>', async () => {
    const { registrationInfo, signedPreKey, preKeys } = await uploadInputs()
    const iq = buildPreKeyUploadIq(registrationInfo, signedPreKey, preKeys, {
        reason: 'hosted_transition',
        coexToken: 'coex-token-1'
    })
    const children = getNodeChildren(iq)
    assert.deepEqual(
        children.map((child) => child.tag),
        ['op', 'identity', 'registration', 'type', 'list', 'skey']
    )
    assert.deepEqual(children[0].attrs, { mode: 'set', reason: 'hosted_transition' })
    assert.deepEqual(children[0].content, [
        { tag: 'coex_token', attrs: {}, content: 'coex-token-1' }
    ])
    assert.equal(iq.attrs.xmlns, 'encrypt')
    assert.equal(iq.attrs.type, 'set')
})

test('pair-device carries ref-cert as its last child, only for a hosted device', async () => {
    const noise = await X25519.generateKeyPair()
    const base = {
        ref: 'ref-1',
        companionNoisePublicKey: noise.pubKey,
        deviceIdentityBytes: new Uint8Array([1]),
        keyIndexListBytes: new Uint8Array([2]),
        keyIndexListTimestampSeconds: 1_700_000_000,
        clientProps: {
            isChatDbLidMigrated: false,
            isSyncdPureLidSession: false,
            isSyncdSnapshotRecoveryEnabled: false
        },
        pem: { aesGcmKeyBytes: new Uint8Array(32), ttlSeconds: 432_000 }
    }
    const baseTags = ['ref', 'pub-key', 'device-identity', 'key-index-list', 'client-props', 'pem']

    const plain = getFirstNodeChild(buildPairDeviceIq(base))
    assert.deepEqual(
        getNodeChildren(plain!).map((child) => child.tag),
        baseTags
    )

    const hosted = getFirstNodeChild(buildPairDeviceIq({ ...base, refCert: 'cert-1' }))
    const tags = getNodeChildren(hosted!).map((child) => child.tag)
    assert.deepEqual(tags, [...baseTags, 'ref-cert'])
    assert.equal(getNodeChildren(hosted!).at(-1)?.content, 'cert-1')
})
