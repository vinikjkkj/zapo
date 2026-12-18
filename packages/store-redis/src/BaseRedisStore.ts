import type { ChainableCommander, default as Redis } from 'ioredis'
import type { Logger } from 'zapo-js'

import {
    assertSafeKeyPrefix,
    assertValidScanCount,
    DEFAULT_SCAN_COUNT,
    escapeGlob,
    failedOnlyForMissingCommand,
    isCommandMissing,
    isUnknownCommandError,
    isWrongTypeError,
    markCommandMissing,
    pipelineValues,
    scanKeys,
    unlinkKeys
} from './helpers'
import type { WaRedisStorageOptions } from './types'

export abstract class BaseRedisStore {
    protected readonly redis: Redis
    protected readonly sessionId: string
    protected readonly keyPrefix: string
    /**
     * Sliding TTL (ms) applied to keys this store writes/reads via {@link touch}
     * and {@link refreshTtl}. Distinct from the cache stores' own `ttlMs`, which
     * predates this and is managed independently in those subclasses.
     */
    protected readonly keyTtlMs: number | undefined
    protected readonly scanCount: number
    protected readonly logger: Logger | undefined

    protected constructor(options: WaRedisStorageOptions) {
        this.redis = options.redis
        this.sessionId = options.sessionId
        this.keyPrefix = options.keyPrefix ?? ''
        this.keyTtlMs = options.ttlMs
        this.scanCount = options.scanCount ?? DEFAULT_SCAN_COUNT
        this.logger = options.logger
        assertSafeKeyPrefix(this.keyPrefix)
        assertValidScanCount(this.scanCount)
        if (
            this.keyTtlMs !== undefined &&
            (!Number.isSafeInteger(this.keyTtlMs) || this.keyTtlMs <= 0)
        ) {
            throw new Error('store ttlMs must be a positive integer')
        }
    }

    protected k(...parts: readonly string[]): string {
        return `${this.keyPrefix}${parts.join(':')}`
    }

    /**
     * `SCAN` pattern for the keys of `family` in this session. The key prefix and session id are
     * escaped so they match literally; `family` and `lead` (text before the id) are glob text.
     */
    protected glob(family: string, lead = ''): string {
        return `${escapeGlob(this.keyPrefix)}${family}:${lead}${escapeGlob(this.sessionId)}:*`
    }

    /**
     * Appends a `PEXPIRE` for each key onto an existing pipeline/multi when a
     * sliding TTL is configured, refreshing the keys atomically with the write
     * they accompany. No-op (zero extra commands) when `ttlMs` is unset, so the
     * default persistent behavior is byte-identical.
     */
    protected touch(pipeline: ChainableCommander, keys: readonly string[]): void {
        if (this.keyTtlMs === undefined) return
        for (const key of keys) {
            pipeline.pexpire(key, this.keyTtlMs)
        }
    }

    /**
     * Atomic single-key `SET` that also stamps the sliding TTL in the same
     * command (`SET ... PX`), so a write never leaves a key without its expiry
     * even if the connection drops mid-sequence. Falls back to a plain `SET`
     * when `ttlMs` is unset.
     */
    protected async setWithTtl(key: string, value: Buffer | string): Promise<void> {
        if (this.keyTtlMs === undefined) {
            await this.redis.set(key, value)
        } else {
            await this.redis.set(key, value, 'PX', this.keyTtlMs)
        }
    }

    /**
     * Batch equivalent of {@link setWithTtl}: a single `MSET` when no TTL is
     * configured, otherwise a pipeline of per-key `SET ... PX` so every key is
     * born with its expiry rather than stamped by a follow-up `PEXPIRE` that a
     * dropped connection could skip.
     */
    protected async msetWithTtl(pairs: ReadonlyArray<readonly [string, Buffer]>): Promise<void> {
        if (pairs.length === 0) return
        if (this.keyTtlMs === undefined) {
            const args: (string | Buffer)[] = []
            for (const [key, value] of pairs) {
                args.push(key, value)
            }
            await (
                this.redis as unknown as { mset: (...args: unknown[]) => Promise<unknown> }
            ).mset(...args)
            return
        }
        const pipeline = this.redis.pipeline()
        for (const [key, value] of pairs) {
            pipeline.set(key, value, 'PX', this.keyTtlMs)
        }
        await pipeline.exec()
    }

    /**
     * Refreshes the sliding TTL on keys outside a write pipeline - used by
     * single-command writes and by read paths (touch-on-access) so an actively
     * used session keeps its keys alive. No-op (no round-trip) when `ttlMs` is
     * unset. `PEXPIRE` on a missing key is itself a harmless no-op, so callers
     * need not pre-check existence.
     */
    protected async refreshTtl(keys: readonly string[]): Promise<void> {
        if (this.keyTtlMs === undefined || keys.length === 0) return
        if (keys.length === 1) {
            await this.redis.pexpire(keys[0], this.keyTtlMs)
            return
        }
        const pipeline = this.redis.pipeline()
        for (const key of keys) {
            pipeline.pexpire(key, this.keyTtlMs)
        }
        await pipeline.exec()
    }

