import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'

import { WaConnectionManager } from '@client/connection/WaConnectionManager'
import { WaReceiptQueue } from '@client/connection/WaReceiptQueue'
import { createNoopLogger } from '@infra/log/types'
import { WA_DEFAULTS } from '@protocol/constants'
import type { WaCommsConfig } from '@transport/types'
import { WaComms } from '@transport/WaComms'

test('receipt queue enforces max size and drains in insertion order', () => {
    const queue = new WaReceiptQueue({ maxSize: 2 })

    queue.enqueue({ tag: 'receipt', attrs: { id: 'r1' } })
    queue.enqueue({ tag: 'receipt', attrs: { id: 'r2' } })
    queue.enqueue({ tag: 'receipt', attrs: { id: 'r3' } })

    const drained = queue.take()
    assert.equal(drained.length, 2)
    assert.equal(drained[0].attrs.id, 'r2')
    assert.equal(drained[1].attrs.id, 'r3')
    assert.equal(queue.size(), 0)
    assert.equal(
        queue.shouldQueue(
            { tag: 'receipt', attrs: { id: 'r4' } },
            new Error('socket closed (1006)')
        ),
        true
    )
    assert.equal(
        queue.shouldQueue({ tag: 'message', attrs: {} }, new Error('socket closed')),
        false
    )
})

test('receipt queue ignores enqueues when max size is zero', () => {
    const queue = new WaReceiptQueue({ maxSize: 0 })
    for (let index = 0; index < 70; index += 1) {
        queue.enqueue({ tag: 'receipt', attrs: { id: `r${index}` } })
    }
    assert.equal(queue.size(), 0)
    assert.deepEqual(queue.take(), [])
})

test('connection manager exposes media cache and clock skew helpers', async () => {
    let clearedCredentialsCalls = 0

    const manager = new WaConnectionManager({
        logger: createNoopLogger(),
        options: {} as never,
        authClient: {
            clearTransientState: async () => undefined
        } as never,
        keepAlive: {
            stop: () => undefined
        } as never,
        nodeOrchestrator: {
            clearPending: () => undefined
        } as never,
        nodeTransport: {
            bindComms: () => undefined
        } as never,
        getPassiveTasks: () => null,
        clearStoredCredentials: async () => {
            clearedCredentialsCalls += 1
        },
        onPostPairReconnected: () => undefined
    })

    const mediaConn = {
        auth: 'a',
        ttl: 60,
        expiresAtMs: Date.now() + 60_000,
        hosts: [
            {
                hostname: 'mmg.whatsapp.net',
                maxContentLengthBytes: 1_000,
                isFallback: false
            }
        ]
    }
    manager.setMediaConnCache(mediaConn)

    assert.equal(manager.getMediaConnCache(), mediaConn)
    manager.updateClockSkewFromSuccess(Math.floor((Date.now() + 2_000) / 1_000))
    assert.notEqual(manager.getClockSkewMs(), null)
    assert.equal(manager.isConnected(), false)

    manager.setClockSkewMs(1_234, 'test')
    assert.equal(manager.getClockSkewMs(), 1_234)

    manager.setClockSkewMs(Number.NaN, 'test')
    assert.equal(manager.getClockSkewMs(), 1_234)

    manager.setClockSkewMs(Number.POSITIVE_INFINITY, 'test')
    assert.equal(manager.getClockSkewMs(), 1_234)

    manager.setClockSkewMs(-500, 'test')
    assert.equal(manager.getClockSkewMs(), -500)

    await manager.clearStoredCredentials()
    assert.equal(clearedCredentialsCalls, 1)
})

interface PairRestartHarness {
    readonly manager: WaConnectionManager
    readonly oldComms: { readonly stopCalls: number; readonly serverClose: () => void }
    readonly counts: { readonly restarts: number; readonly postPair: number }
}

