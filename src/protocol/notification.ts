export const WA_NOTIFICATION_TYPES = Object.freeze({
    GROUP: 'w:gp2',
    ENCRYPT: 'encrypt',
    DEVICES: 'devices',
    ACCOUNT_SYNC: 'account_sync',
    SERVER: 'server',
    REGISTRATION: 'registration',
    NEWSLETTER: 'newsletter',
    BUSINESS: 'business',
    PICTURE: 'picture',
    HOSTED: 'hosted',
    MEDIA_RETRY: 'mediaretry',
    PASSKEY_PROLOGUE_REQUEST: 'passkey_prologue_request',
    CRSC_CONTINUATION: 'crsc_continuation'
} as const)

export const WA_BUSINESS_NOTIFICATION_TAGS = Object.freeze({
    VERIFIED_NAME: 'verified_name',
    REMOVE: 'remove',
    PROFILE: 'profile',
    PRODUCT_CATALOG: 'product_catalog',
    SUBSCRIPTIONS: 'subscriptions',
    FEATURE_FLAGS: 'feature_flags'
} as const)

export const WA_NEWSLETTER_NOTIFICATION_TAGS = Object.freeze({
    LIVE_UPDATES: 'live_updates'
} as const)

export const WA_REGISTRATION_NOTIFICATION_TAGS = Object.freeze({
    WA_OLD_REGISTRATION: 'wa_old_registration',
    DEVICE_LOGOUT: 'device_logout'
} as const)

export const WA_HOSTED_NOTIFICATION_TAGS = Object.freeze({
    ONBOARDING: 'onboarding',
    OFFBOARDING: 'offboarding',
    ONBOARDING_STATUS: 'onboarding_status',
    AUTH_CHALLENGE_METADATA: 'auth_challenge_metadata',
    SYNC: 'sync',
    NONCE_INFO: 'nonce_info',
    HINTS: 'hints',
    NONCE: 'nonce',
    PROVIDER_INFO: 'provider_info',
    LOGO_URL: 'logo_url',
    NAME: 'name',
    ID: 'id',
    SERVER_SIGNED_DATA: 'server_signed_data',
    LOGGING_CONTEXT: 'logging_context',
    SESSION_ID: 'session_id'
} as const)

export const WA_GROUP_NOTIFICATION_TAGS = Object.freeze({
    REMOVE: 'remove',
    ADD: 'add',
    DEMOTE: 'demote',
    DELETE: 'delete',
    PROMOTE: 'promote',
    MODIFY: 'modify',
    CREATE: 'create',
    SUBJECT: 'subject',
    DESCRIPTION: 'description',
    LOCKED: 'locked',
    UNLOCKED: 'unlocked',
    ANNOUNCEMENT: 'announcement',
    NOT_ANNOUNCEMENT: 'not_announcement',
    NO_FREQUENTLY_FORWARDED: 'no_frequently_forwarded',
    FREQUENTLY_FORWARDED_OK: 'frequently_forwarded_ok',
    INVITE: 'invite',
    EPHEMERAL: 'ephemeral',
    NOT_EPHEMERAL: 'not_ephemeral',
    REVOKE: 'revoke',
    SUSPENDED: 'suspended',
    UNSUSPENDED: 'unsuspended',
    GROWTH_LOCKED: 'growth_locked',
    GROWTH_UNLOCKED: 'growth_unlocked',
    LINK: 'link',
    UNLINK: 'unlink',
    LINKED_GROUP_PROMOTE: 'linked_group_promote',
    LINKED_GROUP_DEMOTE: 'linked_group_demote',
    MEMBERSHIP_APPROVAL_MODE: 'membership_approval_mode',
    MEMBERSHIP_APPROVAL_REQUEST: 'membership_approval_request',
    CREATED_MEMBERSHIP_REQUESTS: 'created_membership_requests',
    REVOKED_MEMBERSHIP_REQUESTS: 'revoked_membership_requests',
    ALLOW_NON_ADMIN_SUB_GROUP_CREATION: 'allow_non_admin_sub_group_creation',
    NOT_ALLOW_NON_ADMIN_SUB_GROUP_CREATION: 'not_allow_non_admin_sub_group_creation',
    ALLOW_ADMIN_REPORTS: 'allow_admin_reports',
    NOT_ALLOW_ADMIN_REPORTS: 'not_allow_admin_reports',
    REPORTS: 'reports',
    CREATED_SUB_GROUP_SUGGESTION: 'created_sub_group_suggestion',
    REVOKED_SUB_GROUP_SUGGESTIONS: 'revoked_sub_group_suggestions',
    CHANGE_NUMBER: 'change_number',
    MEMBER_ADD_MODE: 'member_add_mode',
    AUTO_ADD_DISABLED: 'auto_add_disabled',
    IS_CAPI_HOSTED_GROUP: 'is_capi_hosted_group',
    GROUP_SAFETY_CHECK: 'group_safety_check',
    LIMIT_SHARING_ENABLED: 'limit_sharing_enabled',
    MISSING_PARTICIPANT_IDENTIFICATION: 'missing_participant_identification',
    GROUP_HISTORY: 'group_history',
    NO_GROUP_HISTORY: 'no_group_history'
} as const)
