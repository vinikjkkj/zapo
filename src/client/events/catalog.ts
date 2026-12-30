import {
    WaCatalogError,
    type WaCatalogImage,
    type WaCatalogPage,
    type WaCatalogProduct,
    type WaCatalogVideo
} from '@client/graph/catalog-operations'
import type { WaMexOperationResponses } from '@mex'
import { tryAsNumber, tryAsRecord } from '@util/coercion'

/** Requires a catalog object without retaining untyped response payloads. */
function requireRecord(value: unknown): Record<string, unknown> {
    const record = tryAsRecord(value)
    if (!record) throw new WaCatalogError('CATALOG_INVALID_RESPONSE', 'catalog object is missing')
    return record
}

/** Requires a wire string without coercing malformed remote values. */
function requiredString(value: unknown): string {
    if (typeof value !== 'string') {
        throw new WaCatalogError('CATALOG_INVALID_RESPONSE', 'catalog string is missing')
    }
    return value
}

/** Normalizes absent and empty catalog strings to null. */
function nullableString(value: unknown): string | null {
    if (value === null || value === undefined || value === '') return null
    return requiredString(value)
}

/** Converts decimal thousandths to major units without accepting unsafe integers. */
function price(value: unknown): number | null {
    if (value === null || value === undefined || value === '') return null
    if (typeof value !== 'string' || !/^\d+$/.test(value)) {
        throw new WaCatalogError('CATALOG_INVALID_RESPONSE', 'catalog price is invalid')
    }
    const amount = Number(value)
    if (!Number.isSafeInteger(amount)) {
        throw new WaCatalogError('CATALOG_INVALID_RESPONSE', 'catalog price exceeds safe precision')
    }
    return amount / 1_000
}

/** Converts a public or owner GraphQL product to the library's typed view. */
export function parseCatalogProduct(value: unknown): WaCatalogProduct {
    const item = requireRecord(value)
    const media = item.media === null || item.media === undefined ? null : requireRecord(item.media)
    const images: WaCatalogImage[] = []
    const videos: WaCatalogVideo[] = []
    if (media?.images !== null && media?.images !== undefined) {
        if (!Array.isArray(media.images)) {
            throw new WaCatalogError('CATALOG_INVALID_RESPONSE', 'catalog images are invalid')
        }
        for (const value of media.images) {
            const image = requireRecord(value)
            images.push({
                id: requiredString(image.id),
                requestedUrl: requiredString(image.request_image_url),
                originalUrl: requiredString(image.original_image_url)
            })
        }
    }
    if (media?.videos !== null && media?.videos !== undefined) {
        if (!Array.isArray(media.videos)) {
            throw new WaCatalogError('CATALOG_INVALID_RESPONSE', 'catalog videos are invalid')
        }
        for (const value of media.videos) {
            const video = requireRecord(value)
            if (
                (video.original_video_url === null || video.original_video_url === undefined) &&
                (video.thumbnail_url === null || video.thumbnail_url === undefined)
            )
                continue
            videos.push({
                id: nullableString(video.id),
                originalUrl: nullableString(video.original_video_url),
                thumbnailUrl: nullableString(video.thumbnail_url)
            })
        }
    }
    const sale =
        item.sale_price === null || item.sale_price === undefined
            ? null
            : requireRecord(item.sale_price)
    return {
        id: requiredString(item.id),
        title: requiredString(item.name),
        description:
            item.description === null || item.description === undefined
                ? ''
                : requiredString(item.description),
        retailerId:
            item.retailer_id === null || item.retailer_id === undefined
                ? ''
                : requiredString(item.retailer_id),
        url: item.url === null || item.url === undefined ? '' : requiredString(item.url),
        currencyCode: nullableString(item.currency),
        price: price(item.price),
        salePrice: price(sale?.price),
        isHidden:
            item.is_hidden === true ||
            item.is_hidden === 'TRUE' ||
            item.is_hidden === 'ISHIDDEN_TRUE',
        isSanctioned: item.is_sanctioned === true,
        availability: nullableString(item.product_availability ?? item.availability),
        reviewStatus: nullableString(tryAsRecord(item.status_info)?.status),
        images,
        videos
    }
}

/** Response field holding the public / owner catalog envelope. */
const CATALOG_FIELDS = Object.freeze({
    public: 'xwa_product_catalog_get_product_catalog' satisfies keyof WaMexOperationResponses['QueryCatalog'],
    owner: 'xfb_whatsapp_catalog'
} as const)

/** Response field holding the public / owner product envelope. */
const PRODUCT_FIELDS = Object.freeze({
    public: 'xwa_product_catalog_get_product' satisfies keyof WaMexOperationResponses['QueryCatalogProduct'],
    owner: 'xfb_whatsapp_catalog_product'
} as const)

/** Reads a catalog page from a public or owner GraphQL `data` object. */
export function parseCatalogPage(data: Record<string, unknown>, owner: boolean): WaCatalogPage {
    const container = requireRecord(data[owner ? CATALOG_FIELDS.owner : CATALOG_FIELDS.public])
    const catalog =
        container.product_catalog === null || container.product_catalog === undefined
            ? null
            : requireRecord(container.product_catalog)
    const values = catalog ? catalog.products : []
    if (!Array.isArray(values))
        throw new WaCatalogError('CATALOG_INVALID_RESPONSE', 'catalog products are invalid')
    const paging =
        catalog?.paging === null || catalog?.paging === undefined
            ? null
            : requireRecord(catalog.paging)
    return {
        products: values.map(parseCatalogProduct),
        after: nullableString(paging?.after),
        before: nullableString(paging?.before),
        catalogId: nullableString(catalog?.catalog_id),
        catalogName: nullableString(catalog?.catalog_name)
    }
}

/** Reads one product from a public or owner GraphQL `data` object. */
export function parseCatalogProductResponse(
    data: Record<string, unknown>,
    owner: boolean
): WaCatalogProduct {
    const container = requireRecord(data[owner ? PRODUCT_FIELDS.owner : PRODUCT_FIELDS.public])
    return parseCatalogProduct(requireRecord(container.product_catalog).product)
}

/** Reads the product returned by the add or edit mutation. */
export function parseCatalogProductMutation(
    data: Record<string, unknown>,
    field: 'xfb_whatsapp_catalog_add_product' | 'xfb_whatsapp_catalog_edit_product'
): WaCatalogProduct {
    return parseCatalogProduct(requireRecord(data[field]).product)
}

/** Reads how many products the delete mutation removed. */
export function parseCatalogDeletedCount(data: Record<string, unknown>): number {
    const count = tryAsNumber(requireRecord(data.xfb_whatsapp_catalog_delete_product).deleted_count)
    if (count === null)
        throw new WaCatalogError('CATALOG_INVALID_RESPONSE', 'catalog deleted count is missing')
    return count
}

/** Requires the success flag of a mutation that returns nothing else. */
export function assertCatalogMutationSuccess(
    data: Record<string, unknown>,
    field: 'xfb_whatsapp_catalog_create' | 'xfb_whatsapp_catalog_product_visibility_update'
): void {
    const { success } = requireRecord(data[field])
    if (typeof success !== 'boolean')
        throw new WaCatalogError('CATALOG_INVALID_RESPONSE', 'catalog success flag is missing')
    if (!success) throw new WaCatalogError('CATALOG_QUERY_FAILED', 'catalog change was refused')
}
