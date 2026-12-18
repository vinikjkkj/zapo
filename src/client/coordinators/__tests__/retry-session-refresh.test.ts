import assert from 'node:assert/strict'
import test from 'node:test'

import { WaRetryCoordinator } from '@client/coordinators/WaRetryCoordinator'
import { createNoopLogger } from '@infra/log/types'
import { writeRandomPadMax16 } from '@message/encode/padding'
import { proto } from '@proto'
import { encodeRetryReplayPayload } from '@retry/codec'
import { SignalSessionSyncApi } from '@signal/api/SignalSessionSyncApi'
import {
    generatePreKeyPair,
    generateRegistrationInfo,
    generateSignedPreKey
} from '@signal/registration/keygen'
import { createSignalSessionResolver } from '@signal/session/resolver'
import { SignalProtocol } from '@signal/session/SignalProtocol'
import { WaIdentityMemoryStore } from '@store/memory/identity.store'
import { WaPreKeyMemoryStore } from '@store/memory/pre-key.store'
import { WaRetryMemoryStore } from '@store/memory/retry.store'
import { WaSessionMemoryStore } from '@store/memory/session.store'
import { WaSignalMemoryStore } from '@store/memory/signal.store'
import type { BinaryNode } from '@transport/types'
import { intToBytes } from '@util/bytes'

const CONTACT_JID = '100000000000001@lid'
const CONTACT = { user: '100000000000001', server: 'lid', device: 0 }
const US = { user: '200000000000002', server: 'lid', device: 5 }
const MESSAGE_ID = 'm1'

const node = (
    tag: string,
    content?: BinaryNode['content'],
    attrs: Record<string, string> = {}
): BinaryNode => ({ tag, attrs, content })

async function createDevice() {
    const stores = {
        signal: new WaSignalMemoryStore(),
        preKey: new WaPreKeyMemoryStore(),
        session: new WaSessionMemoryStore(),
        identity: new WaIdentityMemoryStore()
    }
    const registration = await generateRegistrationInfo()
    const signed = await generateSignedPreKey(1, registration.identityKeyPair.privKey)
    await stores.signal.setRegistrationInfo(registration)
    await stores.signal.setSignedPreKey(signed)
    return {
        stores,
        registration,
        signed,
        protocol: new SignalProtocol(stores, createNoopLogger())
    }
}

/**
 * A contact on a server that answers as WhatsApp does: `<key>` hands out a bundle with a
 * one-time key, `<key_fetch>` leaves out a device whose registration id is current.
 */
async function createWorld() {
    const [us, contact] = await Promise.all([createDevice(), createDevice()])
    const logger = createNoopLogger()
    const server = { hasBundle: true, nextPreKeyId: 10 }
    const query = async (iq: BinaryNode): Promise<BinaryNode> => {
        const request = (iq.content as BinaryNode[])[0]
        const result = (users: BinaryNode[]) =>
            node('iq', [node('list', users)], { type: 'result' })
        if (request.tag !== 'key') return result([])
        if (!server.hasBundle) {
            const error = node('error', undefined, { code: '404', text: 'item-not-found' })
            return result([node('user', [error], { jid: CONTACT_JID })])
        }
        const oneTime = await generatePreKeyPair(server.nextPreKeyId++)
        await contact.stores.preKey.putPreKey(oneTime)
        return result([
            node(
                'user',
                [
                    node('registration', intToBytes(4, contact.registration.registrationId)),
                    node('type', new Uint8Array([5])),
                    node('identity', contact.registration.identityKeyPair.pubKey),
                    node('skey', [
                        node('id', intToBytes(3, contact.signed.keyId)),
                        node('value', contact.signed.keyPair.pubKey),
                        node('signature', contact.signed.signature)
                    ]),
                    node('key', [
                        node('id', intToBytes(3, oneTime.keyId)),
                        node('value', oneTime.keyPair.pubKey)
                    ])
                ],
                { jid: CONTACT_JID }
            )
        ])
    }
    const sessionResolver = createSignalSessionResolver({
        signalProtocol: us.protocol,
        sessionStore: us.stores.session,
        identityStore: us.stores.identity,
        signalIdentitySync: {} as never,
        signalSessionSync: new SignalSessionSyncApi({ logger, query }),
        logger
    })
    const retryStore = new WaRetryMemoryStore(60_000)
    const resent: { readonly encType: 'msg' | 'pkmsg'; readonly ciphertext: Uint8Array }[] = []
    const coordinator = new WaRetryCoordinator({
        logger,
        retryStore,
        signalStore: us.stores.signal,
        preKeyStore: us.stores.preKey,
        sessionStore: us.stores.session,
        senderKeyStore: {} as never,
        signalProtocol: us.protocol,
        sessionResolver,
        signalDeviceSync: {} as never,
        messageClient: {
            sendEncrypted: async (input: (typeof resent)[number]) => {
                resent.push(input)
            }
        } as never,
        sendNode: async () => undefined,
        getCurrentCredentials: () => ({ meJid: '5511000000000:5@s.whatsapp.net' }) as never
    })
    const now = Date.now()
    await retryStore.upsertOutboundMessage({
        messageId: MESSAGE_ID,
        toJid: CONTACT_JID,
        replayMode: 'plaintext',
        replayPayload: encodeRetryReplayPayload({
            mode: 'plaintext',
            to: CONTACT_JID,
            type: 'text',
            plaintext: await writeRandomPadMax16(
                proto.Message.encode({ conversation: 'hi' }).finish()
            )
        }),
        state: 'pending',
        updatedAtMs: now,
        expiresAtMs: now + 60_000
    })

    /** Sends a retry receipt with no keys and tells whether the contact reads the resend. */
    const retry = async (count: number): Promise<boolean> => {
        resent.length = 0
        await coordinator.handleIncomingRetryReceipt(
            node(
                'receipt',
                [
                    node('retry', undefined, {
                        v: '1',
                        count: String(count),
                        id: MESSAGE_ID,
                        t: '1'
                    }),
                    node('registration', intToBytes(4, contact.registration.registrationId))
                ],
                { id: MESSAGE_ID, from: CONTACT_JID, type: 'retry', t: '1' }
            )
        )
        if (resent.length === 0) return false
        return contact.protocol
            .decryptMessage(US, { type: resent[0].encType, ciphertext: resent[0].ciphertext })
            .then(
                () => true,
                () => false
            )
    }
    return { us, contact, server, sessionResolver, retry, resent }
}

test('the third retry of a contact that lost our session rebuilds it and is read', async () => {
    const { us, contact, sessionResolver, retry } = await createWorld()
    await sessionResolver.ensureSession(CONTACT, CONTACT_JID)
    await contact.stores.preKey.consumePreKeyById(10)

    assert.deepEqual([await retry(1), await retry(2), await retry(3)], [false, false, true])
    assert.equal(await us.stores.session.hasSession(CONTACT), true)
})

test('a retry of a contact we hold no session with builds one and is read', async () => {
    const { us, retry } = await createWorld()

    assert.equal(await retry(1), true)
    assert.equal(await us.stores.session.hasSession(CONTACT), true)
})

test('a retry is not resent when the server has no keys for the contact', async () => {
    const { server, retry, resent } = await createWorld()
    server.hasBundle = false

    assert.equal(await retry(1), false)
    assert.equal(resent.length, 0)
})