    /**
     * Single-key read that slides the TTL in the same command (`GETEX ... PX`, Redis 6.2+);
     * a server without it gets `GET` + `PEXPIRE`. Plain `GET` when `ttlMs` is unset.
     * String keys only.
     */
    protected async getBufferWithTtl(key: string): Promise<Buffer | null> {
        const ttlMs = this.keyTtlMs
        if (ttlMs === undefined) return this.redis.getBuffer(key)
        if (!isCommandMissing(this.redis, 'getex')) {
            try {
                return await this.redis.getexBuffer(key, 'PX', ttlMs)
            } catch (error) {
                if (!isUnknownCommandError(error, 'getex')) throw error
                markCommandMissing(this.redis, 'getex', this.logger)
            }
        }
        const value = await this.redis.getBuffer(key)
        if (value) await this.redis.pexpire(key, ttlMs)
        return value
    }

    /**
     * Batch of {@link getBufferWithTtl}: one pipeline of `GETEX` (one round trip) with a TTL,
     * a single `MGET` without; a server without `GETEX` gets `MGET` + a `PEXPIRE` pipeline.
     * A key of another type reads as null, as it does under `MGET`; any other error is thrown.
     */
    protected async mgetBufferWithTtl(keys: readonly string[]): Promise<(Buffer | null)[]> {
        const ttlMs = this.keyTtlMs
        if (ttlMs === undefined) return this.redis.mgetBuffer(...keys)
        if (!isCommandMissing(this.redis, 'getex')) {
            const pipeline = this.redis.pipeline()
            for (const key of keys) {
                pipeline.getexBuffer(key, 'PX', ttlMs)
            }
            const results = await pipeline.exec()
            if (!failedOnlyForMissingCommand(results, 'getex', isWrongTypeError)) {
                return pipelineValues(results, isWrongTypeError) as (Buffer | null)[]
            }
            markCommandMissing(this.redis, 'getex', this.logger)
        }
        const values = await this.redis.mgetBuffer(...keys)
        await this.refreshTtl(keys.filter((_key, i) => values[i] !== null))
        return values
    }

    /**
     * Pipelined reads of string keys where a failed item stays in the results instead of failing
     * the batch. With a TTL each read is a `GETEX` (`slid` is true: the expiry moved with the
     * read); a server without it, or no TTL, gets plain `GET`s and the caller refreshes itself.
     */
    protected async getBuffersByItem(
        keys: readonly string[]
    ): Promise<{ readonly results: [Error | null, unknown][]; readonly slid: boolean }> {
        const ttlMs = this.keyTtlMs
        if (ttlMs !== undefined && !isCommandMissing(this.redis, 'getex')) {
            const pipeline = this.redis.pipeline()
            for (const key of keys) {
                pipeline.getexBuffer(key, 'PX', ttlMs)
            }
            const results = (await pipeline.exec()) ?? []
            if (!results.some(([error]) => isUnknownCommandError(error, 'getex'))) {
                return { results, slid: true }
            }
            markCommandMissing(this.redis, 'getex', this.logger)
        }
        const pipeline = this.redis.pipeline()
        for (const key of keys) {
            pipeline.getBuffer(key)
        }
        return { results: (await pipeline.exec()) ?? [], slid: false }
    }

    /**
     * Existence check that never transfers the value. With a TTL, `PEXPIRE` both
     * answers (1 when the key exists) and slides the expiry; `EXISTS` otherwise.
     */
    protected async existsWithTtl(key: string): Promise<boolean> {
        if (this.keyTtlMs === undefined) return (await this.redis.exists(key)) === 1
        return (await this.redis.pexpire(key, this.keyTtlMs)) === 1
    }

    /** Batch of {@link existsWithTtl}: one pipeline, one round trip. */
    protected async existsManyWithTtl(keys: readonly string[]): Promise<boolean[]> {
        const pipeline = this.redis.pipeline()
        for (const key of keys) {
            if (this.keyTtlMs === undefined) pipeline.exists(key)
            else pipeline.pexpire(key, this.keyTtlMs)
        }
        return pipelineValues(await pipeline.exec()).map((found) => found === 1)
    }

    /**
     * Deletes `fixedKeys` plus every key `glob` yields that starts with one of
     * `prefixes` (any match when omitted), in one `SCAN` pass.
     */
    protected async purge(
        glob: string,
        prefixes?: readonly string[],
        fixedKeys: readonly string[] = []
    ): Promise<void> {
        const scanned = await scanKeys(this.redis, glob, this.scanCount, prefixes)
        const keys = fixedKeys.length > 0 ? [...fixedKeys, ...scanned] : scanned
        await unlinkKeys(this.redis, keys, this.logger)
    }

    public async destroy(): Promise<void> {
        // Redis connection is shared, don't close
    }
}
