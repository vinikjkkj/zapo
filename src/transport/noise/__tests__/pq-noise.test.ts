import assert from 'node:assert/strict'
import test from 'node:test'

import {
    generateKem512KeyPair,
    isMlKem512Supported,
    kem512Decapsulate,
    kem512Encapsulate,
    X25519
} from '@crypto'
import type { SignalKeyPair } from '@crypto/curves/types'
import { ML_KEM_512_CIPHERTEXT_BYTES, ML_KEM_512_PUBLIC_KEY_BYTES } from '@crypto/kem/constants'
import type { KemKeyPair } from '@crypto/kem/types'
import { createNoopLogger } from '@infra/log/types'
import { proto } from '@proto'
import {
    NOISE_IKKEM_FS_NAME,
    NOISE_XXKEM_FS_FALLBACK_NAME,
    NOISE_XXKEM_FS_NAME,
    PQ_IK_EPH_KEY_HEADER,
    PQ_TLV_TAG_IK_CLIENT_CT,
    PQ_TLV_TAG_IK_CLIENT_EPH,
    PQ_TLV_TAG_IK_SERVER_CT,
    WA_PROTO_HEADER
} from '@transport/noise/constants'
import { WaFrameCodec } from '@transport/noise/WaFrameCodec'
import { WaNoiseHandshake } from '@transport/noise/WaNoiseHandshake'
import {
    decodePqIkServerCiphertextTlv,
    encodePqIkClientCiphertextTlv,
    encodePqIkClientEphemeralTlv,
    encodePqServerHelloPayload,
    parsePqServerHelloPayload,
    WaNoiseSession
} from '@transport/noise/WaNoiseSession'
import { WaNoiseSocket } from '@transport/noise/WaNoiseSocket'
import { EMPTY_BYTES, uint8Equal } from '@util/bytes'

const skip = !isMlKem512Supported()

/**
 * Helper to create a server-side transport socket with read/write keys swapped
 * relative to the initiator's `WaNoiseHandshake.finish()` split.
 */
function finishResponderSocket(handshake: WaNoiseHandshake): WaNoiseSocket {
    const initiatorOriented = handshake.finish() as unknown as {
        readonly encryptKey: { export(): Buffer }
        readonly decryptKey: { export(): Buffer }
    }
    return new WaNoiseSocket(
        initiatorOriented.decryptKey.export(),
        initiatorOriented.encryptKey.export()
    )
}

function encodeLengthPrefixedFrame(payload: Uint8Array): Uint8Array {
    const out = new Uint8Array(3 + payload.length)
    out[0] = (payload.length >> 16) & 0xff
    out[1] = (payload.length >> 8) & 0xff
    out[2] = payload.length & 0xff
    out.set(payload, 3)
    return out
}

function stripHeaderAndDecodeFrames(
    wire: Uint8Array,
    expectPrologue: boolean
): readonly Uint8Array[] {
    let body = wire
    if (expectPrologue) {
        assert.ok(uint8Equal(wire.subarray(0, WA_PROTO_HEADER.length), WA_PROTO_HEADER))
        body = wire.subarray(WA_PROTO_HEADER.length)
    }
    const codec = new WaFrameCodec()
    return codec.pushWireChunk(body)
}

test('PQ ServerHello payload TLV round-trips and rejects malformed headers', () => {
    const kemPub = new Uint8Array(ML_KEM_512_PUBLIC_KEY_BYTES).fill(0x42)
    const certChain = new Uint8Array([0x0a, 0x0b, 0x0c, 0x0d])
    const encoded = encodePqServerHelloPayload(kemPub, certChain)
    assert.equal(encoded.length, 814 + certChain.length)

    const parsed = parsePqServerHelloPayload(encoded)
    assert.ok(uint8Equal(parsed.serverMlkem512PublicKey, kemPub))
    assert.ok(uint8Equal(parsed.certificateChain, certChain))

    assert.throws(() => parsePqServerHelloPayload(encoded.subarray(0, 100)), /too short/)

    const badAlgoTag = encoded.slice()
    badAlgoTag[0] = 0x99
    assert.throws(() => parsePqServerHelloPayload(badAlgoTag), /kem algorithm tlv/)

    const badAlgoName = encoded.slice()
    badAlgoName[3] = 0x58
    assert.throws(() => parsePqServerHelloPayload(badAlgoName), /unsupported kem algorithm/)

    const badPubTag = encoded.slice()
    badPubTag[11] = 0x99
    assert.throws(() => parsePqServerHelloPayload(badPubTag), /server kem key tlv/)
})

