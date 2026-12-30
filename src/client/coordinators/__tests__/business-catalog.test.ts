import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'

import { createBusinessCoordinator } from '@client/coordinators/WaBusinessCoordinator'
import {
    WaSmbSessionCoordinator,
    type WaSmbSessionCoordinatorDeps
} from '@client/coordinators/WaSmbSessionCoordinator'
import { WaCatalogError, type WaCatalogProductEdit } from '@client/graph/catalog-operations'
import { WaMetaGraphClient } from '@client/graph/graph-client'
import { createNoopLogger } from '@infra/log/types'
import type { WaMediaTransferClient } from '@media/transfer/WaMediaTransferClient'
import { WA_MEX_PERSIST_IDS } from '@mex'
import { WA_CATALOG } from '@protocol/catalog'
import { WA_META_GRAPH } from '@protocol/meta-graph'
import type { BinaryNode, WaProxyTransport } from '@transport/types'
import { TEXT_DECODER, TEXT_ENCODER } from '@util/bytes'

const product = {
    id: '123',
    name: 'Coffee',
    description: 'Ground coffee',
    currency: 'BRL',
    price: '100000',
    sale_price: { price: '95000' },
    retailer_id: 'sku',
    url: 'https://example.com/item',
    media: {
        images: [
            {
                id: 'image',
                request_image_url: 'https://example.com/small.jpg',
                original_image_url: 'https://example.com/full.jpg'
            }
        ]
    }
}
const nonceNode: BinaryNode = {
    tag: 'notification',
    attrs: { from: 's.whatsapp.net', id: 'nonce-push', type: 'business', t: '123' },
    content: [{ tag: 'wa_ad_account_nonce', attrs: {}, content: 'private-nonce' }]
}
function result(content: BinaryNode[]): BinaryNode {
    return { tag: 'iq', attrs: { from: 's.whatsapp.net', type: 'result' }, content }
}
type Request = {
    doc_id: string
    access_token: string
    variables: {
        request: Record<string, Record<string, unknown>>
        input?: Record<string, unknown>
    }
    locale?: string
    lang?: string
}

