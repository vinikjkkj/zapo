type Task<T> = () => Promise<T>

interface QueueItem {
    readonly task: Task<unknown>
    readonly resolve: (value: unknown) => void
    readonly reject: (error: unknown) => void
}

export class BoundedTaskQueueFullError extends Error {
    public readonly code = 'BOUNDED_TASK_QUEUE_FULL'

    public constructor(message = 'queue is full') {
        super(message)
        this.name = 'BoundedTaskQueueFullError'
    }
}

export interface BoundedTaskQueueStallOptions {
    /** How long every slot may stay busy, with work waiting, before the slots are given back. */
    readonly afterMs: number
    /** Used instead of `afterMs` while earlier stalled tasks are still unsettled. */
    readonly repeatAfterMs: number
    readonly onStall?: (stalled: number) => void
}

export class BoundedTaskQueue {
    private readonly maxQueueSize: number
    private readonly maxConcurrency: number
    private readonly stall: BoundedTaskQueueStallOptions | null
    private readonly queue: Array<QueueItem>
    private head: number
    private running: number
    /** Tasks that lost their slot and have not settled yet. */
    private stalled: number
    /** Bumped when slots are given back, so a late settle does not free a slot twice. */
    private slotEpoch: number
    private settledCount: number
    private stallTimer: NodeJS.Timeout | null

    public constructor(
        maxQueueSize = 256,
        maxConcurrency = 1,
        stall: BoundedTaskQueueStallOptions | null = null
    ) {
        if (maxQueueSize <= 0) {
            throw new Error('maxQueueSize must be > 0')
        }
        if (maxConcurrency <= 0) {
            throw new Error('maxConcurrency must be > 0')
        }

        this.maxQueueSize = maxQueueSize
        this.maxConcurrency = maxConcurrency
        this.queue = []
        this.head = 0
        this.running = 0
        this.stall = stall
        this.stalled = 0
        this.slotEpoch = 0
        this.settledCount = 0
        this.stallTimer = null
    }

    private settleTask(epoch: number): void {
        this.settledCount++
        if (epoch === this.slotEpoch) {
            this.running--
        } else {
            this.stalled--
        }
        if (this.head >= 1024 && this.head * 2 >= this.queue.length) {
            const remaining = this.queue.length - this.head
            this.queue.copyWithin(0, this.head)
            this.queue.length = remaining
            this.head = 0
        }
        this.drain()
    }

    public enqueue<T>(task: Task<T>): Promise<T> {
        if (this.pending() >= this.maxQueueSize) {
            return Promise.reject(new BoundedTaskQueueFullError())
        }

        return new Promise<T>((resolve, reject) => {
            this.queue.push({
                task: task,
                resolve: resolve as (value: unknown) => void,
                reject
            })
            this.drain()
        })
    }

    public pending(): number {
        return this.queue.length - this.head
    }

    public inFlight(): number {
        return this.running
    }

    private drain(): void {
        while (this.running < this.maxConcurrency && this.head < this.queue.length) {
            const item = this.queue[this.head]
            this.queue[this.head] = null as unknown as QueueItem
            this.head++
            this.running++
            const epoch = this.slotEpoch
            void item
                .task()
                .then(item.resolve, item.reject)
                .finally(() => this.settleTask(epoch))
        }
        if (this.stall && !this.stallTimer && this.pending() > 0) {
            this.watchForStall(this.stall)
        }
    }

    /**
     * Armed only while work is waiting for a slot, so an idle or keeping-up
     * queue never touches a timer. A task that never settles would otherwise
     * hold its slot for good, and enough of them stop the whole queue.
     */
    private watchForStall(stall: BoundedTaskQueueStallOptions): void {
        const settledBefore = this.settledCount
        this.stallTimer = setTimeout(
            () => {
                this.stallTimer = null
                if (this.pending() === 0) {
                    return
                }
                // Stalled tasks still hold their payload: keep them bounded too.
                if (
                    this.settledCount === settledBefore &&
                    this.stalled + this.running <= this.maxQueueSize
                ) {
                    this.stalled += this.running
                    this.running = 0
                    this.slotEpoch++
                    stall.onStall?.(this.stalled)
                }
                this.drain()
            },
            this.stalled > 0 ? stall.repeatAfterMs : stall.afterMs
        )
        this.stallTimer.unref()
    }
}
