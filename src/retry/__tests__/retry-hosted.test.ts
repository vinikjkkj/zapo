import assert from 'node:assert/strict'
import test from 'node:test'

import { createNoopLogger } from '@infra/log/types'
import { unpadPkcs7, writeRandomPadMax16 } from '@message/encode/padding'
import type { WaMessageClient } from '@message/WaMessageClient'
import { proto, type Proto } from '@proto'
import { encodeRetryReplayPayload } from '@retry/codec'
import { WaRetryReplayService } from '@retry/replay'
import type { WaRetryOutboundMessageRecord } from '@retry/types'
import type { SignalSessionResolver } from '@signal/session/resolver'
import type { SignalProtocol } from '@signal/session/SignalProtocol'
import type { BinaryNode } from '@transport/types'

const PEER_USER = '5511999999999@s.whatsapp.net'
const OWN_HOSTED_DEVICE = '5511000000000:99@hosted'
const PEER_DEVICE = '5511999999999:2@s.whatsapp.net'
const SESSION_RESOLVER: SignalSessionResolver = {
    ensureSession: async () => undefined,
    ensureSessionsBatch: async () => []
}

interface SentEncrypted {
    readonly to: string
    readonly metaNode?: BinaryNode
}

function createService(options: { readonly hostedPrimary: boolean }) {
    const sentEncrypted: SentEncrypted[] = []
    const sentNodes: BinaryNode[] = []
    const encryptedPlaintexts: Uint8Array[] = []
    const service = new WaRetryReplayService({
        logger: createNoopLogger(),
        messageClient: {
            sendEncrypted: async (input: SentEncrypted) => {
                sentEncrypted.push(input)
            },
            sendMessageNode: async (node: BinaryNode) => {
                sentNodes.push(node)
            }
        } as unknown as WaMessageClient,
        signalProtocol: {
            encryptMessage: async (_address: unknown, plaintext: Uint8Array) => {
                encryptedPlaintexts.push(plaintext)
                return { type: 'msg' as const, ciphertext: new Uint8Array([9]) }
            }
        } as unknown as SignalProtocol,
        getCurrentCredentials: () =>
            ({ meJid: '5511000000000:0@s.whatsapp.net', meLid: '6116570308000:0@lid' }) as never,
        sessionResolver: SESSION_RESOLVER,
        resolveUserIcdc: async () => ({ keyHash: new Uint8Array(8).fill(1), timestamp: 1_000 }),
        isHostedPrimary: () => options.hostedPrimary
    })
    return { service, sentEncrypted, sentNodes, encryptedPlaintexts }
}

async function outboundFor(
    to: string,
    message: Proto.IMessage,
    options: { readonly senderIntentHosted?: boolean } = {}
): Promise<WaRetryOutboundMessageRecord> {
    const now = Date.now()
    const payload = {
        mode: 'plaintext' as const,
        to,
        type: 'text',
        plaintext: await writeRandomPadMax16(proto.Message.encode(message).finish()),
        ...(options.senderIntentHosted ? { senderIntentHosted: true } : {})
    }
    return {
        messageId: 'm1',
        toJid: to,
        replayMode: 'plaintext',
        replayPayload: encodeRetryReplayPayload(payload),
        state: 'pending',
        updatedAtMs: now,
        expiresAtMs: now + 60_000
    }
}

const TEXT: Proto.IMessage = { conversation: 'hi' }
const LIVE_LOCATION: Proto.IMessage = {
    liveLocationMessage: { degreesLatitude: 1, degreesLongitude: 2 }
}

test('a hosted primary resends a 1:1 message to a peer device tagged sender_intent=hosted', async () => {
    const { service, sentEncrypted, encryptedPlaintexts } = createService({ hostedPrimary: true })

    const result = await service.resendOutboundMessage(
        await outboundFor(PEER_USER, TEXT, { senderIntentHosted: true }),
        PEER_DEVICE,
        1
    )

    assert.equal(result, 'resent')
    assert.deepEqual(sentEncrypted[0].metaNode?.attrs, { sender_intent: 'hosted' })
    const resent = proto.Message.decode(unpadPkcs7(encryptedPlaintexts[0]))
    assert.equal(
        resent.messageContextInfo?.deviceListMetadata?.senderAccountType,
        proto.ADVEncryptionType.HOSTED
    )
})

test('a resend repeats the decision of the original send: no mark when the send had none', async () => {
    const { service, sentEncrypted, encryptedPlaintexts } = createService({ hostedPrimary: true })

    await service.resendOutboundMessage(await outboundFor(PEER_USER, TEXT), PEER_DEVICE, 1)

    assert.equal(sentEncrypted[0].metaNode, undefined)
    const resent = proto.Message.decode(unpadPkcs7(encryptedPlaintexts[0]))
    assert.equal(
        resent.messageContextInfo?.deviceListMetadata?.senderAccountType,
        proto.ADVEncryptionType.HOSTED,
        'the account type of the message is a separate matter'
    )
})

