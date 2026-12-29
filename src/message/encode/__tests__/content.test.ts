import assert from 'node:assert/strict'
import test from 'node:test'

import {
    getContentType,
    isSendMediaMessage,
    isViewOnceMessage,
    resolveButtonAddonKind,
    resolveDecryptFailAttr,
    resolveEditAttr,
    resolveEncMediaType,
    resolveMessageTypeAttr,
    resolveMetaAttrs,
    resolveNativeFlowExtensionsMetadata,
    resolveOutboundMessageAttrs,
    unwrapMessage
} from '@message/encode/content'
import { unwrapDeviceSentMessage, wrapDeviceSentMessage } from '@message/encode/device-sent'
import { unpadPkcs7, writeRandomPadMax16 } from '@message/encode/padding'
import { proto, type Proto } from '@proto'

test('content helpers detect media payload and resolve message type', () => {
    assert.equal(
        isSendMediaMessage({ type: 'image', media: new Uint8Array([1]), mimetype: 'x' }),
        true
    )
    assert.equal(isSendMediaMessage({}), false)

    assert.equal(resolveMessageTypeAttr({ reactionMessage: {} }), 'reaction')
    assert.equal(resolveMessageTypeAttr({ imageMessage: {} }), 'media')
    assert.equal(resolveMessageTypeAttr({ conversation: 'text' }), 'text')
    assert.equal(resolveMessageTypeAttr({ pollCreationMessage: {} }), 'poll')
})

test('group status wrappers resolve the stanza attrs of the message they carry', () => {
    // An opaque wrapper resolves to `media` with no `mediatype`, a pairing no
    // client sends: the type has to come from the message inside the wrapper.
    assert.equal(
        resolveMessageTypeAttr({ groupStatusMessageV2: { message: { imageMessage: {} } } }),
        'media'
    )
    assert.equal(
        resolveEncMediaType({ groupStatusMessageV2: { message: { imageMessage: {} } } }),
        'image'
    )

    assert.equal(
        resolveMessageTypeAttr({ groupStatusMessageV2: { message: { conversation: 'hi' } } }),
        'text'
    )
    assert.equal(
        resolveEncMediaType({ groupStatusMessageV2: { message: { conversation: 'hi' } } }),
        null
    )

    assert.equal(
        resolveMessageTypeAttr({ groupStatusMessage: { message: { videoMessage: {} } } }),
        'media'
    )
    assert.equal(
        resolveEncMediaType({ groupStatusMessage: { message: { videoMessage: {} } } }),
        'video'
    )
})

test('AI rich-response family resolves to text so the stanza is not dropped', () => {
    // A `media` stanza with no `mediatype` is discarded by the server, so the
    // rich-response and bot-forwarded-wrapper family has to go out as `text`.
    assert.equal(resolveMessageTypeAttr({ richResponseMessage: {} }), 'text')
    assert.equal(
        resolveMessageTypeAttr({ botForwardedMessage: { message: { richResponseMessage: {} } } }),
        'text'
    )
    assert.equal(
        resolveEncMediaType({ botForwardedMessage: { message: { richResponseMessage: {} } } }),
        null
    )

    // The wrapper is unwrapped, so a bot-forwarded media message keeps `media`
    // and its `mediatype`: the inner message decides.
    assert.equal(
        resolveMessageTypeAttr({ botForwardedMessage: { message: { imageMessage: {} } } }),
        'media'
    )
    assert.equal(
        resolveEncMediaType({ botForwardedMessage: { message: { imageMessage: {} } } }),
        'image'
    )
})

test('lottie and audio sticker wrappers resolve to a sticker media stanza', () => {
    const sticker: Proto.IMessage = { stickerMessage: { isLottie: true, mimetype: 'image/webp' } }
    const lottie: Proto.IMessage = { lottieStickerMessage: { message: sticker } }
    const audio: Proto.IMessage = { audioStickerMessage: { message: sticker } }

    assert.equal(unwrapMessage(lottie), sticker)
    assert.equal(unwrapMessage(audio), sticker)
    assert.equal(resolveEncMediaType(lottie), 'sticker')
    assert.equal(resolveEncMediaType(audio), 'sticker')
    assert.equal(resolveMessageTypeAttr(lottie), 'media')
    assert.equal(resolveMessageTypeAttr(audio), 'media')
    assert.equal(resolveOutboundMessageAttrs(audio).mediatype, 'sticker')
    assert.equal(resolveOutboundMessageAttrs(lottie).typeAttr, 'media')
})

