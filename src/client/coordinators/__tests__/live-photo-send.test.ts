import assert from 'node:assert/strict'
import test from 'node:test'

import {
    WaMessageCoordinator,
    type WaMessageCoordinatorDeps
} from '@client/coordinators/WaMessageCoordinator'
import { createNoopLogger } from '@infra/log/types'
import type { WaSendMessageContent } from '@message/types'
import { proto, type Proto } from '@proto'

interface SendCall {
    readonly to: string
    readonly content: WaSendMessageContent
    readonly options?: unknown
}

interface LivePhotoHarness {
    readonly coordinator: WaMessageCoordinator
    readonly chatSends: SendCall[]
    readonly newsletterUploads: { type: string; mimetype: string }[]
}

function createHarness(
    ownJids: readonly (string | undefined)[] = [],
    uploadHandle: string | null = 'HANDLE-1'
): LivePhotoHarness {
    const chatSends: SendCall[] = []
    const newsletterUploads: { type: string; mimetype: string }[] = []
    const deps = {
        messageDispatch: {
            sendMessage: async (to: string, content: WaSendMessageContent, options?: unknown) => {
                chatSends.push({ to, content, options })
                return { id: `chat-${chatSends.length}` }
            }
        },
        mediaTransfer: {} as never,
        mediaRetry: {} as never,
        mediaUploadOptions: {} as never,
        logger: createNoopLogger(),
        messageStore: {} as never,
        messageSecretStore: {} as never,
        trustedContactToken: {} as never,
        emitAddon: () => undefined,
        mexSocket: { query: async () => ({ tag: 'iq', attrs: { type: 'result' } }) },
        peerDataOperation: {} as never,
        isGroupHistorySendEnabled: () => true,
        getAbPropNumber: () => 100,
        getOwnJids: () => ownJids,
        uploadNewsletterMedia: async (input: { type: string; mimetype: string }) => {
            newsletterUploads.push({ type: input.type, mimetype: input.mimetype })
            return {
                url: 'https://mmg.whatsapp.net/v/motion',
                directPath: '/v/motion',
                handle: uploadHandle ?? undefined,
                fileSha256: new Uint8Array([1, 2, 3]),
                fileLength: 999,
                mediaId: '42'
            }
        }
    } as unknown as WaMessageCoordinatorDeps
    return {
        coordinator: new WaMessageCoordinator(deps),
        chatSends,
        newsletterUploads
    }
}

const INPUT = {
    image: {
        media: new Uint8Array([1]),
        mimetype: 'image/jpeg',
        caption: 'hi',
        width: 1080,
        height: 1920
    },
    video: {
        media: new Uint8Array([2]),
        mimetype: 'video/mp4',
        seconds: 3,
        width: 1080,
        height: 1920
    }
}

test('sendLivePhoto sends still then associated motion video in a 1:1 chat', async () => {
    const harness = createHarness()

    const result = await harness.coordinator.sendLivePhoto('5511000000000@s.whatsapp.net', INPUT)

    assert.equal(result.image.id, 'chat-1')
    assert.equal(result.video.id, 'chat-2')
    assert.equal(harness.chatSends.length, 2)

    const still = harness.chatSends[0].content as { type: string; caption?: string }
    assert.equal(still.type, 'image')
    assert.equal(still.caption, 'hi')

    const motion = harness.chatSends[1].content as {
        type: string
        motionPhotoPresentationOffsetMs?: number
        messageContextInfo?: Proto.IMessageContextInfo
    }
    assert.equal(motion.type, 'video')
    assert.equal(motion.motionPhotoPresentationOffsetMs, 0)
    const association = motion.messageContextInfo?.messageAssociation
    assert.equal(
        association?.associationType,
        proto.MessageAssociation.AssociationType.MOTION_PHOTO
    )
    assert.deepEqual(association?.parentMessageKey, {
        remoteJid: '5511000000000@s.whatsapp.net',
        id: 'chat-1',
        fromMe: true
    })
})

test('sendLivePhoto stamps the own participant on the group parent key', async () => {
    const harness = createHarness(['123456789@lid', '5511000000000@s.whatsapp.net'])

    await harness.coordinator.sendLivePhoto('120363000000000000@g.us', INPUT)

    const motion = harness.chatSends[1].content as {
        messageContextInfo?: Proto.IMessageContextInfo
    }
    assert.deepEqual(motion.messageContextInfo?.messageAssociation?.parentMessageKey, {
        remoteJid: '120363000000000000@g.us',
        id: 'chat-1',
        fromMe: true,
        participant: '123456789@lid'
    })
})

