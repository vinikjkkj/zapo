import type { WaRetryReplayPayload } from '@retry/types'
import { concatBytes, TEXT_DECODER, TEXT_ENCODER } from '@util/bytes'

const RETRY_PAYLOAD_CODEC_MAGIC = 0x5a
const RETRY_PAYLOAD_CODEC_VERSION = 1
// Plaintext payloads carrying routing metadata (statusSetting /
// isGroupStatus) encode as version 2 with a flags byte after the mode;
// version 1 plaintext payloads written by older builds still decode.
const RETRY_PAYLOAD_CODEC_VERSION_PLAINTEXT_META = 2
const RETRY_PAYLOAD_PLAINTEXT_FLAG = Object.freeze({
    hasStatusSetting: 1,
    isGroupStatus: 2
} as const)
const RETRY_PAYLOAD_PLAINTEXT_KNOWN_FLAGS =
    RETRY_PAYLOAD_PLAINTEXT_FLAG.hasStatusSetting | RETRY_PAYLOAD_PLAINTEXT_FLAG.isGroupStatus
const RETRY_PAYLOAD_MODE = Object.freeze({
    plaintext: 1,
    encrypted: 2,
    opaque_node: 3
} as const)
const RETRY_PAYLOAD_ENC_TYPE = Object.freeze({
    msg: 1,
    pkmsg: 2,
    skmsg: 3
} as const)
const RETRY_PAYLOAD_ENC_TYPE_REVERSE = Object.freeze({
    1: 'msg',
    2: 'pkmsg',
    3: 'skmsg'
} as const satisfies Record<number, keyof typeof RETRY_PAYLOAD_ENC_TYPE>)

/**
 * Encodes a {@link WaRetryReplayPayload} into the on-disk codec format used
 * by the retry store. Supports the `plaintext`/`encrypted`/`opaque_node` modes.
 */
export function encodeRetryReplayPayload(payload: WaRetryReplayPayload): Uint8Array {
    const chunks: Uint8Array[] = []
    if (payload.mode === 'plaintext') {
        const hasStatusSetting = payload.statusSetting !== undefined
        const isGroupStatus = payload.isGroupStatus === true
        const header = new Uint8Array(4)
        header[0] = RETRY_PAYLOAD_CODEC_MAGIC
        header[1] = RETRY_PAYLOAD_CODEC_VERSION_PLAINTEXT_META
        header[2] = RETRY_PAYLOAD_MODE.plaintext
        header[3] =
            (hasStatusSetting ? RETRY_PAYLOAD_PLAINTEXT_FLAG.hasStatusSetting : 0) |
            (isGroupStatus ? RETRY_PAYLOAD_PLAINTEXT_FLAG.isGroupStatus : 0)
        chunks.push(header)
        pushStringField(chunks, payload.to, 'to')
        pushStringField(chunks, payload.type, 'type')
        if (hasStatusSetting) {
            pushStringField(chunks, payload.statusSetting, 'statusSetting')
        }
        pushBytesField(chunks, payload.plaintext, 'plaintext')
        return concatBytes(chunks)
    }
    if (payload.mode === 'encrypted') {
        const header = new Uint8Array(3)
        header[0] = RETRY_PAYLOAD_CODEC_MAGIC
        header[1] = RETRY_PAYLOAD_CODEC_VERSION
        header[2] = RETRY_PAYLOAD_MODE.encrypted
        chunks.push(header)
        pushStringField(chunks, payload.to, 'to')
        pushStringField(chunks, payload.type, 'type')
        const hasParticipant = payload.participant !== undefined
        const modeDetails = new Uint8Array(2)
        modeDetails[0] = RETRY_PAYLOAD_ENC_TYPE[payload.encType]
        modeDetails[1] = hasParticipant ? 1 : 0
        chunks.push(modeDetails)
        if (hasParticipant) {
            pushStringField(chunks, payload.participant, 'participant')
        }
        pushBytesField(chunks, payload.ciphertext, 'ciphertext')
        return concatBytes(chunks)
    }
    const header = new Uint8Array(3)
    header[0] = RETRY_PAYLOAD_CODEC_MAGIC
    header[1] = RETRY_PAYLOAD_CODEC_VERSION
    header[2] = RETRY_PAYLOAD_MODE.opaque_node
    chunks.push(header)
    pushBytesField(chunks, payload.node, 'node')
    return concatBytes(chunks)
}