test('lottie and audio sticker wrappers keep the sticker mediatype inside other envelopes', () => {
    const sticker: Proto.IMessage = { stickerMessage: {} }
    assert.equal(
        resolveEncMediaType({
            ephemeralMessage: { message: { lottieStickerMessage: { message: sticker } } }
        }),
        'sticker'
    )
    assert.equal(
        resolveEncMediaType({
            ephemeralMessage: { message: { audioStickerMessage: { message: sticker } } }
        }),
        'sticker'
    )
    assert.equal(
        resolveEncMediaType({
            deviceSentMessage: { message: { audioStickerMessage: { message: sticker } } }
        }),
        'sticker'
    )
    assert.equal(
        resolveEncMediaType({
            audioStickerMessage: { message: { ephemeralMessage: { message: sticker } } }
        }),
        'sticker'
    )
})

test('an empty lottie or audio sticker wrapper still carries the sticker mediatype', () => {
    const empty: Proto.IMessage = { audioStickerMessage: {} }
    assert.equal(unwrapMessage(empty), empty)
    assert.equal(resolveEncMediaType(empty), 'sticker')
    assert.equal(resolveEncMediaType({ lottieStickerMessage: {} }), 'sticker')
    assert.equal(resolveEncMediaType({ audioStickerMessage: { message: null } }), 'sticker')
})

test('isViewOnceMessage finds a view-once marker on any envelope layer', () => {
    const image = { imageMessage: {} }
    const deviceSent = (message: Proto.IMessage): Proto.IMessage => ({
        deviceSentMessage: { destinationJid: 'peer@s.whatsapp.net', message }
    })

    assert.equal(isViewOnceMessage(deviceSent({ viewOnceMessageV2: { message: image } })), true)
    assert.equal(isViewOnceMessage(deviceSent({ viewOnceMessage: { message: image } })), true)
    assert.equal(
        isViewOnceMessage(deviceSent({ viewOnceMessageV2Extension: { message: image } })),
        true
    )
    assert.equal(
        isViewOnceMessage({
            ephemeralMessage: { message: deviceSent({ viewOnceMessageV2: { message: image } }) }
        }),
        true,
        'a marker three layers down'
    )
    assert.equal(isViewOnceMessage(deviceSent({ imageMessage: { viewOnce: true } })), true)
    assert.equal(
        isViewOnceMessage({ viewOnceMessageV2: { message: deviceSent(image) } }),
        true,
        'a marker above the media'
    )
})

test('isViewOnceMessage keeps ordinary wrapped media eligible', () => {
    const wrapped = (message: Proto.IMessage): Proto.IMessage => ({
        deviceSentMessage: { destinationJid: 'peer@s.whatsapp.net', message }
    })

    assert.equal(isViewOnceMessage({ conversation: 'hi' }), false)
    assert.equal(isViewOnceMessage({ imageMessage: { viewOnce: false } }), false)
    assert.equal(isViewOnceMessage(wrapped({ imageMessage: {} })), false)
    assert.equal(
        isViewOnceMessage({ ephemeralMessage: { message: wrapped({ videoMessage: {} }) } }),
        false
    )
})

test('getContentType picks the payload key, including the unsuffixed ones', () => {
    assert.equal(getContentType(undefined), undefined)
    assert.equal(getContentType({}), undefined)
    assert.equal(getContentType({ conversation: 'hi' }), 'conversation')
    assert.equal(getContentType({ imageMessage: {} }), 'imageMessage')
    assert.equal(
        getContentType({ senderKeyDistributionMessage: {}, imageMessage: {} }),
        'imageMessage'
    )
    // group-history payload keys do not end in `Message`
    assert.equal(getContentType({ messageHistoryBundle: {} }), 'messageHistoryBundle')
    assert.equal(getContentType({ messageHistoryNotice: {} }), 'messageHistoryNotice')
})

test('getContentType skips keys that are present but hold no payload', () => {
    assert.equal(
        getContentType({ messageHistoryBundle: undefined, imageMessage: {} }),
        'imageMessage'
    )
    assert.equal(getContentType({ imageMessage: null, conversation: 'hi' }), 'conversation')
    assert.equal(getContentType({ imageMessage: undefined }), undefined)
})