function createPairRestartHarness(t: TestContext): PairRestartHarness {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let stopCalls = 0
    let hold: (() => void) | null = null
    const comms = {
        stopComms: async () => {
            stopCalls += 1
        },
        holdForServerRestart: (onClosed: () => void) => {
            hold = onClosed
        }
    }
    const counts = { restarts: 0, postPair: 0 }
    const manager = new WaConnectionManager({
        logger: createNoopLogger(),
        options: {} as never,
        authClient: {
            clearTransientState: async () => undefined,
            getCurrentCredentials: () => ({ meJid: '5511999999999@s.whatsapp.net' })
        } as never,
        keepAlive: { stop: () => undefined } as never,
        nodeOrchestrator: { clearPending: () => undefined } as never,
        nodeTransport: { bindComms: () => undefined } as never,
        getPassiveTasks: () => null,
        clearStoredCredentials: async () => undefined,
        onPostPairReconnected: () => {
            counts.postPair += 1
        }
    })
    const internals = manager as unknown as {
        comms: unknown
        frameHandler: unknown
        startCommsWithCredentials: () => Promise<void>
    }
    internals.comms = comms
    internals.frameHandler = async () => undefined
    internals.startCommsWithCredentials = async () => {
        counts.restarts += 1
    }
    return {
        manager,
        oldComms: {
            get stopCalls() {
                return stopCalls
            },
            serverClose: () => hold?.()
        },
        counts
    }
}

async function settle(): Promise<void> {
    for (let i = 0; i < 5; i += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve))
    }
}

test('pairing waits for the server and does not stop comms by itself', async (t) => {
    const { manager, oldComms, counts } = createPairRestartHarness(t)

    manager.awaitServerRestartAfterPairing()
    await settle()

    assert.equal(oldComms.stopCalls, 0)
    assert.equal(counts.restarts, 0)
    assert.equal(counts.postPair, 0)
})

test('stream:error 515 after pairing restarts once and is claimed from the generic path', async (t) => {
    const { manager, oldComms, counts } = createPairRestartHarness(t)
    manager.awaitServerRestartAfterPairing()

    assert.equal(manager.handleServerRestartRequest(), true)
    assert.equal(manager.handleServerRestartRequest(), true)
    oldComms.serverClose()
    t.mock.timers.tick(WA_DEFAULTS.PAIRING_RESTART_WAIT_MS)
    await settle()

    assert.equal(oldComms.stopCalls, 1)
    assert.equal(counts.restarts, 1)
    assert.equal(counts.postPair, 1)
})

test('a server close after pairing restarts once', async (t) => {
    const { manager, oldComms, counts } = createPairRestartHarness(t)
    manager.awaitServerRestartAfterPairing()

    oldComms.serverClose()
    oldComms.serverClose()
    t.mock.timers.tick(WA_DEFAULTS.PAIRING_RESTART_WAIT_MS)
    await settle()

    assert.equal(oldComms.stopCalls, 1)
    assert.equal(counts.restarts, 1)
    assert.equal(counts.postPair, 1)
})

test('the fallback timer restarts after pairing once when the server stays silent', async (t) => {
    const { manager, oldComms, counts } = createPairRestartHarness(t)
    manager.awaitServerRestartAfterPairing()

    t.mock.timers.tick(WA_DEFAULTS.PAIRING_RESTART_WAIT_MS - 1)
    await settle()
    assert.equal(counts.restarts, 0)

    t.mock.timers.tick(1)
    await settle()
    oldComms.serverClose()
    await settle()

    assert.equal(oldComms.stopCalls, 1)
    assert.equal(counts.restarts, 1)
    assert.equal(counts.postPair, 1)
})

test('disconnecting while waiting for the server restart cancels it', async (t) => {
    const { manager, oldComms, counts } = createPairRestartHarness(t)
    manager.awaitServerRestartAfterPairing()

    await manager.disconnect()
    assert.equal(manager.handleServerRestartRequest(), false)
    oldComms.serverClose()
    t.mock.timers.tick(WA_DEFAULTS.PAIRING_RESTART_WAIT_MS)
    await settle()

    assert.equal(oldComms.stopCalls, 1)
    assert.equal(counts.restarts, 0)
    assert.equal(counts.postPair, 0)
})

