import { buildInboundAck, sendSafeAck } from '@client/events/incoming'
import {
    parseSmbNonce,
    parseSmbNonceRequestStatus,
    parseSmbSessionResult,
    type WaSmbSession
} from '@client/events/smb-token'
import type { WaClientPluginContext } from '@client/plugins/types'
import type { WaClientDependencies } from '@client/WaClientFactory'
import type { Logger } from '@infra/log/types'
import { WA_COEX_SMB_IQ } from '@protocol/coex-graph'
import { toUserJid } from '@protocol/jid'
import { WA_IQ_TYPES, WA_NODE_TAGS } from '@protocol/nodes'
import { buildSmbAccessTokenIq, buildSmbNonceRequestIq } from '@transport/node/builders/smb-token'
import { parseIqError } from '@transport/node/query'
import type { BinaryNode } from '@transport/types'
import { delay } from '@util/async'
import { toError } from '@util/primitives'

const SMB_IQ_TIMEOUT_MS = 32_000
const SMB_NONCE_TIMEOUT_MS = 32_000
const SMB_FAILURE_COOLDOWN_MS = 60_000
const SMB_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000]
const SMB_RATE_LIMIT_IQ_CODES: ReadonlySet<number> = new Set([429, 431])
const SMB_FORBIDDEN_IQ_CODE = 403
const RECOVERY_REQUIRED_PATTERN = /recovery flow required/i

export type WaCoexSmbTokenErrorCode =
    | 'forbidden'
    | 'recovery_required'
    | 'rate_limited'
    | 'iq_failed'
    | 'nonce_timeout'
    | 'invalid_response'
    | 'superseded'

/** Failure to obtain the SMB access token through the WhatsApp session. */
export class WaCoexSmbTokenError extends Error {
    public readonly code: WaCoexSmbTokenErrorCode
    public readonly iqCode: number | undefined

    public constructor(code: WaCoexSmbTokenErrorCode, message: string, iqCode?: number) {
        super(message)
        this.name = 'WaCoexSmbTokenError'
        this.code = code
        this.iqCode = iqCode
    }
}

/** Failures that repeating the handshake right away cannot fix. */
const COOLDOWN_CODES: ReadonlySet<WaCoexSmbTokenErrorCode> = new Set([
    'rate_limited',
    'recovery_required',
    'nonce_timeout'
])

export interface WaSmbSessionCoordinatorDeps {
    readonly logger: Logger
    readonly authClient: Pick<WaClientDependencies['authClient'], 'getCurrentCredentials'>
    readonly queryWithContext: WaClientPluginContext['queryWithContext']
    readonly sendNode: (node: BinaryNode) => Promise<void>
    /** Only a primary names itself in the `from` of the token stanzas. */
    readonly isMobilePrimary: () => boolean
    /** Backoff between access token IQ retries; its length is the retry count. Defaults to 1s, 2s, 4s. */
    readonly retryDelaysMs?: readonly number[]
    /** How long to wait for the nonce once the request is accepted. Defaults to 32s. */
    readonly nonceTimeoutMs?: number
}

export interface WaSmbSessionOptions {
    readonly forceRefresh?: boolean
    /** Rethrows a recent rate limit, recovery or nonce timeout instead of asking the server again. */
    readonly failFast?: boolean
}

interface NonceWaiter {
    readonly promise: Promise<string>
    readonly resolve: (nonce: string) => void
    /** Starts the timeout; a nonce that already arrived is kept. */
    readonly arm: () => void
    readonly cancel: () => void
    /** Fails the wait: the handshake was dropped or a newer one took over the nonce. */
    readonly supersede: () => void
}

interface SmbAcquisition {
    readonly selfJid: string
    readonly promise: Promise<WaSmbSession>
}

/**
 * Trades the WhatsApp session for the account's Meta access token. The coexistence and
 * the catalog calls share its cache, its single handshake in flight and its nonce wait.
 */
export class WaSmbSessionCoordinator {
    private readonly logger: Logger
    private readonly deps: WaSmbSessionCoordinatorDeps
    private readonly retryDelaysMs: readonly number[]
    private readonly nonceTimeoutMs: number
    private cached: { readonly session: WaSmbSession; readonly selfJid: string } | null = null
    /** An acquisition that is no longer this one is stale: its result is discarded. */
    private acquiring: SmbAcquisition | null = null
    private failure: {
        readonly error: WaCoexSmbTokenError
        readonly selfJid: string
        readonly until: number
    } | null = null
    private nonceWaiter: NonceWaiter | null = null

