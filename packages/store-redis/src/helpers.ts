import type Redis from 'ioredis'
import type { Logger } from 'zapo-js'
import {
    bytesToHex,
    hexToBytes,
    normalizeQueryLimit,
    toBytesView,
    uint8Equal,
    uint8TimingSafeEqual
} from 'zapo-js/util'

function toBytes(value: unknown): Uint8Array {
    if (value instanceof Uint8Array) return value
    if (value instanceof ArrayBuffer) return new Uint8Array(value)
    if (ArrayBuffer.isView(value)) return toBytesView(value)
    throw new Error('expected binary data')
}

export function toBytesOrNull(value: unknown): Uint8Array | null {
    if (value === null || value === undefined) return null
    if (typeof value === 'string' && value.length === 0) return null
    return toBytes(value)
}

export function toStringOrNull(value: string | null | undefined): string | null {
    if (value === null || value === undefined || value.length === 0) return null
    return value
}

const SAFE_PREFIX_RE = /^[A-Za-z0-9_:]*$/

export function assertSafeKeyPrefix(prefix: string): void {
    if (!SAFE_PREFIX_RE.test(prefix)) {
        throw new Error('keyPrefix must contain only letters, numbers, underscores, and colons')
    }
}

export const DEFAULT_SCAN_COUNT = 1_000

/** Escapes the glob metacharacters of `value` so a `MATCH` pattern reads it literally. */
export function escapeGlob(value: string): string {
    return value.replace(/[*?[\]\\]/g, '\\$&')
}

export function assertValidScanCount(count: number): void {
    if (!Number.isSafeInteger(count) || count <= 0) {
        throw new Error('store scanCount must be a positive integer')
    }
}

const missingCommands = new WeakMap<Redis, Set<string>>()

/** Whether this server already answered `unknown command` to `command`; remembered per client. */
export function isCommandMissing(redis: Redis, command: string): boolean {
    return missingCommands.get(redis)?.has(command) ?? false
}

export function markCommandMissing(redis: Redis, command: string, logger?: Logger): void {
    let missing = missingCommands.get(redis)
    if (!missing) {
        missing = new Set()
        missingCommands.set(redis, missing)
    }
    if (missing.has(command)) return
    missing.add(command)
    logger?.debug('redis server lacks a command, using the older equivalent', { command })
}

/** Old servers quote the command with `'`, backticks or nothing, in either case. */
export function isUnknownCommandError(error: unknown, command: string): boolean {
    if (!(error instanceof Error)) return false
    const message = error.message.toLowerCase()
    return message.includes('unknown command') && message.includes(command)
}

/** The reply of a command against a key of another type, which `MGET` answers with nil. */
export function isWrongTypeError(error: unknown): boolean {
    return error instanceof Error && error.message.startsWith('WRONGTYPE')
}

/**
 * Whether a pipeline failed only because the server lacks `command`. Items `tolerate` accepts are
 * skipped; any other failed item is rethrown first, so a real error (READONLY, OOM) is never
 * hidden by a fallback.
 */
export function failedOnlyForMissingCommand(
    results: [Error | null, unknown][] | null,
    command: string,
    tolerate?: (error: Error) => boolean
): boolean {
    let missing = false
    for (const [error] of results ?? []) {
        if (!error || tolerate?.(error)) continue
        if (!isUnknownCommandError(error, command)) throw error
        missing = true
    }
    return missing
}

/**
 * Unwraps a pipeline `exec()`, rejecting on the first failed command, except for the errors
 * `tolerate` accepts, which read as null.
 */
export function pipelineValues(
    results: [Error | null, unknown][] | null,
    tolerate?: (error: Error) => boolean
): unknown[] {
    if (!results) throw new Error('redis pipeline returned no results')
    const values = new Array<unknown>(results.length)
    for (let i = 0; i < results.length; i += 1) {
        const [error, value] = results[i]
        if (error && !tolerate?.(error)) throw error
        values[i] = error ? null : value
    }
    return values
}

/**
 * Full `SCAN` for `pattern`. `prefixes` keeps only keys starting with one of them: a glob
 * wide enough to cover several key families also matches other sessions' keys.
 */
export async function scanKeys(
    redis: Redis,
    pattern: string,
    count = DEFAULT_SCAN_COUNT,
    prefixes?: readonly string[]
): Promise<string[]> {
    const keys: string[] = []
    let cursor = '0'
    do {
        const [nextCursor, batch] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', count)
        cursor = nextCursor
        for (const key of batch) {
            if (prefixes === undefined || startsWithAny(key, prefixes)) keys.push(key)
        }
    } while (cursor !== '0')
    return keys
}

function startsWithAny(key: string, prefixes: readonly string[]): boolean {
    for (const prefix of prefixes) {
        if (key.startsWith(prefix)) return true
    }
    return false
}

const UNLINK_CHUNK_SIZE = 500
// Caps the commands buffered per round trip for sessions with millions of keys.
const UNLINK_CHUNKS_PER_PIPELINE = 20

/**
 * `UNLINK` in pipelined chunks of 500: the value is freed off the main thread, so a large
 * set does not stall Redis the way `DEL` does. Servers older than 4.0 get `DEL` instead.
 */
export async function unlinkKeys(
    redis: Redis,
    keys: readonly string[],
    logger?: Logger
): Promise<number> {
    const waveSize = UNLINK_CHUNK_SIZE * UNLINK_CHUNKS_PER_PIPELINE
    let removed = 0
    for (let wave = 0; wave < keys.length; wave += waveSize) {
        const waveEnd = Math.min(wave + waveSize, keys.length)
        const send = (command: 'unlink' | 'del') => {
            const pipeline = redis.pipeline()
            for (let start = wave; start < waveEnd; start += UNLINK_CHUNK_SIZE) {
                const chunk = keys.slice(start, Math.min(start + UNLINK_CHUNK_SIZE, waveEnd))
                if (command === 'unlink') pipeline.unlink(...chunk)
                else pipeline.del(...chunk)
            }
            return pipeline.exec()
        }
        let results = await send(isCommandMissing(redis, 'unlink') ? 'del' : 'unlink')
        if (failedOnlyForMissingCommand(results, 'unlink')) {
            markCommandMissing(redis, 'unlink', logger)
            results = await send('del')
        }
        for (const count of pipelineValues(results)) {
            removed += Number(count)
        }
    }
    return removed
}

export function toRedisBuffer(bytes: Uint8Array): Buffer {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

export {
    bytesToHex,
    hexToBytes,
    normalizeQueryLimit as safeLimit,
    uint8Equal,
    uint8TimingSafeEqual
}
