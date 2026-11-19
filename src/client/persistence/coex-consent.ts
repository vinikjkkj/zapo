import type { CoexProductState } from '@client/persistence/companion-host'
import { WA_COEX_HISTORY_DEFAULTS } from '@protocol/constants'

const DEFAULT_PRODUCT_ID = WA_COEX_HISTORY_DEFAULTS.PRODUCT_ID

interface CoexProductKey {
    readonly entrypoint: number
    readonly productId?: string
}

function sameProduct(state: CoexProductState, key: CoexProductKey): boolean {
    return (
        state.entrypoint === key.entrypoint &&
        state.productId === (key.productId ?? DEFAULT_PRODUCT_ID)
    )
}

/** The state stored for a product, or `null` when it was never onboarded or consented. */
export function findCoexProduct(
    products: readonly CoexProductState[],
    key: CoexProductKey
): CoexProductState | null {
    return products.find((product) => sameProduct(product, key)) ?? null
}

/** `true` when any product holds a positive consent timestamp. */
export function hasAnyCoexConsent(products: readonly CoexProductState[]): boolean {
    return products.some((product) => product.chatHistorySharedTs > 0)
}

function replaceProduct(
    products: readonly CoexProductState[],
    next: CoexProductState
): readonly CoexProductState[] {
    const index = products.findIndex((product) => sameProduct(product, next))
    if (index === -1) {
        return [...products, next]
    }
    const copy = [...products]
    copy[index] = next
    return copy
}

/**
 * Records that the user agreed to share chat history for a product at `nowMs`,
 * creating the product (onboarded now) when it is not tracked yet.
 */
export function grantCoexConsent(
    products: readonly CoexProductState[],
    key: CoexProductKey,
    nowMs: number
): readonly CoexProductState[] {
    const existing = findCoexProduct(products, key)
    return replaceProduct(products, {
        entrypoint: key.entrypoint,
        productId: key.productId ?? DEFAULT_PRODUCT_ID,
        onboardingTs: existing && existing.onboardingTs > 0 ? existing.onboardingTs : nowMs,
        chatHistorySharedTs: nowMs
    })
}

/**
 * Records that the user refused to share chat history for a product: the
 * consent timestamp drops to `0` and the onboarding time is kept. A product not
 * tracked yet is created as onboarded now without consent.
 */
export function declineCoexConsent(
    products: readonly CoexProductState[],
    key: CoexProductKey,
    nowMs: number
): readonly CoexProductState[] {
    const existing = findCoexProduct(products, key)
    return replaceProduct(products, {
        entrypoint: key.entrypoint,
        productId: key.productId ?? DEFAULT_PRODUCT_ID,
        onboardingTs: existing && existing.onboardingTs > 0 ? existing.onboardingTs : nowMs,
        chatHistorySharedTs: 0
    })
}

/** Tracks a product as onboarded without consent; a product already tracked is left as is. */
export function markCoexOnboarded(
    products: readonly CoexProductState[],
    key: CoexProductKey,
    nowMs: number
): readonly CoexProductState[] {
    if (findCoexProduct(products, key)) {
        return products
    }
    return [
        ...products,
        {
            entrypoint: key.entrypoint,
            productId: key.productId ?? DEFAULT_PRODUCT_ID,
            onboardingTs: nowMs,
            chatHistorySharedTs: 0
        }
    ]
}

/** Drops every product stored under any of `entrypoints`, whatever its product id. */
export function clearCoexEntrypoints(
    products: readonly CoexProductState[],
    entrypoints: readonly number[]
): readonly CoexProductState[] {
    const kept = products.filter((product) => !entrypoints.includes(product.entrypoint))
    return kept.length === products.length ? products : kept
}

/** Puts a product back to a state read earlier, or drops it when it was not tracked then. */
export function restoreCoexProduct(
    products: readonly CoexProductState[],
    key: CoexProductKey,
    previous: CoexProductState | null
): readonly CoexProductState[] {
    if (previous) {
        return replaceProduct(products, previous)
    }
    const kept = products.filter((product) => !sameProduct(product, key))
    return kept.length === products.length ? products : kept
}