test('sendLivePhoto publishes plaintext halves to a newsletter with the media handle', async () => {
    const harness = createHarness()

    const result = await harness.coordinator.sendLivePhoto('120363000000000000@newsletter', INPUT)

    assert.equal(result.image.id, 'chat-1')
    assert.equal(result.video.id, 'chat-2')
    assert.equal(harness.chatSends.length, 2)
    assert.deepEqual(harness.newsletterUploads, [{ type: 'video', mimetype: 'video/mp4' }])

    const still = harness.chatSends[0].content as { type: string; caption?: string }
    assert.equal(still.type, 'image')
    assert.equal(still.caption, 'hi')

    const motion = harness.chatSends[1].content as Proto.IMessage
    assert.equal(motion.videoMessage?.url, 'https://mmg.whatsapp.net/v/motion')
    assert.equal(motion.videoMessage?.directPath, '/v/motion')
    assert.equal(motion.videoMessage?.fileLength, 999)
    assert.equal(motion.videoMessage?.motionPhotoPresentationOffsetMs, 0)
    const association = motion.messageContextInfo?.messageAssociation
    assert.equal(
        association?.associationType,
        proto.MessageAssociation.AssociationType.MOTION_PHOTO
    )
    assert.deepEqual(association?.parentMessageKey, {
        remoteJid: '120363000000000000@newsletter',
        id: 'chat-1',
        fromMe: true
    })
    assert.deepEqual(harness.chatSends[1].options, {
        additionalAttributes: { media_id: 'HANDLE-1' }
    })
})

test('sendLivePhoto honors an explicit presentation offset', async () => {
    const harness = createHarness()

    await harness.coordinator.sendLivePhoto('5511000000000@s.whatsapp.net', {
        image: INPUT.image,
        video: { ...INPUT.video, motionPhotoPresentationOffsetMs: 1500 }
    })

    const motion = harness.chatSends[1].content as {
        motionPhotoPresentationOffsetMs?: number
    }
    assert.equal(motion.motionPhotoPresentationOffsetMs, 1500)
})

test('sendLivePhoto refuses a newsletter motion upload without a media handle', async () => {
    const harness = createHarness([], null)

    await assert.rejects(
        () => harness.coordinator.sendLivePhoto('120363000000000000@newsletter', INPUT),
        /no media handle/
    )
    assert.equal(harness.chatSends.length, 0)
})

test('sendLivePhoto omits the group participant when no own LID is known', async () => {
    const harness = createHarness([undefined, '5511000000000@s.whatsapp.net'])

    await harness.coordinator.sendLivePhoto('120363000000000000@g.us', INPUT)

    const motion = harness.chatSends[1].content as {
        messageContextInfo?: Proto.IMessageContextInfo
    }
    assert.equal(
        motion.messageContextInfo?.messageAssociation?.parentMessageKey?.participant,
        undefined
    )
})

test('sendLivePhoto passes viewOnce and expiration to the motion video only', async () => {
    const harness = createHarness()

    await harness.coordinator.sendLivePhoto('5511000000000@s.whatsapp.net', INPUT, {
        id: 'still-id',
        viewOnce: true,
        expirationSeconds: 86_400,
        mentions: ['5511000000000@s.whatsapp.net'],
        forward: true
    })

    assert.deepEqual(harness.chatSends[1].options, {
        viewOnce: true,
        expirationSeconds: 86_400
    })
})

test('sendLivePhoto rejects viewOnce and expiration for newsletters before uploading', async () => {
    const harness = createHarness()

    await assert.rejects(
        harness.coordinator.sendLivePhoto('120363000000000000@newsletter', INPUT, {
            id: 'still-id',
            viewOnce: true,
            expirationSeconds: 86_400
        }),
        /newsletter sends do not support: viewOnce, expirationSeconds/
    )
    assert.equal(harness.newsletterUploads.length, 0)
    assert.equal(harness.chatSends.length, 0)
})

test('sendLivePhoto rejects ephemeral and disappearing options for newsletters before uploading', async () => {
    const harness = createHarness()

    await assert.rejects(
        harness.coordinator.sendLivePhoto('120363000000000000@newsletter', INPUT, {
            ephemeralSettingTimestamp: 1_700_000_000
        }),
        /newsletter sends do not support: ephemeralSettingTimestamp/
    )
    await assert.rejects(
        harness.coordinator.sendLivePhoto('120363000000000000@newsletter', INPUT, {
            disappearingModeTrigger: proto.DisappearingMode.Trigger.CHAT_SETTING
        }),
        /newsletter sends do not support: disappearingModeTrigger/
    )
    assert.equal(harness.newsletterUploads.length, 0)
    assert.equal(harness.chatSends.length, 0)
})
