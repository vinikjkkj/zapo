import assert from 'node:assert/strict'
import test from 'node:test'

import {
    assertNewsletterSendCompatible,
    isGroupStatusMessage,
    resolveOutboundStanzaShape,
    WaMessageDispatchCoordinator
} from '@client/coordinators/WaMessageDispatchCoordinator'
import { createNoopLogger } from '@infra/log/types'
import type { WaSendContextInfo } from '@message/context-info'
import { resolveOutboundMessageAttrs } from '@message/encode/content'
import { proto, type Proto } from '@proto'

const LIST: Proto.IMessage = {
    listMessage: {
        title: 'menu',
        buttonText: 'open',
        listType: 1,
        sections: [{ title: 'main', rows: [{ title: 'a', rowId: 'a' }] }]
    }
}

function shapeOf(message: Proto.IMessage, isGroup: boolean) {
    return resolveOutboundStanzaShape(resolveOutboundMessageAttrs(message), isGroup)
}

test('resolveOutboundStanzaShape keeps a direct list flat next to its <biz> companion', () => {
    assert.deepEqual(shapeOf(LIST, false), { type: 'text', mediatype: undefined })
})

test('resolveOutboundStanzaShape keeps type=media and mediatype=list on a group list', () => {
    assert.deepEqual(shapeOf(LIST, true), { type: 'media', mediatype: 'list' })
})

test('resolveOutboundStanzaShape sees a group list through an ephemeral wrapper', () => {
    assert.deepEqual(shapeOf({ ephemeralMessage: { message: LIST } }, true), {
        type: 'media',
        mediatype: 'list'
    })
})

test('resolveOutboundStanzaShape keeps a group buttons message flat', () => {
    assert.deepEqual(shapeOf({ buttonsMessage: { contentText: 'pick one' } }, true), {
        type: 'text',
        mediatype: undefined
    })
})

test('resolveOutboundStanzaShape tags lottie and audio stickers as media/sticker, wrapped or not', () => {
    const sticker: Proto.IMessage = { stickerMessage: { isLottie: true } }
    for (const isGroup of [false, true]) {
        const expected = { type: 'media', mediatype: 'sticker' }
        assert.deepEqual(shapeOf({ lottieStickerMessage: { message: sticker } }, isGroup), expected)
        assert.deepEqual(shapeOf({ audioStickerMessage: { message: sticker } }, isGroup), expected)
        assert.deepEqual(
            shapeOf(
                { ephemeralMessage: { message: { audioStickerMessage: { message: sticker } } } },
                isGroup
            ),
            expected
        )
    }
})

test('resolveOutboundStanzaShape passes through a message without a <biz> companion', () => {
    assert.deepEqual(shapeOf({ imageMessage: {} }, true), { type: 'media', mediatype: 'image' })
    assert.deepEqual(shapeOf({ conversation: 'hi' }, false), {
        type: 'text',
        mediatype: undefined
    })
})

test('isGroupStatusMessage recognizes both status generations', () => {
    assert.equal(
        isGroupStatusMessage({ groupStatusMessage: { message: { conversation: 'hi' } } }),
        true
    )
    assert.equal(
        isGroupStatusMessage({ groupStatusMessageV2: { message: { conversation: 'hi' } } }),
        true
    )
    assert.equal(isGroupStatusMessage({ conversation: 'hi' }), false)
})

test('isGroupStatusMessage recognizes an edit of a group status post', () => {
    const edit: Proto.IMessage = {
        protocolMessage: {
            type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
            editedMessage: {
                groupStatusMessageV2: { message: { conversation: 'edited' } }
            }
        }
    }
    assert.equal(isGroupStatusMessage(edit), true)

    const plainEdit: Proto.IMessage = {
        protocolMessage: {
            type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
            editedMessage: { conversation: 'edited' }
        }
    }
    assert.equal(isGroupStatusMessage(plainEdit), false)
})

