import {
    WaCatalogError,
    type WaCatalogPage,
    type WaCatalogPageOptions,
    type WaCatalogProduct,
    type WaCatalogQueryOptions
} from '@client/catalog'
import { queryCatalogGraphql, type WaCatalogHttpRequest } from '@client/catalog-query'
import {
    parseCatalogNonceNotification,
    parseCatalogNonceResult,
    parseCatalogPage,
    parseCatalogProductResponse,
    parseCatalogTokenResult
} from '@client/events/catalog'
import { buildInboundAck, sendSafeAck } from '@client/events/incoming'
import type { Logger } from '@infra/log/types'
import type { WaMexOperationVariables } from '@mex'
import { WA_CATALOG } from '@protocol/catalog'
import { isLidJid, isUserJid, normalizeRecipientJid, toUserJid } from '@protocol/jid'
import { buildCatalogNonceIq, buildCatalogTokenIq } from '@transport/node/builders/catalog'
import type { BinaryNode } from '@transport/types'

/** Catalog reads exposed through client.business. Account-owner reads authenticate internally. */
export interface WaBusinessCatalogOperations {
    /** Reads one catalog page (owner view for the current account); empty when there is no catalog.
     * @throws WaCatalogError on query, authentication, recovery or malformed-response failures.
     */
    readonly getCatalog: (jid: string, options?: WaCatalogPageOptions) => Promise<WaCatalogPage>
    /** Reads a product, or null when the product or the catalog does not exist.
     * @throws WaCatalogError on other query/authentication failures.
     */
    readonly getProduct: (
        jid: string,
        productId: string,
        options?: WaCatalogQueryOptions
    ) => Promise<WaCatalogProduct | null>
}

interface CatalogDependencies {
    readonly logger: Logger
    readonly queryWithContext: (
        context: string,
        node: BinaryNode,
        timeoutMs?: number
    ) => Promise<BinaryNode>
    readonly sendNode: (node: BinaryNode) => Promise<void>
    readonly catalogRequest: WaCatalogHttpRequest
    readonly isOwnJid: (jid: string) => boolean
    readonly isConnected: () => boolean
    readonly getNonceWaitMs?: () => number
}

/** Validates image dimensions before issuing a catalog request. */
function positiveInteger(value: number, field: string): number {
    if (!Number.isSafeInteger(value) || value <= 0)
        throw new Error(`${field} must be a positive integer`)
    return value
}

/** Preserves opaque product IDs while rejecting empty or padded values. */
function productId(value: string): string {
    if (!value || value.trim() !== value)
        throw new Error('product ID must be non-empty without surrounding whitespace')
    return value
}

/** Auth failures that end with a cooldown instead of repeating IQ 118 + 104 on every call. */
const AUTH_COOLDOWN_CODES: ReadonlySet<string> = new Set([
    'CATALOG_THROTTLED',
    'CATALOG_RECOVERY_REQUIRED',
    'CATALOG_NONCE_TIMEOUT'
])

/** True for GraphQL errors meaning the business has no catalog or the product is missing. */
function isNotFound(error: unknown, codes: readonly number[]): boolean {
    return (
        error instanceof WaCatalogError &&
        error.remoteCode !== null &&
        codes.includes(error.remoteCode)
    )
}

/** Prevents work from a disconnected session from completing on a new connection. */
function assertActive(signal: AbortSignal): void {
    if (signal.aborted)
        throw new WaCatalogError('CATALOG_DISCONNECTED', 'catalog connection closed')
}

/** Creates catalog operations and private owner-authentication state.
 * The token is dropped on a `connection` close event or a GraphQL 190/400 error;
 * transparent socket reconnects keep it.
 */