test('PQ IK TLV codecs encode/decode wire frames and reject invalid lengths', () => {
    const ct = new Uint8Array(ML_KEM_512_CIPHERTEXT_BYTES).fill(0x7a)
    const clientCtTlv = encodePqIkClientCiphertextTlv(ct)
    assert.equal(clientCtTlv.length, 771)
    assert.equal(clientCtTlv[0], PQ_TLV_TAG_IK_CLIENT_CT)
    assert.equal((clientCtTlv[1] << 8) | clientCtTlv[2], 768)
    assert.ok(uint8Equal(clientCtTlv.subarray(3), ct))

    const ephPub = new Uint8Array(ML_KEM_512_PUBLIC_KEY_BYTES).fill(0x5b)
    const { tlv, hashPayload } = encodePqIkClientEphemeralTlv(ephPub)
    assert.equal(hashPayload.length, 802)
    assert.ok(uint8Equal(hashPayload.subarray(0, 2), PQ_IK_EPH_KEY_HEADER))
    assert.equal(tlv.length, 805)
    assert.equal(tlv[0], PQ_TLV_TAG_IK_CLIENT_EPH)
    assert.equal((tlv[1] << 8) | tlv[2], 802)
    assert.ok(uint8Equal(tlv.subarray(3), hashPayload))

    const serverCtTlv = new Uint8Array(771)
    serverCtTlv[0] = PQ_TLV_TAG_IK_SERVER_CT
    serverCtTlv[1] = 0x03
    serverCtTlv[2] = 0x00
    serverCtTlv.set(ct, 3)
    assert.ok(uint8Equal(decodePqIkServerCiphertextTlv(serverCtTlv), ct))

    const wrongTag = serverCtTlv.slice()
    wrongTag[0] = 0x01
    assert.throws(() => decodePqIkServerCiphertextTlv(wrongTag), /invalid server ciphertext tlv/)
    assert.throws(
        () => decodePqIkServerCiphertextTlv(serverCtTlv.subarray(0, 10)),
        /length mismatch/
    )
})

async function runMockPqServerXx(
    serverStatic: SignalKeyPair,
    serverKem: KemKeyPair,
    certChain: Uint8Array,
    protocolName: Uint8Array,
    clientEphemeral: Uint8Array
): Promise<{
    readonly serverHelloFrame: Uint8Array
    readonly completeClientFinish: (clientFinishFrame: Uint8Array) => Promise<{
        readonly clientStatic: Uint8Array
        readonly clientPayload: Uint8Array
        readonly serverSocket: WaNoiseSocket
    }>
}> {
    const serverEphemeral = await X25519.generateKeyPair()
    const hs = new WaNoiseHandshake()
    hs.start(protocolName, WA_PROTO_HEADER)
    hs.authenticate(clientEphemeral)

    hs.authenticate(serverEphemeral.pubKey)
    hs.mixIntoKey(await X25519.scalarMult(serverEphemeral.privKey, clientEphemeral))
    const encServerStatic = hs.encrypt(serverStatic.pubKey)
    hs.mixIntoKey(await X25519.scalarMult(serverStatic.privKey, clientEphemeral))
    const encPayload = hs.encrypt(encodePqServerHelloPayload(serverKem.pubKey, certChain))

    const serverHelloFrame = proto.HandshakeMessage.encode({
        serverHello: {
            ephemeral: serverEphemeral.pubKey,
            static: encServerStatic,
            payload: encPayload
        }
    }).finish()

    return {
        serverHelloFrame,
        completeClientFinish: async (clientFinishFrame: Uint8Array) => {
            const parsed = proto.HandshakeMessage.decode(clientFinishFrame)
            const cf = parsed.clientFinish
            assert.ok(cf?.static && cf.payload && cf.extendedCiphertext)
            assert.equal(cf.extendedCiphertext.length, ML_KEM_512_CIPHERTEXT_BYTES)

            const ss = kem512Decapsulate(serverKem.privKey, cf.extendedCiphertext)
            hs.authenticate(cf.extendedCiphertext)
            hs.mixIntoKey(ss)

            const clientStatic = hs.decrypt(cf.static)
            hs.mixIntoKey(await X25519.scalarMult(serverEphemeral.privKey, clientStatic))
            const clientPayload = hs.decrypt(cf.payload)
            return {
                clientStatic,
                clientPayload,
                serverSocket: finishResponderSocket(hs)
            }
        }
    }
}

