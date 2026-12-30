import type { WaMexNotificationEvent } from '@client/types'
import type { Logger } from '@infra/log/types'
import { isLidJid, toUserJid } from '@protocol/jid'
import { normalizeUsername } from '@protocol/username'
import type { WaContactStore, WaContactUpsert } from '@store/contracts/contact.store'
import { toError } from '@util/primitives'

export interface WaContactUsernameUpdate {
    readonly jid: string
    /** `null` deletes the stored handle. */
    readonly username: string | null
    /** The contact's phone-number jid, stored next to a LID `jid` when known. */
    readonly phoneNumber?: string
}

/** What a contact write-behind flush reports: `remaining > 0` means it timed out. */
export interface WaContactFlushResult {
    readonly remaining: number
}

interface WaApplyContactUsernamesOptions {
    readonly contactStore: WaContactStore
    readonly persistContact: (record: WaContactUpsert) => void
    /**
     * Writes the queued contact updates to the store, so the reads below see
     * them. Without it, a handle still waiting in the write-behind queue is
     * missed when deciding a delete.
     */
    readonly flushContacts?: () => Promise<WaContactFlushResult>
}

/** Flush attempts before a read. Each one is bounded by the write-behind flush timeout. */
const FLUSH_ATTEMPTS = 2

async function drainQueuedContacts(
    options: WaApplyContactUsernamesOptions,
    isCancelled: () => boolean
): Promise<boolean> {
    if (!options.flushContacts) return true
    for (let attempt = 0; attempt < FLUSH_ATTEMPTS; attempt += 1) {
        if (isCancelled()) return false
        const result = await options.flushContacts()
        if (result.remaining === 0) return true
    }
    return false
}

/**
 * Writes username changes to the stored contacts the way WhatsApp Web's
 * `setUsernamesJob` does. A delete only clears the handle when the contact's
 * phone number is known: for a LID without one, WhatsApp Web keeps the handle
 * (soft delete) because it is then the only way to tell the contact apart.
 *
 * Every store read waits for the queued contact writes first, including the
 * ones this batch made. When they do not drain in time the stored state is
 * unknown, so a delete is not decided: it is returned for the caller to retry.
 * A phone-number update only touches a contact that is already stored, so a
 * lookup never creates a phone-number row that a later LID row would split from.
 */
export async function applyContactUsernames(
    options: WaApplyContactUsernamesOptions,
    updates: readonly WaContactUsernameUpdate[],
    isCancelled: () => boolean = () => false
): Promise<readonly WaContactUsernameUpdate[]> {
    const nowMs = Date.now()
    const deferred: WaContactUsernameUpdate[] = []
    const persist = (record: WaContactUpsert): boolean => {
        // A batch the writer gave up on must not write once it resumes.
        if (isCancelled()) return false
        options.persistContact(record)
        return true
    }
    for (const update of updates) {
        if (update.username !== null && isLidJid(update.jid)) {
            persist({
                jid: update.jid,
                username: update.username,
                ...(update.phoneNumber ? { phoneNumber: update.phoneNumber } : {}),
                lastUpdatedMs: nowMs
            })
            continue
        }
        // A cancelled batch stops before any further flush or store read.
        if (isCancelled()) return deferred
        const drained = await drainQueuedContacts(options, isCancelled)
        if (isCancelled()) return deferred
        // Without a completed flush the stored row may be stale, so neither a
        // delete nor a phone-number lookup is decided now.
        if (!drained) {
            deferred.push(update)
            continue
        }
        // Contacts are LID-canonical, so a phone-number jid writes to the row
        // it resolves to.
        const stored = await options.contactStore.getByJid(update.jid)
        if (!stored) continue
        if (update.username !== null) {
            persist({
                jid: stored.jid,
                username: update.username,
                lastUpdatedMs: nowMs
            })
            continue
        }
        if (!stored.username) continue
        if (isLidJid(stored.jid) && !stored.phoneNumber) continue
        persist({ jid: stored.jid, username: null, lastUpdatedMs: nowMs })
    }
    return deferred
}