/** Inverse of {@link encodeRetryReplayPayload}. Throws on bad magic/version. */
export function decodeRetryReplayPayload(raw: Uint8Array): WaRetryReplayPayload {
    if (raw.byteLength < 3) {
        throw new Error('invalid retry replay payload: unsupported codec version')
    }
    if (
        raw[0] !== RETRY_PAYLOAD_CODEC_MAGIC ||
        (raw[1] !== RETRY_PAYLOAD_CODEC_VERSION &&
            raw[1] !== RETRY_PAYLOAD_CODEC_VERSION_PLAINTEXT_META)
    ) {
        throw new Error('invalid retry replay payload: unsupported codec version')
    }
    return decodeCompactRetryReplayPayload(raw)
}

function decodeEncryptedType(value: number): 'msg' | 'pkmsg' | 'skmsg' {
    const result =
        RETRY_PAYLOAD_ENC_TYPE_REVERSE[value as keyof typeof RETRY_PAYLOAD_ENC_TYPE_REVERSE]
    if (!result) {
        throw new Error(`invalid retry encrypted encType code: ${value}`)
    }
    return result
}

function pushUint16(chunks: Uint8Array[], value: number, field: string): void {
    if (!Number.isSafeInteger(value) || value < 0 || value > 0xffff) {
        throw new Error(`invalid retry replay payload ${field} length`)
    }
    const out = new Uint8Array(2)
    out[0] = value >>> 8
    out[1] = value & 0xff
    chunks.push(out)
}

function pushUint32(chunks: Uint8Array[], value: number, field: string): void {
    if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) {
        throw new Error(`invalid retry replay payload ${field} length`)
    }
    const out = new Uint8Array(4)
    out[0] = (value >>> 24) & 0xff
    out[1] = (value >>> 16) & 0xff
    out[2] = (value >>> 8) & 0xff
    out[3] = value & 0xff
    chunks.push(out)
}

function pushStringField(chunks: Uint8Array[], value: string, field: string): void {
    const encoded = TEXT_ENCODER.encode(value)
    pushUint16(chunks, encoded.byteLength, field)
    chunks.push(encoded)
}

function pushBytesField(chunks: Uint8Array[], value: Uint8Array, field: string): void {
    pushUint32(chunks, value.byteLength, field)
    chunks.push(value)
}

function readUint8(raw: Uint8Array, offset: number, field: string): [number, number] {
    if (offset >= raw.byteLength) {
        throw new Error(`invalid retry replay payload field: ${field}`)
    }
    return [raw[offset], offset + 1]
}

function readUint16(raw: Uint8Array, offset: number, field: string): [number, number] {
    if (offset + 2 > raw.byteLength) {
        throw new Error(`invalid retry replay payload field: ${field}`)
    }
    return [((raw[offset] << 8) | raw[offset + 1]) >>> 0, offset + 2]
}

function readUint32(raw: Uint8Array, offset: number, field: string): [number, number] {
    if (offset + 4 > raw.byteLength) {
        throw new Error(`invalid retry replay payload field: ${field}`)
    }
    return [
        ((raw[offset] << 24) |
            (raw[offset + 1] << 16) |
            (raw[offset + 2] << 8) |
            raw[offset + 3]) >>>
            0,
        offset + 4
    ]
}

function readString(raw: Uint8Array, offset: number, field: string): [string, number] {
    const [byteLength, nextOffset] = readUint16(raw, offset, `${field}.length`)
    const endOffset = nextOffset + byteLength
    if (endOffset > raw.byteLength) {
        throw new Error(`invalid retry replay payload field: ${field}`)
    }
    return [TEXT_DECODER.decode(raw.subarray(nextOffset, endOffset)), endOffset]
}