test(
    'WaNoiseSession completes XXkem-FS handshake and exchanges encrypted frames',
    { skip },
    async () => {
        const [clientStatic, serverStatic, serverKem] = await Promise.all([
            X25519.generateKeyPair(),
            X25519.generateKeyPair(),
            generateKem512KeyPair()
        ])
        const expectedPayload = new Uint8Array([0x10, 0x20, 0x30, 0x40])
        const certChain = new Uint8Array([0xaa, 0xbb, 0xcc])

        let sentCount = 0
        let serverFinish:
            | Awaited<ReturnType<typeof runMockPqServerXx>>['completeClientFinish']
            | null = null
        let serverResult: {
            readonly clientStatic: Uint8Array
            readonly clientPayload: Uint8Array
            readonly serverSocket: WaNoiseSocket
        } | null = null

        const session = new WaNoiseSession(async (wire) => {
            sentCount += 1
            const frames = stripHeaderAndDecodeFrames(wire, sentCount === 1)
            assert.equal(frames.length, 1)
            if (sentCount === 1) {
                const msg = proto.HandshakeMessage.decode(frames[0])
                assert.ok(msg.clientHello?.ephemeral)
                assert.equal(
                    msg.clientHello.pqMode,
                    proto.HandshakeMessage.HandshakePqMode.XXKEM_FS
                )
                const mock = await runMockPqServerXx(
                    serverStatic,
                    serverKem,
                    certChain,
                    NOISE_XXKEM_FS_NAME,
                    msg.clientHello.ephemeral
                )
                serverFinish = mock.completeClientFinish
                await session.pushWireChunk(encodeLengthPrefixedFrame(mock.serverHelloFrame))
                return
            }
            assert.ok(serverFinish)
            serverResult = await serverFinish(frames[0])
        }, createNoopLogger())

        await session.start({
            clientStaticKeyPair: clientStatic,
            isRegistered: false,
            registrationPayload: expectedPayload,
            pqMode: true,
            verifyCertificateChain: false
        })

        assert.equal(sentCount, 2)
        assert.ok(serverResult)
        const verifiedResult = serverResult as {
            readonly clientStatic: Uint8Array
            readonly clientPayload: Uint8Array
            readonly serverSocket: WaNoiseSocket
        }
        assert.ok(uint8Equal(verifiedResult.clientStatic, clientStatic.pubKey))
        assert.ok(uint8Equal(verifiedResult.clientPayload, expectedPayload))
        assert.ok(uint8Equal(session.getServerStaticKey()!, serverStatic.pubKey))
        assert.ok(uint8Equal(session.getServerMlkem512PublicKey()!, serverKem.pubKey))

        // Bidirectional transport frame verification
        const clientMsg = new Uint8Array([1, 2, 3, 4, 5])
        const clientWire = await session.encryptFrame(clientMsg)
        const [clientCipher] = stripHeaderAndDecodeFrames(clientWire, false)
        assert.ok(uint8Equal(verifiedResult.serverSocket.decrypt(clientCipher), clientMsg))

        const serverMsg = new Uint8Array([9, 8, 7, 6])
        const serverWire = encodeLengthPrefixedFrame(verifiedResult.serverSocket.encrypt(serverMsg))
        const received = await session.pushWireChunk(serverWire)
        assert.equal(received.length, 1)
        assert.ok(uint8Equal(received[0], serverMsg))
    }
)

