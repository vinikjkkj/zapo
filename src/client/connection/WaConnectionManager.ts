import type { WaAuthCredentials } from '@auth/types'
import type { WaAuthClient } from '@auth/WaAuthClient'
import type { WaPassiveTasksCoordinator } from '@client/coordinators/WaPassiveTasksCoordinator'
import type { WaClientOptions } from '@client/types'
import type { Logger } from '@infra/log/types'
import type { WaMediaConn } from '@media/types'
import { WA_DEFAULTS } from '@protocol/constants'
import type { WaKeepAlive } from '@transport/keepalive/WaKeepAlive'
import type { WaNodeOrchestrator } from '@transport/node/WaNodeOrchestrator'
import type { WaNodeTransport } from '@transport/node/WaNodeTransport'
import { WaComms } from '@transport/WaComms'
import { toError } from '@util/primitives'

interface WaConnectionManagerOptions {
    readonly logger: Logger
    readonly options: Readonly<WaClientOptions>
    readonly authClient: WaAuthClient
    readonly keepAlive: WaKeepAlive
    readonly nodeOrchestrator: WaNodeOrchestrator
    readonly nodeTransport: WaNodeTransport
    readonly getPassiveTasks: () => WaPassiveTasksCoordinator | null
    readonly clearStoredCredentials: () => Promise<void>
    readonly onPostPairReconnected: () => void
    /** The client had a socket and a failed restart left it with none, without a close of its own. */
    readonly onCommsLost?: () => void
}

interface LoginSuccessWait {
    readonly wait: Promise<void>
    /** Starts the deadline; a `success` that already arrived stands. */
    readonly arm: (timeoutMs: number) => void
    readonly cancel: () => void
}

interface RestartedComms {
    readonly loggedIn: LoginSuccessWait
    readonly comms: WaComms | null
}

interface LoginSuccessWaiter {
    resolve: () => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout> | null
}

export class WaConnectionManager {
    private readonly logger: Logger
    private readonly options: Readonly<WaClientOptions>
    private readonly authClient: WaAuthClient
    private readonly keepAlive: WaKeepAlive
    private readonly nodeOrchestrator: WaNodeOrchestrator
    private readonly nodeTransport: WaNodeTransport
    private readonly getPassiveTasks: () => WaPassiveTasksCoordinator | null
    private readonly clearStoredCredentialsCallback: () => Promise<void>
    private readonly onPostPairReconnected: () => void
    private readonly onCommsLost: () => void
    private comms: WaComms | null
    private clockSkewMs: number | null
    private mediaConnCache: WaMediaConn | null
    private connectPromise: Promise<void> | null
    private pairingReconnectPromise: Promise<void> | null
    private pairRestartTimer: ReturnType<typeof setTimeout> | null
    private frameHandler: ((frame: Uint8Array) => Promise<void>) | null
    private pendingComms: WaComms | null
    private lifecycleGeneration: number
    private lifecycleQueue: Promise<void>
    private readonly loginSuccessWaiters = new Set<LoginSuccessWaiter>()

    public constructor(options: WaConnectionManagerOptions) {
        this.logger = options.logger
        this.options = options.options
        this.authClient = options.authClient
        this.keepAlive = options.keepAlive
        this.nodeOrchestrator = options.nodeOrchestrator
        this.nodeTransport = options.nodeTransport
        this.getPassiveTasks = options.getPassiveTasks
        this.clearStoredCredentialsCallback = options.clearStoredCredentials
        this.onPostPairReconnected = options.onPostPairReconnected
        this.onCommsLost = options.onCommsLost ?? (() => undefined)
        this.comms = null
        this.clockSkewMs = null
        this.mediaConnCache = null
        this.connectPromise = null
        this.pairingReconnectPromise = null
        this.pairRestartTimer = null
        this.frameHandler = null
        this.pendingComms = null
        this.lifecycleGeneration = 0
        this.lifecycleQueue = Promise.resolve()
    }

    public async connect(frameHandler: (frame: Uint8Array) => Promise<void>): Promise<void> {
        if (this.connectPromise) {
            this.logger.trace('wa client connect already in-flight')
            return this.connectPromise
        }

        this.frameHandler = frameHandler
        const lifecycleGeneration = this.nextLifecycleGeneration()
        const operation = this.runLifecycleOperation(async () => {
            await this.connectInternal(frameHandler, lifecycleGeneration)
        })
        const promise = operation.finally(() => {
            if (this.connectPromise === promise) {
                this.connectPromise = null
            }
        })
        this.connectPromise = promise
        return this.connectPromise
    }