export interface WaContactUsernameWriter {
    /** Queues a batch. Batches apply one at a time, in the order they arrive. */
    readonly write: (updates: readonly WaContactUsernameUpdate[]) => void
    /**
     * Waits for the queued batches, up to `timeoutMs`. Call it before the
     * contact write-behind is flushed or destroyed, so their writes are not lost.
     */
    readonly drain: (timeoutMs: number) => Promise<void>
}

interface WaContactUsernameWriterOptions extends WaApplyContactUsernamesOptions {
    readonly logger: Logger
    /** Longest wait for one batch before later batches go ahead. Default 30 s. */
    readonly batchTimeoutMs?: number
    /** Pause before an undecided delete is tried again. Default 1 s. */
    readonly deleteRetryDelayMs?: number
}

const DEFAULT_BATCH_TIMEOUT_MS = 30_000
const DEFAULT_DELETE_RETRY_DELAY_MS = 1_000

/** A referenced wait, so an awaiting caller always resumes. */
function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Resolves `true` when `promise` settles (either way) first, `false` after
 * `timeoutMs`. With `keepAlive` the timer holds the process open, so a caller
 * awaiting the result (the shutdown drain) always gets it; background waits
 * leave it unreferenced.
 */
async function settlesWithin(
    promise: Promise<unknown>,
    timeoutMs: number,
    keepAlive = false
): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs)
        if (!keepAlive) timer.unref?.()
    })
    try {
        return await Promise.race([
            promise.then(
                () => true,
                () => true
            ),
            timeout
        ])
    } finally {
        clearTimeout(timer)
    }
}

/**
 * The one place username batches are applied. A single serialized chain keeps
 * a later set from overtaking an earlier delete that waits on a store read;
 * each batch is bounded so a stuck read cannot block the rest.
 *
 * A delete that could not be decided because the contact queue did not drain
 * is kept, at most one update per jid, and tried again until the queue drains
 * or a newer update for the same jid replaces it. A batch that times out is
 * kept the same way, and its late writes are cancelled so they cannot land
 * over a newer batch. {@link WaContactUsernameWriter.drain} settles the kept
 * updates too, and drops them only when it runs out of time.
 */