export function createBusinessCatalogCoordinator(deps: CatalogDependencies) {
    let controller = new AbortController()
    let cachedToken: string | null = null
    let cooldown: { readonly until: number; readonly error: WaCatalogError } | null = null
    let tokenPromise: Promise<string> | null = null
    let pendingNonce: {
        readonly resolve: (nonce: string) => void
        readonly reject: (error: unknown) => void
    } | null = null

    /** Registers the nonce waiter before its IQ and retries once after recovery is requested. */
    async function acquireToken(signal: AbortSignal): Promise<string> {
        for (let attempt = 0; attempt < 2; attempt++) {
            assertActive(signal)
            let pending!: NonNullable<typeof pendingNonce>
            const noncePromise = new Promise<string>((resolve, reject) => {
                pending = { resolve, reject }
            })
            pendingNonce = pending
            const configuredWait = deps.getNonceWaitMs?.() ?? WA_CATALOG.NONCE_WAIT_MS
            const waitMs =
                configuredWait > 0 && Number.isFinite(configuredWait)
                    ? configuredWait
                    : WA_CATALOG.NONCE_WAIT_MS
            const timer = setTimeout(
                () =>
                    pending.reject(
                        new WaCatalogError('CATALOG_NONCE_TIMEOUT', 'catalog nonce timed out')
                    ),
                waitMs
            )
            try {
                const [, nonce] = await Promise.all([
                    deps
                        .queryWithContext(
                            'business.catalogNonce',
                            buildCatalogNonceIq(),
                            WA_CATALOG.QUERY_TIMEOUT_MS
                        )
                        .then(parseCatalogNonceResult),
                    noncePromise
                ])
                assertActive(signal)
                const node = await deps.queryWithContext(
                    'business.catalogToken',
                    buildCatalogTokenIq(nonce),
                    WA_CATALOG.QUERY_TIMEOUT_MS
                )
                assertActive(signal)
                return parseCatalogTokenResult(node)
            } catch (error) {
                assertActive(signal)
                if (!(error instanceof WaCatalogError))
                    throw new WaCatalogError('CATALOG_AUTH_FAILED', 'catalog authentication failed')
                if (error.code !== 'CATALOG_INCORRECT_NONCE' || attempt !== 0) throw error
            } finally {
                clearTimeout(timer)
                if (pendingNonce === pending) pendingNonce = null
            }
        }
        throw new WaCatalogError('CATALOG_AUTH_FAILED', 'catalog authentication failed')
    }

    /** Shares one authentication exchange, caches its token and fails fast during a cooldown. */
    function getToken(signal: AbortSignal): Promise<string> {
        if (cachedToken) return Promise.resolve(cachedToken)
        if (tokenPromise) return tokenPromise
        if (cooldown && Date.now() < cooldown.until) {
            const { code, message, remoteCode } = cooldown.error
            return Promise.reject(new WaCatalogError(code, message, remoteCode))
        }
        cooldown = null
        const promise = acquireToken(signal)
            .then(
                (token) => {
                    assertActive(signal)
                    cachedToken = token
                    return token
                },
                (error: unknown) => {
                    if (
                        !signal.aborted &&
                        error instanceof WaCatalogError &&
                        AUTH_COOLDOWN_CODES.has(error.code)
                    )
                        cooldown = { until: Date.now() + WA_CATALOG.AUTH_COOLDOWN_MS, error }
                    throw error
                }
            )
            .finally(() => {
                if (tokenPromise === promise) tokenPromise = null
            })
        tokenPromise = promise
        return promise
    }

    /** Validates query options and captures the current connection cancellation signal. */
    function prepare(jid: string, options: WaCatalogQueryOptions | undefined) {
        const normalized = normalizeRecipientJid(jid)
        const userJid = toUserJid(normalized, { canonicalizeSignalServer: true })
        if (!isUserJid(userJid) && !isLidJid(userJid))
            throw new Error('catalog requires a user JID')
        const width = String(positiveInteger(options?.imageWidth ?? 100, 'imageWidth'))
        const height = String(positiveInteger(options?.imageHeight ?? 100, 'imageHeight'))
        const locale = (options?.locale ?? 'en_US').replace(/-/g, '_')
        if (!locale) throw new Error('catalog locale cannot be empty')
        if (!deps.isConnected())
            throw new WaCatalogError('CATALOG_DISCONNECTED', 'catalog requires a connected client')
        return {
            jid: userJid,
            width,
            height,
            locale,
            owner: deps.isOwnJid(userJid),
            signal: controller.signal
        }
    }

    /** Selects the public or owner GraphQL operation and invalidates rejected owner credentials. */
    async function query(
        request: ReturnType<typeof prepare>,
        publicId: string,
        ownerId: string,
        variables: Readonly<Record<string, unknown>>
    ) {
        const token = request.owner
            ? await getToken(request.signal)
            : WA_CATALOG.PUBLIC_APPLICATION_TOKEN
        assertActive(request.signal)
        try {
            const data = await queryCatalogGraphql(deps.catalogRequest, {
                owner: request.owner,
                token,
                docId: request.owner ? ownerId : publicId,
                variables,
                locale: request.locale,
                signal: request.signal,
                onInvalidToken: () => {
                    if (request.owner && cachedToken === token) cachedToken = null
                }
            })
            assertActive(request.signal)
            return data
        } catch (error) {
            assertActive(request.signal)
            throw error
        }
    }

    const operations: WaBusinessCatalogOperations = {
        getCatalog: async (jid, options) => {
            const request = prepare(jid, options)
            const catalog = {
                jid: request.jid,
                width: request.width,
                height: request.height,
                limit: '10',
                after: options?.after
            }
            const variables: WaMexOperationVariables['QueryCatalog'] | Record<string, unknown> =
                request.owner
                    ? {
                          request: {
                              product_catalog: { ...catalog, allow_shop_source: false },
                              platform: 'WEB'
                          }
                      }
                    : {
                          request: {
                              product_catalog: {
                                  ...catalog,
                                  allow_shop_source: 'ALLOWSHOPSOURCE_FALSE'
                              }
                          }
                      }
            try {
                const data = await query(
                    request,
                    WA_CATALOG.PUBLIC_CATALOG_QUERY,
                    WA_CATALOG.OWNER_CATALOG_QUERY,
                    variables
                )
                return parseCatalogPage(data, request.owner)
            } catch (error) {
                if (!isNotFound(error, [WA_CATALOG.NO_CATALOG_ERROR])) throw error
                return {
                    products: [],
                    after: null,
                    before: null,
                    catalogId: null,
                    catalogName: null
                }
            }
        },
        getProduct: async (jid, id, options) => {
            productId(id)
            const request = prepare(jid, options)
            const variables: WaMexOperationVariables['QueryCatalogProduct'] = {
                request: {
                    product: {
                        jid: request.jid,
                        product_id: id,
                        width: request.width,
                        height: request.height,
                        fetch_compliance_info: 'false'
                    }
                }
            }
            try {
                const data = await query(
                    request,
                    WA_CATALOG.PUBLIC_PRODUCT_QUERY,
                    WA_CATALOG.OWNER_PRODUCT_QUERY,
                    variables
                )
                return parseCatalogProductResponse(data, request.owner)
            } catch (error) {
                const missing = [WA_CATALOG.NO_CATALOG_ERROR, WA_CATALOG.PRODUCT_NOT_FOUND_ERROR]
                if (isNotFound(error, missing)) return null
                throw error
            }
        }
    }

    return {
        ...operations,
        handleCatalogNotification: async (node: BinaryNode): Promise<boolean> => {
            try {
                const nonce = parseCatalogNonceNotification(node)
                if (nonce === null) return false
                pendingNonce?.resolve(nonce)
            } catch (error) {
                if (!(error instanceof WaCatalogError)) throw error
                pendingNonce?.reject(error)
                deps.logger.trace('invalid catalog nonce consumed', { code: error.code })
            }
            // Consume malformed private pushes too, so generic events never expose the nonce.
            const ack = node.attrs.id ? buildInboundAck(node) : null
            if (ack) await sendSafeAck(deps.logger, deps.sendNode, ack)
            return true
        },
        resetCatalog: (): void => {
            const error = new WaCatalogError('CATALOG_DISCONNECTED', 'catalog connection closed')
            controller.abort(error)
            controller = new AbortController()
            pendingNonce?.reject(error)
            pendingNonce = null
            cachedToken = null
            cooldown = null
            tokenPromise = null
        }
    }
}
