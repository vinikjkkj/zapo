import { ML_KEM_512_PUBLIC_KEY_BYTES } from '@crypto/kem/constants'
import { isMlKem512Supported } from '@crypto/kem/MlKem'
import { ConsoleLogger } from '@infra/log/ConsoleLogger'
import type { Logger } from '@infra/log/types'
import { BoundedTaskQueue, BoundedTaskQueueFullError } from '@infra/perf/BoundedTaskQueue'
import { WA_DEFAULTS } from '@protocol/constants'
import { WaNoiseSession } from '@transport/noise/WaNoiseSession'
import type { SocketCloseInfo, WaCommsConfig, WaCommsState, WaNoisePqMode } from '@transport/types'
import { WaWebSocket } from '@transport/WaWebSocket'
import { bytesToBase64UrlSafe, EMPTY_BYTES } from '@util/bytes'
import { toError } from '@util/primitives'

const WA_FRAME_HANDLER_QUEUE_MAX_SIZE = 4096
const WA_FRAME_HANDLER_MAX_CONCURRENCY = 8
const WA_FRAME_HANDLER_STALL_MS = 10_000
const WA_FRAME_HANDLER_REPEAT_STALL_MS = 1_000
const WA_PENDING_FRAMES_MAX_COUNT = 2048
const WA_PENDING_FRAMES_MAX_BYTES = 16 * 1024 * 1024

interface ConnectionWaiter {
    readonly resolve: () => void
    readonly reject: (error: Error) => void
    readonly timer: NodeJS.Timeout
}

type StanzaHandler = (payload: Uint8Array) => void | Promise<void>
type InflateFrame = (compressed: Uint8Array) => Uint8Array | Promise<Uint8Array>

/**
 * Owns the WebSocket + Noise handshake lifecycle: opens the socket, drives
 * the noise pairing/login exchange, persists routing-info/server-static
 * updates, and delivers post-handshake binary frames to the caller.
 */
export class WaComms {
    private readonly config: Readonly<
        Required<
            Pick<WaCommsConfig, 'connectTimeoutMs' | 'reconnectIntervalMs' | 'timeoutIntervalMs'>
        > &
            Omit<WaCommsConfig, 'connectTimeoutMs' | 'reconnectIntervalMs' | 'timeoutIntervalMs'>
    >
    private readonly logger: Logger
    private readonly socket: WaWebSocket
    private started: boolean
    private connected: boolean
    private handlingRequests: boolean
    private preventRetry: boolean
    private reconnectAttempts: number
    private reconnectTimer: NodeJS.Timeout | null
    private waiters: ConnectionWaiter[]
    private stanzaHandler: StanzaHandler | null
    private inflateFrame: InflateFrame | null
    private pendingFrames: Uint8Array[]
    private pendingFramesByteLength: number
    private readonly pendingFramesMaxCount: number
    private readonly pendingFramesMaxBytes: number
    private pendingFramesOverflowClosing: boolean
    private resumeInFlight: boolean
    private resumeHandshakeFailures: number
    private serverRestartHold: (() => void) | null
    /** Identifies the current connection attempt; bumped on every reset and on each new noise session. */
    private connectionGeneration: number
    private noiseSession: WaNoiseSession | null
    private lastServerStaticKey: Uint8Array | null
    /** `enable` mode only: set by a failed post-quantum handshake, cleared by the next successful connection. */
    private pqFallbackActive: boolean
    private pqUnsupportedLogged: boolean
    /** Held as a field so tests can force either runtime outcome. */
    private readonly isPqSupported: () => boolean
    private lastInboundAtMs: number
    private frameProcessingQueue: Promise<void>
    private readonly frameHandlerQueue: BoundedTaskQueue

