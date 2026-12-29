import { type WaMetaGraphClient, WaMetaGraphError } from '@client/coex/graph-client'
import {
    buildPairingStatusCallbackVariables,
    buildPreOnboardingSetupVariables,
    buildProcessAuthChallengeVariables,
    parsePreOnboardingSetupData,
    parseProcessAuthChallengeData,
    type WaCoexGraphData,
    type WaCoexPairingStatusCallbackInput,
    type WaCoexProcessAuthChallengeInput,
    type WaCoexProcessAuthChallengeResult
} from '@client/coex/graph-operations'
import { buildInboundAck, sendSafeAck } from '@client/events/incoming'
import {
    isSmbNonceRequestAccepted,
    parseSmbNonceNotification,
    parseSmbRecoveryNonceBulletin,
    parseSmbSessionResult,
    type WaSmbSession
} from '@client/events/smb-token'
import type { WaClientPluginContext } from '@client/plugins/types'
import type { WaClientDependencies } from '@client/WaClientFactory'
import type { Logger } from '@infra/log/types'
import { WA_COEX_GRAPH_DOC_IDS } from '@protocol/coex-graph'
import { toUserJid } from '@protocol/jid'
import { WA_IQ_TYPES, WA_NODE_TAGS } from '@protocol/nodes'
import { WA_NOTIFICATION_TYPES } from '@protocol/notification'
import { buildSmbAccessTokenIq, buildSmbNonceRequestIq } from '@transport/node/builders/smb-token'
import { parseIqError } from '@transport/node/query'
import { formatBinaryNodeAsXml } from '@transport/node/xml'
import type { BinaryNode } from '@transport/types'
import { delay } from '@util/async'
import { toError } from '@util/primitives'

const SMB_IQ_TIMEOUT_MS = 32_000
const SMB_NONCE_TIMEOUT_MS = 32_000
const SMB_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000]
const SMB_NO_RETRY_IQ_CODES: ReadonlySet<number> = new Set([429, 431])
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

/** Dependencies for {@link WaCoexGraphCoordinator}, injected by the client factory. */
export interface WaCoexGraphCoordinatorDeps {
    readonly logger: Logger
    readonly authClient: Pick<WaClientDependencies['authClient'], 'getCurrentCredentials'>
    readonly queryWithContext: WaClientPluginContext['queryWithContext']
    readonly sendNode: (node: BinaryNode) => Promise<void>
    readonly registerIncomingHandler: WaClientPluginContext['registerIncomingHandler']
    readonly graphClient: Pick<WaMetaGraphClient, 'execute'>
    /** Backoff between access token IQ retries; its length is the retry count. Defaults to 1s, 2s, 4s. */
    readonly retryDelaysMs?: readonly number[]
    /** How long to wait for the nonce once the request is accepted. Defaults to 32s. */
    readonly nonceTimeoutMs?: number
}

interface NonceWaiter {
    readonly promise: Promise<string>
    readonly resolve: (nonce: string) => void
    /** Starts the timeout; a nonce that already arrived is kept. */
    readonly arm: () => void
    readonly cancel: () => void
    /** Fails the wait: a newer handshake took over the notification. */
    readonly supersede: () => void
}

interface CachedSmbSession {
    readonly session: WaSmbSession
    readonly selfJid: string
}

/** An acquisition in flight, tied to the account it runs for and the invalidation it started under. */
interface SmbAcquisition {
    readonly selfJid: string
    readonly generation: number
    readonly promise: Promise<CachedSmbSession>
}

/**
 * Internal service behind the coexistence calls to Meta: trades the session for an SMB
 * access token (cached, renewed once on OAuth error 190) and runs the persisted GraphQL
 * operations with it.
 */
export class WaCoexGraphCoordinator {
    private readonly logger: Logger
    private readonly authClient: WaCoexGraphCoordinatorDeps['authClient']
    private readonly queryWithContext: WaCoexGraphCoordinatorDeps['queryWithContext']
    private readonly sendNode: WaCoexGraphCoordinatorDeps['sendNode']
    private readonly graphClient: WaCoexGraphCoordinatorDeps['graphClient']
    private readonly retryDelaysMs: readonly number[]
    private readonly nonceTimeoutMs: number
    private cached: CachedSmbSession | null = null
    private acquiring: SmbAcquisition | null = null
    /** Bumped by every invalidation: an acquisition that started before it is stale. */
    private generation = 0
    private nonceWaiter: NonceWaiter | null = null