test('newsletter sends reject viewOnce and disappearing options instead of dropping them', () => {
    assert.throws(() => assertNewsletterSendCompatible(null, { viewOnce: true }), /viewOnce/)
    assert.throws(
        () => assertNewsletterSendCompatible(null, { expirationSeconds: 86_400 }),
        /expirationSeconds/
    )
    assert.throws(
        () => assertNewsletterSendCompatible({ expirationSeconds: 86_400 }, {}),
        /contextInfo\.expirationSeconds/
    )
    assert.throws(
        () => assertNewsletterSendCompatible(null, { ephemeralSettingTimestamp: 1 }),
        /ephemeralSettingTimestamp/
    )
    assert.doesNotThrow(() => assertNewsletterSendCompatible(null, {}))
    assert.doesNotThrow(() =>
        assertNewsletterSendCompatible({ expirationSeconds: 0 }, { expirationSeconds: 0 })
    )
})

test('newsletter guard rejects unsupported fields smuggled through contextInfo.raw', () => {
    assert.throws(
        () => assertNewsletterSendCompatible({ raw: { expiration: 86_400 } }, {}),
        /contextInfo\.raw\.expiration/
    )
    assert.throws(
        () => assertNewsletterSendCompatible({ raw: { ephemeralSettingTimestamp: 1 } }, {}),
        /contextInfo\.raw\.ephemeralSettingTimestamp/
    )
    assert.throws(
        () => assertNewsletterSendCompatible({ raw: { disappearingMode: { trigger: 1 } } }, {}),
        /contextInfo\.raw\.disappearingMode/
    )
    assert.throws(
        () => assertNewsletterSendCompatible({ raw: { stanzaId: 'quoted-id' } }, {}),
        /contextInfo\.raw\.stanzaId/
    )
    assert.throws(
        () =>
            assertNewsletterSendCompatible(
                { raw: { disappearingMode: { initiatorDeviceJid: '123:4@s.whatsapp.net' } } },
                {}
            ),
        /contextInfo\.raw\.disappearingMode/
    )
    assert.throws(
        () =>
            assertNewsletterSendCompatible(
                { raw: { disappearingMode: { initiatedByMe: true } } },
                {}
            ),
        /contextInfo\.raw\.disappearingMode/
    )
    assert.throws(
        () => assertNewsletterSendCompatible({ raw: { groupSubject: '' } }, {}),
        /contextInfo\.raw group invite reply/
    )
    assert.throws(
        () => assertNewsletterSendCompatible({ raw: { parentGroupJid: '' } }, {}),
        /contextInfo\.raw group invite reply/
    )
    assert.doesNotThrow(() =>
        assertNewsletterSendCompatible({ raw: { expiration: 0, disappearingMode: {} } }, {})
    )
})

test('newsletter send applies a zero expiration override before validating context', async () => {
    const sentContexts: (WaSendContextInfo | null)[] = []
    const coordinator = new WaMessageDispatchCoordinator({
        logger: createNoopLogger(),
        serverClock: { nowMs: () => 0 },
        sendNewsletterMessage: async (
            _jid: string,
            _content: unknown,
            _options: unknown,
            contextInfo: WaSendContextInfo | null
        ) => {
            sentContexts.push(contextInfo)
            return { id: 'msg-id', attempts: 1 } as never
        }
    } as never)

    await coordinator.sendMessage(
        '120363000000000000@newsletter',
        {
            type: 'text',
            text: 'hi',
            contextInfo: { expirationSeconds: 86_400, raw: { expiration: 86_400 } }
        },
        { id: 'msg-id', expirationSeconds: 0 }
    )
    assert.equal(sentContexts.length, 1)
    assert.equal(sentContexts[0]?.expirationSeconds, 0)
    assert.equal(sentContexts[0]?.raw?.expiration, 0)

    // Without the override clearing it, a nonzero context expiration is
    // still rejected and nothing is published.
    await assert.rejects(
        coordinator.sendMessage(
            '120363000000000000@newsletter',
            { type: 'text', text: 'hi', contextInfo: { expirationSeconds: 86_400 } },
            { id: 'msg-id' }
        ),
        /contextInfo\.expirationSeconds/
    )
    assert.equal(sentContexts.length, 1)
})
