/** `fb:thrift_iq` stanzas that hand a session-authenticated Meta access token to the account. */
export const WA_COEX_SMB_IQ = Object.freeze({
    XMLNS: 'fb:thrift_iq',
    SMAX_ID_NONCE_REQUEST: '118',
    SMAX_ID_ACCESS_TOKEN: '104',
    NONCE_REQUEST_ACCEPTED_STATUS: 'Success',
    NONCE_REQUEST_RECOVERY_STATUS: 'RecoveryRequired',
    INCORRECT_NONCE_CODE: 432,
    NONCE_MIN_LENGTH: 4,
    NONCE_MAX_LENGTH: 64
} as const)

export const WA_COEX_SMB_NODE_TAGS = Object.freeze({
    AD_ACCOUNT_NONCE: 'wa_ad_account_nonce',
    RECOVERY_NONCE: 'recovery_nonce',
    RESULT: 'result',
    PARAMETERS: 'parameters',
    CODE: 'code',
    BUSINESS_PERSON: 'business_person',
    ACCESS_TOKEN: 'access_token',
    SESSION_COOKIES: 'session_cookies'
} as const)

/** `use_case` of the `<recovery_nonce>` bulletin that carries the SMB token nonce. */
export const WA_COEX_SMB_RECOVERY_NONCE_USE_CASE = '547'

export const WA_COEX_GRAPH = Object.freeze({
    ENDPOINT: 'https://graph.facebook.com/graphql',
    DEFAULT_LANG: 'en_US',
    OAUTH_ERROR_CODE: 190,
    DEFAULT_ERROR_CODE: 417
} as const)

/**
 * GraphQL persisted-query ids of the coexistence onboarding. They are 16-17
 * digit integers, so they stay strings and are written into the JSON body
 * verbatim: a `Number` would round the low digits.
 */
export const WA_COEX_GRAPH_DOC_IDS = Object.freeze({
    PROCESS_AUTH_CHALLENGE: '24543378335258478',
    PAIRING_STATUS_CALLBACK: '31078063165141699',
    QR_CODE_FETCH: '24841883078769880',
    COMPANION_RE_REG_PAIRING_INFO: '24553751784267653',
    UNIFIED_ONBOARDING: '26286995264262963',
    PROCESS_NATIVE_ONBOARDING_REQUEST: '31316100381338716',
    PROCESS_MULTI_ONBOARDING: '10079737888797979',
    PROCESS_MULTI_OFFBOARDING: '30859353047041300',
    BSP_INFO_QUERY: '24220373647641240',
    PRE_ONBOARDING_SETUP: '7561363953900832'
} as const)

export const WA_COEX_PAIRING_STATUS = Object.freeze({
    PAIRED: 'PAIRED',
    ERROR: 'ERROR'
} as const)

/** `CoexAuth.supportedOnboardingSurface` values carried by the provider QR. */
export const WA_COEX_ONBOARDING_SURFACES = Object.freeze({
    AI_FROM_META: 0,
    BUSINESS_PLATFORM: 1,
    AUTOMATION: 2,
    AUTHORIZED_AGENT: 3,
    BB_PRO: 4
} as const)

export const WA_COEX_QR_PREFIX = 'HOSTED_'

/** Platform field of a hosted pairing string (the Cloud API hosted device). */
export const WA_COEX_PAIRING_PLATFORM = 'j'
