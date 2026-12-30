import assert from 'node:assert/strict'
import test from 'node:test'

import { resolveMediaPayload, resolvePlaintextMediaPayload } from '@message/encode/media-payload'

const key = new Uint8Array([1, 2, 3])
const sha = new Uint8Array([4, 5, 6])
const encSha = new Uint8Array([7, 8, 9])

test('resolveMediaPayload returns null when message is empty or has no media', () => {
    assert.equal(resolveMediaPayload(null), null)
    assert.equal(resolveMediaPayload(undefined), null)
    assert.equal(resolveMediaPayload({}), null)
    assert.equal(resolveMediaPayload({ conversation: 'hi' }), null)
})

test('resolveMediaPayload returns null when directPath or mediaKey is missing', () => {
    assert.equal(resolveMediaPayload({ imageMessage: { mediaKey: key } }), null)
    assert.equal(resolveMediaPayload({ imageMessage: { directPath: '/x' } }), null)
})

test('resolveMediaPayload maps image and document', () => {
    const img = resolveMediaPayload({
        imageMessage: {
            directPath: '/img',
            mediaKey: key,
            fileSha256: sha,
            fileEncSha256: encSha,
            mimetype: 'image/jpeg',
            fileLength: 1234
        }
    })
    assert.deepEqual(img, {
        mediaType: 'image',
        directPath: '/img',
        mediaKey: key,
        fileSha256: sha,
        fileEncSha256: encSha,
        mimetype: 'image/jpeg',
        fileLength: 1234
    })

    const doc = resolveMediaPayload({
        documentMessage: { directPath: '/doc', mediaKey: key }
    })
    assert.equal(doc?.mediaType, 'document')
    assert.equal(doc?.directPath, '/doc')
    assert.equal(doc?.fileLength, undefined)
})

test('resolveMediaPayload distinguishes video/gif and audio/ptt and ptv', () => {
    const video = resolveMediaPayload({
        videoMessage: { directPath: '/v', mediaKey: key }
    })
    assert.equal(video?.mediaType, 'video')

    const gif = resolveMediaPayload({
        videoMessage: { directPath: '/v', mediaKey: key, gifPlayback: true }
    })
    assert.equal(gif?.mediaType, 'gif')

    const audio = resolveMediaPayload({
        audioMessage: { directPath: '/a', mediaKey: key }
    })
    assert.equal(audio?.mediaType, 'audio')

    const ptt = resolveMediaPayload({
        audioMessage: { directPath: '/a', mediaKey: key, ptt: true }
    })
    assert.equal(ptt?.mediaType, 'ptt')

    const ptv = resolveMediaPayload({
        ptvMessage: { directPath: '/ptv', mediaKey: key }
    })
    assert.equal(ptv?.mediaType, 'ptv')

    const sticker = resolveMediaPayload({
        stickerMessage: { directPath: '/s', mediaKey: key }
    })
    assert.equal(sticker?.mediaType, 'sticker')
})

test('resolveMediaPayload maps the group-history bundle', () => {
    const bundle = resolveMediaPayload({
        messageHistoryBundle: {
            directPath: '/gh',
            mediaKey: key,
            fileSha256: sha,
            fileEncSha256: encSha,
            mimetype: 'application/protobuf'
        }
    })
    assert.equal(bundle?.mediaType, 'group-history')
    assert.equal(bundle?.directPath, '/gh')
    assert.equal(bundle?.mimetype, 'application/protobuf')
    assert.equal(bundle?.fileLength, undefined)
})

test('resolveMediaPayload unwraps ephemeral/viewOnce/documentWithCaption wrappers', () => {
    const wrapped = resolveMediaPayload({
        ephemeralMessage: {
            message: {
                imageMessage: { directPath: '/img', mediaKey: key }
            }
        }
    })
    assert.equal(wrapped?.mediaType, 'image')

    const wrappedDoc = resolveMediaPayload({
        documentWithCaptionMessage: {
            message: {
                documentMessage: { directPath: '/d', mediaKey: key }
            }
        }
    })
    assert.equal(wrappedDoc?.mediaType, 'document')

    const wrappedViewOnce = resolveMediaPayload({
        viewOnceMessageV2: {
            message: {
                videoMessage: { directPath: '/v', mediaKey: key, gifPlayback: true }
            }
        }
    })
    assert.equal(wrappedViewOnce?.mediaType, 'gif')
})

test('resolveMediaPayload reads the sticker inside lottie and audio sticker wrappers', () => {
    const sticker = { stickerMessage: { directPath: '/st', mediaKey: key, mimetype: 'image/webp' } }
    for (const message of [
        { lottieStickerMessage: { message: sticker } },
        { audioStickerMessage: { message: sticker } },
        { ephemeralMessage: { message: { audioStickerMessage: { message: sticker } } } }
    ]) {
        const payload = resolveMediaPayload(message)
        assert.equal(payload?.mediaType, 'sticker')
        assert.equal(payload?.directPath, '/st')
        assert.equal(payload?.mimetype, 'image/webp')
    }
})

