import assert from 'node:assert/strict'
import test from 'node:test'

import {
    createNewsletterCoordinator,
    WaNewsletterSendStatusError
} from '@client/coordinators/WaNewsletterCoordinator'
import { parseAdminCapabilities } from '@client/newsletter/parse'
import { createNoopLogger } from '@infra/log/types'
import { WaMessageClient } from '@message/WaMessageClient'
import type { WaMessagePublishOptions, WaMessagePublishResult } from '@message/types'
import { proto } from '@proto'
import { buildNewsletterStatusNode } from '@transport/node/builders/newsletter'
import type { BinaryNode } from '@transport/types'

const NEWSLETTER_JID = '120363000000000000@newsletter'

test('buildNewsletterStatusNode builds a top-level status stanza', () => {
    const text = buildNewsletterStatusNode({
        kind: 'text',
        to: NEWSLETTER_JID,
        id: 'STATUS-1',
        plaintext: new Uint8Array([1, 2, 3])
    })
    assert.equal(text.tag, 'status')
    assert.deepEqual(text.attrs, { to: NEWSLETTER_JID, id: 'STATUS-1', type: 'text' })
    const textChild = (text.content as readonly BinaryNode[])[0]
    assert.equal(textChild.tag, 'plaintext')
    assert.deepEqual(textChild.attrs, {})

    const media = buildNewsletterStatusNode({
        kind: 'media',
        to: NEWSLETTER_JID,
        id: 'STATUS-2',
        plaintext: new Uint8Array([4, 5]),
        mediaType: 'image',
        mediaHandle: 'handle-1'
    })
    assert.equal(media.tag, 'status')
    assert.equal(media.attrs.type, 'media')
    assert.equal(media.attrs.media_id, 'handle-1')
    const mediaChild = (media.content as readonly BinaryNode[])[0]
    assert.deepEqual(mediaChild.attrs, { mediatype: 'image' })
})

test('parseAdminCapabilities passes CHANNEL_STATUS_PRODUCER through', () => {
    const caps = parseAdminCapabilities({
        xwa2_newsletter_admin: { capabilities: ['CHANNEL_STATUS_PRODUCER'] }
    })
    assert.ok(caps.has('CHANNEL_STATUS_PRODUCER'))
})

function createStatusCoordinator(
    ackAttrs: Record<string, string>,
    publishMessageNode?: (
        node: BinaryNode,
        options?: WaMessagePublishOptions
    ) => Promise<WaMessagePublishResult>
): {
    coordinator: ReturnType<typeof createNewsletterCoordinator>
    published: BinaryNode[]
} {
    const published: BinaryNode[] = []
    const coordinator = createNewsletterCoordinator({
        mexSocket: {
            query: async (node: BinaryNode) => ({
                tag: 'iq',
                attrs: { type: 'result', id: node.attrs.id ?? '1' },
                content: [
                    {
                        tag: 'result',
                        attrs: {},
                        content: new TextEncoder().encode(
                            JSON.stringify({
                                data: {
                                    xwa2_newsletter_admin: {
                                        capabilities: ['CHANNEL_STATUS_PRODUCER']
                                    }
                                }
                            })
                        )
                    }
                ]
            })
        },
        sendNode: async () => {},
        publishMessageNode:
            publishMessageNode ??
            (async (node: BinaryNode) => {
                published.push(node)
                return {
                    id: node.attrs.id ?? '',
                    attempts: 1,
                    ackNode: { tag: 'ack', attrs: { id: node.attrs.id ?? '', ...ackAttrs } },
                    ack: { refreshLid: false, t: ackAttrs.t }
                }
            }),
        generateStanzaId: async () => 'STATUS-STANZA',
        logger: createNoopLogger()
    })
    return { coordinator, published }
}

test('sendStatus publishes text status and returns ack server_id', async () => {
    const { coordinator, published } = createStatusCoordinator({
        class: 'status',
        server_id: '98765',
        t: '1700000000'
    })
    const result = await coordinator.sendStatus(
        NEWSLETTER_JID,
        { type: 'text', text: 'hello channel' },
        { checkCapability: true }
    )
    assert.equal(result.id, 'STATUS-STANZA')
    assert.equal(result.serverId, '98765')
    assert.equal(result.t, '1700000000')

    assert.equal(published.length, 1)
    const node = published[0]
    assert.equal(node.tag, 'status')
    assert.equal(node.attrs.to, NEWSLETTER_JID)
    assert.equal(node.attrs.type, 'text')
    const plaintext = (node.content as readonly BinaryNode[])[0].content as Uint8Array
    const decoded = proto.Message.decode(plaintext)
    assert.equal(decoded.extendedTextMessage?.text, 'hello channel')
    const contextInfo = decoded.extendedTextMessage?.contextInfo
    assert.equal(contextInfo?.statusAttributions?.[0]?.type, 9)
    assert.equal(contextInfo?.statusSourceType, 4)
    assert.equal(contextInfo?.featureEligibilities?.canBeReshared, true)
})

