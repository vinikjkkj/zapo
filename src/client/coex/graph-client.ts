import http from 'node:http'
import https from 'node:https'

import type { Logger } from '@infra/log/types'
import { WA_COEX_GRAPH } from '@protocol/coex-graph'
import { toProxyAgent, toProxyDispatcher } from '@transport/proxy'
import type { WaProxyAgent, WaProxyTransport } from '@transport/types'
import { concatBytes, readAllBytes, TEXT_DECODER, TEXT_ENCODER } from '@util/bytes'
import { tryAsNumber, tryAsRecord, tryAsString } from '@util/coercion'
import { toError } from '@util/primitives'

const DEFAULT_TIMEOUT_MS = 30_000
const MAX_RESPONSE_BYTES = 1_048_576
const DOC_ID_PATTERN = /^[1-9]\d{0,19}$/

export type WaMetaGraphErrorCode =
    | 'request_failed'
    | 'http_error'
    | 'invalid_response'
    | 'graphql_error'
    | 'oauth_error'

export interface WaMetaGraphErrorEntry {
    readonly message: string
    readonly errorCode: number
}

/**
 * Failure of a Meta Graph call. `errorCode` is the first GraphQL
 * `extensions.error_code` (417 when absent) or the simple `error.code`;
 * `oauth_error` means the access token is no longer accepted (code 190).
 */
export class WaMetaGraphError extends Error {
    public readonly code: WaMetaGraphErrorCode
    public readonly httpStatus: number | undefined
    public readonly errorCode: number | undefined
    public readonly errors: readonly WaMetaGraphErrorEntry[]

    public constructor(
        code: WaMetaGraphErrorCode,
        message: string,
        details: {
            readonly httpStatus?: number
            readonly errors?: readonly WaMetaGraphErrorEntry[]
        } = {}
    ) {
        super(message)
        this.name = 'WaMetaGraphError'
        this.code = code
        this.httpStatus = details.httpStatus
        this.errors = details.errors ?? []
        this.errorCode = this.errors[0]?.errorCode
    }

    public get isOAuthError(): boolean {
        return this.code === 'oauth_error'
    }
}

export interface WaMetaGraphClientOptions {
    readonly logger?: Logger
    /**
     * Proxy for every call. An `http.Agent`-style proxy tunnels through
     * `node:http(s)`; an undici-style dispatcher goes through `fetch`.
     */
    readonly proxy?: WaProxyTransport
    /** Defaults to the public Graph endpoint. */
    readonly endpoint?: string
    /** `lang` field of the request body. */
    readonly lang?: string
    /** Extra request headers, merged over `content-type: application/json`. */
    readonly headers?: Readonly<Record<string, string>>
    readonly timeoutMs?: number
    /** Replaces the global `fetch` used on the dispatcher path. */
    readonly fetch?: typeof fetch
}

export interface WaMetaGraphRequest {
    /** Persisted-query id as raw digits; it exceeds `Number.MAX_SAFE_INTEGER`. */
    readonly docId: string
    readonly variables: Readonly<Record<string, unknown>>
    /** @sensitive Meta access token; sent in the body, never logged. */
    readonly accessToken: string
    readonly signal?: AbortSignal
}

interface RawGraphResponse {
    readonly status: number
    readonly text: string
}

/**
 * Minimal client for the authenticated GraphQL endpoint the Business app uses
 * during coexistence onboarding. The `doc_id` is written into the JSON body as
 * a bare integer literal, because its digits do not survive a `Number`.
 */
export class WaMetaGraphClient {
    private readonly logger: Logger | undefined
    private readonly proxy: WaProxyTransport | undefined
    private readonly endpoint: string
    private readonly lang: string
    private readonly headers: Readonly<Record<string, string>>
    private readonly timeoutMs: number
    private readonly fetchImpl: typeof fetch | undefined

    public constructor(options: WaMetaGraphClientOptions = {}) {
        this.logger = options.logger
        this.proxy = options.proxy
        this.endpoint = options.endpoint ?? WA_COEX_GRAPH.ENDPOINT
        this.lang = options.lang ?? WA_COEX_GRAPH.DEFAULT_LANG
        this.headers = lowercaseHeaders(options.headers)
        this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
        this.fetchImpl = options.fetch
    }

    /**
     * Runs one persisted query and returns its `data` object.
     *
     * @throws {WaMetaGraphError} on transport failure, a non-JSON or `data`-less
     * answer, or any `errors[]` / `error` payload (`oauth_error` for code 190).
     */
    public async execute(request: WaMetaGraphRequest): Promise<Readonly<Record<string, unknown>>> {
        const body = TEXT_ENCODER.encode(this.serializeBody(request))
        const timeout = AbortSignal.timeout(this.timeoutMs)
        const signal = request.signal ? AbortSignal.any([timeout, request.signal]) : timeout
        const headers = { 'content-type': 'application/json', ...this.headers }

        this.logger?.debug('meta graph request', { docId: request.docId })
        let raw: RawGraphResponse
        try {
            raw = await this.post(headers, body, signal)
        } catch (error) {
            const message = timeout.aborted
                ? `meta graph request timed out after ${this.timeoutMs}ms`
                : `meta graph request failed: ${toError(error).message}`
            throw new WaMetaGraphError('request_failed', message)
        }
        this.logger?.debug('meta graph response', { docId: request.docId, status: raw.status })
        return parseGraphResponse(raw)
    }

    private serializeBody(request: WaMetaGraphRequest): string {
        if (!DOC_ID_PATTERN.test(request.docId)) {
            throw new Error('graph doc id must be a positive integer written as digits')
        }
        return (
            `{"variables":${JSON.stringify(request.variables)}` +
            `,"access_token":${JSON.stringify(request.accessToken)}` +
            `,"doc_id":${request.docId}` +
            `,"lang":${JSON.stringify(this.lang)}}`
        )
    }