test('resolveMediaPayload converts protobuf Long fileLength via toNumber', () => {
    const payload = resolveMediaPayload({
        imageMessage: {
            directPath: '/img',
            mediaKey: key,
            fileLength: { toNumber: () => 9876 } as unknown as number
        }
    })
    assert.equal(payload?.fileLength, 9876)
})

test('resolvePlaintextMediaPayload maps channel media without a mediaKey', () => {
    const payload = resolvePlaintextMediaPayload({
        videoMessage: {
            url: 'https://mmg.whatsapp.net/v/t62.7161-24/abc',
            directPath: '/v/t62.7161-24/abc',
            fileSha256: sha,
            mimetype: 'video/mp4',
            fileLength: 4321
        }
    })
    assert.deepEqual(payload, {
        mediaType: 'video',
        directPath: '/v/t62.7161-24/abc',
        url: 'https://mmg.whatsapp.net/v/t62.7161-24/abc',
        fileSha256: sha,
        mimetype: 'video/mp4',
        fileLength: 4321
    })
})

test('resolvePlaintextMediaPayload rejects encrypted media and media without a path', () => {
    assert.equal(resolvePlaintextMediaPayload(null), null)
    assert.equal(resolvePlaintextMediaPayload({ conversation: 'hi' }), null)
    assert.equal(
        resolvePlaintextMediaPayload({ imageMessage: { directPath: '/i', mediaKey: key } }),
        null
    )
    assert.equal(resolvePlaintextMediaPayload({ imageMessage: { mimetype: 'image/jpeg' } }), null)
    assert.equal(
        resolvePlaintextMediaPayload({
            messageHistoryBundle: { directPath: '/gh', fileSha256: sha }
        }),
        null
    )
})

test('resolvePlaintextMediaPayload distinguishes kinds and unwraps envelopes', () => {
    assert.equal(
        resolvePlaintextMediaPayload({ audioMessage: { directPath: '/a', ptt: true } })?.mediaType,
        'ptt'
    )
    assert.equal(
        resolvePlaintextMediaPayload({
            videoMessage: { directPath: '/v', gifPlayback: true }
        })?.mediaType,
        'gif'
    )
    assert.equal(
        resolvePlaintextMediaPayload({
            ephemeralMessage: { message: { stickerMessage: { directPath: '/s' } } }
        })?.mediaType,
        'sticker'
    )
    const ptv = resolvePlaintextMediaPayload({
        ptvMessage: { url: 'https://mmg.whatsapp.net/ptv' }
    })
    assert.equal(ptv?.mediaType, 'ptv')
    assert.equal(ptv?.url, 'https://mmg.whatsapp.net/ptv')
    assert.equal(ptv?.directPath, undefined)
})

test('resolvePlaintextMediaPayload rejects non-WhatsApp media urls', () => {
    assert.equal(
        resolvePlaintextMediaPayload({ imageMessage: { url: 'https://169.254.169.254/latest' } }),
        null
    )
    assert.equal(
        resolvePlaintextMediaPayload({ imageMessage: { url: 'http://mmg.whatsapp.net/x' } }),
        null
    )
    const surviving = resolvePlaintextMediaPayload({
        imageMessage: { url: 'https://evil.example/x', directPath: '/ok' }
    })
    assert.notEqual(surviving, null)
    assert.equal(surviving?.directPath, '/ok')
    assert.equal(surviving?.url, undefined)
    assert.equal(
        resolvePlaintextMediaPayload({
            imageMessage: { directPath: 'https://evil.example/x' }
        }),
        null
    )
    assert.equal(
        resolvePlaintextMediaPayload({
            imageMessage: { directPath: 'HTTPS://MMG.WHATSAPP.NET/x' }
        })?.directPath,
        'https://mmg.whatsapp.net/x'
    )
    assert.equal(
        resolvePlaintextMediaPayload({
            imageMessage: { url: 'HTTPS://MMG.WHATSAPP.NET/y' }
        })?.url,
        'https://mmg.whatsapp.net/y'
    )
    assert.equal(
        resolvePlaintextMediaPayload({ imageMessage: { directPath: '/x', fileLength: 0 } })
            ?.fileLength,
        0
    )
    for (const directPath of [
        'ftp://mmg.whatsapp.net/x',
        '//mmg.whatsapp.net/x',
        ' https://evil.example/x',
        'ht\ttps://evil.example/x',
        'data:text/plain,x',
        'javascript:alert(1)'
    ]) {
        assert.equal(
            resolvePlaintextMediaPayload({ imageMessage: { directPath } }),
            null,
            directPath
        )
    }
    assert.equal(
        resolvePlaintextMediaPayload({
            imageMessage: { directPath: ' https://MMG.WHATSAPP.NET/x' }
        })?.directPath,
        'https://mmg.whatsapp.net/x'
    )
    const urlSurviving = resolvePlaintextMediaPayload({
        imageMessage: {
            directPath: 'ftp://mmg.whatsapp.net/x',
            url: 'https://mmg.whatsapp.net/ok'
        }
    })
    assert.notEqual(urlSurviving, null)
    assert.equal(urlSurviving?.directPath, undefined)
    assert.equal(urlSurviving?.url, 'https://mmg.whatsapp.net/ok')
})