export function createContactUsernameWriter(
    options: WaContactUsernameWriterOptions
): WaContactUsernameWriter {
    const batchTimeoutMs = options.batchTimeoutMs ?? DEFAULT_BATCH_TIMEOUT_MS
    const retryDelayMs = options.deleteRetryDelayMs ?? DEFAULT_DELETE_RETRY_DELAY_MS
    const pendingRetries = new Map<string, WaContactUsernameUpdate>()
    let retryTimer: NodeJS.Timeout | null = null
    let chain: Promise<void> = Promise.resolve()
    // Bumped when a drain runs out of time: work from before it can no longer
    // write or schedule retries, while writes made afterwards still apply.
    let generation = 0

    const run = async (
        updates: readonly WaContactUsernameUpdate[],
        isRetry: boolean,
        runGeneration: number
    ): Promise<void> => {
        // A retry only applies the deletes that nothing newer has replaced.
        const pending = isRetry ? updates.filter((u) => pendingRetries.get(u.jid) === u) : updates
        for (const update of pending) pendingRetries.delete(update.jid)
        if (pending.length === 0) return
        let cancelled = false
        const work = applyContactUsernames(
            options,
            pending,
            () => cancelled || runGeneration !== generation
        )
        work.catch((error) => {
            options.logger.warn('failed to store contact usernames', {
                count: pending.length,
                message: toError(error).message
            })
        })
        let deferred: readonly WaContactUsernameUpdate[] | null
        if (await settlesWithin(work, batchTimeoutMs)) {
            deferred = await work.catch(() => null)
        } else {
            deferred = null
            options.logger.warn('contact username batch timed out', { count: pending.length })
        }
        if (deferred === null) {
            // A batch that failed or timed out may have stopped part way:
            // stop any late writes and keep the whole batch for a retry.
            // Applying an update twice is harmless, and a newer one still
            // replaces it.
            cancelled = true
            deferred = pending
        }
        if (deferred.length === 0 || runGeneration !== generation) return
        // A newer batch for the same jid runs later on the chain and removes
        // this entry before the retry, which is always queued after it.
        for (const update of deferred) pendingRetries.set(update.jid, update)
        scheduleRetry()
    }

    const enqueue = (updates: readonly WaContactUsernameUpdate[], isRetry: boolean): void => {
        const enqueuedGeneration = generation
        chain = chain
            .then(() =>
                enqueuedGeneration === generation
                    ? run(updates, isRetry, enqueuedGeneration)
                    : undefined
            )
            .catch((error) => {
                // Never leave the chain rejected: later batches must still run.
                options.logger.warn('failed to store contact usernames', {
                    count: updates.length,
                    message: toError(error).message
                })
            })
    }

    const retryNow = (): void => {
        if (retryTimer) {
            clearTimeout(retryTimer)
            retryTimer = null
        }
        if (pendingRetries.size > 0) enqueue([...pendingRetries.values()], true)
    }

    const scheduleRetry = (): void => {
        if (retryTimer || pendingRetries.size === 0) return
        retryTimer = setTimeout(retryNow, retryDelayMs)
        retryTimer.unref?.()
    }

    return {
        write: (updates) => {
            if (updates.length === 0) return
            // A newer update for a jid replaces an update waiting to be retried.
            for (const update of updates) pendingRetries.delete(update.jid)
            enqueue(updates, false)
        },
        drain: async (timeoutMs) => {
            const deadline = Date.now() + timeoutMs
            // One retry runs at once; after that, wait out the retry delay so a
            // store that keeps failing cannot spin the drain.
            let retriedNow = false
            while (true) {
                if (retryTimer && retriedNow) {
                    const waitMs = Math.min(retryDelayMs, deadline - Date.now())
                    if (waitMs > 0) await delay(waitMs)
                }
                if (retryTimer) {
                    retriedNow = true
                    retryNow()
                }
                const current = chain
                const remainingMs = deadline - Date.now()
                if (remainingMs <= 0 || !(await settlesWithin(current, remainingMs, true))) break
                if (current === chain && pendingRetries.size === 0 && !retryTimer) return
            }
            options.logger.warn('contact username writes still pending after drain', {
                dropped: pendingRetries.size
            })
            pendingRetries.clear()
            if (retryTimer) {
                clearTimeout(retryTimer)
                retryTimer = null
            }
            // Cancel the work still running or queued, and let new writes start
            // a fresh chain instead of waiting behind it.
            generation += 1
            chain = Promise.resolve()
        }
    }
}

/** The bare user jid of a LID, or `null` for anything else, malformed input included. */
function toLidUserJid(jid: string): string | null {
    let userJid: string
    try {
        userJid = toUserJid(jid)
    } catch {
        return null
    }
    return isLidJid(userJid) ? userJid : null
}

/**
 * The contact username changes a MEX notification carries, routed by operation
 * name like WhatsApp Web's `WAWebUsernameMexNotificationHandlers`. A notification
 * for an id that is not a LID is dropped, as WhatsApp Web's
 * `createUserLidOrThrow` rejects it. The own account's sync only applies when it
 * names this account's LID and carries a handle: without `username_info`
 * WhatsApp Web refetches instead of deleting, and the event cannot tell the two
 * apart.
 */
export function collectMexUsernameUpdates(
    event: WaMexNotificationEvent,
    ownLidJid: string | null
): readonly WaContactUsernameUpdate[] {
    switch (event.kind) {
        case 'username_set': {
            const jid = toLidUserJid(event.lidJid)
            const username = normalizeUsername(event.username)
            return jid && username ? [{ jid, username }] : []
        }
        case 'username_delete': {
            const jid = toLidUserJid(event.lidJid)
            return jid ? [{ jid, username: null }] : []
        }
        case 'own_username_sync': {
            if (event.username === null || !ownLidJid) return []
            const jid = toLidUserJid(event.ownLidJid)
            const username = normalizeUsername(event.username)
            if (!jid || !username || jid !== toLidUserJid(ownLidJid)) return []
            return [{ jid, username }]
        }
        default:
            return []
    }
}