test('stream:error 515 outside the pairing window is left to the generic path', (t) => {
    const { manager } = createPairRestartHarness(t)

    assert.equal(manager.handleServerRestartRequest(), false)
})

interface RestartHarness {
    readonly manager: WaConnectionManager
    readonly log: string[]
    readonly oldComms: { readonly stopCalls: number }
    /** The socket the restart brings up, and how often it was stopped. */
    readonly newComms: { readonly stopCalls: number }
    /** Runs while the new login is being started, i.e. before `startCommsWithCredentials` returns. */
    onStart: () => void
    /** Runs once the replacement is connected, before its frames are handled; defaults to nothing. */
    beforeConnected: () => Promise<void>
}

function createRestartHarness(t: TestContext, options: { active?: boolean } = {}): RestartHarness {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const log: string[] = []
    let stopCalls = 0
    const oldComms = {
        stopComms: async () => {
            stopCalls += 1
            log.push('stop')
        }
    }
    let newStopCalls = 0
    const newComms = {
        stopComms: async () => {
            newStopCalls += 1
        }
    }
    const harness: RestartHarness = {
        manager: null as never,
        log,
        oldComms: {
            get stopCalls() {
                return stopCalls
            }
        },
        newComms: {
            get stopCalls() {
                return newStopCalls
            }
        },
        onStart: () => undefined,
        beforeConnected: () => Promise.resolve()
    }
    const manager = new WaConnectionManager({
        logger: createNoopLogger(),
        options: {} as never,
        authClient: {
            clearTransientState: async () => undefined,
            getCurrentCredentials: () => ({ meJid: '5511999999999@s.whatsapp.net' })
        } as never,
        keepAlive: { stop: () => log.push('keepalive stop') } as never,
        nodeOrchestrator: { clearPending: () => log.push('clear pending') } as never,
        nodeTransport: { bindComms: () => undefined } as never,
        getPassiveTasks: () => null,
        clearStoredCredentials: async () => undefined,
        onPostPairReconnected: () => log.push('post pair'),
        onCommsLost: () => log.push('comms lost')
    })
    const internals = manager as unknown as {
        comms: unknown
        frameHandler: unknown
        startCommsWithCredentials: (
            credentials: unknown,
            frameHandler: unknown,
            generation: number,
            onConnected?: () => void
        ) => Promise<void>
    }
    if (options.active !== false) {
        internals.comms = oldComms
        internals.frameHandler = async () => undefined
    }
    internals.startCommsWithCredentials = async (
        _credentials,
        _frameHandler,
        _generation,
        onConnected
    ) => {
        log.push('login')
        await harness.beforeConnected()
        internals.comms = newComms
        onConnected?.()
        harness.onStart()
    }
    return Object.assign(harness, { manager })
}

test('restartComms swaps the socket and resolves only once the success is in', async (t) => {
    const { manager, log, oldComms } = createRestartHarness(t)
    let settled = false

    const restart = manager.restartComms().then(() => {
        settled = true
    })
    await settle()

    assert.deepEqual(log, ['keepalive stop', 'clear pending', 'stop', 'login'])
    assert.equal(oldComms.stopCalls, 1)
    assert.equal(settled, false, 'the new socket is up but its success is not')

    manager.markLoginSuccess()
    await restart

    assert.equal(settled, true)
    assert.equal(log.includes('post pair'), false, 'no connection event for an internal restart')
})

test('restartComms sees a success that arrives while the new login is still starting', async (t) => {
    const harness = createRestartHarness(t)
    harness.onStart = () => harness.manager.markLoginSuccess()

    await harness.manager.restartComms()

    assert.deepEqual(harness.log, ['keepalive stop', 'clear pending', 'stop', 'login'])
})