function setup(
    options: {
        owner?: boolean
        query?: (node: BinaryNode, session: WaSmbSessionCoordinator) => Promise<BinaryNode>
        response?: (request: Request) => unknown
        waitMs?: number
        uploadBody?: string
        onUpload?: () => void
        getOwnJid?: () => Promise<string | null>
    } = {}
) {
    const iq: BinaryNode[] = []
    const acks: BinaryNode[] = []
    const requests: Request[] = []
    const urls: string[] = []
    const uploads: string[] = []
    const fetchStub = (async (url: string, init: { readonly body: Uint8Array }) => {
        const request = JSON.parse(TEXT_DECODER.decode(init.body)) as Request
        requests.push(request)
        urls.push(url)
        const owner = url === WA_META_GRAPH.ENDPOINT
        let data: unknown
        if (request.variables.request?.product_catalog) {
            data = {
                [owner ? 'xfb_whatsapp_catalog' : 'xwa_product_catalog_get_product_catalog']: {
                    product_catalog: {
                        products: [product],
                        paging: { after: 'opaque+/=', before: '' },
                        catalog_id: owner ? 'catalog-id' : null
                    }
                }
            }
        } else if (request.variables.request?.product) {
            data = {
                [owner ? 'xfb_whatsapp_catalog_product' : 'xwa_product_catalog_get_product']: {
                    product_catalog: { product }
                }
            }
        }
        return new Response(JSON.stringify(options.response?.(request) ?? { data }))
    }) as unknown as typeof fetch
    const session: WaSmbSessionCoordinator = new WaSmbSessionCoordinator({
        logger: createNoopLogger(),
        authClient: {
            getCurrentCredentials: () => ({ meJid: '5511@s.whatsapp.net' })
        } as unknown as WaSmbSessionCoordinatorDeps['authClient'],
        isMobilePrimary: () => false,
        nonceTimeoutMs: options.waitMs ?? 100,
        retryDelaysMs: [1],
        sendNode: async (node) => {
            acks.push(node)
        },
        queryWithContext: async (_context, node) => {
            iq.push(node)
            if (options.query) return options.query(node, session)
            if (node.attrs.smax_id === '118') {
                await session.handleNonceNode(nonceNode)
                return result([{ tag: 'result', attrs: { status: 'Success' } }])
            }
            return result([
                { tag: 'access_token', attrs: {}, content: 'private-token' },
                { tag: 'session_cookies', attrs: {}, content: 'private-cookies' },
                { tag: 'business_person', attrs: { id: 'person' } }
            ])
        }
    })
    const coordinator = createBusinessCoordinator({
        smbSession: session,
        catalogGraph: new WaMetaGraphClient({
            proxy: { dispatch: () => true } as unknown as WaProxyTransport,
            fetch: fetchStub
        }),
        isConnected: () => true,
        isOwnJid: () => options.owner ?? false,
        getPrimaryIdentityKeyPair: () => null,
        getOwnJid: options.getOwnJid ?? (async () => '5511@s.whatsapp.net'),
        queryWithContext: () => Promise.reject(new Error('unused')),
        getMediaConn: async () => ({
            auth: 'media-auth',
            hosts: [{ hostname: 'upload.example.com', isFallback: false }],
            expiresAtMs: Date.now() + 60_000
        }),
        mediaTransfer: {
            uploadStream: async ({
                url,
                body
            }: {
                readonly url: string
                readonly body: unknown
            }) => {
                uploads.push(url)
                if (body instanceof Readable) await body.toArray()
                options.onUpload?.()
                return { status: 200, ok: true, headers: {}, body: null, url }
            },
            readResponseBytes: async () =>
                TEXT_ENCODER.encode(options.uploadBody ?? '{"direct_path":"/v/image?ccb=1"}')
        } as unknown as WaMediaTransferClient,
        logger: createNoopLogger(),
        generateSid: async () => 'test-sid'
    })
    const disconnect = (): void => {
        coordinator.resetCatalog()
        session.reset()
    }
    return { coordinator, disconnect, iq, acks, requests, urls, uploads }
}

test('catalog public page preserves cursor and encodes decimal-string dimensions', async () => {
    const { coordinator, requests, iq, urls } = setup()
    const page = await coordinator.getCatalog('5511:4@s.whatsapp.net', {
        after: 'opaque+/=',
        imageWidth: 300,
        locale: 'pt-BR'
    })
    assert.equal(iq.length, 0)
    assert.deepEqual(urls, [WA_CATALOG.PUBLIC_ENDPOINT])
    assert.deepEqual(requests[0], {
        access_token: WA_CATALOG.PUBLIC_APPLICATION_TOKEN,
        doc_id: WA_MEX_PERSIST_IDS.QueryCatalog.docId,
        lang: 'pt_BR',
        variables: {
            request: {
                product_catalog: {
                    jid: '5511@s.whatsapp.net',
                    width: '300',
                    height: '100',
                    limit: '10',
                    after: 'opaque+/=',
                    allow_shop_source: 'ALLOWSHOPSOURCE_FALSE'
                }
            }
        }
    })
    assert.equal(page.after, 'opaque+/=')
    assert.equal(page.before, null)
    assert.equal(page.catalogId, null)
    assert.equal(page.products[0].price, 100)
    assert.equal(page.products[0].salePrice, 95)
    assert.equal(page.products[0].images[0].originalUrl, 'https://example.com/full.jpg')
    assert.equal(requests.length, 1)
})

