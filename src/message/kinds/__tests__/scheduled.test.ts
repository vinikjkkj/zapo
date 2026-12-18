import assert from 'node:assert/strict'
import test from 'node:test'

import { aesGcmDecrypt } from '@crypto'
import { assertScheduleOptions, sealScheduledMessage } from '@message/kinds/scheduled'
import type { WaSendMessageContent } from '@message/types'
import { proto } from '@proto'

const NOW = 1_800_000_000
const USER_CHAT = '5511999999999@s.whatsapp.net'
const MEDIA = new Uint8Array([1])

const VALID = {
    recipientJid: USER_CHAT,
    content: 'oi' as WaSendMessageContent,
    scheduleAt: NOW + 600,
    nowSeconds: NOW,
    hasEditKey: false,
    isHostedAccount: false
}

test('sealed message opens with the reveal key and keeps the message secret outside', async () => {
    const secret = new Uint8Array(32).fill(5)
    const inner = { conversation: 'oi', messageContextInfo: { messageSecret: secret } }

    const sealed = await sealScheduledMessage(inner, 'rk-1')

    const outer = sealed.message.conditionalRevealMessage!
    assert.equal(outer.revealKeyId, 'rk-1')
    assert.equal(
        outer.conditionalRevealMessageType,
        proto.Message.ConditionalRevealMessage.ConditionalRevealMessageType.SCHEDULED_MESSAGE
    )
    assert.equal(outer.encIv?.byteLength, 12)
    assert.equal(sealed.revealKey.byteLength, 32)
    assert.deepEqual(Object.keys(sealed.message).sort(), [
        'conditionalRevealMessage',
        'messageContextInfo'
    ])
    assert.deepEqual(sealed.message.messageContextInfo, { messageSecret: secret })

    const plaintext = aesGcmDecrypt(sealed.revealKey, outer.encIv, outer.encPayload!)
    assert.deepEqual(Uint8Array.from(plaintext), Uint8Array.from(sealed.innerBytes))
    assert.equal(proto.Message.decode(plaintext).conversation, 'oi')
})

test('each seal uses a fresh reveal key and iv', async () => {
    const inner = { conversation: 'oi', messageContextInfo: { messageSecret: new Uint8Array(32) } }

    const first = await sealScheduledMessage(inner, 'rk-1')
    const second = await sealScheduledMessage(inner, 'rk-1')

    assert.notDeepEqual(first.revealKey, second.revealKey)
    assert.notDeepEqual(
        first.message.conditionalRevealMessage?.encIv,
        second.message.conditionalRevealMessage?.encIv
    )
})

test('sealing requires the inner message secret', async () => {
    await assert.rejects(
        () => sealScheduledMessage({ conversation: 'oi' }, 'rk-1'),
        /message secret/
    )
})

const ACCEPTED: readonly { readonly name: string; readonly content: WaSendMessageContent }[] = [
    { name: 'a string', content: 'oi' },
    { name: 'typed text', content: { type: 'text', text: 'oi' } },
    { name: 'typed image', content: { type: 'image', media: MEDIA, mimetype: 'image/jpeg' } },
    {
        name: 'typed gif',
        content: { type: 'video', media: MEDIA, mimetype: 'video/mp4', gifPlayback: true }
    },
    {
        name: 'a raw conversation with context info',
        content: { conversation: 'oi', messageContextInfo: {} }
    },
    { name: 'a raw extended text', content: { extendedTextMessage: { text: 'oi' } } },
    { name: 'a raw image', content: { imageMessage: {} } },
    { name: 'a raw video', content: { videoMessage: {} } }
]

for (const { name, content } of ACCEPTED) {
    test(`assertScheduleOptions accepts ${name}`, () => {
        assertScheduleOptions({ ...VALID, content })
    })
}