test('a success from before the restart does not release the wait', async (t) => {
    const { manager } = createRestartHarness(t)
    manager.markLoginSuccess()
    let settled = false

    const restart = manager.restartComms().then(() => {
        settled = true
    })
    await settle()

    assert.equal(settled, false)
    manager.markLoginSuccess()
    await restart
})

test('restartComms fails when no success arrives in time', async (t) => {
    const { manager } = createRestartHarness(t)

    const restart = manager.restartComms()
    const failed = assert.rejects(restart, /login success not received after 15000ms/)
    await settle()
    t.mock.timers.tick(WA_DEFAULTS.IQ_TIMEOUT_MS)

    await failed
})

test('the login deadline starts once the replacement is connected, not while the old socket stops', async (t) => {
    const harness = createRestartHarness(t)
    let connected!: () => void
    harness.beforeConnected = () =>
        new Promise<void>((resolve) => {
            connected = resolve
        })

    const restart = harness.manager.restartComms()
    const failed = assert.rejects(restart, /login success not received after 15000ms/)
    await settle()
    t.mock.timers.tick(WA_DEFAULTS.IQ_TIMEOUT_MS * 2)
    await settle()
    assert.equal(pendingLoginWaits(harness.manager), 1, 'still waiting, no deadline running')

    connected()
    await settle()
    t.mock.timers.tick(WA_DEFAULTS.IQ_TIMEOUT_MS)

    await failed
})

test('a replacement whose login times out is stopped and unbound', async (t) => {
    const harness = createRestartHarness(t)

    const restart = harness.manager.restartComms()
    const failed = assert.rejects(restart, /login success not received/)
    await settle()
    t.mock.timers.tick(WA_DEFAULTS.IQ_TIMEOUT_MS)
    await failed

    assert.equal(harness.newComms.stopCalls, 1)
    assert.equal(harness.manager.getComms(), null)
})

test('a replacement whose login times out tells the client its socket is gone, once', async (t) => {
    const harness = createRestartHarness(t)

    const restart = harness.manager.restartComms()
    const failed = assert.rejects(restart, /login success not received/)
    await settle()
    t.mock.timers.tick(WA_DEFAULTS.IQ_TIMEOUT_MS)
    await failed

    assert.equal(harness.log.filter((entry) => entry === 'comms lost').length, 1)
    assert.ok(harness.log.indexOf('comms lost') > -1)
})

test('a replacement that a newer socket or a disconnect took the place of is not reported lost', async (t) => {
    const harness = createRestartHarness(t)

    const restart = harness.manager.restartComms()
    const failed = assert.rejects(restart, /client disconnected/)
    await settle()
    await harness.manager.disconnect()
    await failed

    assert.equal(harness.log.includes('comms lost'), false)
})

test('a restart queued before a disconnect does not replace the socket the disconnect closes', async (t) => {
    const harness = createRestartHarness(t)

    const restart = harness.manager.restartComms()
    const failed = assert.rejects(restart, /superseded by newer lifecycle/)
    const disconnected = harness.manager.disconnect()
    await Promise.all([failed, disconnected])

    assert.equal(harness.log.includes('login'), false)
    assert.equal(harness.oldComms.stopCalls, 1, 'the disconnect closed the socket in place')
    assert.equal(harness.manager.getComms(), null)
})

test('disconnecting while the success is pending fails the restart', async (t) => {
    const { manager } = createRestartHarness(t)

    const restart = manager.restartComms()
    const failed = assert.rejects(restart, /client disconnected/)
    await settle()
    await manager.disconnect()

    await failed
})

function pendingLoginWaits(manager: WaConnectionManager): number {
    return (manager as unknown as { loginSuccessWaiters: Set<unknown> }).loginSuccessWaiters.size
}