    public constructor(config: WaCommsConfig, logger: Logger = new ConsoleLogger('info')) {
        if (!config.noise) {
            throw new Error('WaComms requires noise config')
        }
        const routedSocketConfig = this.applyRoutingInfoToSocketConfig(config)
        this.config = Object.freeze({
            ...routedSocketConfig,
            connectTimeoutMs: routedSocketConfig.connectTimeoutMs ?? 10_000,
            reconnectIntervalMs: routedSocketConfig.reconnectIntervalMs ?? 2_000,
            timeoutIntervalMs: routedSocketConfig.timeoutIntervalMs ?? 10_000
        })
        this.logger = logger
        this.socket = new WaWebSocket(
            {
                url: this.config.url,
                urls: this.config.urls,
                protocols: this.config.protocols,
                dispatcher: this.config.dispatcher,
                agent: this.config.agent,
                headers: this.config.headers,
                timeoutIntervalMs: this.config.timeoutIntervalMs,
                rawWebSocketConstructor: this.config.rawWebSocketConstructor
            },
            logger
        )
        this.socket.setHandlers({
            onOpen: async () => {
                try {
                    await this.onSocketOpened()
                } catch (error) {
                    this.connected = false
                    this.logger.error('noise handshake failed', { message: toError(error).message })
                    await this.socket.close(4003, 'noise_handshake_failed')
                }
            },
            onClose: async (info) => {
                await this.onSocketClosed(info)
            },
            // eslint-disable-next-line @typescript-eslint/require-await
            onError: async (error) => {
                this.logger.warn('socket runtime error', { message: error.message })
            },
            onMessage: (payload) => {
                this.onSocketMessage(payload)
            }
        })
        this.started = false
        this.connected = false
        this.handlingRequests = false
        this.preventRetry = false
        this.reconnectAttempts = 0
        this.reconnectTimer = null
        this.waiters = []
        this.stanzaHandler = null
        this.inflateFrame = null
        this.pendingFrames = []
        this.pendingFramesByteLength = 0
        this.pendingFramesMaxCount = WA_PENDING_FRAMES_MAX_COUNT
        this.pendingFramesMaxBytes = WA_PENDING_FRAMES_MAX_BYTES
        this.pendingFramesOverflowClosing = false
        this.resumeInFlight = false
        this.resumeHandshakeFailures = 0
        this.serverRestartHold = null
        this.connectionGeneration = 0
        this.noiseSession = null
        this.lastServerStaticKey = null
        this.pqFallbackActive = false
        this.pqUnsupportedLogged = false
        this.isPqSupported = isMlKem512Supported
        this.lastInboundAtMs = 0
        this.frameProcessingQueue = Promise.resolve()
        this.frameHandlerQueue = new BoundedTaskQueue(
            WA_FRAME_HANDLER_QUEUE_MAX_SIZE,
            WA_FRAME_HANDLER_MAX_CONCURRENCY,
            {
                afterMs: WA_FRAME_HANDLER_STALL_MS,
                repeatAfterMs: WA_FRAME_HANDLER_REPEAT_STALL_MS,
                onStall: (stalled) => {
                    this.logger.warn('frame handlers are not finishing, handling newer frames', {
                        stalled,
                        pending: this.frameHandlerQueue.pending()
                    })
                }
            }
        )
    }

    private applyRoutingInfoToSocketConfig(config: WaCommsConfig): WaCommsConfig {
        const routingInfo = config.noise.routingInfo
        if (!routingInfo || routingInfo.byteLength === 0) {
            return config
        }
        const edValue = bytesToBase64UrlSafe(routingInfo)
        const appendEd = (url: string): string => {
            try {
                const parsed = new URL(url)
                if (!parsed.searchParams.has('ED')) {
                    parsed.searchParams.set('ED', edValue)
                }
                return parsed.toString()
            } catch {
                if (url.includes('ED=')) {
                    return url
                }
                const separator = url.includes('?') ? '&' : '?'
                return `${url}${separator}ED=${encodeURIComponent(edValue)}`
            }
        }
        const cookieHeader = this.withStickyRoutingCookie(config.headers)
        return {
            ...config,
            headers: cookieHeader,
            url: config.url ? appendEd(config.url) : config.url,
            urls: config.urls
                ? config.urls.map((entry) => appendEd(entry))
                : config.url
                  ? undefined
                  : WA_DEFAULTS.CHAT_SOCKET_URLS.map((entry) => appendEd(entry))
        }
    }