    public constructor(deps: WaCoexGraphCoordinatorDeps) {
        this.logger = deps.logger.child({ scope: 'coex-graph' })
        this.authClient = deps.authClient
        this.queryWithContext = deps.queryWithContext
        this.sendNode = deps.sendNode
        this.graphClient = deps.graphClient
        this.retryDelaysMs = deps.retryDelaysMs ?? SMB_RETRY_DELAYS_MS
        this.nonceTimeoutMs = deps.nonceTimeoutMs ?? SMB_NONCE_TIMEOUT_MS
        deps.registerIncomingHandler({
            tag: WA_NODE_TAGS.NOTIFICATION,
            subtype: WA_NOTIFICATION_TYPES.BUSINESS,
            prepend: true,
            handler: (node) => this.handleNonceNotification(node)
        })
        deps.registerIncomingHandler({
            tag: WA_NODE_TAGS.INFO_BULLETIN,
            // Ahead of the catalog handler, which consumes unsolicited nonces.
            prepend: true,
            handler: (node) => Promise.resolve(this.handleNonceBulletin(node))
        })
    }

    /**
     * Returns the cached SMB session or runs the nonce handshake, shared by concurrent callers
     * of the same account. A handshake an invalidation overtook is discarded, not cached.
     *
     * @throws {WaCoexSmbTokenError} when the handshake fails, `superseded` when an
     * invalidation overtook it.
     */
    public async getSmbSession(
        options: { readonly forceRefresh?: boolean } = {}
    ): Promise<WaSmbSession> {
        const selfJid = this.requireSelfJid()
        if (!options.forceRefresh && this.cached?.selfJid === selfJid) {
            return this.cached.session
        }
        let acquisition = this.acquiring
        if (
            !acquisition ||
            acquisition.selfJid !== selfJid ||
            acquisition.generation !== this.generation
        ) {
            acquisition = this.startAcquisition(selfJid)
        }
        return (await acquisition.promise).session
    }

    private startAcquisition(selfJid: string): SmbAcquisition {
        const generation = this.generation
        const promise = this.acquireSmbSession(selfJid).then((cached) => {
            if (generation !== this.generation) {
                throw new WaCoexSmbTokenError(
                    'superseded',
                    'the smb session was invalidated while it was being obtained'
                )
            }
            this.cached = cached
            return cached
        })
        const acquisition: SmbAcquisition = { selfJid, generation, promise }
        this.acquiring = acquisition
        void promise
            .finally(() => {
                if (this.acquiring === acquisition) {
                    this.acquiring = null
                }
            })
            .catch(() => undefined)
        return acquisition
    }

    /** Drops the cached token and the handshake in flight, so the next call runs a new one. */
    public invalidateSmbSession(): void {
        this.cached = null
        this.generation += 1
    }

    /**
     * Runs a persisted query with the SMB token and returns its `data`, renewing the token
     * once on OAuth error 190.
     *
     * @throws {WaMetaGraphError} on a Graph failure other than a renewable 190.
     * @throws {WaCoexSmbTokenError} when the token cannot be obtained.
     */
    public async callGraph(
        docId: string,
        variables: Readonly<Record<string, unknown>>
    ): Promise<WaCoexGraphData> {
        const selfJid = this.requireSelfJid()
        const session = await this.getSmbSession()
        try {
            return await this.graphClient.execute({
                docId,
                variables,
                accessToken: session.accessToken
            })
        } catch (error) {
            if (!(error instanceof WaMetaGraphError) || !error.isOAuthError) {
                throw error
            }
            if (this.currentSelfJid() !== selfJid) {
                this.logger.debug(
                    'smb access token rejected after an account change, not renewing',
                    {
                        docId
                    }
                )
                throw error
            }
            this.logger.debug('smb access token rejected, renewing', { docId })
            if (this.cached?.session === session) {
                this.invalidateSmbSession()
            }
            const renewed = await this.getSmbSession()
            return this.graphClient.execute({
                docId,
                variables,
                accessToken: renewed.accessToken
            })
        }
    }

    /** Pre-onboarding setup mutation, run when the user confirms the consent. */
    public async setupPreOnboarding(input: { readonly phoneNumber: string }): Promise<boolean> {
        const data = await this.callGraph(
            WA_COEX_GRAPH_DOC_IDS.PRE_ONBOARDING_SETUP,
            buildPreOnboardingSetupVariables(input)
        )
        return parsePreOnboardingSetupData(data)
    }

    /** `CoexistenceProcessAuthChallenge`: trades the provider challenge for hosted pairing strings. */
    public async processAuthChallenge(
        input: WaCoexProcessAuthChallengeInput
    ): Promise<WaCoexProcessAuthChallengeResult> {
        const data = await this.callGraph(
            WA_COEX_GRAPH_DOC_IDS.PROCESS_AUTH_CHALLENGE,
            buildProcessAuthChallengeVariables(input)
        )
        return parseProcessAuthChallengeData(data)
    }

    /** `CoexCompanionPairingStatusCallback`: reports `PAIRED` or `ERROR` back to Meta. */
    public reportPairingStatus(input: WaCoexPairingStatusCallbackInput): Promise<WaCoexGraphData> {
        return this.callGraph(
            WA_COEX_GRAPH_DOC_IDS.PAIRING_STATUS_CALLBACK,
            buildPairingStatusCallbackVariables(input)
        )
    }