    /**
     * Starts the post-pairing restart window: the server ends the unregistered connection
     * itself (`stream:error` 515, as WA Web waits for), so the socket stays open until that
     * signal, a server close, or the fallback timer, whichever comes first.
     */
    public awaitServerRestartAfterPairing(): void {
        const comms = this.comms
        if (!comms) {
            this.logger.trace('pairing restart wait skipped: no active comms')
            return
        }
        this.clearPairRestartTimer()
        this.logger.debug('wa client waiting for server restart after pairing', {
            fallbackMs: WA_DEFAULTS.PAIRING_RESTART_WAIT_MS
        })
        this.pairRestartTimer = setTimeout(
            () => this.startPairRestart('fallback_timeout'),
            WA_DEFAULTS.PAIRING_RESTART_WAIT_MS
        )
        comms.holdForServerRestart(() => this.startPairRestart('socket_closed'))
    }

    /**
     * Claims a `stream:error` 515 for the post-pairing restart. Returns `true` while the
     * window is open or its restart is running, so the generic force-login path must skip it.
     */
    public handleServerRestartRequest(): boolean {
        if (this.pairRestartTimer) {
            this.startPairRestart('stream_error_515')
            return true
        }
        return this.pairingReconnectPromise !== null
    }

    /**
     * Replaces the socket with a fresh login under the current credentials and resolves once
     * the server's `success` for it is in. No connection events are emitted.
     *
     * @throws when there is no active connection, the login fails, or no `success` arrives
     * in time.
     */
    public async restartComms(): Promise<void> {
        const lifecycleGeneration = this.nextLifecycleGeneration()
        const { loggedIn, comms } = await this.runLifecycleOperation(() =>
            this.restartCommsInternal(lifecycleGeneration)
        )
        try {
            await loggedIn.wait
        } catch (error) {
            await this.discardReplacement(comms)
            throw error
        }
    }

    /** Drops a replacement socket whose login did not complete, unless a newer one took its place. */
    private discardReplacement(comms: WaComms | null): Promise<void> {
        return this.runLifecycleOperation(async () => {
            if (!comms || this.comms !== comms) {
                return
            }
            this.keepAlive.stop()
            this.nodeOrchestrator.clearPending(new Error('login did not complete'))
            this.clearCommsBinding(comms)
            await this.stopCommsQuietly(
                comms,
                'failed to stop the replacement after a login timeout'
            )
            this.onCommsLost()
        })
    }

    /** Called when the `success` stanza that closes a login is received. */
    public markLoginSuccess(): void {
        for (const waiter of this.loginSuccessWaiters) {
            clearTimeout(waiter.timer ?? undefined)
            waiter.resolve()
        }
        this.loginSuccessWaiters.clear()
    }

    public async disconnect(): Promise<void> {
        this.rejectLoginSuccessWaiters(new Error('client disconnected'))
        this.clearPairRestartTimer()
        const lifecycleGeneration = this.nextLifecycleGeneration()
        this.invalidatePendingComms('failed to stop pending comms during disconnect')
        await this.runLifecycleOperation(async () => {
            await this.disconnectInternal(lifecycleGeneration)
        })
    }

    public async clearStoredCredentials(): Promise<void> {
        await this.clearStoredCredentialsCallback()
    }

    public isConnected(): boolean {
        return !!(this.comms && this.comms.getCommsState().connected)
    }

    public getComms(): WaComms | null {
        return this.comms
    }

    public getClockSkewMs(): number | null {
        return this.clockSkewMs
    }

    public getMediaConnCache(): WaMediaConn | null {
        return this.mediaConnCache
    }

    public setMediaConnCache(value: WaMediaConn | null): void {
        this.mediaConnCache = value
    }

    public updateClockSkewFromSuccess(serverUnixSeconds: number): void {
        const serverMs = serverUnixSeconds * 1000
        const nowMs = Date.now()
        this.clockSkewMs = serverMs - nowMs
        this.logger.debug('updated clock skew from success', {
            serverUnixSeconds,
            clockSkewMs: this.clockSkewMs
        })
    }

