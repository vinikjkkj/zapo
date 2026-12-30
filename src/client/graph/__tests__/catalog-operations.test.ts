import assert from 'node:assert/strict'
import test from 'node:test'

import { isCatalogTokenRejected, toCatalogQueryError } from '@client/graph/catalog-operations'
import { WaMetaGraphClient } from '@client/graph/graph-client'
import type { WaProxyTransport } from '@transport/types'

async function failure(body: string, status = 200): Promise<unknown> {
    const client = new WaMetaGraphClient({
        proxy: { dispatch: () => true } as unknown as WaProxyTransport,
        fetch: (async () => new Response(body, { status })) as unknown as typeof fetch
    })
    try {
        await client.execute({ docId: '1', variables: {}, accessToken: 'test-token' })
    } catch (error) {
        return error
    }
    throw new Error(`expected a failure for ${body}`)
}

test('a malformed answer is an invalid response, unless the HTTP status already failed', async () => {
    for (const body of ['not json', '[]', '{}']) {
        const error = toCatalogQueryError(await failure(body))
        assert.equal(error.code, 'CATALOG_INVALID_RESPONSE', body)
    }
    for (const body of ['not json', '[]', '{}', '']) {
        const error = toCatalogQueryError(await failure(body, 503))
        assert.equal(error.code, 'CATALOG_QUERY_FAILED', body)
        assert.equal(error.remoteCode, 503, body)
    }
})

test('GraphQL failures keep the code of the first error and never the remote message', async () => {
    for (const [body, status, remoteCode] of [
        ['{"error":{"code":190,"message":"private-token"}}', 400, 190],
        ['{"errors":[{"code":190,"message":"private-token"},{"code":2}]}', 200, 190],
        ['{"errors":[{"message":"private-token"}]}', 200, null],
        ['{"errors":[{"message":"private-token"}]}', 500, 500]
    ] as const) {
        const error = toCatalogQueryError(await failure(body, status))
        assert.equal(error.code, 'CATALOG_QUERY_FAILED')
        assert.equal(error.remoteCode, remoteCode, body)
        assert.doesNotMatch(error.message, /private/)
    }
})

test('only GraphQL error codes 190 and 400 reject the token, never the HTTP status', async () => {
    for (const [body, status, expected] of [
        ['{"errors":[{"code":1},{"code":190}]}', 200, true],
        ['{"error":{"code":400}}', 400, true],
        ['{"errors":[{"code":2498052}]}', 400, false],
        ['not json', 400, false],
        ['{}', 400, false]
    ] as const) {
        assert.equal(isCatalogTokenRejected(await failure(body, status)), expected, body)
    }
    assert.equal(isCatalogTokenRejected(new Error('other')), false)
})