test('catalog owner auth coalesces callers, accepts early push, caches token and resets on disconnect', async () => {
    const { coordinator, disconnect, requests, iq, acks } = setup({ owner: true })
    const [page, item] = await Promise.all([
        coordinator.getCatalog('5511@s.whatsapp.net'),
        coordinator.getProduct('5511@lid', '123')
    ])
    assert.equal(page.catalogId, 'catalog-id')
    assert.equal(item?.title, 'Coffee')
    assert.equal(iq.length, 2)
    assert.equal(acks.length, 1)
    assert.deepEqual(acks[0].attrs, {
        to: 's.whatsapp.net',
        class: 'notification',
        type: 'business',
        id: 'nonce-push'
    })
    assert.ok(
        requests.every(
            (r) =>
                r.access_token === 'private-token' && r.locale === 'en_US' && r.lang === undefined
        )
    )
    assert.equal(requests[0].variables.request.platform, 'WEB')
    assert.equal(requests[0].variables.request.product_catalog.allow_shop_source, false)
    await coordinator.getCatalog('5511@s.whatsapp.net')
    assert.equal(iq.length, 2)
    disconnect()
    await coordinator.getCatalog('5511@s.whatsapp.net')
    assert.equal(iq.length, 4)
})

test('catalog missing product maps only the known remote not-found errors to null', async () => {
    for (const code of [2498052, 2498053]) {
        for (const owner of [false, true]) {
            const missing = setup({
                owner,
                response: () => ({ errors: [{ code, message: 'private server details' }] })
            })
            assert.equal(await missing.coordinator.getProduct('5511@s.whatsapp.net', 'x'), null)
        }
    }
    const denied = setup({
        response: () => ({ errors: [{ code: 2498054, message: 'private server details' }] })
    })
    await assert.rejects(
        denied.coordinator.getProduct('5511@s.whatsapp.net', '123'),
        (error: unknown) => {
            assert.ok(error instanceof WaCatalogError)
            assert.equal(error.remoteCode, 2498054)
            assert.doesNotMatch(error.message, /private server/)
            return true
        }
    )
})

test('catalog invalid token clears cache without silently replaying a request', async () => {
    let reject = true
    const { coordinator, iq, requests } = setup({
        owner: true,
        response: () => (reject ? { errors: [{ code: 190 }] } : undefined)
    })
    await assert.rejects(coordinator.getCatalog('5511@s.whatsapp.net'), { remoteCode: 190 })
    assert.equal(requests.length, 1)
    reject = false
    await coordinator.getCatalog('5511@s.whatsapp.net')
    assert.equal(iq.length, 4)
})

test('catalog validates inputs before starting authentication or HTTP', async () => {
    const { coordinator, iq, requests } = setup({ owner: true })
    await assert.rejects(coordinator.getCatalog('123@g.us'), /user JID/)
    await assert.rejects(
        coordinator.getCatalog('5511@s.whatsapp.net', { imageWidth: 1.5 }),
        /positive integer/
    )
    await assert.rejects(coordinator.getProduct('5511@s.whatsapp.net', ''), /non-empty/)
    await assert.rejects(coordinator.getProduct('5511@s.whatsapp.net', ' 123'), /whitespace/)
    assert.equal(iq.length, 0)
    assert.equal(requests.length, 0)
})

test('catalog auth recovery and throttle surface explicitly without public fallback', async () => {
    for (const [code, node] of [
        [
            'CATALOG_RECOVERY_REQUIRED',
            result([
                {
                    tag: 'result',
                    attrs: { status: 'RecoveryRequired', email: 'private@example.com' }
                }
            ])
        ],
        [
            'CATALOG_THROTTLED',
            {
                tag: 'iq',
                attrs: { from: 's.whatsapp.net', type: 'error' },
                content: [{ tag: 'error', attrs: { code: '431', text: 'TOO_MANY_ATTEMPTS' } }]
            }
        ]
    ] as const) {
        const { coordinator, iq, requests } = setup({ owner: true, query: async () => node })
        await assert.rejects(coordinator.getCatalog('5511@s.whatsapp.net'), (error: unknown) => {
            assert.ok(error instanceof WaCatalogError)
            assert.equal(error.code, code)
            assert.doesNotMatch(error.message, /private@example/)
            return true
        })
        assert.equal(iq.length, 1)
        assert.equal(requests.length, 0)
    }
})

