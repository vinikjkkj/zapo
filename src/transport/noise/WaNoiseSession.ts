import { generateKem512KeyPair, kem512Decapsulate, kem512Encapsulate, X25519 } from '@crypto'
import type { SignalKeyPair } from '@crypto/curves/types'
import { ML_KEM_512_CIPHERTEXT_BYTES, ML_KEM_512_PUBLIC_KEY_BYTES } from '@crypto/kem/constants'
import { ConsoleLogger } from '@infra/log/ConsoleLogger'
import type { Logger } from '@infra/log/types'
import { proto } from '@proto'
import { WA_DEFAULTS } from '@protocol/constants'
import {
    NOISE_IK_NAME,
    NOISE_IKKEM_FS_NAME,
    NOISE_XX_FALLBACK_NAME,
    NOISE_XX_NAME,
    NOISE_XXKEM_FS_FALLBACK_NAME,
    NOISE_XXKEM_FS_NAME,
    PQ_IK_EPH_KEY_HEADER,
    PQ_KEM_ALGO_MLKEM512,
    PQ_SERVER_HELLO_TLV_HEADER_BYTES,
    PQ_TLV_TAG_IK_CLIENT_CT,
    PQ_TLV_TAG_IK_CLIENT_EPH,
    PQ_TLV_TAG_IK_SERVER_CT,
    PQ_TLV_TAG_KEM_ALGO,
    PQ_TLV_TAG_SERVER_PUB,
    WA_PROTO_HEADER
} from '@transport/noise/constants'
import { buildLoginPayload, buildRegistrationPayload } from '@transport/noise/WaClientPayload'
import { WaFrameCodec } from '@transport/noise/WaFrameCodec'
import { verifyNoiseCertificateChain, type WaNoiseRootCa } from '@transport/noise/WaNoiseCert'
import { WaNoiseHandshake } from '@transport/noise/WaNoiseHandshake'
import type { WaNoiseSocket } from '@transport/noise/WaNoiseSocket'
import type { WaNoiseConfig } from '@transport/types'
import { assertByteLength, concatBytes, uint8Equal } from '@util/bytes'
import { toError } from '@util/primitives'

export interface ParsedPqServerHelloPayload {
    readonly serverMlkem512PublicKey: Uint8Array
    readonly certificateChain: Uint8Array
}

export function parsePqServerHelloPayload(
    decryptedPayload: Uint8Array
): ParsedPqServerHelloPayload {
    if (decryptedPayload.length < PQ_SERVER_HELLO_TLV_HEADER_BYTES) {
        throw new Error(
            `pq noise server hello payload too short (${decryptedPayload.length} < ${PQ_SERVER_HELLO_TLV_HEADER_BYTES})`
        )
    }
    const algoTag = decryptedPayload[0]
    const algoLen = (decryptedPayload[1] << 8) | decryptedPayload[2]
    if (algoTag !== PQ_TLV_TAG_KEM_ALGO || algoLen !== PQ_KEM_ALGO_MLKEM512.length) {
        throw new Error(
            `pq noise unexpected kem algorithm tlv header (tag=0x${algoTag.toString(16)}, len=${algoLen})`
        )
    }
    if (!uint8Equal(decryptedPayload.subarray(3, 11), PQ_KEM_ALGO_MLKEM512)) {
        throw new Error('pq noise unsupported kem algorithm (expected MLKEM512)')
    }
    const pubTag = decryptedPayload[11]
    const pubLen = (decryptedPayload[12] << 8) | decryptedPayload[13]
    if (pubTag !== PQ_TLV_TAG_SERVER_PUB || pubLen !== ML_KEM_512_PUBLIC_KEY_BYTES) {
        throw new Error(
            `pq noise unexpected server kem key tlv header (tag=0x${pubTag.toString(16)}, len=${pubLen})`
        )
    }
    return {
        serverMlkem512PublicKey: decryptedPayload.slice(14, PQ_SERVER_HELLO_TLV_HEADER_BYTES),
        certificateChain: decryptedPayload.slice(PQ_SERVER_HELLO_TLV_HEADER_BYTES)
    }
}