    public constructor(deps: WaSmbSessionCoordinatorDeps) {
        this.deps = deps
        this.logger = deps.logger.child({ scope: 'smb-session' })
        this.retryDelaysMs = deps.retryDelaysMs ?? SMB_RETRY_DELAYS_MS
        this.nonceTimeoutMs = deps.nonceTimeoutMs ?? SMB_NONCE_TIMEOUT_MS
    }

    /**
     * Returns the cached session or runs the nonce handshake, shared by concurrent callers
     * of the same account.
     *
     * @throws {WaCoexSmbTokenError} when the handshake fails, `superseded` when a reset or
     * another account overtook it.
     */
    public async getSession(options: WaSmbSessionOptions = {}): Promise<WaSmbSession> {
        const selfJid = this.requireSelfJid()
        if (!options.forceRefresh && this.cached?.selfJid === selfJid) {
            return this.cached.session
        }
        if (this.acquiring?.selfJid === selfJid) {
            return this.acquiring.promise
        }
        const failure = this.failure
        if (options.failFast && failure?.selfJid === selfJid && Date.now() < failure.until) {
            const { code, message, iqCode } = failure.error
            throw new WaCoexSmbTokenError(code, message, iqCode)
        }
        return this.startAcquisition(selfJid)
    }

    /** Drops a token Meta rejected, unless a newer one already replaced it. */
    public discard(session: WaSmbSession): void {
        if (this.cached?.session === session) {
            this.cached = null
        }
    }

    /** Forgets the token, the handshake in flight and the last failure. */
    public reset(): void {
        this.cached = null
        this.acquiring = null
        this.failure = null
        this.nonceWaiter?.supersede()
    }

    /**
     * Consumes every node that carries the account nonce, awaited or not, so generic events
     * never expose it.
     */
    public async handleNonceNode(node: BinaryNode): Promise<boolean> {
        const nonce = parseSmbNonce(node)
        if (nonce === null) {
            return false
        }
        this.nonceWaiter?.resolve(nonce)
        const ack =
            node.tag === WA_NODE_TAGS.NOTIFICATION && node.attrs.id ? buildInboundAck(node) : null
        if (ack) {
            await sendSafeAck(this.logger, this.deps.sendNode, ack)
        }
        return true
    }

    private startAcquisition(selfJid: string): Promise<WaSmbSession> {
        const isCurrent = (): boolean => this.acquiring === acquisition
        const promise = Promise.resolve()
            .then(() => this.acquire(selfJid, isCurrent))
            .then(
                (session) => {
                    assertCurrent(isCurrent)
                    this.cached = { session, selfJid }
                    this.failure = null
                    return session
                },
                (error: unknown) => {
                    if (
                        isCurrent() &&
                        error instanceof WaCoexSmbTokenError &&
                        COOLDOWN_CODES.has(error.code)
                    ) {
                        this.failure = {
                            error,
                            selfJid,
                            until: Date.now() + SMB_FAILURE_COOLDOWN_MS
                        }
                    }
                    throw error
                }
            )
            .finally(() => {
                if (isCurrent()) {
                    this.acquiring = null
                }
            })
        const acquisition: SmbAcquisition = { selfJid, promise }
        this.acquiring = acquisition
        return promise
    }

    /** A rejected nonce restarts the handshake once: the server never takes it again. */
    private async acquire(selfJid: string, isCurrent: () => boolean): Promise<WaSmbSession> {
        try {
            return await this.runHandshake(selfJid, isCurrent)
        } catch (error) {
            if (!isIncorrectNonce(error)) {
                throw error
            }
            this.logger.debug('smb nonce rejected, requesting another')
            return this.runHandshake(selfJid, isCurrent)
        }
    }

    private async runHandshake(selfJid: string, isCurrent: () => boolean): Promise<WaSmbSession> {
        assertCurrent(isCurrent)
        const from = this.deps.isMobilePrimary() ? selfJid : undefined
        const waiter = this.openNonceWaiter()
        try {
            const answer = await this.querySmbIq(
                'smb.nonce-request',
                buildSmbNonceRequestIq({ selfJid: from })
            )
            assertNonceRequestAccepted(answer)
            waiter.arm()
            const nonce = await waiter.promise
            const result = await this.queryWithRetry(
                'smb.access-token',
                parseOrThrow(() => buildSmbAccessTokenIq({ selfJid: from, nonce })),
                isCurrent
            )
            const session = parseOrThrow(() => parseSmbSessionResult(result))
            this.logger.info('smb access token obtained', {
                businessPersonId: session.businessPersonId
            })
            return session
        } finally {
            waiter.cancel()
        }
    }