test('catalog incorrect nonce retries once and stops after the second exchange failure', async () => {
    const { coordinator, iq } = setup({
        owner: true,
        query: async (node, session) => {
            if (node.attrs.smax_id === '118') {
                await session.handleNonceNode(nonceNode)
                return result([{ tag: 'result', attrs: { status: 'Success' } }])
            }
            return {
                tag: 'iq',
                attrs: { from: 's.whatsapp.net', type: 'error' },
                content: [{ tag: 'error', attrs: { code: '432' } }]
            }
        }
    })
    await assert.rejects(coordinator.getCatalog('5511@s.whatsapp.net'), {
        code: 'CATALOG_INCORRECT_NONCE'
    })
    assert.equal(iq.length, 4)
})

test('catalog missing nonce times out; disconnect cancels waiters', async () => {
    const { coordinator, requests } = setup({
        owner: true,
        waitMs: 5,
        query: async () => result([{ tag: 'result', attrs: { status: 'Success' } }])
    })
    await assert.rejects(coordinator.getCatalog('5511@s.whatsapp.net'), {
        code: 'CATALOG_NONCE_TIMEOUT'
    })
    const connected = setup({
        owner: true,
        query: async () => result([{ tag: 'result', attrs: { status: 'Success' } }])
    })
    const pending = connected.coordinator.getCatalog('5511@s.whatsapp.net')
    connected.disconnect()
    await assert.rejects(pending, { code: 'CATALOG_DISCONNECTED' })
    assert.equal(requests.length + connected.requests.length, 0)
})

test('catalog malformed response does not masquerade as an empty catalog', async () => {
    const { coordinator } = setup({ response: () => ({ data: {} }) })
    await assert.rejects(coordinator.getCatalog('5511@s.whatsapp.net'), {
        code: 'CATALOG_INVALID_RESPONSE'
    })
})

test('catalog normalizes nonce and token IQ transport failures', async () => {
    for (const failedId of ['118', '104']) {
        const { coordinator, requests } = setup({
            owner: true,
            query: async (node, session) => {
                if (node.attrs.smax_id === failedId) throw new Error('private IQ details')
                await session.handleNonceNode(nonceNode)
                return result([{ tag: 'result', attrs: { status: 'Success' } }])
            }
        })
        await assert.rejects(coordinator.getCatalog('5511@s.whatsapp.net'), {
            name: 'WaCatalogError',
            code: 'CATALOG_AUTH_FAILED',
            message: 'catalog authentication failed'
        })
        assert.equal(requests.length, 0)
    }
})

test('catalog consumes malformed server nonce, rejects authentication and acknowledges the push', async () => {
    let consumed = false
    const { coordinator, acks, requests } = setup({
        owner: true,
        query: async (_node, instance) => {
            consumed = await instance.handleNonceNode({
                ...nonceNode,
                content: [{ tag: 'wa_ad_account_nonce', attrs: {}, content: ' ' }]
            })
            return result([{ tag: 'result', attrs: { status: 'Success' } }])
        }
    })
    await assert.rejects(coordinator.getCatalog('5511@s.whatsapp.net'), {
        code: 'CATALOG_INVALID_RESPONSE'
    })
    assert.equal(consumed, true)
    assert.equal(acks.length, 1)
    assert.equal(requests.length, 0)
    assert.doesNotMatch(JSON.stringify(acks), /private-nonce/)
})

test('catalog for a business without a catalog is an empty page on both routes', async () => {
    for (const owner of [false, true]) {
        const { coordinator } = setup({
            owner,
            response: () => ({ errors: [{ code: 2498052 }] })
        })
        assert.deepEqual(await coordinator.getCatalog('5511@s.whatsapp.net'), {
            products: [],
            after: null,
            before: null,
            catalogId: null,
            catalogName: null
        })
    }
    const { coordinator } = setup({ response: () => ({ errors: [{ code: 2498053 }] }) })
    await assert.rejects(coordinator.getCatalog('5511@s.whatsapp.net'), {
        remoteCode: 2498053
    })
})

