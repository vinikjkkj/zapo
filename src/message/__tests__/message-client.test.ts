import assert from 'node:assert/strict'
import test from 'node:test'

import { createNoopLogger } from '@infra/log/types'
import type { WaEncryptedMessageInput } from '@message/types'
import { WaMessageClient } from '@message/WaMessageClient'
import type { BinaryNode } from '@transport/types'

async function sendAndCaptureEnc(
    input: Pick<WaEncryptedMessageInput, 'encType' | 'ciphertext'>
): Promise<BinaryNode> {
    const sent: BinaryNode[] = []
    const client = new WaMessageClient({
        logger: createNoopLogger(),
        sendNode: async (node) => {
            sent.push(node)
        },
        query: async () => {
            throw new Error('query must not be called')
        }
    })

    await client.sendEncrypted({ to: '5511999999999@s.whatsapp.net', ...input })

    assert.equal(sent.length, 1)
    const content = sent[0].content
    assert.ok(Array.isArray(content))
    const enc = content.find((child) => child.tag === 'enc')
    assert.ok(enc)
    return enc
}

test('message client marks a post-quantum Signal ciphertext with session_type pq', async () => {
    const enc = await sendAndCaptureEnc({
        encType: 'msg',
        ciphertext: new Uint8Array([0x44, 1, 2, 3])
    })

    assert.equal(enc.attrs.session_type, 'pq')
    assert.equal(enc.attrs.type, 'msg')
})

test('message client marks a post-quantum pkmsg with session_type pq', async () => {
    const enc = await sendAndCaptureEnc({
        encType: 'pkmsg',
        ciphertext: new Uint8Array([0x44, 1, 2, 3])
    })

    assert.equal(enc.attrs.session_type, 'pq')
})

test('message client omits session_type for a classic Signal ciphertext', async () => {
    const enc = await sendAndCaptureEnc({
        encType: 'msg',
        ciphertext: new Uint8Array([0x33, 1, 2, 3])
    })

    assert.equal('session_type' in enc.attrs, false)
})

test('message client omits session_type for a sender-key ciphertext', async () => {
    const enc = await sendAndCaptureEnc({
        encType: 'skmsg',
        ciphertext: new Uint8Array([0x44, 1, 2, 3])
    })

    assert.equal('session_type' in enc.attrs, false)
    assert.equal(enc.attrs.type, 'skmsg')
})