test(
    'WaNoiseSession completes IKkem-FS 0-RTT resume and exchanges encrypted frames',
    { skip },
    async () => {
        const [clientStatic, serverStatic, serverKem] = await Promise.all([
            X25519.generateKeyPair(),
            X25519.generateKeyPair(),
            generateKem512KeyPair()
        ])
        const expectedPayload = new Uint8Array([0x55, 0x66, 0x77])

        let serverSocket: WaNoiseSocket | null = null
        let seenClientStatic: Uint8Array | null = null
        let seenClientPayload: Uint8Array | null = null

        const session = new WaNoiseSession(async (wire) => {
            const frames = stripHeaderAndDecodeFrames(wire, true)
            assert.equal(frames.length, 1)
            const ch = proto.HandshakeMessage.decode(frames[0]).clientHello
            assert.ok(ch?.ephemeral && ch.payload && ch.extendedCiphertext && ch.extendedEphemeral)
            assert.equal(ch.pqMode, proto.HandshakeMessage.HandshakePqMode.IKKEM_FS)
            assert.ok(!ch.static || ch.static.length === 0)
            assert.equal(ch.extendedCiphertext.length, 771)
            assert.equal(ch.extendedEphemeral.length, 805)

            // Server-side IKkem-FS Message 1
            const hs = new WaNoiseHandshake()
            hs.start(NOISE_IKKEM_FS_NAME, WA_PROTO_HEADER)
            hs.authenticate(serverStatic.pubKey)
            hs.authenticate(ch.ephemeral)

            assert.equal(ch.extendedCiphertext[0], PQ_TLV_TAG_IK_CLIENT_CT)
            const ct1 = ch.extendedCiphertext.subarray(3)
            const ss1 = kem512Decapsulate(serverKem.privKey, ct1)
            hs.authenticate(ct1)
            hs.mixIntoKey(ss1)

            assert.equal(ch.extendedEphemeral[0], PQ_TLV_TAG_IK_CLIENT_EPH)
            const ephPayload = ch.extendedEphemeral.subarray(3)
            assert.ok(uint8Equal(ephPayload.subarray(0, 2), PQ_IK_EPH_KEY_HEADER))
            const clientKemEphPub = ephPayload.subarray(2)
            hs.authenticate(ephPayload)

            hs.mixIntoKey(await X25519.scalarMult(serverStatic.privKey, ch.ephemeral))
            const combined = hs.decrypt(ch.payload)
            seenClientStatic = combined.subarray(0, 32)
            seenClientPayload = combined.subarray(32)
            hs.mixIntoKey(await X25519.scalarMult(serverStatic.privKey, seenClientStatic))

            // Server-side IKkem-FS Message 2
            const serverEphemeral = await X25519.generateKeyPair()
            hs.authenticate(serverEphemeral.pubKey)
            const { ciphertext: ct2, sharedSecret: ss2 } = kem512Encapsulate(clientKemEphPub)
            hs.authenticate(ct2)
            hs.mixIntoKey(ss2)
            hs.mixIntoKey(await X25519.scalarMult(serverEphemeral.privKey, ch.ephemeral))
            hs.mixIntoKey(await X25519.scalarMult(serverEphemeral.privKey, seenClientStatic))
            const encEmpty = hs.encrypt(EMPTY_BYTES)

            const ct2Tlv = new Uint8Array(771)
            ct2Tlv[0] = PQ_TLV_TAG_IK_SERVER_CT
            ct2Tlv[1] = 0x03
            ct2Tlv[2] = 0x00
            ct2Tlv.set(ct2, 3)

            const serverHelloFrame = proto.HandshakeMessage.encode({
                serverHello: {
                    ephemeral: serverEphemeral.pubKey,
                    extendedCiphertext: ct2Tlv,
                    payload: encEmpty
                }
            }).finish()
            serverSocket = finishResponderSocket(hs)
            await session.pushWireChunk(encodeLengthPrefixedFrame(serverHelloFrame))
        }, createNoopLogger())

        await session.start({
            clientStaticKeyPair: clientStatic,
            isRegistered: true,
            loginPayload: expectedPayload,
            pqMode: true,
            serverStaticKey: serverStatic.pubKey,
            serverMlkem512PublicKey: serverKem.pubKey,
            verifyCertificateChain: false
        })

        assert.ok(seenClientStatic && uint8Equal(seenClientStatic, clientStatic.pubKey))
        assert.ok(seenClientPayload && uint8Equal(seenClientPayload, expectedPayload))
        assert.ok(serverSocket)
        const activeServer = serverSocket as WaNoiseSocket

        const ping = new Uint8Array([0xde, 0xad, 0xbe, 0xef])
        const [pingCipher] = stripHeaderAndDecodeFrames(await session.encryptFrame(ping), false)
        assert.ok(uint8Equal(activeServer.decrypt(pingCipher), ping))

        const pong = new Uint8Array([0xca, 0xfe, 0xba, 0xbe])
        const received = await session.pushWireChunk(
            encodeLengthPrefixedFrame(activeServer.encrypt(pong))
        )
        assert.equal(received.length, 1)
        assert.ok(uint8Equal(received[0], pong))
    }
)

