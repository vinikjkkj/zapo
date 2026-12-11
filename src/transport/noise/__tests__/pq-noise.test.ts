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
import type { WaNoiseConfig } from '@transport/types'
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
        () => decodePqIkServerCiphertextTlv(serverCtTlv.subarray(0, 770)),
        /ciphertext tlv too short/
    )

    const wrongLength = serverCtTlv.slice()
    wrongLength[2] = 0x01
    assert.throws(() => decodePqIkServerCiphertextTlv(wrongLength), /invalid server ciphertext tlv/)
})

test('PQ IK server ciphertext TLV may be longer than 771 bytes', () => {
    const ct = new Uint8Array(ML_KEM_512_CIPHERTEXT_BYTES).fill(0x7a)
    const longTlv = new Uint8Array(771 + 9)
    longTlv[0] = PQ_TLV_TAG_IK_SERVER_CT
    longTlv[1] = 0x03
    longTlv[2] = 0x00
    longTlv.set(ct, 3)
    longTlv.fill(0xee, 771)

    const decoded = decodePqIkServerCiphertextTlv(longTlv)
    assert.equal(decoded.length, ML_KEM_512_CIPHERTEXT_BYTES)
    assert.ok(uint8Equal(decoded, ct))
})

interface PqFullResult {
    readonly clientStatic: Uint8Array
    readonly clientPayload: Uint8Array
    readonly serverSocket: WaNoiseSocket
}

interface PqIkResult {
    readonly serverHelloFrame: Uint8Array
    readonly serverSocket: WaNoiseSocket
    readonly clientStatic: Uint8Array
    readonly clientPayload: Uint8Array
}