function readBytes(raw: Uint8Array, offset: number, field: string): [Uint8Array, number] {
    const [byteLength, nextOffset] = readUint32(raw, offset, `${field}.length`)
    const endOffset = nextOffset + byteLength
    if (endOffset > raw.byteLength) {
        throw new Error(`invalid retry replay payload field: ${field}`)
    }
    return [raw.subarray(nextOffset, endOffset), endOffset]
}

function assertNoTrailingData(raw: Uint8Array, offset: number): void {
    if (offset !== raw.byteLength) {
        throw new Error('invalid retry replay payload: trailing data')
    }
}

function decodeCompactRetryReplayPayload(raw: Uint8Array): WaRetryReplayPayload {
    let offset = 0
    let magic = 0
    let version = 0
    let mode = 0
    ;[magic, offset] = readUint8(raw, offset, 'magic')
    ;[version, offset] = readUint8(raw, offset, 'version')
    ;[mode, offset] = readUint8(raw, offset, 'mode')
    if (
        magic !== RETRY_PAYLOAD_CODEC_MAGIC ||
        (version !== RETRY_PAYLOAD_CODEC_VERSION &&
            version !== RETRY_PAYLOAD_CODEC_VERSION_PLAINTEXT_META)
    ) {
        throw new Error('invalid retry replay payload: unsupported codec version')
    }
    if (mode === RETRY_PAYLOAD_MODE.plaintext) {
        let flags = 0
        if (version === RETRY_PAYLOAD_CODEC_VERSION_PLAINTEXT_META) {
            ;[flags, offset] = readUint8(raw, offset, 'flags')
            if (flags & ~RETRY_PAYLOAD_PLAINTEXT_KNOWN_FLAGS) {
                throw new Error('invalid retry replay payload field: flags')
            }
        }
        let to = ''
        let type = ''
        let statusSetting: string | undefined
        let plaintext = raw
        ;[to, offset] = readString(raw, offset, 'to')
        ;[type, offset] = readString(raw, offset, 'type')
        if (flags & RETRY_PAYLOAD_PLAINTEXT_FLAG.hasStatusSetting) {
            ;[statusSetting, offset] = readString(raw, offset, 'statusSetting')
        }
        ;[plaintext, offset] = readBytes(raw, offset, 'plaintext')
        assertNoTrailingData(raw, offset)
        return {
            mode: 'plaintext',
            to,
            type,
            plaintext,
            ...(statusSetting !== undefined ? { statusSetting } : {}),
            ...(flags & RETRY_PAYLOAD_PLAINTEXT_FLAG.isGroupStatus ? { isGroupStatus: true } : {})
        }
    }
    if (version !== RETRY_PAYLOAD_CODEC_VERSION) {
        throw new Error('invalid retry replay payload: unsupported codec version')
    }
    if (mode === RETRY_PAYLOAD_MODE.encrypted) {
        let to = ''
        let type = ''
        let encTypeCode = 0
        let hasParticipant = 0
        let participant: string | undefined
        let ciphertext = raw
        ;[to, offset] = readString(raw, offset, 'to')
        ;[type, offset] = readString(raw, offset, 'type')
        ;[encTypeCode, offset] = readUint8(raw, offset, 'encType')
        ;[hasParticipant, offset] = readUint8(raw, offset, 'hasParticipant')
        if (hasParticipant !== 0 && hasParticipant !== 1) {
            throw new Error('invalid retry replay payload field: hasParticipant')
        }
        if (hasParticipant === 1) {
            ;[participant, offset] = readString(raw, offset, 'participant')
        }
        ;[ciphertext, offset] = readBytes(raw, offset, 'ciphertext')
        assertNoTrailingData(raw, offset)
        return {
            mode: 'encrypted',
            to,
            type,
            encType: decodeEncryptedType(encTypeCode),
            participant,
            ciphertext
        }
    }
    if (mode === RETRY_PAYLOAD_MODE.opaque_node) {
        let node = raw
        ;[node, offset] = readBytes(raw, offset, 'node')
        assertNoTrailingData(raw, offset)
        return {
            mode: 'opaque_node',
            node
        }
    }
    throw new Error(`invalid retry replay payload mode: ${mode}`)
}