export function encodePqServerHelloPayload(
    serverMlkem512PublicKey: Uint8Array,
    certificateChain: Uint8Array
): Uint8Array {
    assertByteLength(
        serverMlkem512PublicKey,
        ML_KEM_512_PUBLIC_KEY_BYTES,
        'pq noise server ml-kem-512 public key must be 800 bytes'
    )
    const header = new Uint8Array(PQ_SERVER_HELLO_TLV_HEADER_BYTES)
    header[0] = PQ_TLV_TAG_KEM_ALGO
    header[1] = 0x00
    header[2] = PQ_KEM_ALGO_MLKEM512.length
    header.set(PQ_KEM_ALGO_MLKEM512, 3)
    header[11] = PQ_TLV_TAG_SERVER_PUB
    header[12] = (ML_KEM_512_PUBLIC_KEY_BYTES >> 8) & 0xff
    header[13] = ML_KEM_512_PUBLIC_KEY_BYTES & 0xff
    header.set(serverMlkem512PublicKey, 14)
    return concatBytes([header, certificateChain])
}

export function encodePqIkClientCiphertextTlv(ciphertext: Uint8Array): Uint8Array {
    assertByteLength(
        ciphertext,
        ML_KEM_512_CIPHERTEXT_BYTES,
        'pq noise ml-kem-512 ciphertext must be 768 bytes'
    )
    const out = new Uint8Array(3 + ML_KEM_512_CIPHERTEXT_BYTES)
    out[0] = PQ_TLV_TAG_IK_CLIENT_CT
    out[1] = (ML_KEM_512_CIPHERTEXT_BYTES >> 8) & 0xff
    out[2] = ML_KEM_512_CIPHERTEXT_BYTES & 0xff
    out.set(ciphertext, 3)
    return out
}

export function encodePqIkClientEphemeralTlv(ephemeralPublicKey: Uint8Array): {
    readonly tlv: Uint8Array
    readonly hashPayload: Uint8Array
} {
    assertByteLength(
        ephemeralPublicKey,
        ML_KEM_512_PUBLIC_KEY_BYTES,
        'pq noise ml-kem-512 ephemeral public key must be 800 bytes'
    )
    const hashPayload = concatBytes([PQ_IK_EPH_KEY_HEADER, ephemeralPublicKey])
    const tlv = new Uint8Array(3 + hashPayload.length)
    tlv[0] = PQ_TLV_TAG_IK_CLIENT_EPH
    tlv[1] = (hashPayload.length >> 8) & 0xff
    tlv[2] = hashPayload.length & 0xff
    tlv.set(hashPayload, 3)
    return { tlv, hashPayload }
}

export function decodePqIkServerCiphertextTlv(tlv: Uint8Array): Uint8Array {
    const expectedLength = 3 + ML_KEM_512_CIPHERTEXT_BYTES
    if (tlv.length !== expectedLength) {
        throw new Error(
            `pq noise server ciphertext tlv length mismatch (${tlv.length} !== ${expectedLength})`
        )
    }
    const tag = tlv[0]
    const len = (tlv[1] << 8) | tlv[2]
    if (tag !== PQ_TLV_TAG_IK_SERVER_CT || len !== ML_KEM_512_CIPHERTEXT_BYTES) {
        throw new Error(
            `pq noise invalid server ciphertext tlv header (tag=0x${tag.toString(16)}, len=${len})`
        )
    }
    return tlv.slice(3)
}

function resolvePayload(
    payload: Uint8Array | (() => Uint8Array | Promise<Uint8Array>)
): Promise<Uint8Array> {
    if (payload instanceof Uint8Array) {
        return Promise.resolve(payload)
    }
    return Promise.resolve(payload())
}

async function resolveHandshakePayload(config: WaNoiseConfig): Promise<Uint8Array> {
    if (config.isRegistered) {
        if (config.loginPayload) {
            return resolvePayload(config.loginPayload)
        }
        if (config.loginPayloadConfig) {
            return buildLoginPayload(config.loginPayloadConfig)
        }
        throw new Error('noise login payload is missing')
    }

    if (config.registrationPayload) {
        return resolvePayload(config.registrationPayload)
    }
    if (config.registrationPayloadConfig) {
        return buildRegistrationPayload(config.registrationPayloadConfig)
    }
    throw new Error('noise registration payload is missing')
}

function buildRoutingInfoPrefix(routingInfo: Uint8Array): Uint8Array {
    const prefix = new Uint8Array(2 + 2 + 1 + 2 + routingInfo.length)
    prefix[0] = 0x45 // E
    prefix[1] = 0x44 // D
    prefix[2] = 0x00
    prefix[3] = 0x01
    prefix[4] = (routingInfo.length >> 16) & 0xff
    prefix[5] = (routingInfo.length >> 8) & 0xff
    prefix[6] = routingInfo.length & 0xff
    prefix.set(routingInfo, 7)
    return prefix
}