    /**
     * Sends the access token request, retrying with backoff on any failure except a rate
     * limit or a rejected nonce. The nonce request is never retried. Each attempt is a
     * fresh stanza.
     */
    private async queryWithRetry(
        context: string,
        node: BinaryNode,
        isCurrent: () => boolean
    ): Promise<BinaryNode> {
        for (let attempt = 0; ; attempt += 1) {
            assertCurrent(isCurrent)
            try {
                return await this.querySmbIq(context, node)
            } catch (error) {
                const failure = error as WaCoexSmbTokenError
                if (
                    failure.code === 'rate_limited' ||
                    isIncorrectNonce(failure) ||
                    attempt >= this.retryDelaysMs.length
                ) {
                    throw failure
                }
                this.logger.debug('smb iq failed, retrying', {
                    context,
                    attempt: attempt + 1,
                    message: failure.message
                })
                await delay(this.retryDelaysMs[attempt])
            }
        }
    }

    private async querySmbIq(context: string, node: BinaryNode): Promise<BinaryNode> {
        let result: BinaryNode
        try {
            result = await this.deps.queryWithContext(context, node, SMB_IQ_TIMEOUT_MS)
        } catch (error) {
            throw new WaCoexSmbTokenError(
                'iq_failed',
                `${context} failed: ${toError(error).message}`
            )
        }
        if (result.attrs.type === WA_IQ_TYPES.RESULT) {
            return result
        }
        const { numericCode, text, code } = parseIqError(result)
        throw new WaCoexSmbTokenError(
            classifySmbIqError(numericCode, text),
            `${context} iq failed (${code}: ${text})`,
            numericCode
        )
    }

    private openNonceWaiter(): NonceWaiter {
        this.nonceWaiter?.supersede()
        let settled = false
        let timer: ReturnType<typeof setTimeout> | undefined
        let resolvePromise!: (nonce: string) => void
        let rejectPromise!: (error: Error) => void
        const promise = new Promise<string>((resolve, reject) => {
            resolvePromise = resolve
            rejectPromise = reject
        })
        promise.catch(() => undefined)
        const settle = (): void => {
            settled = true
            clearTimeout(timer)
        }
        const waiter: NonceWaiter = {
            promise,
            resolve: (nonce) => {
                settle()
                resolvePromise(nonce)
            },
            arm: () => {
                if (settled) {
                    return
                }
                timer = setTimeout(() => {
                    settle()
                    rejectPromise(
                        new WaCoexSmbTokenError(
                            'nonce_timeout',
                            `smb nonce not received within ${this.nonceTimeoutMs}ms`
                        )
                    )
                }, this.nonceTimeoutMs)
            },
            cancel: () => {
                settle()
                if (this.nonceWaiter === waiter) {
                    this.nonceWaiter = null
                }
            },
            supersede: () => {
                settle()
                rejectPromise(supersededError())
            }
        }
        this.nonceWaiter = waiter
        return waiter
    }

    private requireSelfJid(): string {
        const meJid = this.deps.authClient.getCurrentCredentials()?.meJid
        if (!meJid) {
            throw new Error('smb token requires a registered session (no meJid)')
        }
        return toUserJid(meJid)
    }
}

function supersededError(): WaCoexSmbTokenError {
    return new WaCoexSmbTokenError(
        'superseded',
        'the smb session was reset or replaced while it was being obtained'
    )
}

function assertCurrent(isCurrent: () => boolean): void {
    if (!isCurrent()) {
        throw supersededError()
    }
}

/** The answer may carry the account email, so only its status reaches the error. */
function assertNonceRequestAccepted(answer: BinaryNode): void {
    const status = parseSmbNonceRequestStatus(answer)
    if (status === WA_COEX_SMB_IQ.NONCE_REQUEST_ACCEPTED_STATUS) {
        return
    }
    throw new WaCoexSmbTokenError(
        status === WA_COEX_SMB_IQ.NONCE_REQUEST_RECOVERY_STATUS
            ? 'recovery_required'
            : 'invalid_response',
        `nonce request not accepted (status: ${status ?? 'missing'})`
    )
}

function parseOrThrow<T>(parse: () => T): T {
    try {
        return parse()
    } catch (error) {
        throw new WaCoexSmbTokenError('invalid_response', toError(error).message)
    }
}

function isIncorrectNonce(error: unknown): boolean {
    return (
        error instanceof WaCoexSmbTokenError && error.iqCode === WA_COEX_SMB_IQ.INCORRECT_NONCE_CODE
    )
}

function classifySmbIqError(
    numericCode: number | undefined,
    text: string
): WaCoexSmbTokenErrorCode {
    if (numericCode !== undefined && SMB_RATE_LIMIT_IQ_CODES.has(numericCode)) {
        return 'rate_limited'
    }
    if (RECOVERY_REQUIRED_PATTERN.test(text)) {
        return 'recovery_required'
    }
    return numericCode === SMB_FORBIDDEN_IQ_CODE ? 'forbidden' : 'iq_failed'
}
