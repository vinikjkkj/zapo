import { Readable } from 'node:stream'

import { WaMetaGraphError } from '@client/graph/graph-client'
import type { WaUploadMediaSource } from '@client/media'
import type { WaMexOperationVariables } from '@mex'
import { WA_CATALOG } from '@protocol/catalog'
import { isLidJid, isUserJid, normalizeRecipientJid, toUserJid } from '@protocol/jid'

/** GraphQL error codes on which WA Web drops the account token. */
const INVALID_TOKEN_CODES: ReadonlySet<number | undefined> = new Set([190, 400])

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
    /** Meta review state, such as `NO_REVIEW` or `APPROVED`; null when the server omits it. */
    readonly reviewStatus: string | null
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

/** A product image: new media to upload, or the URL of an image the catalog already holds. */
export type WaCatalogImageInput = WaUploadMediaSource | { readonly url: string }

/** Contents of a catalog product. Omitted optional fields are left empty. */
export interface WaCatalogProductInput {
    readonly title: string
    /** 1 to 10 images; the first one is the cover. */
    readonly images: readonly WaCatalogImageInput[]
    readonly description?: string
    readonly url?: string
    readonly retailerId?: string
    /** Major currency units, up to three decimals. Requires `currencyCode`. */
    readonly price?: number
    /** Major currency units, up to three decimals. Requires `price`. */
    readonly salePrice?: number
    /** ISO 4217 code, such as BRL. */
    readonly currencyCode?: string
    /** URLs of videos the product already has; an edit without them removes the videos. */
    readonly videoUrls?: readonly string[]
    /** Defaults to false. */
    readonly isHidden?: boolean
}

/** Full replacement contents of a product; `isHidden` is explicit so an edit never unhides it by omission. */
export interface WaCatalogProductEdit extends WaCatalogProductInput {
    readonly isHidden: boolean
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
    /** Owner authentication failed (IQ transport or server error). */
    AUTH_FAILED: 'CATALOG_AUTH_FAILED',
    /** The authentication nonce push did not arrive in time. */
    NONCE_TIMEOUT: 'CATALOG_NONCE_TIMEOUT',
    /** The server rejected the nonce twice (IQ error 432). */
    INCORRECT_NONCE: 'CATALOG_INCORRECT_NONCE',
    /** Too many authentication attempts (IQ error 429 or 431); retry after a cooldown. */
    THROTTLED: 'CATALOG_THROTTLED',
    /** The account must complete recovery before owner catalog requests. */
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

/** Validates image dimensions before issuing a catalog request. */
function positiveInteger(value: number, field: string): number {
    if (!Number.isSafeInteger(value) || value <= 0)
        throw new Error(`${field} must be a positive integer`)
    return value
}

/** Rejects empty or padded product IDs. */
export function requireProductId(value: string): string {
    if (!value || value.trim() !== value)
        throw new Error('product ID must be non-empty without surrounding whitespace')
    return value
}

/** True for GraphQL errors meaning the business has no catalog or the product is missing. */
export function isCatalogNotFound(error: unknown, codes: readonly number[]): boolean {
    return (
        error instanceof WaCatalogError &&
        error.remoteCode !== null &&
        codes.includes(error.remoteCode)
    )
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

/** Converts major units to the decimal-thousandths string the catalog takes. */
function toThousandths(value: number, field: string): string {
    const amount = Math.round(value * 1_000)
    if (!Number.isSafeInteger(amount) || amount < 0 || amount / 1_000 !== value)
        throw new Error(`${field} must be a non-negative amount with at most three decimals`)
    return String(amount)
}

/** Requires an absolute http(s) URL. */
function requireHttpUrl(value: string, field: string): string {
    if (!URL.canParse(value) || !/^https?:$/.test(new URL(value).protocol))
        throw new Error(`${field} must be an absolute http(s) URL`)
    return value
}

/** Narrows an image input to an existing image; HTTP response streams also carry a `url`. */
export function isCatalogImageUrl(image: WaCatalogImageInput): image is { readonly url: string } {
    return (
        typeof image !== 'string' && !(image instanceof Uint8Array) && !(image instanceof Readable)
    )
}

/** Validates a product and builds its wire fields, all but the images. */
export function buildCatalogProductInfo(
    input: WaCatalogProductInput
): Readonly<Record<string, unknown>> {
    if (!input.title.trim()) throw new Error('product title cannot be empty')
    const { images, price, salePrice, currencyCode, videoUrls } = input
    if (images.length === 0 || images.length > WA_CATALOG.MAX_PRODUCT_IMAGES)
        throw new Error(`product requires 1 to ${WA_CATALOG.MAX_PRODUCT_IMAGES} images`)
    for (const image of images) if (isCatalogImageUrl(image)) requireHttpUrl(image.url, 'image url')
    if (price !== undefined && !/^[A-Z]{3}$/.test(currencyCode ?? ''))
        throw new Error('product price requires an ISO 4217 currencyCode')
    if (salePrice !== undefined && price === undefined)
        throw new Error('product salePrice requires a price')
    return {
        name: input.title,
        is_hidden: input.isHidden ?? false,
        ...(input.description ? { description: input.description } : {}),
        ...(input.url ? { url: requireHttpUrl(input.url, 'product url') } : {}),
        ...(input.retailerId ? { retailer_id: input.retailerId } : {}),
        ...(price !== undefined
            ? { currency: currencyCode, price: toThousandths(price, 'price') }
            : {}),
        ...(salePrice !== undefined ? { sale_price: toThousandths(salePrice, 'salePrice') } : {}),
        ...(videoUrls?.length
            ? {
                  media: {
                      video: videoUrls.map((url) => ({ url: requireHttpUrl(url, 'video url') }))
                  }
              }
            : {})
    }
}

/** Input of the add mutation, or of the edit one when `productId` is given. */
export function buildCatalogProductMutation(
    ownJid: string,
    info: Readonly<Record<string, unknown>>,
    imageUrls: readonly string[],
    productId?: string
): Readonly<Record<string, unknown>> {
    return {
        product: {
            biz_jid: ownJid,
            ...(productId !== undefined ? { product_id: productId } : {}),
            width: 100,
            height: 100,
            product_info: {
                ...info,
                media: {
                    ...(info.media as Record<string, unknown> | undefined),
                    image: imageUrls.map((url) => ({ url }))
                }
            }
        }
    }
}

/** True when a GraphQL error code (never the HTTP status) rejects the account token. */
export function isCatalogTokenRejected(error: unknown): boolean {
    return (
        error instanceof WaMetaGraphError &&
        error.errors.some((entry) => INVALID_TOKEN_CODES.has(entry.code))
    )
}

/** Maps a Graph failure to the catalog error, without the server text it may carry. */
export function toCatalogQueryError(error: unknown): WaCatalogError {
    if (!(error instanceof WaMetaGraphError))
        return new WaCatalogError('CATALOG_QUERY_FAILED', 'catalog query failed')
    if (error.timedOut)
        return new WaCatalogError('CATALOG_QUERY_TIMEOUT', 'catalog query timed out')
    const { httpStatus } = error
    const failedStatus =
        httpStatus !== undefined && (httpStatus < 200 || httpStatus >= 300) ? httpStatus : null
    if (error.code === 'invalid_response' && failedStatus === null)
        return new WaCatalogError('CATALOG_INVALID_RESPONSE', 'catalog response is malformed')
    return new WaCatalogError(
        'CATALOG_QUERY_FAILED',
        'catalog query failed',
        error.errors[0]?.code ?? failedStatus
    )
}
