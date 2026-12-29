import https from 'node:https'
import type { Readable } from 'node:stream'

import { WaCatalogError, type WaCatalogQueryOptions } from '@client/catalog'
import { WaCoexSmbTokenError } from '@client/coordinators/WaSmbSessionCoordinator'
import { requireCatalogRecord } from '@client/events/catalog'
import type { WaClientProxyOptions } from '@client/types'
import type { WaMexOperationVariables } from '@mex'
import { WA_CATALOG } from '@protocol/catalog'
import { WA_COEX_SMB_IQ } from '@protocol/coex-graph'
import { isLidJid, isUserJid, normalizeRecipientJid, toUserJid } from '@protocol/jid'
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

/** Validates image dimensions before issuing a catalog request. */
function positiveInteger(value: number, field: string): number {
    if (!Number.isSafeInteger(value) || value <= 0)
        throw new Error(`${field} must be a positive integer`)
    return value
}

/** Rejects empty or padded product IDs. */
function requireProductId(value: string): string {
    if (!value || value.trim() !== value)
        throw new Error('product ID must be non-empty without surrounding whitespace')
    return value
}

/** Maps a token failure to the catalog error, without the server text it may carry. */
export function toCatalogAuthError(error: unknown): WaCatalogError {
    if (!(error instanceof WaCoexSmbTokenError))
        return new WaCatalogError('CATALOG_AUTH_FAILED', 'catalog authentication failed')
    const remoteCode = error.iqCode ?? null
    if (remoteCode === WA_COEX_SMB_IQ.INCORRECT_NONCE_CODE)
        return new WaCatalogError(
            'CATALOG_INCORRECT_NONCE',
            'catalog authentication failed',
            remoteCode
        )
    switch (error.code) {
        case 'rate_limited':
            return new WaCatalogError(
                'CATALOG_THROTTLED',
                'catalog authentication failed',
                remoteCode
            )
        case 'recovery_required':
            return new WaCatalogError(
                'CATALOG_RECOVERY_REQUIRED',
                'catalog account recovery is required',
                remoteCode
            )
        case 'nonce_timeout':
            return new WaCatalogError('CATALOG_NONCE_TIMEOUT', 'catalog nonce timed out')
        case 'invalid_response':
            return new WaCatalogError(
                'CATALOG_INVALID_RESPONSE',
                'catalog authentication response is invalid'
            )
        default:
            return new WaCatalogError(
                'CATALOG_AUTH_FAILED',
                'catalog authentication failed',
                remoteCode
            )
    }
}

/** True for GraphQL errors meaning the business has no catalog or the product is missing. */
export function isCatalogNotFound(error: unknown, codes: readonly number[]): boolean {
    return (
        error instanceof WaCatalogError &&
        error.remoteCode !== null &&
        codes.includes(error.remoteCode)
    )
}

/** Prevents work from a disconnected session from completing on a new connection. */
export function assertCatalogActive(signal: AbortSignal): void {
    if (signal.aborted)
        throw new WaCatalogError('CATALOG_DISCONNECTED', 'catalog connection closed')
}

/** A validated catalog read: the business JID, image size and response locale. */
export interface WaCatalogTarget {
    readonly jid: string
    readonly width: string
    readonly height: string
    readonly locale: string
}

/** Validates the JID and options of a catalog read. */
export function resolveCatalogTarget(
    jid: string,
    options: WaCatalogQueryOptions | undefined
): WaCatalogTarget {
    const userJid = toUserJid(normalizeRecipientJid(jid), { canonicalizeSignalServer: true })
    if (!isUserJid(userJid) && !isLidJid(userJid)) throw new Error('catalog requires a user JID')
    const width = String(positiveInteger(options?.imageWidth ?? 100, 'imageWidth'))
    const height = String(positiveInteger(options?.imageHeight ?? 100, 'imageHeight'))
    const locale = (options?.locale ?? 'en_US').replace(/-/g, '_')
    if (!locale) throw new Error('catalog locale cannot be empty')
    return { jid: userJid, width, height, locale }
}

/** Variables of the catalog page query; the owner view takes a different shape. */
export function buildCatalogPageVariables(
    { jid, width, height }: WaCatalogTarget,
    owner: boolean,
    after: string | undefined
): WaMexOperationVariables['QueryCatalog'] | Record<string, unknown> {
    const catalog = { jid, width, height, limit: '10', after }
    return owner
        ? {
              request: {
                  product_catalog: { ...catalog, allow_shop_source: false },
                  platform: 'WEB'
              }
          }
        : {
              request: {
                  product_catalog: { ...catalog, allow_shop_source: 'ALLOWSHOPSOURCE_FALSE' }
              }
          }
}

/** Variables of the single product query. */
export function buildCatalogProductVariables(
    { jid, width, height }: WaCatalogTarget,
    productId: string
): WaMexOperationVariables['QueryCatalogProduct'] {
    return {
        request: {
            product: {
                jid,
                product_id: requireProductId(productId),
                width,
                height,
                fetch_compliance_info: 'false'
            }
        }
    }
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