test('catalog public query IDs follow the vendored MEX spec', async () => {
    assert.equal(WA_CATALOG.PUBLIC_CATALOG_QUERY, '29516483177936279')
    assert.equal(WA_CATALOG.PUBLIC_PRODUCT_QUERY, '28846496438335971')
    const { coordinator, requests } = setup()
    await coordinator.getProduct('5511@s.whatsapp.net', '123')
    assert.equal(requests[0].doc_id, WA_MEX_PERSIST_IDS.QueryCatalogProduct.docId)
})

test('catalog auth cooldown fails fast after throttle, recovery and nonce timeout', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000 })
    const throttled: BinaryNode = {
        tag: 'iq',
        attrs: { from: 's.whatsapp.net', type: 'error' },
        content: [{ tag: 'error', attrs: { code: '431' } }]
    }
    const recovery = result([{ tag: 'result', attrs: { status: 'RecoveryRequired' } }])
    for (const [code, node] of [
        ['CATALOG_THROTTLED', throttled],
        ['CATALOG_RECOVERY_REQUIRED', recovery]
    ] as const) {
        let fail = true
        const { coordinator, iq } = setup({
            owner: true,
            query: async (request, instance) => {
                if (fail) return node
                if (request.attrs.smax_id === '118') {
                    await instance.handleNonceNode(nonceNode)
                    return result([{ tag: 'result', attrs: { status: 'Success' } }])
                }
                return result([
                    { tag: 'access_token', attrs: {}, content: 'private-token' },
                    { tag: 'session_cookies', attrs: {}, content: '' },
                    { tag: 'business_person', attrs: { id: 'person' } }
                ])
            }
        })
        await assert.rejects(coordinator.getCatalog('5511@s.whatsapp.net'), { code })
        assert.equal(iq.length, 1)
        fail = false
        await assert.rejects(coordinator.getProduct('5511@s.whatsapp.net', '1'), { code })
        assert.equal(iq.length, 1)
        t.mock.timers.tick(60_000)
        await coordinator.getCatalog('5511@s.whatsapp.net')
        assert.equal(iq.length, 3)
    }
    const { coordinator, iq } = setup({
        owner: true,
        waitMs: 5,
        query: async () => result([{ tag: 'result', attrs: { status: 'Success' } }])
    })
    await assert.rejects(coordinator.getCatalog('5511@s.whatsapp.net'), {
        code: 'CATALOG_NONCE_TIMEOUT'
    })
    await assert.rejects(coordinator.getCatalog('5511@s.whatsapp.net'), {
        code: 'CATALOG_NONCE_TIMEOUT'
    })
    assert.equal(iq.length, 1)
})

test('catalog reset clears the auth cooldown of the previous session', async () => {
    const { coordinator, disconnect, iq } = setup({
        owner: true,
        query: async () => result([{ tag: 'result', attrs: { status: 'RecoveryRequired' } }])
    })
    const code = 'CATALOG_RECOVERY_REQUIRED'
    await assert.rejects(coordinator.getCatalog('5511@s.whatsapp.net'), { code })
    await assert.rejects(coordinator.getCatalog('5511@s.whatsapp.net'), { code })
    assert.equal(iq.length, 1)
    disconnect()
    await assert.rejects(coordinator.getCatalog('5511@s.whatsapp.net'), { code })
    assert.equal(iq.length, 2)
})