async function runMockPqServerXx(
    serverStatic: SignalKeyPair,
    serverKem: KemKeyPair,
    certChain: Uint8Array,
    protocolName: Uint8Array,
    clientEphemeral: Uint8Array
): Promise<{
    readonly serverHelloFrame: Uint8Array
    readonly completeClientFinish: (clientFinishFrame: Uint8Array) => Promise<PqFullResult>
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

/** Server side of IKkem-FS: decapsulates with `serverPqKey` only, so a client that encapsulates elsewhere fails. */
async function runMockPqServerIk(
    clientHelloFrame: Uint8Array,
    serverStatic: SignalKeyPair,
    serverPqKey: KemKeyPair,
    serverCiphertextTlvLength = 771
): Promise<PqIkResult> {
    const ch = proto.HandshakeMessage.decode(clientHelloFrame).clientHello
    assert.ok(ch?.ephemeral && ch.payload && ch.extendedCiphertext && ch.extendedEphemeral)
    assert.equal(ch.pqMode, proto.HandshakeMessage.HandshakePqMode.IKKEM_FS)
    assert.ok(!ch.static || ch.static.length === 0)
    assert.equal(ch.extendedCiphertext.length, 771)
    assert.equal(ch.extendedEphemeral.length, 805)
    const hs = new WaNoiseHandshake()
    hs.start(NOISE_IKKEM_FS_NAME, WA_PROTO_HEADER)
    hs.authenticate(serverStatic.pubKey)
    hs.authenticate(ch.ephemeral)

    assert.equal(ch.extendedCiphertext[0], PQ_TLV_TAG_IK_CLIENT_CT)
    const ct1 = ch.extendedCiphertext.subarray(3)
    const ss1 = kem512Decapsulate(serverPqKey.privKey, ct1)
    hs.authenticate(ct1)
    hs.mixIntoKey(ss1)

    assert.equal(ch.extendedEphemeral[0], PQ_TLV_TAG_IK_CLIENT_EPH)
    const ephPayload = ch.extendedEphemeral.subarray(3)
    assert.ok(uint8Equal(ephPayload.subarray(0, 2), PQ_IK_EPH_KEY_HEADER))
    const clientKemEphPub = ephPayload.subarray(2)
    hs.authenticate(ephPayload)

    hs.mixIntoKey(await X25519.scalarMult(serverStatic.privKey, ch.ephemeral))
    const combined = hs.decrypt(ch.payload)
    const clientStatic = combined.slice(0, 32)
    const clientPayload = combined.slice(32)
    hs.mixIntoKey(await X25519.scalarMult(serverStatic.privKey, clientStatic))
    const serverEphemeral = await X25519.generateKeyPair()
    hs.authenticate(serverEphemeral.pubKey)
    const { ciphertext: ct2, sharedSecret: ss2 } = kem512Encapsulate(clientKemEphPub)
    hs.authenticate(ct2)
    hs.mixIntoKey(ss2)
    hs.mixIntoKey(await X25519.scalarMult(serverEphemeral.privKey, ch.ephemeral))
    hs.mixIntoKey(await X25519.scalarMult(serverEphemeral.privKey, clientStatic))
    const encEmpty = hs.encrypt(EMPTY_BYTES)

    const ct2Tlv = new Uint8Array(serverCiphertextTlvLength)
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
    return {
        serverHelloFrame,
        serverSocket: finishResponderSocket(hs),
        clientStatic,
        clientPayload
    }
}

/** Runs a PQ session through an XX-style exchange: the full XXkem-FS handshake or the fallback of an IK attempt. */
async function runPqFullSession(
    config: WaNoiseConfig,
    server: {
        readonly serverStatic: SignalKeyPair
        readonly serverKem: KemKeyPair
        readonly certChain: Uint8Array
        readonly protocolName: Uint8Array
        readonly expectedPqMode: number
    }
): Promise<{ readonly session: WaNoiseSession; readonly result: PqFullResult }> {
    let sentCount = 0
    let serverFinish: Awaited<ReturnType<typeof runMockPqServerXx>>['completeClientFinish'] | null =
        null
    const state: { result: PqFullResult | null } = { result: null }

    const session = new WaNoiseSession(async (wire) => {
        sentCount += 1
        const frames = stripHeaderAndDecodeFrames(wire, sentCount === 1)
        assert.equal(frames.length, 1)
        if (sentCount === 1) {
            const clientHello = proto.HandshakeMessage.decode(frames[0]).clientHello
            assert.ok(clientHello?.ephemeral)
            assert.equal(clientHello.pqMode, server.expectedPqMode)
            const mock = await runMockPqServerXx(
                server.serverStatic,
                server.serverKem,
                server.certChain,
                server.protocolName,
                clientHello.ephemeral
            )
            serverFinish = mock.completeClientFinish
            await session.pushWireChunk(encodeLengthPrefixedFrame(mock.serverHelloFrame))
            return
        }
        assert.ok(serverFinish)
        state.result = await serverFinish(frames[0])
    }, createNoopLogger())

    await session.start(config)

    assert.equal(sentCount, 2)
    assert.ok(state.result)
    return { session, result: state.result }
}

/**
 * Runs an IKkem-FS resume where the client is configured with `configuredPqKey` while the
 * mock server only holds `serverPqKey`.
 */
async function runPqResume(options: {
    readonly clientStatic: SignalKeyPair
    readonly serverStatic: SignalKeyPair
    readonly serverPqKey: KemKeyPair
    readonly configuredPqKey: Uint8Array
    readonly payload: Uint8Array
    readonly serverCiphertextTlvLength?: number
}): Promise<{ readonly session: WaNoiseSession; readonly server: PqIkResult }> {
    const state: { server: PqIkResult | null } = { server: null }
    const session = new WaNoiseSession(async (wire) => {
        const frames = stripHeaderAndDecodeFrames(wire, true)
        assert.equal(frames.length, 1)
        const server = await runMockPqServerIk(
            frames[0],
            options.serverStatic,
            options.serverPqKey,
            options.serverCiphertextTlvLength
        )
        state.server = server
        await session.pushWireChunk(encodeLengthPrefixedFrame(server.serverHelloFrame))
    }, createNoopLogger())

    await session.start({
        clientStaticKeyPair: options.clientStatic,
        isRegistered: true,
        loginPayload: options.payload,
        pqMode: 'enforce',
        serverStaticKey: options.serverStatic.pubKey,
        serverStaticPqKey: options.configuredPqKey,
        verifyCertificateChain: false
    })

    assert.ok(state.server)
    return { session, server: state.server }
}

async function assertTransportRoundTrip(
    session: WaNoiseSession,
    serverSocket: WaNoiseSocket
): Promise<void> {
    const clientMsg = new Uint8Array([1, 2, 3, 4, 5])
    const [clientCipher] = stripHeaderAndDecodeFrames(await session.encryptFrame(clientMsg), false)
    assert.ok(uint8Equal(serverSocket.decrypt(clientCipher), clientMsg))

    const serverMsg = new Uint8Array([9, 8, 7, 6])
    const received = await session.pushWireChunk(
        encodeLengthPrefixedFrame(serverSocket.encrypt(serverMsg))
    )
    assert.equal(received.length, 1)
    assert.ok(uint8Equal(received[0], serverMsg))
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

        const { session, result } = await runPqFullSession(
            {
                clientStaticKeyPair: clientStatic,
                isRegistered: false,
                registrationPayload: expectedPayload,
                pqMode: 'enforce',
                verifyCertificateChain: false
            },
            {
                serverStatic,
                serverKem,
                certChain: new Uint8Array([0xaa, 0xbb, 0xcc]),
                protocolName: NOISE_XXKEM_FS_NAME,
                expectedPqMode: proto.HandshakeMessage.HandshakePqMode.XXKEM_FS
            }
        )

        assert.ok(uint8Equal(result.clientStatic, clientStatic.pubKey))
        assert.ok(uint8Equal(result.clientPayload, expectedPayload))
        assert.ok(uint8Equal(session.getServerStaticKey()!, serverStatic.pubKey))
        await assertTransportRoundTrip(session, result.serverSocket)
    }
)