export class WaNoiseSession {
    private readonly sendWire: (payload: Uint8Array) => Promise<void>
    private readonly logger: Logger
    private writeChain: Promise<void> = Promise.resolve()
    private frameCodec: WaFrameCodec | null = null
    private handshakeInbox: Uint8Array[] = []
    private handshakeInboxHead = 0
    private handshakeWaiter: ((frame: Uint8Array) => void) | null = null
    private handshakeRejecter: ((error: Error) => void) | null = null
    private pendingDecryptedFrames: Uint8Array[] = []
    private closedError: Error | null = null
    private noiseSocket: WaNoiseSocket | null = null
    private serverStaticKey: Uint8Array | null = null
    private serverMlkem512PublicKey: Uint8Array | null = null
    private trustedRootCa: WaNoiseRootCa | undefined = undefined
    private readonly handshakeFrameTimeoutMs = WA_DEFAULTS.CONNECT_TIMEOUT_MS

    public constructor(
        sendWire: (payload: Uint8Array) => Promise<void>,
        logger: Logger = new ConsoleLogger('info')
    ) {
        this.sendWire = sendWire
        this.logger = logger
    }

    public async start(config: WaNoiseConfig): Promise<void> {
        this.reset()
        this.logger.debug('noise session start', {
            isRegistered: config.isRegistered,
            hasServerStaticKey: !!config.serverStaticKey,
            pqMode: !!config.pqMode
        })
        const protocolHeader = config.protocolHeader ?? WA_PROTO_HEADER
        const introFrame =
            config.routingInfo && config.routingInfo.length > 0
                ? concatBytes([buildRoutingInfoPrefix(config.routingInfo), protocolHeader])
                : protocolHeader

        this.frameCodec = new WaFrameCodec(introFrame)
        const [ephemeralKeyPair, payload] = await Promise.all([
            X25519.generateKeyPair(),
            resolveHandshakePayload(config)
        ])
        const verifyCertificates = config.verifyCertificateChain !== false
        this.trustedRootCa = config.trustedRootCa

        if (config.pqMode) {
            if (
                config.serverStaticKey &&
                config.serverStaticKey.length === 32 &&
                config.serverMlkem512PublicKey &&
                config.serverMlkem512PublicKey.length === ML_KEM_512_PUBLIC_KEY_BYTES
            ) {
                this.logger.debug('noise session attempting pq resume handshake (IKkem-FS)')
                this.noiseSocket = await this.resumeHandshakePq(
                    config.serverStaticKey,
                    config.serverMlkem512PublicKey,
                    config.clientStaticKeyPair,
                    ephemeralKeyPair,
                    payload,
                    protocolHeader,
                    verifyCertificates
                )
                await this.decodeBufferedPostHandshakeFrames()
                this.logger.info('noise session established', { mode: 'pq_resume_or_fallback' })
                return
            }

            this.logger.debug('noise session starting pq full handshake (XXkem-FS)')
            this.noiseSocket = await this.fullHandshakePq(
                config.clientStaticKeyPair,
                ephemeralKeyPair,
                payload,
                protocolHeader,
                verifyCertificates
            )
            await this.decodeBufferedPostHandshakeFrames()
            this.logger.info('noise session established', { mode: 'pq_full' })
            return
        }

        if (config.serverStaticKey && config.serverStaticKey.length === 32) {
            this.logger.debug('noise session attempting resume handshake (IK)')
            this.noiseSocket = await this.resumeHandshake(
                config.serverStaticKey,
                config.clientStaticKeyPair,
                ephemeralKeyPair,
                payload,
                protocolHeader,
                verifyCertificates
            )
            await this.decodeBufferedPostHandshakeFrames()
            this.logger.info('noise session established', { mode: 'resume_or_fallback' })
            return
        }

        this.logger.debug('noise session starting full handshake (XX)')
        this.noiseSocket = await this.fullHandshake(
            config.clientStaticKeyPair,
            ephemeralKeyPair,
            payload,
            protocolHeader,
            verifyCertificates
        )
        await this.decodeBufferedPostHandshakeFrames()
        this.logger.info('noise session established', { mode: 'full' })
    }