    private async post(
        headers: Readonly<Record<string, string>>,
        body: Uint8Array,
        signal: AbortSignal
    ): Promise<RawGraphResponse> {
        const dispatcher = toProxyDispatcher(this.proxy)
        if (dispatcher) {
            return this.postWithFetch(headers, body, signal, dispatcher)
        }
        return this.postWithNode(headers, body, signal, toProxyAgent(this.proxy))
    }

    private postWithNode(
        headers: Readonly<Record<string, string>>,
        body: Uint8Array,
        signal: AbortSignal,
        agent: WaProxyAgent | undefined
    ): Promise<RawGraphResponse> {
        const transport = this.endpoint.startsWith('http://') ? http : https
        return new Promise<RawGraphResponse>((resolve, reject) => {
            const req = transport.request(
                this.endpoint,
                {
                    method: 'POST',
                    headers: { ...headers, 'content-length': String(body.byteLength) },
                    agent,
                    signal
                },
                (res) => {
                    readAllBytes(res, { maxBytes: MAX_RESPONSE_BYTES }).then(
                        (bytes) =>
                            resolve({
                                status: res.statusCode ?? 0,
                                text: TEXT_DECODER.decode(bytes)
                            }),
                        (error) => reject(toError(error))
                    )
                }
            )
            req.on('error', (error) => reject(toError(error)))
            req.end(body)
        })
    }

    private async postWithFetch(
        headers: Readonly<Record<string, string>>,
        body: Uint8Array,
        signal: AbortSignal,
        dispatcher: unknown
    ): Promise<RawGraphResponse> {
        const init = {
            method: 'POST',
            headers,
            body,
            signal,
            dispatcher,
            redirect: 'manual'
        } as RequestInit
        const response = await (this.fetchImpl ?? fetch)(this.endpoint, init)
        return { status: response.status, text: await readBoundedText(response.body) }
    }
}

/** Reads a web stream to text, aborting once it passes the response size cap. */
async function readBoundedText(body: ReadableStream<Uint8Array> | null): Promise<string> {
    if (!body) {
        return ''
    }
    const reader = body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
        const { done, value } = await reader.read()
        if (done) {
            return TEXT_DECODER.decode(concatBytes(chunks))
        }
        total += value.byteLength
        if (total > MAX_RESPONSE_BYTES) {
            await reader.cancel()
            throw new Error(`stream exceeded max bytes limit (${MAX_RESPONSE_BYTES})`)
        }
        chunks.push(value)
    }
}

function lowercaseHeaders(
    headers: Readonly<Record<string, string>> | undefined
): Readonly<Record<string, string>> {
    const normalized: Record<string, string> = {}
    for (const key in headers) {
        normalized[key.toLowerCase()] = headers[key]
    }
    return normalized
}

function parseGraphResponse(raw: RawGraphResponse): Readonly<Record<string, unknown>> {
    const httpStatus = raw.status
    let json: unknown
    try {
        json = JSON.parse(raw.text)
    } catch {
        throw httpStatus >= 200 && httpStatus < 300
            ? new WaMetaGraphError('invalid_response', 'meta graph response is not json', {
                  httpStatus
              })
            : new WaMetaGraphError('http_error', `meta graph http ${httpStatus}`, { httpStatus })
    }
    const root = tryAsRecord(json)
    if (!root) {
        throw new WaMetaGraphError('invalid_response', 'meta graph response is not an object', {
            httpStatus
        })
    }
    const errors = readGraphErrors(root)
    if (errors.length > 0) {
        const oauth = errors.some((entry) => entry.errorCode === WA_COEX_GRAPH.OAUTH_ERROR_CODE)
        throw new WaMetaGraphError(
            oauth ? 'oauth_error' : 'graphql_error',
            `meta graph error ${errors[0].errorCode}: ${errors[0].message}`,
            { httpStatus, errors }
        )
    }
    if (httpStatus < 200 || httpStatus >= 300) {
        throw new WaMetaGraphError('http_error', `meta graph http ${httpStatus}`, { httpStatus })
    }
    const data = tryAsRecord(root.data)
    if (!data) {
        throw new WaMetaGraphError('invalid_response', 'meta graph response has no data', {
            httpStatus
        })
    }
    return data
}

/**
 * Collects the failures a Graph answer can carry: GraphQL `errors[]` (code in
 * `extensions.error_code`, 417 when absent) and the plain `error` envelope
 * (an object with `code`/`message`, or a bare string).
 */
function readGraphErrors(root: Readonly<Record<string, unknown>>): WaMetaGraphErrorEntry[] {
    const entries: WaMetaGraphErrorEntry[] = []
    if (Array.isArray(root.errors)) {
        for (const item of root.errors) {
            const record = tryAsRecord(item)
            const extensions = tryAsRecord(record?.extensions)
            entries.push({
                message: tryAsString(record?.message) ?? 'unknown graphql error',
                errorCode: tryAsNumber(extensions?.error_code) ?? WA_COEX_GRAPH.DEFAULT_ERROR_CODE
            })
        }
    }
    const simple = root.error
    if (simple !== undefined && simple !== null) {
        const record = tryAsRecord(simple)
        entries.push({
            message: tryAsString(record?.message) ?? tryAsString(simple) ?? 'unknown graph error',
            errorCode: tryAsNumber(record?.code) ?? WA_COEX_GRAPH.DEFAULT_ERROR_CODE
        })
    }
    return entries
}
