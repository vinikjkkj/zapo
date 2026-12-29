import {
    WaCatalogError,
    type WaCatalogPage,
    type WaCatalogPageOptions,
    type WaCatalogProduct,
    type WaCatalogQueryOptions
} from '@client/catalog'
import { queryCatalogGraphql, type WaCatalogHttpRequest } from '@client/catalog-query'
import {
    WaCoexSmbTokenError,
    type WaSmbSessionCoordinator
} from '@client/coordinators/WaSmbSessionCoordinator'
import { parseCatalogPage, parseCatalogProductResponse } from '@client/events/catalog'
import type { WaSmbSession } from '@client/events/smb-token'
import type { WaMexOperationVariables } from '@mex'
import { WA_CATALOG } from '@protocol/catalog'
import { WA_COEX_SMB_IQ } from '@protocol/coex-graph'
import { isLidJid, isUserJid, normalizeRecipientJid, toUserJid } from '@protocol/jid'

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
    readonly smbSession: Pick<WaSmbSessionCoordinator, 'getSession' | 'discard'>
    readonly catalogRequest: WaCatalogHttpRequest
    readonly isOwnJid: (jid: string) => boolean
    readonly isConnected: () => boolean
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

/** Maps a token failure to the catalog error, without the server text it may carry. */
function toCatalogAuthError(error: unknown): WaCatalogError {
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

/** Creates the catalog operations. Owner reads use the account's SMB token, dropped on a
 * GraphQL 190/400 error.
 */
export function createBusinessCatalogCoordinator(deps: CatalogDependencies) {
    let controller = new AbortController()

    async function getOwnerSession(signal: AbortSignal): Promise<WaSmbSession> {
        try {
            return await deps.smbSession.getSession({ failFast: true })
        } catch (error) {
            assertActive(signal)
            throw toCatalogAuthError(error)
        }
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
        const session = request.owner ? await getOwnerSession(request.signal) : null
        assertActive(request.signal)
        try {
            const data = await queryCatalogGraphql(deps.catalogRequest, {
                owner: request.owner,
                token: session?.accessToken ?? WA_CATALOG.PUBLIC_APPLICATION_TOKEN,
                docId: request.owner ? ownerId : publicId,
                variables,
                locale: request.locale,
                signal: request.signal,
                onInvalidToken: () => {
                    if (session) deps.smbSession.discard(session)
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
        resetCatalog: (): void => {
            const error = new WaCatalogError('CATALOG_DISCONNECTED', 'catalog connection closed')
            controller.abort(error)
            controller = new AbortController()
        }
    }
}
