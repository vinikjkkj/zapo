import { EMPTY_BYTES, readUInt16BE, readUInt32BE, writeUInt16BE, writeUInt32BE } from '../bytes.js'
import { randomInt } from '../crypto/random.js'
import { PayloadType } from '../types.js'

const RTP_VERSION = 2

/**
 * Profile of the one-byte RFC 8285 extension as the official client emits it: `0xDEBE`,
 * not the RFC's `0xBEDE`. Changing it is a protocol change.
 */
export const WA_RTP_EXTENSION_PROFILE = 0xdebe

/** The RFC's own one-byte profile, which the official client also reads next to the WA one. */
const RFC_8285_ONE_BYTE_PROFILE = 0xbede

/** Element id that ends a one-byte extension: nothing after it is read. */
const RTP_EXTENSION_STOP_ID = 15

/** Element id reserved for padding; a byte carrying it with a length is malformed and ends the scan. */
const RTP_EXTENSION_PADDING_ID = 0

const MIN_HEADER_SIZE = 12

const EMPTY_CSRC: readonly number[] = Object.freeze([])

export class RtpHeader {
    version: number = RTP_VERSION
    padding = false
    extension = false
    marker = false
    payloadType: number
    sequenceNumber: number
    timestamp: number
    ssrc: number
    csrc: readonly number[] = EMPTY_CSRC
    extensionProfile = 0
    extensionData: Uint8Array = EMPTY_BYTES

    get csrcCount(): number {
        return this.csrc.length
    }

    constructor(payloadType: number, sequenceNumber: number, timestamp: number, ssrc: number) {
        this.payloadType = payloadType
        this.sequenceNumber = sequenceNumber
        this.timestamp = timestamp
        this.ssrc = ssrc
    }

    size(): number {
        let s = MIN_HEADER_SIZE + this.csrcCount * 4
        if (this.extension) {
            s += 4 + this.extensionData.length
        }
        return s
    }

    encode(buf: Uint8Array): number {
        if (buf.length < this.size()) {
            throw new Error('buffer too small for RTP header')
        }

        buf[0] =
            ((this.version & 0x03) << 6) |
            ((this.padding ? 1 : 0) << 5) |
            ((this.extension ? 1 : 0) << 4) |
            (this.csrcCount & 0x0f)

        buf[1] = ((this.marker ? 1 : 0) << 7) | (this.payloadType & 0x7f)

        writeUInt16BE(buf, this.sequenceNumber, 2)
        writeUInt32BE(buf, this.timestamp, 4)
        writeUInt32BE(buf, this.ssrc, 8)

        let offset = 12
        for (let i = 0; i < this.csrc.length; i++) {
            writeUInt32BE(buf, this.csrc[i], offset)
            offset += 4
        }

        if (this.extension) {
            if (this.extensionData.length % 4 !== 0) {
                throw new Error('RTP extension data must be 32-bit aligned')
            }
            writeUInt16BE(buf, this.extensionProfile, offset)
            writeUInt16BE(buf, this.extensionData.length / 4, offset + 2)
            buf.set(this.extensionData, offset + 4)
        }

        return this.size()
    }