test(
    'WaNoiseSession falls back from IKkem-FS to XXkem-FSfallback on server key rotation',
    { skip },
    async () => {
        const [clientStatic, staleServerStatic, freshServerStatic, staleServerKem, freshServerKem] =
            await Promise.all([
                X25519.generateKeyPair(),
                X25519.generateKeyPair(),
                X25519.generateKeyPair(),
                generateKem512KeyPair(),
                generateKem512KeyPair()
            ])
        const expectedPayload = new Uint8Array([0x11, 0x22, 0x33])
        const certChain = new Uint8Array([0x01, 0x02])

        let sentCount = 0
        let serverFinish:
            | Awaited<ReturnType<typeof runMockPqServerXx>>['completeClientFinish']
            | null = null
        let serverResult: {
            readonly clientStatic: Uint8Array
            readonly clientPayload: Uint8Array
            readonly serverSocket: WaNoiseSocket
        } | null = null

        const session = new WaNoiseSession(async (wire) => {
            sentCount += 1
            const frames = stripHeaderAndDecodeFrames(wire, sentCount === 1)
            assert.equal(frames.length, 1)
            if (sentCount === 1) {
                const ch = proto.HandshakeMessage.decode(frames[0]).clientHello
                assert.ok(ch?.ephemeral)
                assert.equal(ch.pqMode, proto.HandshakeMessage.HandshakePqMode.IKKEM_FS)
                // Server rejects stale IKkem-FS keys and responds using XXkem-FSfallback
                const mock = await runMockPqServerXx(
                    freshServerStatic,
                    freshServerKem,
                    certChain,
                    NOISE_XXKEM_FS_FALLBACK_NAME,
                    ch.ephemeral
                )
                serverFinish = mock.completeClientFinish
                await session.pushWireChunk(encodeLengthPrefixedFrame(mock.serverHelloFrame))
                return
            }
            assert.ok(serverFinish)
            serverResult = await serverFinish(frames[0])
        }, createNoopLogger())

        await session.start({
            clientStaticKeyPair: clientStatic,
            isRegistered: true,
            loginPayload: expectedPayload,
            pqMode: true,
            serverStaticKey: staleServerStatic.pubKey,
            serverMlkem512PublicKey: staleServerKem.pubKey,
            verifyCertificateChain: false
        })

        assert.equal(sentCount, 2)
        assert.ok(serverResult)
        const verifiedResult = serverResult as {
            readonly clientStatic: Uint8Array
            readonly clientPayload: Uint8Array
            readonly serverSocket: WaNoiseSocket
        }
        assert.ok(uint8Equal(verifiedResult.clientStatic, clientStatic.pubKey))
        assert.ok(uint8Equal(verifiedResult.clientPayload, expectedPayload))
        assert.ok(uint8Equal(session.getServerStaticKey()!, freshServerStatic.pubKey))
        assert.ok(uint8Equal(session.getServerMlkem512PublicKey()!, freshServerKem.pubKey))

        const frame = new Uint8Array([0x01, 0x03, 0x05, 0x07])
        const [cipher] = stripHeaderAndDecodeFrames(await session.encryptFrame(frame), false)
        assert.ok(uint8Equal(verifiedResult.serverSocket.decrypt(cipher), frame))
    }
)
