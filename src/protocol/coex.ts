import { WA_COEX_ONBOARDING_SURFACES } from '@protocol/coex-graph'

/** Product surfaces that can host a coex companion, as named on the wire (`product_surface`, `businessProduct`). */
export const WA_COEX_PRODUCT_SURFACES = Object.freeze({
    BUSINESS_PLATFORM: 'business_platform',
    AI_FROM_META: 'ai_from_meta',
    AUTOMATION: 'automation',
    AUTHORIZED_AGENT: 'authorized_agent',
    BB_PRO: 'bb_pro'
} as const)

export type WaCoexProductSurface =
    (typeof WA_COEX_PRODUCT_SURFACES)[keyof typeof WA_COEX_PRODUCT_SURFACES]

/**
 * Entrypoint ids a product's history consent is keyed under. `ai_from_meta`
 * carries two ids; the current one is 3, 2 is only matched when clearing state.
 */
export const WA_COEX_ENTRYPOINTS = Object.freeze({
    BUSINESS_PLATFORM: 1,
    AI_FROM_META_LEGACY: 2,
    AI_FROM_META: 3,
    AUTOMATION: 6,
    AUTHORIZED_AGENT: 8,
    BB_PRO: 9
} as const)

export type WaCoexEntrypoint = (typeof WA_COEX_ENTRYPOINTS)[keyof typeof WA_COEX_ENTRYPOINTS]

/** Entrypoint a `businessProduct` string resolves to when a hosted device asks for history. */
export const WA_COEX_PRODUCT_ENTRYPOINT: Readonly<Record<WaCoexProductSurface, WaCoexEntrypoint>> =
    Object.freeze({
        [WA_COEX_PRODUCT_SURFACES.BUSINESS_PLATFORM]: WA_COEX_ENTRYPOINTS.BUSINESS_PLATFORM,
        [WA_COEX_PRODUCT_SURFACES.AI_FROM_META]: WA_COEX_ENTRYPOINTS.AI_FROM_META,
        [WA_COEX_PRODUCT_SURFACES.AUTOMATION]: WA_COEX_ENTRYPOINTS.AUTOMATION,
        [WA_COEX_PRODUCT_SURFACES.AUTHORIZED_AGENT]: WA_COEX_ENTRYPOINTS.AUTHORIZED_AGENT,
        [WA_COEX_PRODUCT_SURFACES.BB_PRO]: WA_COEX_ENTRYPOINTS.BB_PRO
    })

/** Entrypoint a provider QR's `supportedOnboardingSurface` stores its history consent under. */
export const WA_COEX_ONBOARDING_SURFACE_ENTRYPOINT: Readonly<Record<number, WaCoexEntrypoint>> =
    Object.freeze({
        [WA_COEX_ONBOARDING_SURFACES.AI_FROM_META]: WA_COEX_ENTRYPOINTS.AI_FROM_META,
        [WA_COEX_ONBOARDING_SURFACES.BUSINESS_PLATFORM]: WA_COEX_ENTRYPOINTS.BUSINESS_PLATFORM,
        [WA_COEX_ONBOARDING_SURFACES.AUTOMATION]: WA_COEX_ENTRYPOINTS.AUTOMATION,
        [WA_COEX_ONBOARDING_SURFACES.AUTHORIZED_AGENT]: WA_COEX_ENTRYPOINTS.AUTHORIZED_AGENT,
        [WA_COEX_ONBOARDING_SURFACES.BB_PRO]: WA_COEX_ENTRYPOINTS.BB_PRO
    })

/** Every entrypoint id a product's state may be stored under (offboarding clears all of them). */
export const WA_COEX_PRODUCT_ENTRYPOINT_IDS: Readonly<
    Record<WaCoexProductSurface, readonly WaCoexEntrypoint[]>
> = Object.freeze({
    [WA_COEX_PRODUCT_SURFACES.BUSINESS_PLATFORM]: [WA_COEX_ENTRYPOINTS.BUSINESS_PLATFORM],
    [WA_COEX_PRODUCT_SURFACES.AI_FROM_META]: [
        WA_COEX_ENTRYPOINTS.AI_FROM_META,
        WA_COEX_ENTRYPOINTS.AI_FROM_META_LEGACY
    ],
    [WA_COEX_PRODUCT_SURFACES.AUTOMATION]: [WA_COEX_ENTRYPOINTS.AUTOMATION],
    [WA_COEX_PRODUCT_SURFACES.AUTHORIZED_AGENT]: [WA_COEX_ENTRYPOINTS.AUTHORIZED_AGENT],
    [WA_COEX_PRODUCT_SURFACES.BB_PRO]: [WA_COEX_ENTRYPOINTS.BB_PRO]
})

/**
 * Defaults for the coex full-history sync. The app reads the three tunables
 * from server AB props; zapo has no way to read those, so the app defaults are
 * pinned here.
 */
export const WA_COEX_HISTORY_DEFAULTS = Object.freeze({
    /** Product id a consent record is stored under when the caller does not name one. */
    PRODUCT_ID: 'default',
    /** Oldest history shared before the consent time, in days (an upper bound for a device-declared limit). */
    WINDOW_DAYS: 180,
    /** Longest a hosted device may wait after consent before asking (app AB prop 9908 capped at 20 days; default 20 days). */
    REQUEST_MAX_AGE_MS: 1_728_000_000,
    /** Messages per chunk for a hosted device (app AB prop 8778, default 2500; other companions use 5000). */
    CHUNK_MESSAGES: 2_500,
    /** Largest serialized `HistorySync` delivered inline instead of as a media blob (app AB prop 3680, default 100 kB). */
    INLINE_MAX_BYTES: 100_000,
    /** Safety cap on the chats the default store-backed message source reads. */
    MAX_CHATS: 1_000
} as const)