    /** `extensionData` is a view into `buf`, not a copy. */
    static decode(buf: Uint8Array): RtpHeader {
        if (buf.length < MIN_HEADER_SIZE) {
            throw new Error('buffer too small for RTP header')
        }

        const version = (buf[0] >> 6) & 0x03
        if (version !== RTP_VERSION) {
            throw new Error(`invalid RTP version: ${version}`)
        }

        const padding = ((buf[0] >> 5) & 0x01) !== 0
        const extension = ((buf[0] >> 4) & 0x01) !== 0
        const csrcCount = buf[0] & 0x0f
        const marker = ((buf[1] >> 7) & 0x01) !== 0
        const payloadType = buf[1] & 0x7f
        const sequenceNumber = readUInt16BE(buf, 2)
        const timestamp = readUInt32BE(buf, 4)
        const ssrc = readUInt32BE(buf, 8)

        const headerSize = MIN_HEADER_SIZE + csrcCount * 4
        if (buf.length < headerSize) {
            throw new Error('buffer too small for CSRC list')
        }

        let csrc = EMPTY_CSRC
        let offset = 12
        if (csrcCount > 0) {
            const list: number[] = []
            for (let i = 0; i < csrcCount; i++) {
                list.push(readUInt32BE(buf, offset))
                offset += 4
            }
            csrc = list
        }

        const header = new RtpHeader(payloadType, sequenceNumber, timestamp, ssrc)
        header.version = version
        header.padding = padding
        header.extension = extension
        header.marker = marker
        header.csrc = csrc

        if (extension) {
            if (buf.length < offset + 4) {
                throw new Error('buffer too small for RTP extension header')
            }
            header.extensionProfile = readUInt16BE(buf, offset)
            const extWords = readUInt16BE(buf, offset + 2)
            const extBytes = extWords * 4
            offset += 4
            if (buf.length < offset + extBytes) {
                throw new Error('buffer too small for RTP extension data')
            }
            header.extensionData = buf.subarray(offset, offset + extBytes)
        }

        return header
    }
}

/**
 * Offset in `header.extensionData` of the first data byte of the one-byte element `id`, or -1
 * when it is absent, cut short, behind the stop id or a malformed padding id, or the header
 * carries neither one-byte profile.
 */
export function findRtpExtensionElement(header: RtpHeader, id: number): number {
    if (!header.extension) return -1
    const profile = header.extensionProfile
    if (profile !== WA_RTP_EXTENSION_PROFILE && profile !== RFC_8285_ONE_BYTE_PROFILE) return -1
    const data = header.extensionData
    for (let offset = 0; offset < data.length; ) {
        const head = data[offset]
        if (head === 0) {
            offset++
            continue
        }
        const elementId = head >> 4
        if (elementId === RTP_EXTENSION_STOP_ID || elementId === RTP_EXTENSION_PADDING_ID) return -1
        const end = offset + 2 + (head & 0x0f)
        if (end > data.length) return -1
        if (elementId === id) return offset + 1
        offset = end
    }
    return -1
}

export class RtpPacket {
    header: RtpHeader
    payload: Uint8Array

    constructor(header: RtpHeader, payload: Uint8Array) {
        this.header = header
        this.payload = payload
    }

    size(): number {
        return this.header.size() + this.payload.length
    }

    encode(): Uint8Array {
        const buf = new Uint8Array(this.size())
        const headerSize = this.header.encode(buf)
        buf.set(this.payload, headerSize)
        return buf
    }

    static decode(buf: Uint8Array): RtpPacket {
        const header = RtpHeader.decode(buf)
        let end = buf.length
        if (header.padding) {
            const padLen = buf[buf.length - 1]
            if (padLen > 0 && header.size() + padLen <= buf.length) {
                end = buf.length - padLen
            }
        }
        const payload = buf.slice(header.size(), end)
        return new RtpPacket(header, payload)
    }
}

/**
 * The numbering of one outbound RTP stream: SSRC, payload type and a sequence starting at
 * a random point. Timestamps come from the caller's `WaMediaClock`, shared by both streams.
 */
export class RtpSession {
    private readonly ssrc: number
    private readonly payloadType: number
    private sequenceNumber: number

    constructor(ssrc: number, payloadType: number) {
        this.ssrc = ssrc
        this.payloadType = payloadType
        this.sequenceNumber = randomInt(0, 65536)
    }

    getSsrc(): number {
        return this.ssrc
    }

    static whatsappOpus(ssrc: number): RtpSession {
        return new RtpSession(ssrc, PayloadType.WhatsAppOpus)
    }

    /** The next packet of the stream, stamped `timestamp`, which is taken modulo 2^32. */
    createPacketAtTimestamp(payload: Uint8Array, timestamp: number, marker = false): RtpPacket {
        const header = new RtpHeader(
            this.payloadType,
            this.sequenceNumber,
            timestamp >>> 0,
            this.ssrc
        )
        header.marker = marker
        this.sequenceNumber = (this.sequenceNumber + 1) & 0xffff
        return new RtpPacket(header, payload)
    }
}