test(
    'WaNoiseSession completes IKkem-FS 0-RTT resume and exchanges encrypted frames',
    { skip },
    async () => {
        const [clientStatic, serverStatic, serverPqKey] = await Promise.all([
            X25519.generateKeyPair(),
            X25519.generateKeyPair(),
            generateKem512KeyPair()
        ])
        const expectedPayload = new Uint8Array([0x55, 0x66, 0x77])

        const { session, server } = await runPqResume({
            clientStatic,
            serverStatic,
            serverPqKey,
            configuredPqKey: serverPqKey.pubKey,
            payload: expectedPayload
        })

        assert.ok(uint8Equal(server.clientStatic, clientStatic.pubKey))
        assert.ok(uint8Equal(server.clientPayload, expectedPayload))
        assert.ok(uint8Equal(session.getServerStaticKey()!, serverStatic.pubKey))
        await assertTransportRoundTrip(session, server.serverSocket)
    }
)

test(
    'IKkem-FS resume encapsulates to serverStaticPqKey, not to the key of the XXkem-FS ServerHello',
    { skip },
    async () => {
        const [clientStatic, serverStatic, helloKem, staticPqKey] = await Promise.all([
            X25519.generateKeyPair(),
            X25519.generateKeyPair(),
            generateKem512KeyPair(),
            generateKem512KeyPair()
        ])
        const payload = new Uint8Array([0x01, 0x02, 0x03])

        const full = await runPqFullSession(
            {
                clientStaticKeyPair: clientStatic,
                isRegistered: false,
                registrationPayload: payload,
                pqMode: 'enforce',
                verifyCertificateChain: false
            },
            {
                serverStatic,
                serverKem: helloKem,
                certChain: new Uint8Array([0x01]),
                protocolName: NOISE_XXKEM_FS_NAME,
                expectedPqMode: proto.HandshakeMessage.HandshakePqMode.XXKEM_FS
            }
        )
        assert.ok(uint8Equal(full.session.getServerStaticKey()!, serverStatic.pubKey))
        assert.equal('getServerMlkem512PublicKey' in full.session, false)

        const resumed = await runPqResume({
            clientStatic,
            serverStatic,
            serverPqKey: staticPqKey,
            configuredPqKey: staticPqKey.pubKey,
            payload
        })
        await assertTransportRoundTrip(resumed.session, resumed.server.serverSocket)

        await assert.rejects(
            runPqResume({
                clientStatic,
                serverStatic,
                serverPqKey: staticPqKey,
                configuredPqKey: helloKem.pubKey,
                payload
            })
        )
    }
)

test(
    'IKkem-FS resume accepts a server ciphertext TLV longer than 771 bytes',
    { skip },
    async () => {
        const [clientStatic, serverStatic, serverPqKey] = await Promise.all([
            X25519.generateKeyPair(),
            X25519.generateKeyPair(),
            generateKem512KeyPair()
        ])

        const { session, server } = await runPqResume({
            clientStatic,
            serverStatic,
            serverPqKey,
            configuredPqKey: serverPqKey.pubKey,
            payload: new Uint8Array([0x0a]),
            serverCiphertextTlvLength: 771 + 16
        })

        await assertTransportRoundTrip(session, server.serverSocket)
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
        const { session, result } = await runPqFullSession(
            {
                clientStaticKeyPair: clientStatic,
                isRegistered: true,
                loginPayload: expectedPayload,
                pqMode: 'enforce',
                serverStaticKey: staleServerStatic.pubKey,
                serverStaticPqKey: staleServerKem.pubKey,
                verifyCertificateChain: false
            },
            {
                serverStatic: freshServerStatic,
                serverKem: freshServerKem,
                certChain: new Uint8Array([0x01, 0x02]),
                protocolName: NOISE_XXKEM_FS_FALLBACK_NAME,
                expectedPqMode: proto.HandshakeMessage.HandshakePqMode.IKKEM_FS
            }
        )

        assert.ok(uint8Equal(result.clientStatic, clientStatic.pubKey))
        assert.ok(uint8Equal(result.clientPayload, expectedPayload))
        assert.ok(uint8Equal(session.getServerStaticKey()!, freshServerStatic.pubKey))

        const frame = new Uint8Array([0x01, 0x03, 0x05, 0x07])
        const [cipher] = stripHeaderAndDecodeFrames(await session.encryptFrame(frame), false)
        assert.ok(uint8Equal(result.serverSocket.decrypt(cipher), frame))
    }
)

test(
    'WaNoiseSession.start rejects pqMode without ML-KEM-512 before writing anything',
    { skip: isMlKem512Supported() },
    async () => {
        const clientStaticKeyPair = await X25519.generateKeyPair()
        for (const pqMode of ['enable', 'enforce'] as const) {
            const written: Uint8Array[] = []
            const session = new WaNoiseSession((wire) => {
                written.push(wire)
                return Promise.resolve()
            }, createNoopLogger())

            await assert.rejects(
                session.start({
                    clientStaticKeyPair,
                    isRegistered: true,
                    loginPayload: new Uint8Array([0x01]),
                    pqMode,
                    verifyCertificateChain: false
                }),
                /post-quantum noise requires ML-KEM-512, unavailable in this runtime/
            )
            assert.equal(written.length, 0)
        }
    }
)
