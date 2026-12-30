import { WA_MEX_PERSIST_IDS } from '@mex'

/** Catalog wire constants. The application token is WhatsApp's public client identifier.
 * Public query IDs come from the vendored MEX spec; owner query IDs are not in it.
 */
export const WA_CATALOG = Object.freeze({
    PUBLIC_APPLICATION_TOKEN: 'WA|787118555984857|7bb1544a3599aa180ac9a3f7688ba243',
    PUBLIC_ENDPOINT: 'https://graph.whatsapp.com/graphql/catalog',
    QUERY_TIMEOUT_MS: 32_000,
    MAX_RESPONSE_BYTES: 4 * 1_024 * 1_024,
    /** GraphQL error for a business without a catalog. */
    NO_CATALOG_ERROR: 2498052,
    /** GraphQL error for a missing product or malformed product ID. */
    PRODUCT_NOT_FOUND_ERROR: 2498053,
    PUBLIC_CATALOG_QUERY: WA_MEX_PERSIST_IDS.QueryCatalog.docId,
    OWNER_CATALOG_QUERY: '9957894520961099',
    PUBLIC_PRODUCT_QUERY: WA_MEX_PERSIST_IDS.QueryCatalogProduct.docId,
    OWNER_PRODUCT_QUERY: '24529100180014015',
    CREATE_CATALOG_MUTATION: '29232780583035464',
    ADD_PRODUCT_MUTATION: '24249359867999500',
    EDIT_PRODUCT_MUTATION: '9889773371084956',
    DELETE_PRODUCTS_MUTATION: '9376108569185474',
    PRODUCT_VISIBILITY_MUTATION: '9665162096898581',
    /** Host that uploaded product images are referenced from. */
    IMAGE_ORIGIN: 'https://mmg.whatsapp.net',
    MAX_PRODUCT_IMAGES: 10
} as const)