    public encryptFrame(frame: Uint8Array): Promise<Uint8Array> {
        const socket = this.noiseSocket
        const codec = this.frameCodec
        if (!socket || !codec) {
            return Promise.reject(new Error('noise session is not established'))
        }
        const result = this.writeChain.then(() => codec.encodeFrame(socket.encrypt(frame)))
        this.writeChain = result.then(
            () => {},
            () => {}
        )
        return result
    }

    // eslint-disable-next-line @typescript-eslint/require-await
    public async pushWireChunk(chunk: Uint8Array): Promise<readonly Uint8Array[]> {
        const codec = this.frameCodec
        if (!codec) {
            return []
        }

        const out: Uint8Array[] = []
        if (this.pendingDecryptedFrames.length > 0) {
            for (let i = 0; i < this.pendingDecryptedFrames.length; i += 1) {
                out.push(this.pendingDecryptedFrames[i])
            }
            this.pendingDecryptedFrames = []
        }

        const frames = codec.pushWireChunk(chunk)
        if (!this.noiseSocket) {
            for (const frame of frames) {
                const waiter = this.handshakeWaiter
                const rejecter = this.handshakeRejecter
                if (waiter && rejecter) {
                    this.handshakeWaiter = null
                    this.handshakeRejecter = null
                    waiter(frame)
                    continue
                }
                this.handshakeInbox.push(frame)
            }
            return out
        }

        if (frames.length > 0) {
            const decrypted = this.decryptFramesBatch(this.noiseSocket, frames)
            for (let i = 0; i < decrypted.length; i++) {
                out.push(decrypted[i])
            }
        }
        return out
    }

    public onSocketClosed(error?: Error): void {
        const closeError = error ?? new Error('noise session socket closed')
        this.logger.debug('noise session socket closed', { message: closeError.message })
        this.closedError = closeError
        const rejecter = this.handshakeRejecter
        if (rejecter) {
            this.handshakeRejecter = null
            this.handshakeWaiter = null
            rejecter(closeError)
        }
    }

    private decryptFramesBatch(
        socket: WaNoiseSocket,
        frames: readonly Uint8Array[]
    ): readonly Uint8Array[] {
        const out = new Array<Uint8Array>(frames.length)
        for (let i = 0; i < frames.length; i++) {
            out[i] = socket.decrypt(frames[i])
        }
        return out
    }

    public reset(): void {
        this.logger.trace('noise session reset')
        this.frameCodec = null
        this.handshakeInbox.length = this.handshakeInboxHead = 0
        this.handshakeWaiter = null
        this.handshakeRejecter = null
        this.pendingDecryptedFrames = []
        this.closedError = null
        this.noiseSocket = null
        this.serverStaticKey = null
        this.serverMlkem512PublicKey = null
        this.trustedRootCa = undefined
        this.writeChain = Promise.resolve()
    }

    public getServerStaticKey(): Uint8Array | null {
        return this.serverStaticKey
    }

    public getServerMlkem512PublicKey(): Uint8Array | null {
        return this.serverMlkem512PublicKey
    }

    private async fullHandshake(
        clientStaticKeyPair: SignalKeyPair,
        ephemeralKeyPair: SignalKeyPair,
        payload: Uint8Array,
        protocolHeader: Uint8Array,
        verifyCertificates: boolean
    ): Promise<WaNoiseSocket> {
        this.logger.trace('noise full handshake: send client hello')
        const handshake = new WaNoiseHandshake()
        handshake.start(NOISE_XX_NAME, protocolHeader)
        handshake.authenticate(ephemeralKeyPair.pubKey)

        const clientHello = proto.HandshakeMessage.encode({
            clientHello: {
                ephemeral: ephemeralKeyPair.pubKey
            }
        }).finish()

        const serverHello = await this.sendAndReceiveHandshakeFrame(clientHello)
        return this.continueFullHandshake(
            handshake,
            serverHello,
            clientStaticKeyPair,
            ephemeralKeyPair,
            payload,
            verifyCertificates
        )
    }

    private async resumeHandshake(
        serverStaticKey: Uint8Array,
        clientStaticKeyPair: SignalKeyPair,
        ephemeralKeyPair: SignalKeyPair,
        payload: Uint8Array,
        protocolHeader: Uint8Array,
        verifyCertificates: boolean
    ): Promise<WaNoiseSocket> {
        const resumeResult = await this.tryResumeHandshakeWithIk(
            serverStaticKey,
            clientStaticKeyPair,
            ephemeralKeyPair,
            payload,
            protocolHeader
        )
        if (resumeResult.socket) {
            return resumeResult.socket
        }
        this.logger.debug('noise resume handshake fallback to XX')
        return this.resumeHandshakeWithFallback(
            clientStaticKeyPair,
            ephemeralKeyPair,
            payload,
            protocolHeader,
            resumeResult.serverHelloFrame,
            verifyCertificates
        )
    }