test('assertScheduleOptions accepts groups, LID chats and a caller reveal key id', () => {
    assertScheduleOptions({ ...VALID, recipientJid: '120363000000000000@g.us' })
    assertScheduleOptions({ ...VALID, recipientJid: '111111111111111@lid', revealKeyId: 'rk-1' })
    assertScheduleOptions({ ...VALID, recipientJid: '5511999999999:5@s.whatsapp.net' })
})

const REFUSED: readonly {
    readonly name: string
    readonly input: Partial<Parameters<typeof assertScheduleOptions>[0]>
    readonly error: RegExp
}[] = [
    {
        name: 'a reveal key id without scheduleAt',
        input: { scheduleAt: undefined, revealKeyId: 'rk-1' },
        error: /revealKeyId requires scheduleAt/
    },
    { name: 'an empty reveal key id', input: { revealKeyId: '' }, error: /revealKeyId/ },
    { name: 'a fraction', input: { scheduleAt: NOW + 600.5 }, error: /integer/ },
    { name: 'NaN', input: { scheduleAt: Number.NaN }, error: /integer/ },
    { name: 'milliseconds', input: { scheduleAt: (NOW + 600) * 1000 }, error: /milliseconds/ },
    { name: 'the current second', input: { scheduleAt: NOW }, error: /future/ },
    {
        name: 'a newsletter',
        input: { recipientJid: '120363000000000000@newsletter' },
        error: /chat/
    },
    { name: 'status', input: { recipientJid: 'status@broadcast' }, error: /chat/ },
    { name: 'a broadcast list', input: { recipientJid: '1800000000@broadcast' }, error: /chat/ },
    { name: 'a bot', input: { recipientJid: '867051314767696@bot' }, error: /chat/ },
    { name: 'an unknown bot', input: { recipientJid: '100000000000001@bot' }, error: /chat/ },
    {
        name: 'Meta AI by device JID',
        input: { recipientJid: '13135550002:5@s.whatsapp.net' },
        error: /chat/
    },
    {
        name: 'Meta AI by phone number',
        input: { recipientJid: '13135550002@s.whatsapp.net' },
        error: /chat/
    },
    { name: 'an edit', input: { hasEditKey: true }, error: /edit/ },
    { name: 'the view once option', input: { viewOnce: true }, error: /view once/ },
    {
        name: 'view once typed media',
        input: {
            content: { type: 'image', media: MEDIA, mimetype: 'image/jpeg', viewOnce: true }
        },
        error: /view once/
    },
    {
        name: 'view once raw media',
        input: { content: { videoMessage: { viewOnce: true } } },
        error: /view once/
    },
    {
        name: 'audio',
        input: { content: { type: 'audio', media: MEDIA, mimetype: 'audio/ogg' } },
        error: /text, image and video/
    },
    {
        name: 'a poll',
        input: { content: { type: 'poll', name: 'p', options: ['a', 'b'] } },
        error: /text, image and video/
    },
    {
        name: 'an unschedule',
        input: {
            content: {
                type: 'unschedule',
                target: { remoteJid: USER_CHAT, id: 'S1', fromMe: true },
                revealKeyId: 'rk-1'
            }
        },
        error: /text, image and video/
    },
    {
        name: 'a raw document',
        input: { content: { documentMessage: {} } },
        error: /text, image and video/
    },
    {
        name: 'a raw wrapper',
        input: { content: { ephemeralMessage: { message: { conversation: 'oi' } } } },
        error: /text, image and video/
    },
    { name: 'an empty message', input: { content: {} }, error: /text, image and video/ }
]

for (const { name, input, error } of REFUSED) {
    test(`assertScheduleOptions rejects ${name}`, () => {
        assert.throws(() => assertScheduleOptions({ ...VALID, ...input }), error)
    })
}

test('a hosted account cannot schedule', () => {
    assert.throws(
        () => assertScheduleOptions({ ...VALID, isHostedAccount: true }),
        /not available for a hosted account/
    )
})