test('sendStatus throws when the ack has no server_id', async () => {
    const { coordinator } = createStatusCoordinator({ class: 'status' })
    await assert.rejects(
        coordinator.sendStatus(NEWSLETTER_JID, { type: 'text', text: 'dropped' }),
        /missing server_id/
    )
})

test('sendStatus publishes through the real WaMessageClient publish path', async () => {
    const sent: BinaryNode[] = []
    const messageClient = new WaMessageClient({
        logger: createNoopLogger(),
        sendNode: async () => {},
        query: async (node: BinaryNode) => {
            sent.push(node)
            return {
                tag: 'ack',
                attrs: {
                    id: node.attrs.id ?? '',
                    class: 'status',
                    server_id: '4242',
                    t: '1700000001'
                }
            }
        }
    })
    const { coordinator } = createStatusCoordinator({}, (node, options) =>
        messageClient.publishNode(node, options)
    )
    const result = await coordinator.sendStatus(NEWSLETTER_JID, {
        type: 'text',
        text: 'through the real publish path'
    })
    assert.equal(result.serverId, '4242')
    assert.equal(result.attempts, 1)
    assert.equal(sent.length, 1)
    assert.equal(sent[0].tag, 'status')
    assert.equal(sent[0].attrs.to, NEWSLETTER_JID)
})

test('WaMessageClient publishNode retries a status stanza and rejects other tags', async () => {
    let queries = 0
    const messageClient = new WaMessageClient({
        logger: createNoopLogger(),
        sendNode: async () => {},
        query: async (node: BinaryNode) => {
            queries += 1
            if (queries === 1) {
                throw new Error('socket closed')
            }
            return {
                tag: 'ack',
                attrs: { id: node.attrs.id ?? '', class: 'status', server_id: '4243' }
            }
        }
    })
    const statusNode = buildNewsletterStatusNode({
        kind: 'text',
        to: NEWSLETTER_JID,
        id: 'STATUS-RETRY',
        plaintext: new Uint8Array([1])
    })
    const result = await messageClient.publishNode(statusNode, {
        maxAttempts: 2,
        retryDelayMs: 0
    })
    assert.equal(result.attempts, 2)
    assert.equal(result.ackNode.attrs.server_id, '4243')

    await assert.rejects(
        messageClient.publishNode({ tag: 'iq', attrs: { id: 'IQ-1', to: NEWSLETTER_JID } }),
        /invalid node tag for message publish: iq/
    )
})

test('sendStatus retry reuses the upload descriptor from a failed publish', async () => {
    let attempts = 0
    const published: BinaryNode[] = []
    const { coordinator } = createStatusCoordinator({}, async (node: BinaryNode) => {
        attempts += 1
        published.push(node)
        if (attempts === 1) {
            throw new Error('socket closed')
        }
        return {
            id: node.attrs.id ?? '',
            attempts: 1,
            ackNode: {
                tag: 'ack',
                attrs: { id: node.attrs.id ?? '', class: 'status', server_id: '13579' }
            },
            ack: { refreshLid: false }
        }
    })
    const upload = {
        url: 'https://example.test/media',
        directPath: '/v/media',
        handle: 'handle-retry',
        fileSha256: new Uint8Array([9, 8, 7]),
        fileLength: 123,
        mediaId: 'media-1'
    }

    // The coordinator has no mediaTransfer/getMediaConn deps, so reaching
    // publish at all proves the pre-uploaded descriptor bypassed uploading.
    let caught: unknown
    try {
        await coordinator.sendStatus(NEWSLETTER_JID, {
            type: 'image',
            upload,
            mimetype: 'image/jpeg',
            caption: 'retry me'
        })
    } catch (error) {
        caught = error
    }
    if (!(caught instanceof WaNewsletterSendStatusError)) {
        assert.fail('expected WaNewsletterSendStatusError')
    }
    const retryUpload = caught.upload
    assert.equal(retryUpload, upload)

    const result = await coordinator.sendStatus(NEWSLETTER_JID, {
        type: 'image',
        upload: retryUpload,
        mimetype: 'image/jpeg',
        caption: 'retry me'
    })
    assert.equal(result.serverId, '13579')
    assert.equal(result.upload, upload)
    assert.equal(published.length, 2)
    for (const node of published) {
        assert.equal(node.tag, 'status')
        assert.equal(node.attrs.type, 'media')
        assert.equal(node.attrs.media_id, 'handle-retry')
    }
    const plaintext = (published[1].content as readonly BinaryNode[])[0].content as Uint8Array
    const decoded = proto.Message.decode(plaintext)
    assert.equal(decoded.imageMessage?.url, upload.url)
    assert.equal(decoded.imageMessage?.directPath, upload.directPath)
    assert.equal(decoded.imageMessage?.caption, 'retry me')
})

test('sendStatus media without media or upload descriptor throws', async () => {
    const { coordinator } = createStatusCoordinator({ class: 'status' })
    await assert.rejects(
        coordinator.sendStatus(NEWSLETTER_JID, { type: 'image', mimetype: 'image/jpeg' }),
        /requires media or a pre-uploaded upload descriptor/
    )
})