    private async tryResumeHandshakeWithIk(
        serverStaticKey: Uint8Array,
        clientStaticKeyPair: SignalKeyPair,
        ephemeralKeyPair: SignalKeyPair,
        payload: Uint8Array,
        protocolHeader: Uint8Array
    ): Promise<
        | { readonly socket: WaNoiseSocket; readonly serverHelloFrame: null }
        | { readonly socket: null; readonly serverHelloFrame: Uint8Array }
    > {
        this.logger.trace('noise resume handshake: send IK client hello')
        const handshake = new WaNoiseHandshake()
        handshake.start(NOISE_IK_NAME, protocolHeader)
        handshake.authenticate(serverStaticKey)
        handshake.authenticate(ephemeralKeyPair.pubKey)

        const [agreement1, agreement2] = await Promise.all([
            X25519.scalarMult(ephemeralKeyPair.privKey, serverStaticKey),
            X25519.scalarMult(clientStaticKeyPair.privKey, serverStaticKey)
        ])

        handshake.mixIntoKey(agreement1)
        const encryptedClientStatic = handshake.encrypt(clientStaticKeyPair.pubKey)

        handshake.mixIntoKey(agreement2)
        const encryptedPayload = handshake.encrypt(payload)

        const clientHello = proto.HandshakeMessage.encode({
            clientHello: {
                ephemeral: ephemeralKeyPair.pubKey,
                payload: encryptedPayload,
                static: encryptedClientStatic
            }
        }).finish()

        const serverHelloFrame = await this.sendAndReceiveHandshakeFrame(clientHello)
        const parsed = proto.HandshakeMessage.decode(serverHelloFrame)
        const serverHello = parsed.serverHello
        if (!serverHello) {
            throw new Error('noise resume handshake missing serverHello')
        }
        if (serverHello.static) {
            return { socket: null, serverHelloFrame }
        }

        if (!serverHello.ephemeral) {
            throw new Error('noise resume handshake missing server ephemeral')
        }
        if (!serverHello.payload) {
            throw new Error('noise resume handshake missing certificate payload')
        }
        const serverEphemeral = serverHello.ephemeral
        handshake.authenticate(serverEphemeral)

        const [dh1, dh2] = await Promise.all([
            X25519.scalarMult(ephemeralKeyPair.privKey, serverEphemeral),
            X25519.scalarMult(clientStaticKeyPair.privKey, serverEphemeral)
        ])

        handshake.mixIntoKey(dh1)
        handshake.mixIntoKey(dh2)

        handshake.decrypt(serverHello.payload)
        this.serverStaticKey = serverStaticKey
        this.logger.debug('noise resume handshake successful without fallback')
        return { socket: handshake.finish(), serverHelloFrame: null }
    }

    private async resumeHandshakeWithFallback(
        clientStaticKeyPair: SignalKeyPair,
        ephemeralKeyPair: SignalKeyPair,
        payload: Uint8Array,
        protocolHeader: Uint8Array,
        serverHelloFrame: Uint8Array,
        verifyCertificates: boolean
    ): Promise<WaNoiseSocket> {
        const fallback = new WaNoiseHandshake()
        fallback.start(NOISE_XX_FALLBACK_NAME, protocolHeader)
        fallback.authenticate(ephemeralKeyPair.pubKey)
        return this.continueFullHandshake(
            fallback,
            serverHelloFrame,
            clientStaticKeyPair,
            ephemeralKeyPair,
            payload,
            verifyCertificates
        )
    }

