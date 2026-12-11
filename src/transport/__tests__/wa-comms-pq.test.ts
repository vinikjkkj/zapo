import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'

import { ML_KEM_512_PUBLIC_KEY_BYTES } from '@crypto/kem/constants'
import type { Logger } from '@infra/log/types'
import { WA_READY_STATES } from '@protocol/constants'
import { WaNoiseSession } from '@transport/noise/WaNoiseSession'
import type {
    RawWebSocket,
    WaNoiseConfig,
    WaNoisePqMode,
    WebSocketEventLike
} from '@transport/types'
import { WaComms } from '@transport/WaComms'

class FakeSocket implements RawWebSocket {
    public binaryType = 'arraybuffer'
    public readyState: number = WA_READY_STATES.CONNECTING
    public onopen: ((event: WebSocketEventLike) => void) | null = null
    public onclose: ((event: WebSocketEventLike) => void) | null = null
    public onerror: ((event: WebSocketEventLike) => void) | null = null
    public onmessage: ((event: WebSocketEventLike) => void) | null = null

    public open(): void {
        this.readyState = WA_READY_STATES.OPEN
        this.onopen?.({})
    }

    public close(code?: number): void {
        this.readyState = WA_READY_STATES.CLOSING
        setImmediate(() => {
            this.readyState = WA_READY_STATES.CLOSED
            this.onclose?.({ code, reason: '', wasClean: true })
        })
    }

    public send(): void {
        return
    }
}

interface CommsInternals {
    isPqSupported: () => boolean
}

const SERVER_STATIC_KEY = new Uint8Array(32).fill(1)
const SERVER_STATIC_PQ_KEY = new Uint8Array(ML_KEM_512_PUBLIC_KEY_BYTES).fill(2)

async function waitUntil(condition: () => boolean, label: string): Promise<void> {
    const deadline = Date.now() + 2_000
    while (!condition()) {
        if (Date.now() > deadline) {
            throw new Error(`timed out waiting for ${label}`)
        }
        await new Promise<void>((resolve) => setImmediate(resolve))
    }
}

/** Builds a comms whose first `failingAttempts` handshakes reject; `attempts` records the config each one received. */
function createHarness(
    t: TestContext,
    options: {
        readonly pqMode?: WaNoisePqMode
        readonly pqSupported: boolean
        readonly failingAttempts?: number
        readonly serverStaticKey?: Uint8Array
        readonly serverStaticPqKey?: Uint8Array
    }
): {
    readonly comms: WaComms
    readonly attempts: WaNoiseConfig[]
    readonly warnings: string[]
    readonly sockets: readonly FakeSocket[]
    readonly runAttempt: (index: number) => Promise<void>
} {
    const attempts: WaNoiseConfig[] = []
    const warnings: string[] = []
    const sockets: FakeSocket[] = []
    const failingAttempts = options.failingAttempts ?? 0
    t.mock.method(WaNoiseSession.prototype, 'start', (config: WaNoiseConfig) => {
        attempts.push(config)
        return attempts.length <= failingAttempts
            ? Promise.reject(new Error('handshake failed'))
            : Promise.resolve()
    })
    const logger: Logger = {
        level: 'trace',
        trace: () => undefined,
        debug: () => undefined,
        info: () => undefined,
        warn: (message) => {
            warnings.push(message)
        },
        error: () => undefined,
        child: () => logger
    }
    const comms = new WaComms(
        {
            urls: ['wss://example.invalid/ws'],
            rawWebSocketConstructor: class extends FakeSocket {
                public constructor() {
                    super()
                    sockets.push(this)
                }
            },
            timeoutIntervalMs: 10_000,
            reconnectIntervalMs: 1,
            noise: {
                clientStaticKeyPair: { pubKey: new Uint8Array(32), privKey: new Uint8Array(32) },
                isRegistered: true,
                loginPayload: new Uint8Array([1]),
                pqMode: options.pqMode,
                serverStaticKey: options.serverStaticKey,
                serverStaticPqKey: options.serverStaticPqKey
            }
        },
        logger
    )
    ;(comms as unknown as CommsInternals).isPqSupported = () => options.pqSupported
    t.after(() => comms.stopComms())
    const runAttempt = async (index: number): Promise<void> => {
        await waitUntil(() => Boolean(sockets[index]?.onopen), `socket ${index}`)
        sockets[index].open()
        await waitUntil(() => attempts.length === index + 1, `handshake ${index}`)
    }
    return { comms, attempts, warnings, sockets, runAttempt }
}

