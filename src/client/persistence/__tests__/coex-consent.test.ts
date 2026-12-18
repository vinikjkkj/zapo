import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
    clearCoexEntrypoints,
    declineCoexConsent,
    findCoexProduct,
    grantCoexConsent,
    hasAnyCoexConsent,
    markCoexOnboarded,
    restoreCoexProduct
} from '@client/persistence/coex-consent'
import type { CoexProductState } from '@client/persistence/companion-host'

const NO_PRODUCTS: readonly CoexProductState[] = []

test('grant creates the product onboarded and consented at the same instant', () => {
    const products = grantCoexConsent(NO_PRODUCTS, { entrypoint: 1 }, 500)

    assert.deepEqual(products, [
        { entrypoint: 1, productId: 'default', onboardingTs: 500, chatHistorySharedTs: 500 }
    ])
})

test('grant keeps the onboarding time of a product already tracked', () => {
    const onboarded = markCoexOnboarded(NO_PRODUCTS, { entrypoint: 3 }, 100)

    const products = grantCoexConsent(onboarded, { entrypoint: 3 }, 900)

    assert.deepEqual(products, [
        { entrypoint: 3, productId: 'default', onboardingTs: 100, chatHistorySharedTs: 900 }
    ])
})

test('decline zeroes the consent, keeps the onboarding time, and tracks an unknown product', () => {
    const granted = grantCoexConsent(NO_PRODUCTS, { entrypoint: 1 }, 500)

    assert.deepEqual(declineCoexConsent(granted, { entrypoint: 1 }, 800), [
        { entrypoint: 1, productId: 'default', onboardingTs: 500, chatHistorySharedTs: 0 }
    ])
    assert.deepEqual(declineCoexConsent(NO_PRODUCTS, { entrypoint: 9 }, 800), [
        { entrypoint: 9, productId: 'default', onboardingTs: 800, chatHistorySharedTs: 0 }
    ])
})

test('markCoexOnboarded leaves a tracked product untouched and returns the same array', () => {
    const granted = grantCoexConsent(NO_PRODUCTS, { entrypoint: 6 }, 500)

    assert.equal(markCoexOnboarded(granted, { entrypoint: 6 }, 900), granted)
})

test('products with the same entrypoint but another product id are tracked separately', () => {
    const products = grantCoexConsent(
        grantCoexConsent(NO_PRODUCTS, { entrypoint: 1 }, 100),
        { entrypoint: 1, productId: 'other' },
        200
    )

    assert.equal(products.length, 2)
    assert.equal(findCoexProduct(products, { entrypoint: 1 })?.chatHistorySharedTs, 100)
    assert.equal(
        findCoexProduct(products, { entrypoint: 1, productId: 'other' })?.chatHistorySharedTs,
        200
    )
    assert.equal(findCoexProduct(products, { entrypoint: 2 }), null)
})

test('clearCoexEntrypoints drops every product under the entrypoints, whatever its id', () => {
    const products = [
        ...grantCoexConsent(NO_PRODUCTS, { entrypoint: 3 }, 100),
        ...grantCoexConsent(NO_PRODUCTS, { entrypoint: 2, productId: 'x' }, 100),
        ...grantCoexConsent(NO_PRODUCTS, { entrypoint: 1 }, 100)
    ]

    const cleared = clearCoexEntrypoints(products, [3, 2])

    assert.deepEqual(
        cleared.map((product) => product.entrypoint),
        [1]
    )
    assert.equal(clearCoexEntrypoints(cleared, [3, 2]), cleared)
})

test('hasAnyCoexConsent is true only while some product holds a positive consent time', () => {
    const granted = grantCoexConsent(NO_PRODUCTS, { entrypoint: 1 }, 100)

    assert.equal(hasAnyCoexConsent(NO_PRODUCTS), false)
    assert.equal(hasAnyCoexConsent(granted), true)
    assert.equal(hasAnyCoexConsent(declineCoexConsent(granted, { entrypoint: 1 }, 200)), false)
})

test('restoreCoexProduct puts a product back, or drops it when it was not tracked', () => {
    const before = grantCoexConsent(NO_PRODUCTS, { entrypoint: 1 }, 500)
    const changed = declineCoexConsent(before, { entrypoint: 1 }, 800)
    const other = grantCoexConsent(changed, { entrypoint: 6 }, 900)

    assert.deepEqual(restoreCoexProduct(other, { entrypoint: 1 }, before[0]), [before[0], other[1]])
    assert.deepEqual(restoreCoexProduct(other, { entrypoint: 6 }, null), changed)
    assert.equal(restoreCoexProduct(changed, { entrypoint: 6 }, null), changed)
})
