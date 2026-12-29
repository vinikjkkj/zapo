import https from 'node:https'
import type { Readable } from 'node:stream'

import { WaCatalogError } from '@client/catalog'
import { requireCatalogRecord } from '@client/events/catalog'
import type { WaClientProxyOptions } from '@client/types'
import { WA_CATALOG } from '@protocol/catalog'
import { isProxyAgent } from '@transport/proxy'
import type { WaProxyTransport } from '@transport/types'
import { readAllBytes, TEXT_DECODER, TEXT_ENCODER } from '@util/bytes'
import { tryAsRecord } from '@util/coercion'

/** GraphQL error codes on which WA Web drops the account token. */
const INVALID_TOKEN_CODES: ReadonlySet<unknown> = new Set([190, 400])

/** Catalog HTTP response body with its status (an IncomingMessage in production). */
export type WaCatalogHttpResponse = Readable & { readonly statusCode?: number }

/** Sends one catalog POST and resolves once response headers arrive. */
export type WaCatalogHttpRequest = (
    url: string,
    body: Uint8Array,
    signal: AbortSignal
) => Promise<WaCatalogHttpResponse>

/** Picks `proxy.catalog`, else the first http.Agent among the other proxies. With only
 * incompatible proxies it returns one of them, so requests fail instead of going direct.
 */
export function resolveCatalogProxy(
    proxy: WaClientProxyOptions | undefined
): WaProxyTransport | undefined {
    if (!proxy) return undefined
    if (proxy.catalog) return proxy.catalog
    const fallbacks = [proxy.ws, proxy.mediaUpload, proxy.mediaDownload]
    return fallbacks.find(isProxyAgent) ?? fallbacks.find((entry) => entry !== undefined)
}

/** Builds the catalog HTTP sender. A configured proxy that is not an http.Agent fails every
 * request with CATALOG_PROXY_UNSUPPORTED instead of falling back to a direct connection.
 */
export function createCatalogHttpRequest(
    proxy: WaProxyTransport | undefined
): WaCatalogHttpRequest {
    if (proxy && !isProxyAgent(proxy)) {
        return () =>
            Promise.reject(
                new WaCatalogError(
                    'CATALOG_PROXY_UNSUPPORTED',
                    'catalog proxy must be an http.Agent-style proxy'
                )
            )
    }
    return (url, body, signal) =>
        new Promise<WaCatalogHttpResponse>((resolve, reject) => {
            const request = https.request(
                url,
                {
                    method: 'POST',
                    agent: proxy,
                    signal,
                    headers: {
                        Accept: 'application/json',
                        'Content-Type': 'application/json',
                        'Content-Length': String(body.byteLength)
                    }
                },
                resolve
            )
            request.once('error', reject)
            request.end(body)
        })
}

/** Executes one catalog GraphQL query with bounded response size, deadline and cancellation.
 * Failures become WaCatalogError without raw errors or credentials.
 */
export async function queryCatalogGraphql(
    send: WaCatalogHttpRequest,
    query: {
        readonly owner: boolean
        readonly token: string
        readonly docId: string
        readonly variables: Readonly<Record<string, unknown>>
        readonly locale: string
        readonly signal: AbortSignal
        /** Called when a GraphQL error code (never the HTTP status) rejects the token. */
        readonly onInvalidToken?: () => void
    }
): Promise<Record<string, unknown>> {
    const controller = new AbortController()
    let response: WaCatalogHttpResponse | undefined
    let failedStatus: number | null = null
    const abort = (error: WaCatalogError): void => {
        controller.abort(error)
        response?.destroy()
    }
    const onDisconnect = (): void =>
        abort(new WaCatalogError('CATALOG_DISCONNECTED', 'catalog connection closed'))
    const timer = setTimeout(
        () => abort(new WaCatalogError('CATALOG_QUERY_TIMEOUT', 'catalog query timed out')),
        WA_CATALOG.QUERY_TIMEOUT_MS
    )
    query.signal.addEventListener('abort', onDisconnect, { once: true })
    try {
        if (query.signal.aborted) onDisconnect()
        if (controller.signal.aborted) throw controller.signal.reason
        const body = TEXT_ENCODER.encode(
            JSON.stringify({
                access_token: query.token,
                doc_id: query.docId,
                variables: query.variables,
                ...(query.owner ? { locale: query.locale } : { lang: query.locale })
            })
        )
        response = await send(
            query.owner ? WA_CATALOG.OWNER_ENDPOINT : WA_CATALOG.PUBLIC_ENDPOINT,
            body,
            controller.signal
        )
        if (controller.signal.aborted) throw controller.signal.reason
        const status = response.statusCode ?? 500
        const ok = status >= 200 && status < 300
        if (!ok) failedStatus = status
        const bytes = await readAllBytes(response, { maxBytes: WA_CATALOG.MAX_RESPONSE_BYTES })
        if (controller.signal.aborted) throw controller.signal.reason
        let payload: Record<string, unknown>
        try {
            payload = requireCatalogRecord(JSON.parse(TEXT_DECODER.decode(bytes)))
        } catch {
            if (!ok)
                throw new WaCatalogError('CATALOG_QUERY_FAILED', 'catalog query failed', status)
            throw new WaCatalogError(
                'CATALOG_INVALID_RESPONSE',
                'catalog response is not a JSON object'
            )
        }
        const errors: readonly unknown[] = Array.isArray(payload.errors)
            ? payload.errors
            : [payload.error]
        if (errors.some((entry) => INVALID_TOKEN_CODES.has(tryAsRecord(entry)?.code))) {
            query.onInvalidToken?.()
        }
        const error = tryAsRecord(errors[0])
        if (error || (Array.isArray(payload.errors) && payload.errors.length > 0) || !ok) {
            const remoteCode = typeof error?.code === 'number' ? error.code : ok ? null : status
            throw new WaCatalogError('CATALOG_QUERY_FAILED', 'catalog query failed', remoteCode)
        }
        return requireCatalogRecord(payload.data)
    } catch (error) {
        if (controller.signal.aborted) throw controller.signal.reason
        if (error instanceof WaCatalogError) throw error
        throw new WaCatalogError('CATALOG_QUERY_FAILED', 'catalog transport failed', failedStatus)
    } finally {
        clearTimeout(timer)
        query.signal.removeEventListener('abort', onDisconnect)
        response?.destroy()
    }
}