test("WaComms in 'enable' mode runs classic noise after a failed pq handshake, then tries pq again", async (t) => {
    const { comms, attempts, runAttempt } = createHarness(t, {
        pqMode: 'enable',
        pqSupported: true,
        failingAttempts: 1
    })
    comms.startComms(() => undefined)

    await runAttempt(0)
    await runAttempt(1)
    await comms.waitForConnection()
    await comms.closeSocketAndResume()
    await runAttempt(2)

    assert.deepEqual(
        attempts.map((attempt) => attempt.pqMode),
        ['enable', undefined, 'enable']
    )
})

test("WaComms in 'enable' mode keeps running classic noise until a connection succeeds", async (t) => {
    const { comms, attempts, runAttempt } = createHarness(t, {
        pqMode: 'enable',
        pqSupported: true,
        failingAttempts: 2
    })
    comms.startComms(() => undefined)

    await runAttempt(0)
    await runAttempt(1)
    await runAttempt(2)

    assert.deepEqual(
        attempts.map((attempt) => attempt.pqMode),
        ['enable', undefined, undefined]
    )
})

test("WaComms in 'enforce' mode never downgrades after a failed pq handshake", async (t) => {
    const { comms, attempts, runAttempt } = createHarness(t, {
        pqMode: 'enforce',
        pqSupported: true,
        failingAttempts: 2
    })
    comms.startComms(() => undefined)

    await runAttempt(0)
    await runAttempt(1)
    await runAttempt(2)

    assert.deepEqual(
        attempts.map((attempt) => attempt.pqMode),
        ['enforce', 'enforce', 'enforce']
    )
})

test("WaComms in 'enforce' mode refuses to start when the runtime lacks ML-KEM-512", async (t) => {
    const { comms, attempts, sockets } = createHarness(t, {
        pqMode: 'enforce',
        pqSupported: false,
        serverStaticKey: SERVER_STATIC_KEY,
        serverStaticPqKey: SERVER_STATIC_PQ_KEY
    })

    assert.throws(
        () => comms.startComms(() => undefined),
        /post-quantum noise is enforced but ML-KEM-512 is unavailable in this runtime \(needs Node >= 24\.7\)/
    )
    for (let tick = 0; tick < 3; tick += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve))
    }

    assert.equal(sockets.length, 0)
    assert.equal(attempts.length, 0)
    assert.equal(comms.getCommsState().started, false)
})

test("WaComms in 'enable' mode runs classic noise and warns once when the runtime lacks ML-KEM-512", async (t) => {
    const { comms, attempts, warnings, runAttempt } = createHarness(t, {
        pqMode: 'enable',
        pqSupported: false,
        failingAttempts: 1,
        serverStaticKey: SERVER_STATIC_KEY,
        serverStaticPqKey: SERVER_STATIC_PQ_KEY
    })
    comms.startComms(() => undefined)

    await runAttempt(0)
    await runAttempt(1)

    assert.deepEqual(
        attempts.map((attempt) => attempt.pqMode),
        [undefined, undefined]
    )
    assert.equal(attempts[0].serverStaticKey, SERVER_STATIC_KEY)
    assert.equal(
        warnings.filter((message) => message.includes('post-quantum noise unavailable')).length,
        1
    )
})

test('WaComms resumes pq when both the static key and the static pq key are known', async (t) => {
    const { comms, attempts, runAttempt } = createHarness(t, {
        pqMode: 'enforce',
        pqSupported: true,
        serverStaticKey: SERVER_STATIC_KEY,
        serverStaticPqKey: SERVER_STATIC_PQ_KEY
    })
    comms.startComms(() => undefined)

    await runAttempt(0)

    assert.equal(attempts[0].pqMode, 'enforce')
    assert.equal(attempts[0].serverStaticKey, SERVER_STATIC_KEY)
    assert.equal(attempts[0].serverStaticPqKey, SERVER_STATIC_PQ_KEY)
})

test('WaComms does a full pq handshake when the static pq key is missing', async (t) => {
    const { comms, attempts, runAttempt } = createHarness(t, {
        pqMode: 'enforce',
        pqSupported: true,
        serverStaticKey: SERVER_STATIC_KEY
    })
    comms.startComms(() => undefined)

    await runAttempt(0)

    assert.equal(attempts[0].pqMode, 'enforce')
    assert.equal(attempts[0].serverStaticKey, undefined)
    assert.equal(attempts[0].serverStaticPqKey, undefined)
})

test('WaComms keeps the classic resume key when pq is not configured', async (t) => {
    const { comms, attempts, runAttempt } = createHarness(t, {
        pqSupported: true,
        serverStaticKey: SERVER_STATIC_KEY
    })
    comms.startComms(() => undefined)

    await runAttempt(0)

    assert.equal(attempts[0].pqMode, undefined)
    assert.equal(attempts[0].serverStaticKey, SERVER_STATIC_KEY)
})