    private async acquireSmbSession(selfJid: string): Promise<CachedSmbSession> {
        const waiter = this.openNonceWaiter()
        try {
            const accepted = await this.querySmbIq(
                'coex.smb-nonce-request',
                buildSmbNonceRequestIq({ selfJid })
            )
            if (!isSmbNonceRequestAccepted(accepted)) {
                throw new WaCoexSmbTokenError(
                    'invalid_response',
                    `nonce request not accepted: ${formatBinaryNodeAsXml(accepted)}`
                )
            }
            waiter.arm()
            const nonce = await waiter.promise
            const result = await this.queryWithRetry(
                'coex.smb-access-token',
                this.buildTokenRequest(selfJid, nonce)
            )
            const session = this.readSession(result)
            this.logger.info('smb access token obtained', {
                businessPersonId: session.businessPersonId
            })
            return { session, selfJid }
        } finally {
            waiter.cancel()
        }
    }

    private buildTokenRequest(selfJid: string, nonce: string): BinaryNode {
        try {
            return buildSmbAccessTokenIq({ selfJid, nonce })
        } catch (error) {
            throw new WaCoexSmbTokenError('invalid_response', toError(error).message)
        }
    }

    private readSession(result: BinaryNode): WaSmbSession {
        try {
            return parseSmbSessionResult(result)
        } catch (error) {
            throw new WaCoexSmbTokenError('invalid_response', toError(error).message)
        }
    }

    /**
     * Sends the access token request, retrying with backoff on any failure except the
     * rate-limit codes. The nonce request is never retried. Each attempt is a fresh stanza.
     */
    private async queryWithRetry(context: string, node: BinaryNode): Promise<BinaryNode> {
        for (let attempt = 0; ; attempt += 1) {
            try {
                return await this.querySmbIq(context, node)
            } catch (error) {
                const failure = error as WaCoexSmbTokenError
                if (failure.code === 'rate_limited' || attempt >= this.retryDelaysMs.length) {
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
            result = await this.queryWithContext(context, node, SMB_IQ_TIMEOUT_MS)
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
        const waiter: NonceWaiter = {
            promise,
            resolve: (nonce) => {
                settled = true
                clearTimeout(timer)
                // Later nonces belong to another flow, such as the catalog.
                if (this.nonceWaiter === waiter) {
                    this.nonceWaiter = null
                }
                resolvePromise(nonce)
            },
            arm: () => {
                if (settled) {
                    return
                }
                timer = setTimeout(() => {
                    settled = true
                    rejectPromise(
                        new WaCoexSmbTokenError(
                            'nonce_timeout',
                            `smb nonce not received within ${this.nonceTimeoutMs}ms`
                        )
                    )
                }, this.nonceTimeoutMs)
            },
            cancel: () => {
                settled = true
                clearTimeout(timer)
                if (this.nonceWaiter === waiter) {
                    this.nonceWaiter = null
                }
            },
            supersede: () => {
                settled = true
                clearTimeout(timer)
                rejectPromise(
                    new WaCoexSmbTokenError(
                        'superseded',
                        'a newer smb handshake took over the nonce'
                    )
                )
            }
        }
        this.nonceWaiter = waiter
        return waiter
    }

    /**
     * Consumes the `business` notification that carries the nonce while a handshake waits
     * for it, and acks it; without a waiter it keeps flowing to the regular handlers.
     */
    private async handleNonceNotification(node: BinaryNode): Promise<boolean> {
        const nonce = parseSmbNonceNotification(node)
        if (!nonce || !this.nonceWaiter) {
            return false
        }
        this.nonceWaiter.resolve(nonce)
        const ack = buildInboundAck(node)
        if (ack) {
            await sendSafeAck(this.logger, this.sendNode, ack)
        }
        return true
    }

    private handleNonceBulletin(node: BinaryNode): boolean {
        const nonce = parseSmbRecoveryNonceBulletin(node)
        if (!nonce || !this.nonceWaiter) {
            return false
        }
        this.nonceWaiter.resolve(nonce)
        return true
    }

    private currentSelfJid(): string | null {
        const meJid = this.authClient.getCurrentCredentials()?.meJid
        return meJid ? toUserJid(meJid) : null
    }

    private requireSelfJid(): string {
        const selfJid = this.currentSelfJid()
        if (!selfJid) {
            throw new Error('coex graph requires a registered session (no meJid)')
        }
        return selfJid
    }
}

function classifySmbIqError(
    numericCode: number | undefined,
    text: string
): WaCoexSmbTokenErrorCode {
    if (numericCode !== undefined && SMB_NO_RETRY_IQ_CODES.has(numericCode)) {
        return 'rate_limited'
    }
    if (RECOVERY_REQUIRED_PATTERN.test(text)) {
        return 'recovery_required'
    }
    return numericCode === SMB_FORBIDDEN_IQ_CODE ? 'forbidden' : 'iq_failed'
}
