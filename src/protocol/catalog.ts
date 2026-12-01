import { WA_MEX_PERSIST_IDS } from '@mex'

/** Catalog wire constants. The application token is WhatsApp's public client identifier.
 * Public query IDs come from the vendored MEX spec; owner query IDs are not in it.
 */
export const WA_CATALOG = Object.freeze({
    PUBLIC_APPLICATION_TOKEN: 'WA|787118555984857|7bb1544a3599aa180ac9a3f7688ba243',
    PUBLIC_ENDPOINT: 'https://graph.whatsapp.com/graphql/catalog',
    OWNER_ENDPOINT: 'https://graph.facebook.com/graphql',
    AUTH_XMLNS: 'fb:thrift_iq',
    NONCE_SMAX_ID: '118',
    TOKEN_SMAX_ID: '104',
    RECOVERY_USE_CASE: '547',
    NONCE_WAIT_MS: 20_000,
    QUERY_TIMEOUT_MS: 32_000,
    AUTH_COOLDOWN_MS: 60_000,
    MAX_RESPONSE_BYTES: 4 * 1_024 * 1_024,
    /** GraphQL error for a business without a catalog. */
    NO_CATALOG_ERROR: 2498052,
    /** GraphQL error for a missing product or malformed product ID. */
    PRODUCT_NOT_FOUND_ERROR: 2498053,
    PUBLIC_CATALOG_QUERY: WA_MEX_PERSIST_IDS.QueryCatalog.docId,
    OWNER_CATALOG_QUERY: '9957894520961099',
    PUBLIC_PRODUCT_QUERY: WA_MEX_PERSIST_IDS.QueryCatalogProduct.docId,
    OWNER_PRODUCT_QUERY: '24529100180014015'
} as const)