    public setClockSkewMs(clockSkewMs: number, source: string): void {
        if (!Number.isFinite(clockSkewMs)) {
            return
        }
        const previous = this.clockSkewMs
        this.clockSkewMs = clockSkewMs
        if (previous === null || Math.abs(previous - clockSkewMs) >= 1_000) {
            this.logger.debug('clock skew updated', { source, clockSkewMs, previous })
        }
    }

    private async connectInternal(
        frameHandler: (frame: Uint8Array) => Promise<void>,
        lifecycleGeneration: number
    ): Promise<void> {
        this.assertLifecycleCurrent(lifecycleGeneration, 'connect')

        if (this.comms || this.pendingComms) {
            this.logger.trace('wa client connect skipped: comms already created')
            return
        }

        this.logger.debug('wa client connect start')
        let credentials = await this.authClient.loadOrCreateCredentials()
        this.assertLifecycleCurrent(lifecycleGeneration, 'connect')

        try {
            await this.startCommsWithCredentials(credentials, frameHandler, lifecycleGeneration)
        } catch (error) {
            if (this.isLifecycleSupersededError(error)) {
                throw error
            }

            if (credentials.routingInfo) {
                this.logger.warn(
                    'connect failed with routing info, retrying without routing info',
                    {
                        message: toError(error).message
                    }
                )
                await this.disconnectInternal(lifecycleGeneration)
                this.assertLifecycleCurrent(lifecycleGeneration, 'connect')
                credentials = await this.authClient.clearRoutingInfo()
                this.assertLifecycleCurrent(lifecycleGeneration, 'connect')
                await this.startCommsWithCredentials(credentials, frameHandler, lifecycleGeneration)
            } else {
                await this.disconnectInternal(lifecycleGeneration)
                throw error
            }
        }

        this.assertLifecycleCurrent(lifecycleGeneration, 'connect')
        this.logger.info('wa client connected')
    }

    private startPairRestart(trigger: string): void {
        if (!this.pairRestartTimer) {
            return
        }
        this.clearPairRestartTimer()
        this.logger.debug('wa client restarting after pairing', { trigger })
        void this.reconnectAsRegisteredAfterPairing().catch((error) => {
            if (this.isLifecycleSupersededError(error)) {
                this.logger.trace('pairing reconnect canceled by newer lifecycle')
                return
            }
            this.logger.warn('failed to reconnect after pairing', {
                meJid: this.authClient.getCurrentCredentials()?.meJid,
                message: toError(error).message
            })
        })
    }

    private clearPairRestartTimer(): void {
        if (!this.pairRestartTimer) {
            return
        }
        clearTimeout(this.pairRestartTimer)
        this.pairRestartTimer = null
    }

    private async reconnectAsRegisteredAfterPairing(): Promise<void> {
        if (this.pairingReconnectPromise) {
            this.logger.trace('pairing reconnect already in-flight')
            return this.pairingReconnectPromise
        }

        const operation = this.runLifecycleOperation(async () => {
            await this.reconnectAsRegisteredAfterPairingInternal()
        })
        const promise = operation.finally(() => {
            if (this.pairingReconnectPromise === promise) {
                this.pairingReconnectPromise = null
            }
        })
        this.pairingReconnectPromise = promise
        return this.pairingReconnectPromise
    }

    private async reconnectAsRegisteredAfterPairingInternal(): Promise<void> {
        const frameHandler = this.frameHandler
        if (!frameHandler) {
            throw new Error('pairing reconnect requires an active frame handler')
        }

        const credentials = this.authClient.getCurrentCredentials()
        if (!credentials?.meJid) {
            this.logger.trace('pairing reconnect skipped: still unregistered')
            return
        }

        const currentComms = this.comms
        if (!currentComms) {
            this.logger.trace('pairing reconnect skipped: no active comms')
            return
        }

        const lifecycleGeneration = this.nextLifecycleGeneration()
        this.assertLifecycleCurrent(lifecycleGeneration, 'pairing reconnect')

        this.logger.info('pairing completed, restarting comms as registered')
        await this.replaceComms({
            currentComms,
            credentials,
            frameHandler,
            lifecycleGeneration,
            context: 'pairing reconnect',
            stopWarning: 'failed to stop pre-registration comms',
            pendingError: 'restarting comms after pairing'
        })

        this.onPostPairReconnected()
    }