test('catalog product creation uploads images and sends prices in thousandths', async () => {
    const { coordinator, requests, uploads, urls } = setup({
        response: () => ({ data: { xfb_whatsapp_catalog_add_product: { product } } })
    })
    const created = await coordinator.createProduct({
        title: 'Coffee',
        images: [new Uint8Array([1, 2, 3]), { url: 'https://example.com/full.jpg' }],
        price: 19.99,
        salePrice: 15,
        currencyCode: 'BRL'
    })
    assert.equal(created.id, '123')
    assert.equal(uploads.length, 1)
    assert.match(uploads[0], /^https:\/\/upload\.example\.com\/product\/image\//)
    assert.deepEqual(urls, [WA_META_GRAPH.ENDPOINT])
    assert.deepEqual(requests[0], {
        access_token: 'private-token',
        doc_id: '24249359867999500',
        locale: 'en_US',
        variables: {
            input: {
                product: {
                    biz_jid: '5511@s.whatsapp.net',
                    width: 100,
                    height: 100,
                    product_info: {
                        name: 'Coffee',
                        is_hidden: false,
                        currency: 'BRL',
                        price: '19990',
                        sale_price: '15000',
                        media: {
                            image: [
                                { url: 'https://mmg.whatsapp.net/v/image?ccb=1' },
                                { url: 'https://example.com/full.jpg' }
                            ]
                        }
                    }
                }
            }
        }
    })
})

test('catalog uploads a stream that carries a url, such as an HTTP response', async () => {
    const { coordinator, uploads } = setup({
        response: () => ({ data: { xfb_whatsapp_catalog_add_product: { product } } })
    })
    const stream = Object.assign(Readable.from([new Uint8Array([1])]), {
        url: 'https://example.com/source.jpg'
    })
    await coordinator.createProduct({ title: 'Coffee', images: [stream] })
    assert.equal(uploads.length, 1)
})

test('catalog product exposes its review status, or null without one', async () => {
    const reviewed = setup({
        response: () => ({
            data: {
                xwa_product_catalog_get_product: {
                    product_catalog: {
                        product: { ...product, status_info: { status: 'NO_REVIEW' } }
                    }
                }
            }
        })
    })
    const item = await reviewed.coordinator.getProduct('5511@s.whatsapp.net', '123')
    assert.equal(item?.reviewStatus, 'NO_REVIEW')
    const plain = await setup().coordinator.getProduct('5511@s.whatsapp.net', '123')
    assert.equal(plain?.reviewStatus, null)
})

test('catalog product edit sends the id, visibility and existing videos', async () => {
    const { coordinator, requests, uploads } = setup({
        response: () => ({ data: { xfb_whatsapp_catalog_edit_product: { product } } })
    })
    await coordinator.editProduct('123', {
        title: 'Coffee',
        images: [{ url: 'https://example.com/full.jpg' }],
        description: 'Ground',
        url: 'https://example.com/item',
        retailerId: 'sku',
        videoUrls: ['https://example.com/video.mp4'],
        isHidden: true
    })
    assert.equal(uploads.length, 0)
    assert.equal(requests[0].doc_id, '9889773371084956')
    assert.deepEqual(requests[0].variables.input, {
        product: {
            biz_jid: '5511@s.whatsapp.net',
            product_id: '123',
            width: 100,
            height: 100,
            product_info: {
                name: 'Coffee',
                is_hidden: true,
                description: 'Ground',
                url: 'https://example.com/item',
                retailer_id: 'sku',
                media: {
                    video: [{ url: 'https://example.com/video.mp4' }],
                    image: [{ url: 'https://example.com/full.jpg' }]
                }
            }
        }
    })
})

test('catalog creation, deletion and visibility send their own inputs', async () => {
    const { coordinator, requests } = setup({
        response: () => ({
            data: {
                xfb_whatsapp_catalog_create: { success: true },
                xfb_whatsapp_catalog_delete_product: { deleted_count: 2 },
                xfb_whatsapp_catalog_product_visibility_update: { success: true }
            }
        })
    })
    await coordinator.createCatalog()
    assert.equal(await coordinator.deleteProducts(['1', '2']), 2)
    await coordinator.setProductHidden('1', true)
    assert.equal(await coordinator.deleteProducts([]), 0)
    assert.deepEqual(
        requests.map((request) => [request.doc_id, request.variables.input]),
        [
            [
                '29232780583035464',
                { product_catalog: { biz_jid: '5511@s.whatsapp.net' }, platform: 'WEB' }
            ],
            ['9376108569185474', { biz_jid: '5511@s.whatsapp.net', product_ids: ['1', '2'] }],
            [
                '9665162096898581',
                { jid: '5511@s.whatsapp.net', products: [{ product_id: '1', is_hidden: true }] }
            ]
        ]
    )
})

test('catalog writes surface refusals, server codes and malformed answers', async () => {
    const refused = setup({
        response: () => ({ data: { xfb_whatsapp_catalog_create: { success: false } } })
    })
    await assert.rejects(refused.coordinator.createCatalog(), { code: 'CATALOG_QUERY_FAILED' })
    const duplicated = setup({ response: () => ({ errors: [{ code: 3095069 }] }) })
    await assert.rejects(
        duplicated.coordinator.createProduct({
            title: 'Coffee',
            images: [{ url: 'https://example.com/full.jpg' }]
        }),
        { code: 'CATALOG_QUERY_FAILED', remoteCode: 3095069 }
    )
    const malformed = setup({ response: () => ({ data: {} }) })
    await assert.rejects(malformed.coordinator.deleteProducts(['1']), {
        code: 'CATALOG_INVALID_RESPONSE'
    })
})

test('catalog product validation happens before authentication and upload', async () => {
    const { coordinator, iq, uploads } = setup()
    const images = [new Uint8Array([1])]
    for (const [input, message] of [
        [{ title: ' ', images }, /title/],
        [{ title: 'x', images: [] }, /1 to 10 images/],
        [{ title: 'x', images: new Array(11).fill(images[0]) }, /1 to 10 images/],
        [{ title: 'x', images: [{ url: 'file:///x' }] }, /image url/],
        [{ title: 'x', images, price: 1 }, /currencyCode/],
        [{ title: 'x', images, price: 1.0001, currencyCode: 'BRL' }, /three decimals/],
        [{ title: 'x', images, price: -1, currencyCode: 'BRL' }, /non-negative/],
        [{ title: 'x', images, price: NaN, currencyCode: 'BRL' }, /non-negative/],
        [{ title: 'x', images, salePrice: 1 }, /requires a price/]
    ] as const) {
        await assert.rejects(coordinator.createProduct(input), message)
    }
    await assert.rejects(
        coordinator.editProduct('', { title: 'x', images, isHidden: false }),
        /product ID/
    )
    await assert.rejects(
        coordinator.editProduct('1', { title: 'x', images } as unknown as WaCatalogProductEdit),
        /isHidden/
    )
    await assert.rejects(coordinator.deleteProducts(['1', '']), /product ID/)
    assert.equal(iq.length + uploads.length, 0)
})

test('catalog writes waiting for the account JID do not survive a reconnect', async () => {
    for (const write of ['createCatalog', 'deleteProducts', 'setProductHidden'] as const) {
        let release = (_jid: string): void => undefined
        const { coordinator, disconnect, iq, requests } = setup({
            getOwnJid: () => new Promise((resolve) => (release = resolve))
        })
        const pending =
            write === 'createCatalog'
                ? coordinator.createCatalog()
                : write === 'deleteProducts'
                  ? coordinator.deleteProducts(['1'])
                  : coordinator.setProductHidden('1', true)
        disconnect()
        release('5511@s.whatsapp.net')
        await assert.rejects(pending, { code: 'CATALOG_DISCONNECTED' })
        assert.equal(iq.length + requests.length, 0)
    }
})

test('catalog product is not sent when auth fails, or the connection drops during upload', async () => {
    const input = { title: 'Coffee', images: [new Uint8Array([1])] }
    const denied = setup({
        query: async () => result([{ tag: 'result', attrs: { status: 'RecoveryRequired' } }])
    })
    await assert.rejects(denied.coordinator.createProduct(input), {
        code: 'CATALOG_RECOVERY_REQUIRED'
    })
    assert.equal(denied.uploads.length, 0)
    const dropped = setup({ onUpload: () => dropped.disconnect() })
    await assert.rejects(dropped.coordinator.createProduct(input), { code: 'CATALOG_DISCONNECTED' })
    assert.equal(dropped.requests.length, 0)
})