    private async continueFullHandshake(
        handshake: WaNoiseHandshake,
        serverHelloFrame: Uint8Array,
        clientStaticKeyPair: SignalKeyPair,
        ephemeralKeyPair: SignalKeyPair,
        payload: Uint8Array,
        verifyCertificates: boolean
    ): Promise<WaNoiseSocket> {
        this.logger.trace('noise continue full handshake')
        const parsed = proto.HandshakeMessage.decode(serverHelloFrame)
        const serverHello = parsed.serverHello
        if (!serverHello?.ephemeral || !serverHello.static || !serverHello.payload) {
            throw new Error('noise full handshake missing server hello fields')
        }

        const serverEphemeral = serverHello.ephemeral
        handshake.authenticate(serverEphemeral)
        handshake.mixIntoKey(await X25519.scalarMult(ephemeralKeyPair.privKey, serverEphemeral))

        const serverStatic = handshake.decrypt(serverHello.static)
        handshake.mixIntoKey(await X25519.scalarMult(ephemeralKeyPair.privKey, serverStatic))

        const certificate = handshake.decrypt(serverHello.payload)
        if (verifyCertificates) {
            await verifyNoiseCertificateChain(certificate, serverStatic, this.trustedRootCa)
            this.logger.trace('noise certificate chain verified')
        }
        this.serverStaticKey = serverStatic

        const encryptedClientStatic = handshake.encrypt(clientStaticKeyPair.pubKey)
        handshake.mixIntoKey(await X25519.scalarMult(clientStaticKeyPair.privKey, serverEphemeral))
        const encryptedPayload = handshake.encrypt(payload)

        const clientFinish = proto.HandshakeMessage.encode({
            clientFinish: {
                static: encryptedClientStatic,
                payload: encryptedPayload
            }
        }).finish()
        await this.sendHandshakeFrame(clientFinish)
        this.logger.trace('noise full handshake client finish sent')
        return handshake.finish()
    }

    private async fullHandshakePq(
        clientStaticKeyPair: SignalKeyPair,
        ephemeralKeyPair: SignalKeyPair,
        payload: Uint8Array,
        protocolHeader: Uint8Array,
        verifyCertificates: boolean
    ): Promise<WaNoiseSocket> {
        this.logger.trace('noise pq full handshake: send XXkem-FS client hello')
        const handshake = new WaNoiseHandshake()
        handshake.start(NOISE_XXKEM_FS_NAME, protocolHeader)
        handshake.authenticate(ephemeralKeyPair.pubKey)

        const clientHello = proto.HandshakeMessage.encode({
            clientHello: {
                ephemeral: ephemeralKeyPair.pubKey,
                pqMode: proto.HandshakeMessage.HandshakePqMode.XXKEM_FS
            }
        }).finish()

        const serverHello = await this.sendAndReceiveHandshakeFrame(clientHello)
        return this.continueFullHandshakePq(
            handshake,
            serverHello,
            clientStaticKeyPair,
            ephemeralKeyPair,
            payload,
            verifyCertificates
        )
    }

    private async resumeHandshakePq(
        serverStaticKey: Uint8Array,
        serverMlkem512PublicKey: Uint8Array,
        clientStaticKeyPair: SignalKeyPair,
        ephemeralKeyPair: SignalKeyPair,
        payload: Uint8Array,
        protocolHeader: Uint8Array,
        verifyCertificates: boolean
    ): Promise<WaNoiseSocket> {
        const resumeResult = await this.tryResumeHandshakeWithIkPq(
            serverStaticKey,
            serverMlkem512PublicKey,
            clientStaticKeyPair,
            ephemeralKeyPair,
            payload,
            protocolHeader
        )
        if (resumeResult.socket) {
            return resumeResult.socket
        }
        this.logger.debug('noise pq resume handshake fallback to XXkem-FSfallback')
        return this.resumeHandshakeWithFallbackPq(
            clientStaticKeyPair,
            ephemeralKeyPair,
            payload,
            protocolHeader,
            resumeResult.serverHelloFrame,
            verifyCertificates
        )
    }