test('resolveButtonAddonKind classifies list/interactive incl. documentWithCaption wrap', () => {
    assert.equal(resolveButtonAddonKind({ listMessage: {} }), 'list')
    assert.equal(resolveButtonAddonKind({ buttonsMessage: {} }), 'interactive')
    assert.equal(
        resolveButtonAddonKind({ interactiveMessage: { nativeFlowMessage: {} } }),
        'interactive'
    )
    assert.equal(
        resolveButtonAddonKind({
            interactiveMessage: {
                nativeFlowMessage: {
                    buttons: [{ name: 'payment_info', buttonParamsJson: '{}' }]
                }
            }
        }),
        'payment_info'
    )
    assert.equal(
        resolveButtonAddonKind({
            interactiveMessage: {
                nativeFlowMessage: {
                    buttons: [{ name: 'review_and_pay', buttonParamsJson: '{}' }]
                }
            }
        }),
        'order_details'
    )
    assert.equal(
        resolveButtonAddonKind({
            interactiveMessage: {
                nativeFlowMessage: {
                    buttons: [{ name: 'form_message', buttonParamsJson: '{}' }]
                }
            }
        }),
        'form_message'
    )
    assert.equal(
        resolveButtonAddonKind({
            interactiveMessage: {
                nativeFlowMessage: {
                    buttons: [
                        { name: 'cta_url', buttonParamsJson: '{}' },
                        { name: 'form_message', buttonParamsJson: '{}' }
                    ]
                }
            }
        }),
        'interactive'
    )
    assert.equal(resolveButtonAddonKind({ interactiveMessage: {} }), null)
    assert.equal(resolveButtonAddonKind({ conversation: 'hi' }), null)
    assert.equal(
        resolveButtonAddonKind({ documentWithCaptionMessage: { message: { listMessage: {} } } }),
        'list'
    )
    assert.equal(
        resolveButtonAddonKind({
            documentWithCaptionMessage: {
                message: { interactiveMessage: { nativeFlowMessage: {} } }
            }
        }),
        'interactive'
    )
})

test('resolveEditAttr maps protobuf to correct edit attribute values', () => {
    assert.equal(resolveEditAttr({ conversation: 'hello' }), null)
    assert.equal(resolveEditAttr({ protocolMessage: { type: 0 } }), '7')
    assert.equal(resolveEditAttr({ protocolMessage: { type: 14 } }), '1')
    assert.equal(resolveEditAttr({ reactionMessage: { text: '' } }), '7')
})

test('resolveEncMediaType maps protobuf to correct media type string', () => {
    assert.equal(resolveEncMediaType({ imageMessage: {} }), 'image')
    assert.equal(resolveEncMediaType({ videoMessage: { gifPlayback: true } }), 'gif')
    assert.equal(resolveEncMediaType({ audioMessage: { ptt: true } }), 'ptt')
    assert.equal(resolveEncMediaType({ documentMessage: {} }), 'document')
})

test('resolveEncMediaType tags an album as a collection, also through wrappers', () => {
    assert.equal(resolveEncMediaType({ albumMessage: { expectedImageCount: 2 } }), 'collection')
    assert.equal(
        resolveEncMediaType({ ephemeralMessage: { message: { albumMessage: {} } } }),
        'collection'
    )
    assert.equal(resolveMessageTypeAttr({ albumMessage: {} }), 'media')
})

test('resolveEncMediaType leaves non-album messages untouched', () => {
    assert.equal(resolveEncMediaType({ conversation: 'hi' }), null)
    assert.equal(resolveEncMediaType({ imageMessage: {} }), 'image')
    assert.equal(
        resolveEncMediaType({
            extendedTextMessage: { text: 'link', matchedText: 'https://x.com' }
        }),
        'url'
    )
    assert.equal(resolveEncMediaType({ messageHistoryBundle: {} }), 'group_history')
})

test('resolveMetaAttrs returns attrs for polls events and view-once', () => {
    assert.deepEqual(resolveMetaAttrs({ pollCreationMessage: {} }), { polltype: 'creation' })
    assert.deepEqual(resolveMetaAttrs({ eventMessage: {} }), { event_type: 'creation' })
    assert.deepEqual(resolveMetaAttrs({ viewOnceMessage: { message: {} } }), { view_once: 'true' })
})

test('device-sent wrapping preserves context and unwrap restores nested payload', () => {
    const wrapped = wrapDeviceSentMessage(
        {
            conversation: 'hello',
            messageContextInfo: {}
        },
        '5511@s.whatsapp.net'
    )

    assert.ok(wrapped.deviceSentMessage)
    const unwrapped = unwrapDeviceSentMessage(wrapped)
    assert.ok(unwrapped)
    assert.equal(unwrapped?.conversation, 'hello')

    assert.equal(unwrapDeviceSentMessage({ conversation: 'x' }), null)
})

test('padding helpers add random padding and reverse pkcs7', async () => {
    const input = new Uint8Array([1, 2, 3])
    const padded = await writeRandomPadMax16(input)
    assert.ok(padded.length > input.length)

    const unpadded = unpadPkcs7(new Uint8Array([10, 11, 2, 2]))
    assert.deepEqual(unpadded, new Uint8Array([10, 11]))
    assert.throws(() => unpadPkcs7(new Uint8Array([])), /empty bytes/)
})

