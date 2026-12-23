import {
    WA_MEX_PERSIST_IDS,
    type WaMexOperationResponses,
    type WaMexOperationVariables
} from '@mex'
import { WA_DEFAULTS, WA_IQ_TYPES, WA_NODE_TAGS, WA_XMLNS } from '@protocol/constants'
import { decodeNodeContentUtf8OrBytes, findNodeChild } from '@transport/node/helpers'
import { decodeMexArgoResponse, type WaMexArgoResponse } from '@transport/node/mex/argo-decoder'
import { resolveMexArgoWireType } from '@transport/node/mex/argo-wire'
import { assertIqResult, WaServerStatusError } from '@transport/node/query'
import type { BinaryNode } from '@transport/types'
import { TEXT_DECODER } from '@util/bytes'
import { toError } from '@util/primitives'

const MEX_DEFAULT_TIMEOUT_MS = 32_000

export interface WaMexQuerySocket {
    readonly query: (node: BinaryNode, timeoutMs: number) => Promise<BinaryNode>
}

export interface WaMexQueryArgs {
    readonly docId: string
    readonly clientDocId: string
    /** Passed verbatim – caller wraps under `input` only when the op's schema requires it. */
    readonly variables: Readonly<Record<string, unknown>>
    readonly opName: string
    readonly timeoutMs?: number
    readonly iqId?: string
}

export interface WaMexResponse {
    readonly raw: BinaryNode
    readonly data: unknown
}

interface MexGraphQlError {
    readonly message?: string
    readonly path?: readonly string[]
    readonly extensions?: Readonly<Record<string, unknown>> | null
}

export type WaMexOpKey = keyof WaMexOperationVariables

/**
 * Typed wrapper around `dispatchMexQuery` that resolves persist IDs from the
 * generated `WA_MEX_PERSIST_IDS` table. The op key constrains the `variables`
 * shape via `WaMexOperationVariables` and defaults the response to
 * `WaMexOperationResponses[K] | null` (the response tree the extractor walked
 * from the Relay `operation.selections`; leaves are `unknown` since Relay
 * strips scalar types at codegen).
 */
export async function runMexQuery<K extends WaMexOpKey, T = WaMexOperationResponses[K] | null>(
    socket: WaMexQuerySocket,
    opKey: K,
    variables: WaMexOperationVariables[K]
): Promise<T> {
    const persist = WA_MEX_PERSIST_IDS[opKey]
    if (!persist) {
        throw new Error(`mex/${String(opKey)} persist IDs not found`)
    }
    const { data } = await dispatchMexQuery(socket, {
        docId: persist.docId,
        clientDocId: persist.clientDocId,
        opName: opKey,
        variables: variables
    })
    return data as T
}

export async function dispatchMexQuery(
    socket: WaMexQuerySocket,
    args: WaMexQueryArgs
): Promise<WaMexResponse> {
    const body = JSON.stringify({
        queryId: args.clientDocId,
        variables: args.variables
    })
    const node: BinaryNode = {
        tag: WA_NODE_TAGS.IQ,
        attrs: {
            ...(args.iqId ? { id: args.iqId } : {}),
            to: WA_DEFAULTS.HOST_DOMAIN,
            type: WA_IQ_TYPES.GET,
            xmlns: WA_XMLNS.MEX
        },
        content: [
            {
                tag: 'query',
                attrs: { query_id: args.docId },
                content: body
            }
        ]
    }
    const response = await socket.query(node, args.timeoutMs ?? MEX_DEFAULT_TIMEOUT_MS)
    assertIqResult(response, `mex/${args.opName}`)
    const data = parseMexResultPayload(response, args.opName)
    return { raw: response, data }
}

function parseMexResultPayload(node: BinaryNode, opName: string): unknown {
    const result = findNodeChild(node, 'result')
    if (!result) {
        throw new Error(`mex/${opName} response missing <result>`)
    }
    const format = result.attrs.format ?? 'json'
    const rawBytes = decodeNodeContentUtf8OrBytes(result.content, `mex/${opName}/result`)

    if (format === 'argo') {
        return parseMexArgoPayload(rawBytes, opName)
    }

    return extractGraphQlData(JSON.parse(TEXT_DECODER.decode(rawBytes)), opName)
}

function parseMexArgoPayload(rawBytes: Uint8Array, opName: string): unknown {
    const wire = resolveMexArgoWireType(opName)
    if (!wire) {
        throw new Error(
            `mex/${opName} argo response has no known wire type; register one with ` +
                `registerMexArgoWireType('${opName}', ...); ${rawBytes.length}B; ` +
                `strings: ${extractVisibleStrings(rawBytes)}`
        )
    }

    let decoded: WaMexArgoResponse
    try {
        decoded = decodeMexArgoResponse(rawBytes, wire)
    } catch (error) {
        throw new Error(
            `mex/${opName} argo decode failed: ${toError(error).message}; ` +
                `${rawBytes.length}B; strings: ${extractVisibleStrings(rawBytes)}`
        )
    }

    if (decoded.errors.length > 0) {
        const summary = decoded.errors
            .map((error) => {
                const code = error.extensions?.error_code ?? error.extensions?.code ?? '?'
                const severity = error.extensions?.severity
                const path = error.path?.join('.') ?? ''
                return `${code}${severity ? `/${String(severity)}` : ''}: ${error.message} @${path}`
            })
            .join('; ')
        throw createMexError(opName, decoded.errors, summary)
    }
    return decoded.data
}

/**
 * Takes the status code from the error flagged `is_summary`, else from the
 * first one that has a code, which is how WhatsApp Web picks it.
 */
function createMexError(
    opName: string,
    errors: readonly Pick<MexGraphQlError, 'extensions'>[],
    summary: string
): Error {
    const message = `mex/${opName} errors: ${summary}`
    const extensions = (
        errors.find((error) => error.extensions?.is_summary === true) ??
        errors.find((error) => (error.extensions?.error_code ?? null) !== null)
    )?.extensions
    const code = Number(extensions?.error_code ?? Number.NaN)
    if (!Number.isSafeInteger(code)) return new Error(message)
    const backoffSeconds = Number(extensions?.backoff_sec)
    return new WaServerStatusError(code, message, backoffSeconds > 0 ? backoffSeconds : null)
}

function extractVisibleStrings(bytes: Uint8Array): string {
    return TEXT_DECODER.decode(bytes)
        .replace(/[\x00-\x1f\x7f-\xff]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
}

function extractGraphQlData(payload: unknown, opName: string): unknown {
    const json = (payload ?? {}) as {
        readonly data?: unknown
        readonly errors?: readonly MexGraphQlError[]
    }
    if (json.errors && json.errors.length > 0) {
        const summary = json.errors
            .map(
                (e) =>
                    `${e.extensions?.error_code ?? '?'}: ${e.message ?? '?'} @${(e.path ?? []).join('.')}`
            )
            .join('; ')
        throw createMexError(opName, json.errors, summary)
    }
    return json.data ?? null
}
