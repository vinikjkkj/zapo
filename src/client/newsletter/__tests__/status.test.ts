import assert from 'node:assert/strict'
import test from 'node:test'

import { createNewsletterCoordinator } from '@client/coordinators/WaNewsletterCoordinator'
import { parseAdminCapabilities } from '@client/newsletter/parse'
import { createNoopLogger } from '@infra/log/types'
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

function createStatusCoordinator(ackAttrs: Record<string, string>): {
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
        publishMessageNode: async (node: BinaryNode) => {
            published.push(node)
            return {
                id: node.attrs.id ?? '',
                attempts: 1,
                ackNode: { tag: 'ack', attrs: { id: node.attrs.id ?? '', ...ackAttrs } },
                ack: { refreshLid: false, t: ackAttrs.t }
            }
        },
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