    /**
     * Swaps the socket and returns the wait for its `success`. The wait is registered before
     * the new login starts, so a `success` is never missed, and its deadline starts once the
     * replacement is connected, not while the old socket is still stopping.
     */
    private async restartCommsInternal(lifecycleGeneration: number): Promise<RestartedComms> {
        this.assertLifecycleCurrent(lifecycleGeneration, 'comms restart')
        const frameHandler = this.frameHandler
        const currentComms = this.comms
        const credentials = this.authClient.getCurrentCredentials()
        if (!frameHandler || !currentComms || !credentials?.meJid) {
            throw new Error('comms restart requires an active, registered connection')
        }

        this.logger.info('restarting comms with a fresh login')
        const loggedIn = this.waitForLoginSuccess()
        loggedIn.wait.catch(() => undefined)
        try {
            await this.replaceComms({
                currentComms,
                credentials,
                frameHandler,
                lifecycleGeneration,
                context: 'comms restart',
                stopWarning: 'failed to stop comms before restart',
                pendingError: 'restarting comms with a fresh login',
                onConnected: () =>
                    loggedIn.arm(this.options.iqTimeoutMs ?? WA_DEFAULTS.IQ_TIMEOUT_MS)
            })
        } catch (error) {
            loggedIn.cancel()
            if (this.comms === null && this.isLifecycleCurrent(lifecycleGeneration)) {
                this.onCommsLost()
            }
            throw error
        }
        return { loggedIn, comms: this.comms }
    }

    private async replaceComms(input: {
        readonly currentComms: WaComms
        readonly credentials: WaAuthCredentials
        readonly frameHandler: (frame: Uint8Array) => Promise<void>
        readonly lifecycleGeneration: number
        readonly context: string
        readonly stopWarning: string
        readonly pendingError: string
        readonly onConnected?: () => void
    }): Promise<void> {
        const { currentComms, lifecycleGeneration, context } = input
        this.keepAlive.stop()
        this.nodeOrchestrator.clearPending(new Error(input.pendingError))
        this.clearCommsBinding(currentComms)
        await this.stopCommsQuietly(currentComms, input.stopWarning)
        this.assertLifecycleCurrent(lifecycleGeneration, context)

        await this.startCommsWithCredentials(
            input.credentials,
            input.frameHandler,
            lifecycleGeneration,
            input.onConnected
        )
        this.assertLifecycleCurrent(lifecycleGeneration, context)
    }

    private waitForLoginSuccess(): LoginSuccessWait {
        const waiter: LoginSuccessWaiter = {
            resolve: () => undefined,
            reject: () => undefined,
            timer: null
        }
        const wait = new Promise<void>((resolve, reject) => {
            waiter.resolve = resolve
            waiter.reject = reject
        })
        this.loginSuccessWaiters.add(waiter)
        return {
            wait,
            arm: (timeoutMs) => {
                if (!this.loginSuccessWaiters.has(waiter)) {
                    return
                }
                waiter.timer = setTimeout(() => {
                    this.loginSuccessWaiters.delete(waiter)
                    waiter.reject(new Error(`login success not received after ${timeoutMs}ms`))
                }, timeoutMs)
            },
            cancel: () => {
                clearTimeout(waiter.timer ?? undefined)
                this.loginSuccessWaiters.delete(waiter)
            }
        }
    }

    private rejectLoginSuccessWaiters(error: Error): void {
        for (const waiter of this.loginSuccessWaiters) {
            clearTimeout(waiter.timer ?? undefined)
            waiter.reject(error)
        }
        this.loginSuccessWaiters.clear()
    }

    private async disconnectInternal(lifecycleGeneration: number): Promise<void> {
        if (!this.isLifecycleCurrent(lifecycleGeneration)) {
            return
        }

        this.logger.debug('wa client disconnect start')
        this.clearPairRestartTimer()
        this.keepAlive.stop()
        this.nodeOrchestrator.clearPending(new Error('client disconnected'))
        this.clockSkewMs = null
        this.mediaConnCache = null
        this.frameHandler = null
        this.getPassiveTasks()?.resetInFlightState()

        const currentComms = this.comms
        const pendingComms = this.pendingComms
        this.pendingComms = null
        this.clearCommsBinding(currentComms ?? undefined)

        await this.authClient.clearTransientState()

        await Promise.all([
            pendingComms && pendingComms !== currentComms
                ? this.stopCommsQuietly(
                      pendingComms,
                      'failed to stop pending comms during disconnect'
                  )
                : Promise.resolve(),
            currentComms
                ? this.stopCommsQuietly(currentComms, 'failed to stop comms during disconnect')
                : Promise.resolve()
        ])

        if (this.isLifecycleCurrent(lifecycleGeneration)) {
            this.logger.debug('wa client disconnected')
        }
    }