test('resolveOutboundMessageAttrs matches the individual resolvers', () => {
    const corpus: Proto.IMessage[] = [
        { conversation: 'texto simples' },
        { extendedTextMessage: { text: 'link', matchedText: 'https://x.com' } },
        { imageMessage: { url: 'x', mimetype: 'image/jpeg' } },
        { audioMessage: { ptt: true } },
        { videoMessage: { gifPlayback: true } },
        { reactionMessage: { text: '' } },
        { reactionMessage: { text: '👍' } },
        {
            protocolMessage: {
                type: proto.Message.ProtocolMessage.Type.REVOKE,
                key: { fromMe: true }
            }
        },
        { protocolMessage: { type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT } },
        { pollCreationMessageV3: { name: 'enquete' } },
        { pollUpdateMessage: { vote: { encPayload: new Uint8Array(4) } } },
        { eventMessage: { name: 'evento' } },
        { listMessage: { title: 'lista' } },
        { buttonsMessage: { contentText: 'botoes' } },
        { interactiveMessage: { nativeFlowMessage: {} } },
        { pinInChatMessage: { key: { id: '1' } } },
        { ephemeralMessage: { message: { conversation: 'efemera' } } },
        { viewOnceMessage: { message: { imageMessage: { url: 'x' } } } },
        { ephemeralMessage: { message: { viewOnceMessageV2: { message: { videoMessage: {} } } } } },
        { deviceSentMessage: { message: { extendedTextMessage: { text: 'ds' } } } },
        { groupStatusMessageV2: { message: { imageMessage: { url: 'x' } } } },
        { albumMessage: { expectedImageCount: 2 } },
        { lottieStickerMessage: { message: { stickerMessage: { isLottie: true } } } },
        { audioStickerMessage: { message: { stickerMessage: { audioMessage: {} } } } },
        {
            ephemeralMessage: {
                message: { audioStickerMessage: { message: { stickerMessage: {} } } }
            }
        }
    ]
    for (const message of corpus) {
        const combined = resolveOutboundMessageAttrs(message)
        const label = JSON.stringify(message).slice(0, 60)
        assert.equal(combined.buttonAddonKind, resolveButtonAddonKind(message), label)
        assert.equal(combined.typeAttr, resolveMessageTypeAttr(message), label)
        assert.equal(combined.edit, resolveEditAttr(message), label)
        assert.equal(combined.mediatype, resolveEncMediaType(message), label)
        assert.deepEqual(combined.metaAttrs, resolveMetaAttrs(message), label)
        assert.equal(combined.decryptFail, resolveDecryptFailAttr(message), label)
    }
})

test('resolveNativeFlowExtensionsMetadata reads the first galaxy_message button like Android', () => {
    const flow = (name: string, buttonParamsJson?: string): Proto.IMessage => ({
        interactiveMessage: {
            nativeFlowMessage: {
                buttons: [
                    { name, buttonParamsJson },
                    {
                        name: 'galaxy_message',
                        buttonParamsJson: '{"well_version":"v9","flow_message_version":"9"}'
                    }
                ]
            }
        }
    })
    assert.deepEqual(
        resolveNativeFlowExtensionsMetadata(
            flow('galaxy_message', '{"well_version":"v2","flow_message_version":"3"}')
        ),
        { well_version: '2', flow_message_version: '3' }
    )
    assert.deepEqual(resolveNativeFlowExtensionsMetadata(flow('galaxy_message')), {
        well_version: '',
        flow_message_version: ''
    })
    assert.equal(resolveNativeFlowExtensionsMetadata(flow('quick_reply', '{}')), null)
    assert.deepEqual(resolveNativeFlowExtensionsMetadata(flow('galaxy_message', '{bad')), {
        well_version: '',
        flow_message_version: ''
    })
    assert.equal(resolveNativeFlowExtensionsMetadata({ conversation: 'hi' }), null)
})

test('unschedule protocol message resolves edit=7, decrypt-fail=hide and type=text', () => {
    const message: Proto.IMessage = {
        protocolMessage: { type: proto.Message.ProtocolMessage.Type.MESSAGE_UNSCHEDULE }
    }
    assert.equal(resolveEditAttr(message), '7')
    assert.equal(resolveDecryptFailAttr(message), 'hide')
    assert.equal(resolveMessageTypeAttr(message), 'text')
})

test('a sealed conditional reveal message resolves decrypt-fail=hide', () => {
    assert.equal(resolveDecryptFailAttr({ conditionalRevealMessage: {} }), 'hide')
})