test('a hosted primary resends a 1:1 message to its own hosted device', async () => {
    const { service, sentEncrypted } = createService({ hostedPrimary: true })

    const result = await service.resendOutboundMessage(
        await outboundFor(PEER_USER, TEXT, { senderIntentHosted: true }),
        OWN_HOSTED_DEVICE,
        1
    )

    assert.equal(result, 'resent')
    assert.equal(sentEncrypted[0].to, OWN_HOSTED_DEVICE)
    assert.deepEqual(sentEncrypted[0].metaNode?.attrs, { sender_intent: 'hosted' })
})

test('a hosted primary does not mark a resend to a hosted device that the original send did not', async () => {
    const { service, sentEncrypted } = createService({ hostedPrimary: true })

    await service.resendOutboundMessage(await outboundFor(PEER_USER, TEXT), OWN_HOSTED_DEVICE, 1)

    assert.equal(sentEncrypted[0].metaNode, undefined)
})

test('a hosted primary does not resend a group message to its own hosted device', async () => {
    const { service, sentEncrypted, sentNodes } = createService({ hostedPrimary: true })

    const result = await service.resendOutboundMessage(
        await outboundFor('123456@g.us', TEXT),
        OWN_HOSTED_DEVICE,
        1
    )

    assert.equal(result, 'ineligible')
    assert.equal(sentEncrypted.length + sentNodes.length, 0)
})

test('a hosted primary does not resend a status or list message to its own hosted device', async () => {
    const { service, sentEncrypted, sentNodes } = createService({ hostedPrimary: true })

    for (const to of ['status@broadcast', '12345@broadcast']) {
        const result = await service.resendOutboundMessage(
            await outboundFor(to, TEXT),
            OWN_HOSTED_DEVICE,
            1
        )
        assert.equal(result, 'ineligible', to)
    }
    assert.equal(sentEncrypted.length + sentNodes.length, 0)
})

test('a hosted primary does not resend a live location to its own hosted device', async () => {
    const { service, sentEncrypted } = createService({ hostedPrimary: true })

    const result = await service.resendOutboundMessage(
        await outboundFor(PEER_USER, LIVE_LOCATION),
        OWN_HOSTED_DEVICE,
        1
    )

    assert.equal(result, 'ineligible')
    assert.equal(sentEncrypted.length, 0)
})

test('a live location resend to a peer device carries sender_intent only when the original send did', async () => {
    const unmarked = createService({ hostedPrimary: true })
    assert.equal(
        await unmarked.service.resendOutboundMessage(
            await outboundFor(PEER_USER, LIVE_LOCATION),
            PEER_DEVICE,
            1
        ),
        'resent'
    )
    assert.equal(unmarked.sentEncrypted[0].metaNode, undefined)

    const marked = createService({ hostedPrimary: true })
    assert.equal(
        await marked.service.resendOutboundMessage(
            await outboundFor(PEER_USER, LIVE_LOCATION, { senderIntentHosted: true }),
            PEER_DEVICE,
            1
        ),
        'resent'
    )
    assert.deepEqual(marked.sentEncrypted[0].metaNode?.attrs, { sender_intent: 'hosted' })
})

test('a session that is not a hosted primary resends a group message to a hosted device unchanged', async () => {
    const { service, sentNodes } = createService({ hostedPrimary: false })

    const result = await service.resendOutboundMessage(
        await outboundFor('123456@g.us', TEXT),
        OWN_HOSTED_DEVICE,
        1
    )

    assert.equal(result, 'resent')
    assert.equal(sentNodes.length, 1)
})

test('a session that is not a hosted primary adds no sender_intent for a peer device', async () => {
    const { service, sentEncrypted, encryptedPlaintexts } = createService({
        hostedPrimary: false
    })

    await service.resendOutboundMessage(await outboundFor(PEER_USER, TEXT), PEER_DEVICE, 1)

    assert.equal(sentEncrypted[0].metaNode, undefined)
    const resent = proto.Message.decode(unpadPkcs7(encryptedPlaintexts[0]))
    assert.equal(
        resent.messageContextInfo?.deviceListMetadata?.senderAccountType ?? undefined,
        undefined
    )
})

test('a peer hosted device is a valid requester for a 1:1 message to its own user', async () => {
    const { service, sentEncrypted } = createService({ hostedPrimary: false })

    const result = await service.resendOutboundMessage(
        await outboundFor(PEER_USER, TEXT),
        '5511999999999:99@hosted',
        1
    )

    assert.equal(result, 'resent')
    assert.deepEqual(sentEncrypted[0].metaNode?.attrs, { sender_intent: 'hosted' })
})