    private async startCommsWithCredentials(
        credentials: WaAuthCredentials,
        frameHandler: (frame: Uint8Array) => Promise<void>,
        lifecycleGeneration: number,
        onConnected?: () => void
    ): Promise<void> {
        this.assertLifecycleCurrent(lifecycleGeneration, 'start comms')

        this.logger.debug('starting comms with credentials', {
            registered: credentials.meJid !== null && credentials.meJid !== undefined
        })
        const commsConfig = await this.authClient.buildCommsConfig(this.options, {
            noiseTrustedRootCa: this.options.testHooks?.noiseRootCa,
            disableNoiseCertificateChainVerification:
                this.options.dangerous?.disableNoiseCertificateChainVerification
        })
        const comms = new WaComms(commsConfig, this.logger)
        this.pendingComms = comms

        this.mediaConnCache = null
        try {
            comms.startComms(async (frame) => frameHandler(frame))
            await comms.waitForConnection(commsConfig.connectTimeoutMs)
            this.assertLifecycleCurrent(lifecycleGeneration, 'start comms')
            if (this.pendingComms !== comms) {
                throw this.createLifecycleSupersededError('start comms')
            }

            this.comms = comms
            this.pendingComms = null
            this.nodeTransport.bindComms(comms)
            this.logger.debug('comms connected')
            onConnected?.()
            comms.startHandlingRequests()

            if (credentials.meJid) {
                this.keepAlive.start()
            } else {
                this.keepAlive.stop()
            }

            const serverStaticKey = comms.getServerStaticKey()
            if (!serverStaticKey) {
                this.logger.trace('no server static key available to persist')
            } else if (!credentials.meJid) {
                this.logger.trace('skipping server static key persist while unregistered')
            } else {
                await this.authClient.persistServerStaticKey(serverStaticKey)
                this.assertLifecycleCurrent(lifecycleGeneration, 'start comms')
                this.logger.debug('persisted server static key after comms connect')
            }

            this.getPassiveTasks()?.startPassiveTasksAfterConnect()
        } catch (error) {
            if (this.pendingComms === comms) {
                this.pendingComms = null
            }
            this.clearCommsBinding(comms)
            await this.stopCommsQuietly(
                comms,
                'failed to cleanup comms after connection start failure'
            )
            if (this.isLifecycleCurrent(lifecycleGeneration)) {
                throw error
            }
            throw this.createLifecycleSupersededError('start comms')
        }
    }

    private clearCommsBinding(expectedComms?: WaComms): void {
        if (expectedComms && this.comms && this.comms !== expectedComms) {
            return
        }
        this.comms = null
        this.nodeTransport.bindComms(null)
    }

    private async stopCommsQuietly(comms: WaComms, warningMessage: string): Promise<void> {
        try {
            await comms.stopComms()
        } catch (error) {
            this.logger.warn(warningMessage, {
                message: toError(error).message
            })
        }
    }

    private nextLifecycleGeneration(): number {
        this.lifecycleGeneration += 1
        return this.lifecycleGeneration
    }

    private runLifecycleOperation<T>(operation: () => Promise<T>): Promise<T> {
        const run = this.lifecycleQueue.then(operation, operation)
        this.lifecycleQueue = run.then(
            () => undefined,
            () => undefined
        )
        return run
    }

    private invalidatePendingComms(warningMessage: string): void {
        const pendingComms = this.pendingComms
        if (!pendingComms) {
            return
        }
        this.pendingComms = null
        void this.stopCommsQuietly(pendingComms, warningMessage)
    }

    private isLifecycleCurrent(lifecycleGeneration: number): boolean {
        return this.lifecycleGeneration === lifecycleGeneration
    }

    private assertLifecycleCurrent(lifecycleGeneration: number, context: string): void {
        if (this.isLifecycleCurrent(lifecycleGeneration)) {
            return
        }
        throw this.createLifecycleSupersededError(context)
    }

    private createLifecycleSupersededError(context: string): Error {
        return new Error(`${context} superseded by newer lifecycle`)
    }

    private isLifecycleSupersededError(error: unknown): boolean {
        return toError(error).message.includes('superseded by newer lifecycle')
    }
}