    private async tryResumeHandshakeWithIkPq(
        serverStaticKey: Uint8Array,
        serverMlkem512PublicKey: Uint8Array,
        clientStaticKeyPair: SignalKeyPair,
        ephemeralKeyPair: SignalKeyPair,
        payload: Uint8Array,
        protocolHeader: Uint8Array
    ): Promise<
        | { readonly socket: WaNoiseSocket; readonly serverHelloFrame: null }
        | { readonly socket: null; readonly serverHelloFrame: Uint8Array }
    > {
        this.logger.trace('noise pq resume handshake: send IKkem-FS client hello')
        const handshake = new WaNoiseHandshake()
        handshake.start(NOISE_IKKEM_FS_NAME, protocolHeader)
        handshake.authenticate(serverStaticKey)
        handshake.authenticate(ephemeralKeyPair.pubKey)

        const { ciphertext: ct1, sharedSecret: ss1 } = kem512Encapsulate(serverMlkem512PublicKey)
        handshake.authenticate(ct1)
        handshake.mixIntoKey(ss1)

        const clientKemEphemeral = await generateKem512KeyPair()
        const { tlv: extendedEphemeral, hashPayload } = encodePqIkClientEphemeralTlv(
            clientKemEphemeral.pubKey
        )
        handshake.authenticate(hashPayload)

        const [es, ss] = await Promise.all([
            X25519.scalarMult(ephemeralKeyPair.privKey, serverStaticKey),
            X25519.scalarMult(clientStaticKeyPair.privKey, serverStaticKey)
        ])

        handshake.mixIntoKey(es)
        const encryptedCombined = handshake.encrypt(
            concatBytes([clientStaticKeyPair.pubKey, payload])
        )
        handshake.mixIntoKey(ss)

        const clientHello = proto.HandshakeMessage.encode({
            clientHello: {
                ephemeral: ephemeralKeyPair.pubKey,
                payload: encryptedCombined,
                extendedCiphertext: encodePqIkClientCiphertextTlv(ct1),
                extendedEphemeral,
                pqMode: proto.HandshakeMessage.HandshakePqMode.IKKEM_FS
            }
        }).finish()

        const serverHelloFrame = await this.sendAndReceiveHandshakeFrame(clientHello)
        const parsed = proto.HandshakeMessage.decode(serverHelloFrame)
        const serverHello = parsed.serverHello
        if (!serverHello) {
            throw new Error('noise pq resume handshake missing serverHello')
        }
        if (serverHello.static && serverHello.static.length > 0) {
            return { socket: null, serverHelloFrame }
        }

        if (!serverHello.ephemeral) {
            throw new Error('noise pq resume handshake missing server ephemeral')
        }
        if (!serverHello.extendedCiphertext) {
            throw new Error('noise pq resume handshake missing server extendedCiphertext')
        }
        if (!serverHello.payload) {
            throw new Error('noise pq resume handshake missing server payload')
        }

        const serverEphemeral = serverHello.ephemeral
        handshake.authenticate(serverEphemeral)

        const ct2 = decodePqIkServerCiphertextTlv(serverHello.extendedCiphertext)
        const ss2 = kem512Decapsulate(clientKemEphemeral.privKey, ct2)
        handshake.authenticate(ct2)
        handshake.mixIntoKey(ss2)

        const [ee, se] = await Promise.all([
            X25519.scalarMult(ephemeralKeyPair.privKey, serverEphemeral),
            X25519.scalarMult(clientStaticKeyPair.privKey, serverEphemeral)
        ])
        handshake.mixIntoKey(ee)
        handshake.mixIntoKey(se)

        handshake.decrypt(serverHello.payload)
        this.serverStaticKey = serverStaticKey
        this.serverMlkem512PublicKey = serverMlkem512PublicKey
        this.logger.debug('noise pq resume handshake successful without fallback')
        return { socket: handshake.finish(), serverHelloFrame: null }
    }

    private async resumeHandshakeWithFallbackPq(
        clientStaticKeyPair: SignalKeyPair,
        ephemeralKeyPair: SignalKeyPair,
        payload: Uint8Array,
        protocolHeader: Uint8Array,
        serverHelloFrame: Uint8Array,
        verifyCertificates: boolean
    ): Promise<WaNoiseSocket> {
        const fallback = new WaNoiseHandshake()
        fallback.start(NOISE_XXKEM_FS_FALLBACK_NAME, protocolHeader)
        fallback.authenticate(ephemeralKeyPair.pubKey)
        return this.continueFullHandshakePq(
            fallback,
            serverHelloFrame,
            clientStaticKeyPair,
            ephemeralKeyPair,
            payload,
            verifyCertificates
        )
    }

