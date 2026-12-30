/** Authenticated Meta GraphQL endpoint and its error codes. */
export const WA_META_GRAPH = Object.freeze({
    ENDPOINT: 'https://graph.facebook.com/graphql',
    DEFAULT_LANG: 'en_US',
    OAUTH_ERROR_CODE: 190,
    DEFAULT_ERROR_CODE: 417
} as const)
