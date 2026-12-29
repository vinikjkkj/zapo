/** Catalog image URLs. Upload the image before using it in a product message. */
export interface WaCatalogImage {
    readonly id: string
    readonly requestedUrl: string
    readonly originalUrl: string
}

/** Catalog video URLs, independent of message media uploads. */
export interface WaCatalogVideo {
    readonly id: string | null
    readonly originalUrl: string | null
    readonly thumbnailUrl: string | null
}

/** A catalog product. Prices are major currency units; absent prices are null. */
export interface WaCatalogProduct {
    readonly id: string
    readonly title: string
    readonly description: string
    readonly retailerId: string
    readonly url: string
    readonly currencyCode: string | null
    readonly price: number | null
    readonly salePrice: number | null
    readonly isHidden: boolean
    readonly isSanctioned: boolean
    readonly availability: string | null
    readonly images: readonly WaCatalogImage[]
    readonly videos: readonly WaCatalogVideo[]
}

/** Image dimensions and response locale for catalog queries. */
export interface WaCatalogQueryOptions {
    /** Positive integer; defaults to 100. */
    readonly imageWidth?: number
    /** Positive integer; defaults to 100. */
    readonly imageHeight?: number
    /** Defaults to en_US. Hyphens are converted to underscores. */
    readonly locale?: string
}

/** Explicit pagination for a catalog. No additional pages are fetched automatically. */
export interface WaCatalogPageOptions extends WaCatalogQueryOptions {
    readonly after?: string
}

/** One catalog page. A null cursor means there is no next page.
 * A business without a catalog yields an empty page with null metadata.
 */
export interface WaCatalogPage {
    readonly products: readonly WaCatalogProduct[]
    readonly after: string | null
    readonly before: string | null
    readonly catalogId: string | null
    readonly catalogName: string | null
}

/** Every {@link WaCatalogError.code}. */
export const WA_CATALOG_ERROR_CODES = Object.freeze({
    /** The client is not connected, or the connection closed mid-request. */
    DISCONNECTED: 'CATALOG_DISCONNECTED',
    /** The HTTP query exceeded its deadline. */
    QUERY_TIMEOUT: 'CATALOG_QUERY_TIMEOUT',
    /** The server rejected the query, or the HTTP transport failed. */
    QUERY_FAILED: 'CATALOG_QUERY_FAILED',
    /** The server answered with a malformed payload. */
    INVALID_RESPONSE: 'CATALOG_INVALID_RESPONSE',
    /** The configured proxy cannot carry catalog HTTP requests (it must be an http.Agent). */
    PROXY_UNSUPPORTED: 'CATALOG_PROXY_UNSUPPORTED',
    /** Owner authentication failed (IQ transport or server error). */
    AUTH_FAILED: 'CATALOG_AUTH_FAILED',
    /** The authentication nonce push did not arrive in time. */
    NONCE_TIMEOUT: 'CATALOG_NONCE_TIMEOUT',
    /** The server rejected the nonce twice (IQ error 432). */
    INCORRECT_NONCE: 'CATALOG_INCORRECT_NONCE',
    /** Too many authentication attempts (IQ error 429 or 431); retry after a cooldown. */
    THROTTLED: 'CATALOG_THROTTLED',
    /** The account must complete recovery before owner catalog reads. */
    RECOVERY_REQUIRED: 'CATALOG_RECOVERY_REQUIRED'
} as const)

export type WaCatalogErrorCode =
    (typeof WA_CATALOG_ERROR_CODES)[keyof typeof WA_CATALOG_ERROR_CODES]

/** Catalog failure without raw server payloads or authentication material.
 * `remoteCode` is the GraphQL / auth IQ error code, else the failed HTTP status, else null.
 */
export class WaCatalogError extends Error {
    public readonly name = 'WaCatalogError'

    public constructor(
        public readonly code: WaCatalogErrorCode,
        message: string,
        public readonly remoteCode: number | null = null
    ) {
        super(message)
    }
}
