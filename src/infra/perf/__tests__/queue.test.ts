import assert from 'node:assert/strict'
import test from 'node:test'

import { BoundedTaskQueue, BoundedTaskQueueFullError } from '@infra/perf/BoundedTaskQueue'

test('bounded task queue enforces queue size and concurrency', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })

    const queue = new BoundedTaskQueue(2, 1)
    const order: string[] = []

    const a = queue.enqueue(async () => {
        order.push('a:start')
        await new Promise((resolve) => setTimeout(resolve, 5))
        order.push('a:end')
        return 'a'
    })
    const b = queue.enqueue(async () => {
        order.push('b')
        return 'b'
    })
    const c = queue.enqueue(async () => {
        order.push('c')
        return 'c'
    })

    await assert.rejects(
        () => queue.enqueue(async () => 'overflow'),
        (error) => error instanceof BoundedTaskQueueFullError
    )

    t.mock.timers.tick(5)
    await Promise.resolve()
    await Promise.resolve()

    assert.equal(await a, 'a')
    assert.equal(await b, 'b')
    assert.equal(await c, 'c')
    assert.deepEqual(order, ['a:start', 'a:end', 'b', 'c'])
})

test('bounded task queue validates constructor params', () => {
    assert.throws(() => new BoundedTaskQueue(0, 1), /maxQueueSize must be > 0/)
    assert.throws(() => new BoundedTaskQueue(1, 0), /maxConcurrency must be > 0/)
})

test('bounded task queue moves on when every running task hangs', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const flush = () => new Promise((resolve) => setImmediate(resolve))

    const stalls: number[] = []
    const queue = new BoundedTaskQueue(10, 2, {
        afterMs: 100,
        repeatAfterMs: 10,
        onStall: (stalled) => stalls.push(stalled)
    })
    const releases: Array<() => void> = []
    const hang = () => new Promise<void>((resolve) => releases.push(resolve))
    const done: string[] = []
    const quick = (name: string) => async () => {
        done.push(name)
    }

    const hung = [queue.enqueue(hang), queue.enqueue(hang)]
    void queue.enqueue(quick('a'))
    t.mock.timers.tick(99)
    await flush()
    assert.deepEqual(done, [])

    t.mock.timers.tick(1)
    await flush()
    assert.deepEqual(done, ['a'])
    assert.deepEqual(stalls, [2])
    assert.equal(queue.inFlight(), 0)

    // Still stalled: the next pair is passed over sooner.
    hung.push(queue.enqueue(hang), queue.enqueue(hang))
    void queue.enqueue(quick('b'))
    t.mock.timers.tick(10)
    await flush()
    assert.deepEqual(done, ['a', 'b'])
    assert.deepEqual(stalls, [2, 4])

    // Late settles must not free slots a second time.
    for (const release of releases) release()
    await Promise.all(hung)
    await flush()
    assert.equal(queue.inFlight(), 0)
    void queue.enqueue(hang)
    void queue.enqueue(hang)
    void queue.enqueue(quick('c'))
    await flush()
    assert.equal(queue.inFlight(), 2)
    assert.deepEqual(done, ['a', 'b'])
})

test('bounded task queue keeps slow tasks in their slots while others settle', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const flush = () => new Promise((resolve) => setImmediate(resolve))

    let stalls = 0
    const queue = new BoundedTaskQueue(10, 2, {
        afterMs: 100,
        repeatAfterMs: 10,
        onStall: () => stalls++
    })
    const wait = (ms: number) => () => new Promise<void>((resolve) => setTimeout(resolve, ms))

    void queue.enqueue(wait(1_000))
    for (let i = 0; i < 4; i++) void queue.enqueue(wait(60))
    for (let i = 0; i < 4; i++) {
        t.mock.timers.tick(60)
        await flush()
    }
    assert.equal(stalls, 0)
    assert.equal(queue.pending(), 0)
    assert.equal(queue.inFlight(), 1)
})