    private async continueFullHandshakePq(
        handshake: WaNoiseHandshake,
        serverHelloFrame: Uint8Array,
        clientStaticKeyPair: SignalKeyPair,
        ephemeralKeyPair: SignalKeyPair,
        payload: Uint8Array,
        verifyCertificates: boolean
    ): Promise<WaNoiseSocket> {
        this.logger.trace('noise continue pq full handshake')
        const parsed = proto.HandshakeMessage.decode(serverHelloFrame)
        const serverHello = parsed.serverHello
        if (!serverHello?.ephemeral || !serverHello.static || !serverHello.payload) {
            throw new Error('noise pq full handshake missing server hello fields')
        }

        const serverEphemeral = serverHello.ephemeral
        handshake.authenticate(serverEphemeral)
        handshake.mixIntoKey(await X25519.scalarMult(ephemeralKeyPair.privKey, serverEphemeral))

        const serverStatic = handshake.decrypt(serverHello.static)
        handshake.mixIntoKey(await X25519.scalarMult(ephemeralKeyPair.privKey, serverStatic))

        const decryptedPayload = handshake.decrypt(serverHello.payload)
        const { serverMlkem512PublicKey, certificateChain } =
            parsePqServerHelloPayload(decryptedPayload)
        if (verifyCertificates) {
            await verifyNoiseCertificateChain(certificateChain, serverStatic, this.trustedRootCa)
            this.logger.trace('noise pq certificate chain verified')
        }
        this.serverStaticKey = serverStatic
        this.serverMlkem512PublicKey = serverMlkem512PublicKey

        const { ciphertext, sharedSecret } = kem512Encapsulate(serverMlkem512PublicKey)
        handshake.authenticate(ciphertext)
        handshake.mixIntoKey(sharedSecret)

        const encryptedClientStatic = handshake.encrypt(clientStaticKeyPair.pubKey)
        handshake.mixIntoKey(await X25519.scalarMult(clientStaticKeyPair.privKey, serverEphemeral))
        const encryptedPayload = handshake.encrypt(payload)

        const clientFinish = proto.HandshakeMessage.encode({
            clientFinish: {
                static: encryptedClientStatic,
                payload: encryptedPayload,
                extendedCiphertext: ciphertext
            }
        }).finish()
        await this.sendHandshakeFrame(clientFinish)
        this.logger.trace('noise pq full handshake client finish sent')
        return handshake.finish()
    }

    private async sendHandshakeFrame(frame: Uint8Array): Promise<void> {
        const codec = this.frameCodec
        if (!codec) {
            throw new Error('noise frame codec is not initialized')
        }
        this.logger.trace('noise send handshake frame', { byteLength: frame.byteLength })
        await this.sendWire(codec.encodeFrame(frame))
    }

    private async sendAndReceiveHandshakeFrame(frame: Uint8Array): Promise<Uint8Array> {
        await this.sendHandshakeFrame(frame)
        return this.waitHandshakeFrame()
    }

    private async waitHandshakeFrame(): Promise<Uint8Array> {
        if (this.closedError) {
            throw this.closedError
        }
        const queued =
            this.handshakeInboxHead < this.handshakeInbox.length
                ? this.handshakeInbox[this.handshakeInboxHead++]
                : undefined
        if (queued) {
            if (this.handshakeInboxHead === this.handshakeInbox.length) {
                this.handshakeInbox.length = this.handshakeInboxHead = 0
            }
            this.logger.trace('noise handshake frame consumed from queue')
            return queued
        }
        this.logger.trace('noise waiting handshake frame')
        return new Promise<Uint8Array>((resolve, reject) => {
            if (this.closedError) {
                reject(this.closedError)
                return
            }
            const waiter = (frame: Uint8Array): void => {
                clearTimeout(timeout)
                resolve(frame)
            }
            const timeout = setTimeout(() => {
                if (this.handshakeWaiter === waiter) {
                    this.handshakeWaiter = null
                    this.handshakeRejecter = null
                }
                reject(
                    new Error(
                        `noise handshake frame timeout after ${this.handshakeFrameTimeoutMs}ms`
                    )
                )
            }, this.handshakeFrameTimeoutMs)
            timeout.unref?.()
            this.handshakeWaiter = waiter
            this.handshakeRejecter = (error) => {
                clearTimeout(timeout)
                reject(error)
            }
        }).catch((error) => {
            throw toError(error)
        })
    }

    // eslint-disable-next-line @typescript-eslint/require-await
    private async decodeBufferedPostHandshakeFrames(): Promise<void> {
        if (!this.noiseSocket || this.handshakeInboxHead >= this.handshakeInbox.length) {
            return
        }
        this.logger.debug('decoding buffered post-handshake frames', {
            count: this.handshakeInbox.length - this.handshakeInboxHead
        })
        const start = this.handshakeInboxHead
        const frames = this.handshakeInbox.slice(start)
        if (frames.length > 0) {
            const decrypted = this.decryptFramesBatch(this.noiseSocket, frames)
            for (let i = 0; i < decrypted.length; i++) {
                this.pendingDecryptedFrames.push(decrypted[i])
            }
        }
        this.handshakeInbox.length = this.handshakeInboxHead = 0
    }
}
