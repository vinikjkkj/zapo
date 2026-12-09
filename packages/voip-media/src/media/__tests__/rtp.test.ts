import assert from 'node:assert/strict'
import { test } from 'node:test'

import { findRtpExtensionElement, RtpHeader, RtpPacket, WA_RTP_EXTENSION_PROFILE } from '../rtp.js'

test('RtpPacket round-trips header and payload bytes', () => {
    const header = new RtpHeader(120, 42, 960, 0xabcd1234)
    header.marker = true
    header.extension = true
    header.extensionProfile = 0xdebe
    header.extensionData = new Uint8Array([0, 0, 0, 0])

    const payload = new Uint8Array([0xf8, 0xff, 0xfe, 0x01, 0x02])
    const packet = new RtpPacket(header, payload)
    const encoded = packet.encode()
    const decoded = RtpPacket.decode(encoded)

    assert.equal(decoded.header.payloadType, 120)
    assert.equal(decoded.header.sequenceNumber, 42)
    assert.equal(decoded.header.timestamp, 960)
    assert.equal(decoded.header.ssrc, 0xabcd1234)
    assert.equal(decoded.header.marker, true)
    assert.equal(decoded.header.extension, true)
    assert.equal(decoded.header.extensionProfile, 0xdebe)
    assert.deepEqual(decoded.header.extensionData, header.extensionData)
    assert.deepEqual(decoded.payload, payload)
    assert.deepEqual(encoded, packet.encode())
})

function extensionHeader(
    data: number[],
    profile = WA_RTP_EXTENSION_PROFILE,
    extension = true
): RtpHeader {
    const header = new RtpHeader(97, 1, 0, 1)
    header.extension = extension
    header.extensionProfile = profile
    header.extensionData = Uint8Array.from(data)
    return header
}

const EXTENSION_ELEMENT_CASES: readonly {
    readonly name: string
    readonly header: RtpHeader
    readonly id: number
    readonly offset: number
}[] = [
    {
        name: 'the element at the start',
        header: extensionHeader([0x30, 0x02, 0, 0]),
        id: 3,
        offset: 1
    },
    {
        name: 'zero padding bytes are skipped',
        header: extensionHeader([0, 0, 0x30, 0x01]),
        id: 3,
        offset: 3
    },
    {
        name: 'other elements are stepped over by their length',
        header: extensionHeader([0x11, 0xaa, 0xbb, 0x30, 0x07, 0, 0, 0]),
        id: 3,
        offset: 4
    },
    {
        name: 'a multi-byte element is found past its own data',
        header: extensionHeader([0x32, 0x08, 0x01, 0x02, 0x51, 0x00, 0x00, 0x00]),
        id: 5,
        offset: 5
    },
    {
        name: 'an element before the stop id is found',
        header: extensionHeader([0x30, 0x01, 0xf0, 0x50, 0x01, 0, 0, 0]),
        id: 3,
        offset: 1
    },
    {
        name: 'the stop id ends the scan',
        header: extensionHeader([0xf0, 0x30, 0x01, 0]),
        id: 3,
        offset: -1
    },
    {
        name: 'a padding id with a length ends the scan',
        header: extensionHeader([0x01, 0xaa, 0xbb, 0x30, 0x07, 0, 0, 0]),
        id: 3,
        offset: -1
    },
    {
        name: 'an element past the stop id is not found',
        header: extensionHeader([0x30, 0x01, 0xf0, 0x50, 0x01, 0, 0, 0]),
        id: 5,
        offset: -1
    },
    {
        name: 'an id the extension lacks',
        header: extensionHeader([0x51, 0, 0, 0x61, 0, 0, 0, 0]),
        id: 3,
        offset: -1
    },
    {
        name: 'an element without its data byte is cut short',
        header: extensionHeader([0, 0, 0x30]),
        id: 3,
        offset: -1
    },
    {
        name: 'an element longer than what is left is cut short',
        header: extensionHeader([0x32, 0x01]),
        id: 3,
        offset: -1
    },
    {
        name: 'a cut-short element of another id ends the scan',
        header: extensionHeader([0x15, 0x01, 0x02]),
        id: 3,
        offset: -1
    },
    {
        name: 'empty extension data',
        header: extensionHeader([]),
        id: 3,
        offset: -1
    },
    {
        name: 'the RFC 8285 one-byte profile is read too',
        header: extensionHeader([0x30, 0x01, 0, 0], 0xbede),
        id: 3,
        offset: 1
    },
    {
        name: 'the two-byte profile is not read',
        header: extensionHeader([0x30, 0x01, 0, 0], 0x1000),
        id: 3,
        offset: -1
    },
    {
        name: 'a header without an extension',
        header: extensionHeader([0x30, 0x01, 0, 0], WA_RTP_EXTENSION_PROFILE, false),
        id: 3,
        offset: -1
    }
]

for (const { name, header, id, offset } of EXTENSION_ELEMENT_CASES) {
    test(`findRtpExtensionElement: ${name}`, () => {
        assert.equal(findRtpExtensionElement(header, id), offset)
    })
}
