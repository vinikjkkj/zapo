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

async function drainQueuedContacts(options: WaApplyContactUsernamesOptions): Promise<boolean> {
    if (!options.flushContacts) return true
    for (let attempt = 0; attempt < FLUSH_ATTEMPTS; attempt += 1) {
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
    updates: readonly WaContactUsernameUpdate[]
): Promise<readonly WaContactUsernameUpdate[]> {
    const nowMs = Date.now()
    const deferred: WaContactUsernameUpdate[] = []
    for (const update of updates) {
        if (update.username !== null && isLidJid(update.jid)) {
            options.persistContact({
                jid: update.jid,
                username: update.username,
                ...(update.phoneNumber ? { phoneNumber: update.phoneNumber } : {}),
                lastUpdatedMs: nowMs
            })
            continue
        }
        const drained = await drainQueuedContacts(options)
        if (!drained && update.username === null) {
            deferred.push(update)
            continue
        }
        // Contacts are LID-canonical, so a phone-number jid writes to the row
        // it resolves to.
        const stored = await options.contactStore.getByJid(update.jid)
        if (!stored) continue
        if (update.username !== null) {
            options.persistContact({
                jid: stored.jid,
                username: update.username,
                lastUpdatedMs: nowMs
            })
            continue
        }
        if (!stored.username) continue
        if (isLidJid(stored.jid) && !stored.phoneNumber) continue
        options.persistContact({ jid: stored.jid, username: null, lastUpdatedMs: nowMs })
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

/** Resolves `true` when `promise` settles first, `false` after `timeoutMs`. */
async function settlesWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs)
        timer.unref?.()
    })
    try {
        return await Promise.race([promise.then(() => true), timeout])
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
 * is kept, at most one per jid, and tried again until the queue drains or a
 * newer update for the same jid replaces it. {@link WaContactUsernameWriter.drain}
 * settles the kept deletes too, and drops them only when it runs out of time.
 */
export function createContactUsernameWriter(
    options: WaContactUsernameWriterOptions
): WaContactUsernameWriter {
    const batchTimeoutMs = options.batchTimeoutMs ?? DEFAULT_BATCH_TIMEOUT_MS
    const retryDelayMs = options.deleteRetryDelayMs ?? DEFAULT_DELETE_RETRY_DELAY_MS
    const pendingDeletes = new Map<string, WaContactUsernameUpdate>()
    let retryTimer: NodeJS.Timeout | null = null
    let chain: Promise<void> = Promise.resolve()

    const run = async (
        updates: readonly WaContactUsernameUpdate[],
        isRetry: boolean
    ): Promise<void> => {
        // A retry only applies the deletes that nothing newer has replaced.
        const pending = isRetry ? updates.filter((u) => pendingDeletes.get(u.jid) === u) : updates
        for (const update of pending) pendingDeletes.delete(update.jid)
        if (pending.length === 0) return
        const work = applyContactUsernames(options, pending)
        work.catch((error) => {
            options.logger.warn('failed to store contact usernames', {
                count: pending.length,
                message: toError(error).message
            })
        })
        if (!(await settlesWithin(work, batchTimeoutMs))) {
            options.logger.warn('contact username batch timed out', { count: pending.length })
            return
        }
        const deferred = await work.catch(() => [])
        if (deferred.length === 0) return
        // A newer batch for the same jid runs later on the chain and removes
        // this entry before the retry, which is always queued after it.
        for (const update of deferred) pendingDeletes.set(update.jid, update)
        scheduleRetry()
    }

    const enqueue = (updates: readonly WaContactUsernameUpdate[], isRetry: boolean): void => {
        chain = chain.then(() => run(updates, isRetry))
    }

    const retryNow = (): void => {
        if (retryTimer) {
            clearTimeout(retryTimer)
            retryTimer = null
        }
        if (pendingDeletes.size > 0) enqueue([...pendingDeletes.values()], true)
    }

    const scheduleRetry = (): void => {
        if (retryTimer || pendingDeletes.size === 0) return
        retryTimer = setTimeout(retryNow, retryDelayMs)
        retryTimer.unref?.()
    }

    return {
        write: (updates) => {
            if (updates.length === 0) return
            // A newer update for a jid replaces a delete waiting to be retried.
            for (const update of updates) pendingDeletes.delete(update.jid)
            enqueue(updates, false)
        },
        drain: async (timeoutMs) => {
            const deadline = Date.now() + timeoutMs
            while (true) {
                if (retryTimer) retryNow()
                const current = chain
                const remainingMs = deadline - Date.now()
                if (remainingMs <= 0 || !(await settlesWithin(current, remainingMs))) break
                if (current === chain && pendingDeletes.size === 0 && !retryTimer) return
            }
            options.logger.warn('contact username writes still pending after drain', {
                droppedDeletes: pendingDeletes.size
            })
            pendingDeletes.clear()
            if (retryTimer) {
                clearTimeout(retryTimer)
                retryTimer = null
            }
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