    /** @throws before opening any socket when `pqMode` is `'enforce'` and ML-KEM-512 is unavailable. */
    public startComms(handleStanza: StanzaHandler, inflateFrame?: InflateFrame): void {
        if (this.config.noise.pqMode === 'enforce' && !this.isPqSupported()) {
            throw new Error(
                'post-quantum noise is enforced but ML-KEM-512 is unavailable in this runtime (needs Node >= 24.7)'
            )
        }
        this.logger.debug('comms start requested')
        this.stanzaHandler = handleStanza
        this.inflateFrame = inflateFrame ?? null
        this.clearPendingFrames()
        this.pendingFramesOverflowClosing = false
        this.started = true
        this.preventRetry = false
        this.connected = this.socket.isOpen()
        this.handlingRequests = false
        this.frameProcessingQueue = Promise.resolve()
        this.clearReconnectTimer()
        void this.openSocket(false)
    }

    public async waitForConnection(timeoutMs = this.config.connectTimeoutMs): Promise<void> {
        if (!this.started) {
            throw new Error('comms not started')
        }
        if (this.connected) {
            this.logger.trace('comms waitForConnection immediate success')
            return
        }
        this.logger.debug('comms waiting for connection', { timeoutMs })

        return new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.removeWaiter(reject)
                reject(new Error(`comms connection timeout after ${timeoutMs}ms`))
            }, timeoutMs)

            this.waiters.push({
                resolve,
                reject,
                timer
            })
        })
    }

    public startHandlingRequests(): void {
        this.handlingRequests = true
        this.logger.debug('comms request handling enabled')
        this.frameProcessingQueue = this.frameProcessingQueue.then(
            () => this.flushPendingFrames(),
            () => this.flushPendingFrames()
        )
    }

    public async stopComms(): Promise<void> {
        this.logger.debug('comms stop requested')
        this.resetConnectionState({
            started: false,
            connected: false,
            handlingRequests: false,
            preventRetry: true,
            resumeInFlight: false,
            clearHandlers: true,
            rejectWaitersError: new Error('comms stopped')
        })
        await this.socket.close(1000, 'stop_comms')
    }

    /**
     * Hands the next socket close to `onClosed` instead of scheduling a reconnect, so the
     * caller can restart with new credentials. Dropped by any stop, resume or prevent-retry.
     */
    public holdForServerRestart(onClosed: () => void): void {
        this.serverRestartHold = onClosed
    }

    public async closeSocketAndResume(): Promise<void> {
        if (!this.started || this.preventRetry) {
            this.logger.debug('comms resume skipped: comms stopped or retry disabled')
            return
        }
        if (this.resumeInFlight) {
            this.logger.debug('comms resume skipped: already in flight')
            return
        }
        this.logger.debug('comms close socket and resume requested')
        this.resetConnectionState({
            started: true,
            connected: false,
            handlingRequests: this.handlingRequests,
            preventRetry: false,
            resumeInFlight: true,
            resetResumeHandshakeFailures: false
        })
        await this.socket.close(1000, 'resume_socket')
        if (!this.resumeInFlight) {
            this.logger.debug('comms resume cancelled while closing socket')
            return
        }
        this.resumeInFlight = false
        void this.openSocket(true)
    }

    public async closeSocketAndPreventRetry(): Promise<void> {
        this.logger.warn('comms close socket and prevent retry requested')
        this.resetConnectionState({
            started: false,
            connected: false,
            handlingRequests: false,
            preventRetry: true,
            resumeInFlight: false,
            rejectWaitersError: new Error('socket closed and retry disabled')
        })
        await this.socket.close(1000, 'prevent_retry')
    }

    public async sendFrame(payload: Uint8Array): Promise<void> {
        const session = this.noiseSession
        if (!session) {
            throw new Error('noise session not ready')
        }
        const wire = await session.encryptFrame(payload)
        if (session !== this.noiseSession) {
            throw new Error('noise session replaced during send')
        }
        await this.socket.send(wire)
    }

    /** Timestamp (`Date.now()` ms) of the last raw payload received from the socket; `0` before any inbound. */
    public getLastInboundAtMs(): number {
        return this.lastInboundAtMs
    }

    public getCommsState(): Readonly<WaCommsState> {
        return {
            started: this.started,
            connected: this.connected,
            handlingRequests: this.handlingRequests,
            reconnectAttempts: this.reconnectAttempts
        }
    }

    public getServerStaticKey(): Uint8Array | null {
        if (this.noiseSession) {
            const current = this.noiseSession.getServerStaticKey()
            if (current) {
                this.lastServerStaticKey = current
                return current
            }
        }
        return this.lastServerStaticKey
    }

    private async openSocket(isReconnect: boolean): Promise<void> {
        if (!this.started || this.preventRetry) {
            this.logger.trace('comms openSocket skipped', {
                started: this.started,
                preventRetry: this.preventRetry
            })
            return
        }
        if (this.socket.isOpen() || this.socket.isConnecting()) {
            this.logger.trace('comms openSocket skipped: socket already open/connecting')
            return
        }
        if (isReconnect) {
            this.reconnectAttempts += 1
            if (
                this.config.maxReconnectAttempts !== null &&
                this.config.maxReconnectAttempts !== undefined &&
                this.reconnectAttempts > this.config.maxReconnectAttempts
            ) {
                this.preventRetry = true
                this.started = false
                this.drainWaiters((waiter) =>
                    waiter.reject(new Error('max reconnect attempts reached'))
                )
                return
            }
        }

        try {
            this.logger.debug('comms opening websocket', { isReconnect })
            await this.socket.open()
        } catch (error) {
            this.connected = false
            if (!this.preventRetry && this.started) {
                this.scheduleReconnect()
            }
            this.logger.warn('socket open failed', { message: toError(error).message })
        }
    }

    // eslint-disable-next-line @typescript-eslint/require-await
    private async onSocketClosed(info: SocketCloseInfo): Promise<void> {
        this.connected = false
        this.noiseSession?.onSocketClosed(new Error(`socket closed (${info.code}:${info.reason})`))
        this.noiseSession = null
        this.clearPendingFrames()
        this.pendingFramesOverflowClosing = false
        if (!this.started || this.preventRetry) {
            this.logger.trace('comms socket close ignored for reconnect', {
                started: this.started,
                preventRetry: this.preventRetry
            })
            return
        }
        if (this.resumeInFlight) {
            this.logger.trace('comms socket close while resume in-flight')
            return
        }
        const onServerRestart = this.serverRestartHold
        if (onServerRestart) {
            this.serverRestartHold = null
            this.logger.debug('comms socket closed by server while held for restart', {
                code: info.code,
                reason: info.reason
            })
            onServerRestart()
            return
        }
        this.scheduleReconnect()
        this.logger.info('socket closed, scheduling reconnect', {
            code: info.code,
            reason: info.reason,
            reconnectAfterMs: this.config.reconnectIntervalMs,
            reconnectAttempts: this.reconnectAttempts
        })
    }

    private onSocketMessage(payload: Uint8Array): void {
        this.lastInboundAtMs = Date.now()
        const session = this.noiseSession
        this.frameProcessingQueue = this.frameProcessingQueue.then(
            () => this.processSocketPayload(session, payload),
            () => this.processSocketPayload(session, payload)
        )
    }

    /** `session` is the one current when the payload arrived; a payload never feeds a later session. */
    private async processSocketPayload(
        session: WaNoiseSession | null,
        payload: Uint8Array
    ): Promise<void> {
        if (session !== this.noiseSession) {
            this.logger.trace('socket payload dropped: noise session replaced', {
                byteLength: payload.byteLength
            })
            return
        }
        if (!session) {
            const context = {
                byteLength: payload.byteLength,
                started: this.started,
                preventRetry: this.preventRetry,
                resumeInFlight: this.resumeInFlight
            }
            if (!this.started || this.preventRetry || this.resumeInFlight) {
                this.logger.debug('socket payload dropped: comms is tearing down', context)
            } else {
                this.logger.warn('socket payload dropped: no active noise session', context)
            }
            return
        }
        try {
            const frames = await session.pushWireChunk(payload)
            this.routeDecodedFrames(frames)
        } catch (error) {
            if (session !== this.noiseSession) {
                this.logger.trace('noise decode failure ignored: noise session replaced')
                return
            }
            const normalized = toError(error)
            this.logger.error('failed to decode noise frame', { message: normalized.message })
            if (!this.started || this.preventRetry || this.resumeInFlight) {
                return
            }
            this.logger.warn('resuming socket after noise decode failure')
            void this.closeSocketAndResume().catch((resumeError) => {
                this.logger.warn('failed to resume socket after noise decode failure', {
                    message: toError(resumeError).message
                })
            })
        }
    }

    private async onDecodedFrame(payload: Uint8Array): Promise<void> {
        if (!this.stanzaHandler) {
            return
        }
        if (!this.handlingRequests) {
            this.logger.trace('comms frame queued until request handling starts', {
                byteLength: payload.byteLength
            })
            this.tryQueuePendingFrames([payload], 'decoded_frame')
            return
        }
        try {
            const frame = this.inflateFrame ? await this.inflateFrame(payload) : payload
            await this.stanzaHandler(frame)
        } catch (error) {
            this.logger.error('failed to handle incoming frame', {
                message: toError(error).message
            })
        }
    }

    private async onSocketOpened(): Promise<void> {
        this.logger.debug('comms socket opened, starting noise session')
        const { noiseConfig, usedResumeHandshake, usedPq } = this.buildNoiseConfigForAttempt()
        const generation = ++this.connectionGeneration
        const session = new WaNoiseSession((wire) => {
            if (generation !== this.connectionGeneration) {
                return Promise.reject(new Error('noise session replaced'))
            }
            return this.socket.send(wire)
        }, this.logger)
        this.noiseSession = session
        try {
            await session.start(noiseConfig)
        } catch (error) {
            if (generation !== this.connectionGeneration) {
                this.logger.debug('noise handshake of a replaced session ended', {
                    message: toError(error).message
                })
                return
            }
            if (usedResumeHandshake) {
                this.resumeHandshakeFailures += 1
                this.logger.warn(
                    'noise resume handshake failed, next attempt may fallback to full',
                    {
                        failures: this.resumeHandshakeFailures,
                        threshold: WA_DEFAULTS.NOISE_RESUME_FAILURES_BEFORE_FULL_HANDSHAKE
                    }
                )
            }
            if (usedPq && this.config.noise.pqMode === 'enable') {
                this.pqFallbackActive = true
                this.logger.warn('noise pq handshake failed, next attempt uses classic noise', {
                    message: toError(error).message
                })
            }
            this.noiseSession = null
            throw error
        }
        const buffered = await session.pushWireChunk(EMPTY_BYTES)
        if (generation !== this.connectionGeneration || session !== this.noiseSession) {
            this.logger.debug('noise session replaced before it was established')
            return
        }
        this.routeDecodedFrames(buffered)
        if (generation !== this.connectionGeneration || session !== this.noiseSession) {
            this.logger.debug('noise session torn down while routing its first frames')
            return
        }
        this.resumeHandshakeFailures = 0
        this.pqFallbackActive = false
        this.lastServerStaticKey = session.getServerStaticKey()
        this.connected = true
        this.reconnectAttempts = 0
        this.logger.debug('comms connected and noise session established')
        this.drainWaiters((waiter) => waiter.resolve())
    }

    // eslint-disable-next-line @typescript-eslint/require-await
    private async flushPendingFrames(): Promise<void> {
        if (!this.handlingRequests || !this.stanzaHandler || this.pendingFrames.length === 0) {
            return
        }
        this.logger.debug('flushing pending comms frames', { count: this.pendingFrames.length })
        const buffered = this.pendingFrames
        this.pendingFrames = []
        this.pendingFramesByteLength = 0
        this.routeDecodedFrames(buffered)
    }

    private routeDecodedFrames(frames: readonly Uint8Array[]): void {
        if (frames.length === 0) {
            return
        }
        if (!this.handlingRequests || !this.stanzaHandler) {
            this.logger.trace('comms frame queued until request handling starts', {
                count: frames.length
            })
            this.tryQueuePendingFrames(frames, 'decoded_batch')
            return
        }
        for (const frame of frames) {
            this.scheduleDecodedFrame(frame)
        }
    }

    private clearPendingFrames(): void {
        this.pendingFrames = []
        this.pendingFramesByteLength = 0
    }

    private tryQueuePendingFrames(frames: readonly Uint8Array[], source: string): boolean {
        if (frames.length === 0) {
            return true
        }
        let incomingBytes = 0
        for (let index = 0; index < frames.length; index += 1) {
            incomingBytes += frames[index].byteLength
        }
        const nextCount = this.pendingFrames.length + frames.length
        const nextBytes = this.pendingFramesByteLength + incomingBytes
        if (nextCount > this.pendingFramesMaxCount || nextBytes > this.pendingFramesMaxBytes) {
            this.logger.error('pending comms frame buffer overflow', {
                source,
                currentCount: this.pendingFrames.length,
                currentBytes: this.pendingFramesByteLength,
                incomingCount: frames.length,
                incomingBytes,
                maxCount: this.pendingFramesMaxCount,
                maxBytes: this.pendingFramesMaxBytes
            })
            this.clearPendingFrames()
            this.schedulePendingFramesOverflowClose()
            return false
        }
        for (let i = 0; i < frames.length; i += 1) {
            this.pendingFrames.push(frames[i])
        }
        this.pendingFramesByteLength = nextBytes
        return true
    }

    private schedulePendingFramesOverflowClose(): void {
        if (this.pendingFramesOverflowClosing || this.preventRetry) {
            return
        }
        this.pendingFramesOverflowClosing = true
        // Pending frames are intentionally bounded to prevent unbounded memory growth.
        void this.closeSocketAndPreventRetry()
            .catch((error) => {
                this.logger.warn('failed to close socket after pending frame overflow', {
                    message: toError(error).message
                })
            })
            .finally(() => {
                this.pendingFramesOverflowClosing = false
            })
    }

    private scheduleDecodedFrame(frame: Uint8Array): void {
        void this.frameHandlerQueue
            .enqueue(() => this.onDecodedFrame(frame))
            .catch((error) => {
                if (error instanceof BoundedTaskQueueFullError) {
                    if (this.resumeInFlight) {
                        this.logger.trace('frame handler queue is full, resume already in flight')
                        return
                    }
                    this.logger.warn(
                        'frame handler queue is full, resuming socket to preserve bounds',
                        {
                            pending: this.frameHandlerQueue.pending(),
                            inFlight: this.frameHandlerQueue.inFlight()
                        }
                    )
                    void this.closeSocketAndResume()
                    return
                }
                this.logger.error('failed to enqueue decoded frame handler', {
                    message: toError(error).message
                })
            })
    }

    private scheduleReconnect(): void {
        if (this.reconnectTimer) {
            this.logger.trace('reconnect already scheduled')
            return
        }
        this.logger.debug('scheduling reconnect timer', {
            intervalMs: this.config.reconnectIntervalMs
        })
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null
            void this.openSocket(true)
        }, this.config.reconnectIntervalMs)
    }

    private clearReconnectTimer(): void {
        if (!this.reconnectTimer) {
            return
        }
        clearTimeout(this.reconnectTimer)
        this.reconnectTimer = null
    }

    private removeWaiter(reject: ConnectionWaiter['reject']): void {
        for (let index = 0; index < this.waiters.length; index += 1) {
            const waiter = this.waiters[index]
            if (waiter.reject !== reject) {
                continue
            }
            clearTimeout(waiter.timer)
            this.waiters[index] = this.waiters[this.waiters.length - 1]
            this.waiters.pop()
            return
        }
    }

    private withStickyRoutingCookie(
        headers: WaCommsConfig['headers']
    ): Readonly<Record<string, string>> {
        const out: Record<string, string> = headers ? { ...headers } : {}
        const stickyCookie = out.Cookie ?? out.cookie ?? ''
        delete out.cookie
        if (stickyCookie.includes('sticky_routing=')) {
            return out
        }
        out.Cookie = stickyCookie ? `${stickyCookie}; sticky_routing=` : 'sticky_routing='
        return out
    }

    private resolvePqMode(): WaNoisePqMode | undefined {
        const pqMode = this.config.noise.pqMode
        if (!pqMode) {
            return undefined
        }
        if (!this.isPqSupported()) {
            if (!this.pqUnsupportedLogged) {
                this.pqUnsupportedLogged = true
                this.logger.warn(
                    'post-quantum noise unavailable on this runtime, using classic noise'
                )
            }
            return undefined
        }
        if (this.pqFallbackActive) {
            this.logger.debug('noise pq skipped for this attempt after a failed pq handshake')
            return undefined
        }
        return pqMode
    }

    private buildNoiseConfigForAttempt(): {
        readonly noiseConfig: WaCommsConfig['noise']
        readonly usedResumeHandshake: boolean
        readonly usedPq: boolean
    } {
        const pqMode = this.resolvePqMode()
        const hasResumeKeys =
            this.config.noise.serverStaticKey?.byteLength === 32 &&
            (!pqMode ||
                this.config.noise.serverStaticPqKey?.byteLength === ML_KEM_512_PUBLIC_KEY_BYTES)
        const usedPq = pqMode !== undefined
        if (
            hasResumeKeys &&
            this.resumeHandshakeFailures < WA_DEFAULTS.NOISE_RESUME_FAILURES_BEFORE_FULL_HANDSHAKE
        ) {
            return {
                noiseConfig: { ...this.config.noise, pqMode },
                usedResumeHandshake: true,
                usedPq
            }
        }
        if (hasResumeKeys) {
            this.logger.info('noise resume temporarily disabled after previous failure(s)', {
                failures: this.resumeHandshakeFailures
            })
        }
        return {
            noiseConfig: {
                ...this.config.noise,
                pqMode,
                serverStaticKey: undefined,
                serverStaticPqKey: undefined
            },
            usedResumeHandshake: false,
            usedPq
        }
    }

    private resetConnectionState(options: {
        readonly started: boolean
        readonly connected: boolean
        readonly handlingRequests: boolean
        readonly preventRetry: boolean
        readonly resumeInFlight: boolean
        readonly clearHandlers?: boolean
        readonly rejectWaitersError?: Error
        readonly resetResumeHandshakeFailures?: boolean
    }): void {
        this.started = options.started
        this.connected = options.connected
        this.handlingRequests = options.handlingRequests
        this.preventRetry = options.preventRetry
        this.resumeInFlight = options.resumeInFlight
        this.serverRestartHold = null
        if (options.resetResumeHandshakeFailures !== false) {
            this.resumeHandshakeFailures = 0
            this.pqFallbackActive = false
        }
        const discardedSession = this.noiseSession
        this.noiseSession = null
        this.connectionGeneration += 1
        discardedSession?.onSocketClosed(new Error('comms connection state reset'))
        this.lastInboundAtMs = 0
        this.clearPendingFrames()
        this.pendingFramesOverflowClosing = false
        if (options.clearHandlers) {
            this.stanzaHandler = null
            this.inflateFrame = null
        }
        this.clearReconnectTimer()
        if (options.rejectWaitersError) {
            const rejectWaitersError = options.rejectWaitersError
            this.drainWaiters((waiter) => waiter.reject(rejectWaitersError))
        }
    }

    private drainWaiters(drain: (waiter: ConnectionWaiter) => void): void {
        for (let index = this.waiters.length - 1; index >= 0; index -= 1) {
            const waiter = this.waiters[index]
            clearTimeout(waiter.timer)
            drain(waiter)
        }
        this.waiters.length = 0
    }
}