test('restartComms needs an active connection and arms no wait when it fails', async (t) => {
    const { manager, log } = createRestartHarness(t, { active: false })

    await assert.rejects(() => manager.restartComms(), /active, registered connection/)

    assert.deepEqual(log, [])
    assert.equal(pendingLoginWaits(manager), 0)
})

test('a failed login cancels the wait for its success', async (t) => {
    const harness = createRestartHarness(t)
    harness.onStart = () => {
        throw new Error('socket refused')
    }

    await assert.rejects(() => harness.manager.restartComms(), /socket refused/)

    assert.equal(pendingLoginWaits(harness.manager), 0)
})

interface EnforcedPqHarness {
    readonly manager: WaConnectionManager
    readonly internals: {
        pendingComms: unknown
        startCommsWithCredentials: (
            credentials: unknown,
            frameHandler: () => Promise<void>,
            lifecycleGeneration: number
        ) => Promise<void>
    }
    readonly socketsOpened: () => number
    readonly stopCalls: () => number
}

function createEnforcedPqHarness(t: TestContext): EnforcedPqHarness {
    let socketsOpened = 0
    const commsConfig: WaCommsConfig = {
        urls: ['wss://example.invalid/ws'],
        rawWebSocketConstructor: class {
            public constructor() {
                socketsOpened += 1
            }
        } as never,
        noise: {
            clientStaticKeyPair: { pubKey: new Uint8Array(32), privKey: new Uint8Array(32) },
            isRegistered: false,
            registrationPayload: new Uint8Array([1]),
            pqMode: 'enforce'
        }
    }
    const originalStartComms = WaComms.prototype.startComms
    t.mock.method(
        WaComms.prototype,
        'startComms',
        function (this: WaComms, ...args: Parameters<WaComms['startComms']>) {
            ;(this as unknown as { isPqSupported: () => boolean }).isPqSupported = () => false
            return originalStartComms.apply(this, args)
        }
    )
    const stopComms = t.mock.method(WaComms.prototype, 'stopComms')
    const manager = new WaConnectionManager({
        logger: createNoopLogger(),
        options: {} as never,
        authClient: {
            loadOrCreateCredentials: async () => ({ meJid: null }),
            buildCommsConfig: async () => commsConfig,
            clearTransientState: async () => undefined
        } as never,
        keepAlive: { stop: () => undefined } as never,
        nodeOrchestrator: { clearPending: () => undefined } as never,
        nodeTransport: { bindComms: () => undefined } as never,
        getPassiveTasks: () => null,
        clearStoredCredentials: async () => undefined,
        onPostPairReconnected: () => undefined
    })
    return {
        manager,
        internals: manager as unknown as EnforcedPqHarness['internals'],
        socketsOpened: () => socketsOpened,
        stopCalls: () => stopComms.mock.callCount()
    }
}

const ENFORCED_PQ_ERROR = /post-quantum noise is enforced but ML-KEM-512 is unavailable/

test('connect rejects when pq noise is enforced and ML-KEM-512 is unavailable', async (t) => {
    const { manager, internals, socketsOpened, stopCalls } = createEnforcedPqHarness(t)

    await assert.rejects(
        manager.connect(async () => undefined),
        ENFORCED_PQ_ERROR
    )

    assert.equal(internals.pendingComms, null)
    assert.equal(manager.getComms(), null)
    assert.equal(manager.isConnected(), false)
    assert.equal(socketsOpened(), 0)
    assert.ok(stopCalls() >= 1)
})

test('startCommsWithCredentials clears the pending comms when starting comms throws', async (t) => {
    const { internals, socketsOpened, stopCalls } = createEnforcedPqHarness(t)

    await assert.rejects(
        internals.startCommsWithCredentials({ meJid: null }, async () => undefined, 0),
        ENFORCED_PQ_ERROR
    )

    assert.equal(internals.pendingComms, null)
    assert.equal(socketsOpened(), 0)
    assert.equal(stopCalls(), 1)
})
