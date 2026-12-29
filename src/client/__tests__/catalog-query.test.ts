import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import https from 'node:https'
import { Readable } from 'node:stream'
import test from 'node:test'

import {
    createCatalogHttpRequest,
    queryCatalogGraphql,
    resolveCatalogProxy,
    type WaCatalogHttpRequest,
    type WaCatalogHttpResponse
} from '@client/catalog-query'
import { WA_CATALOG } from '@protocol/catalog'
import type { WaProxyTransport } from '@transport/types'
import { TEXT_ENCODER } from '@util/bytes'

function respond(body: string | Uint8Array, statusCode = 200): WaCatalogHttpResponse {
    return Object.assign(
        Readable.from([typeof body === 'string' ? TEXT_ENCODER.encode(body) : body]),
        { statusCode }
    )
}

function transfer(body: string | Uint8Array, status = 200): WaCatalogHttpRequest {
    return async () => respond(body, status)
}

const query = {
    owner: false,
    token: 'test-token',
    docId: '1',
    variables: {},
    locale: 'en_US',
    signal: new AbortController().signal
}

test('catalog HTTP rejects malformed JSON and missing data', async () => {
    for (const body of ['not json', '[]', '{}']) {
        await assert.rejects(queryCatalogGraphql(transfer(body), query), {
            code: 'CATALOG_INVALID_RESPONSE'
        })
    }
})

test('catalog HTTP preserves error codes without exposing remote messages', async () => {
    for (const body of [
        { error: { code: 190, message: 'private-token' } },
        { errors: [{ code: 190, message: 'private-token' }] }
    ]) {
        await assert.rejects(queryCatalogGraphql(transfer(JSON.stringify(body)), query), {
            code: 'CATALOG_QUERY_FAILED',
            remoteCode: 190,
            message: 'catalog query failed'
        })
    }
    for (const body of ['{}', 'not json', '[]', '']) {
        await assert.rejects(queryCatalogGraphql(transfer(body, 503), query), {
            code: 'CATALOG_QUERY_FAILED',
            remoteCode: 503
        })
    }
    await assert.rejects(
        queryCatalogGraphql(transfer('{"errors":[{"message":"private-token"}]}'), query),
        { code: 'CATALOG_QUERY_FAILED', remoteCode: null, message: 'catalog query failed' }
    )
})

test('catalog HTTP bounds response bytes', async () => {
    await assert.rejects(
        queryCatalogGraphql(transfer(new Uint8Array(WA_CATALOG.MAX_RESPONSE_BYTES + 1)), query)
    )
})

for (const mode of ['timeout', 'disconnect'] as const) {
    test(`catalog HTTP ${mode} terminates an unfinished body after headers`, async (t) => {
        const server = createServer((_request, response) => {
            response.writeHead(200, { 'Content-Type': 'application/json' })
            response.flushHeaders()
            response.write('{"data":')
        })
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
        t.after(async () => {
            server.closeAllConnections()
            await new Promise<void>((resolve) => server.close(() => resolve()))
        })
        const address = server.address()
        assert.ok(address && typeof address !== 'string')
        const url = `http://127.0.0.1:${address.port}`
        let notifyReading!: () => void
        const reading = new Promise<void>((resolve) => {
            notifyReading = resolve
        })
        let responseBody: Readable | undefined
        const send: WaCatalogHttpRequest = (_url, body, signal) =>
            new Promise((resolve, reject) => {
                const request = httpRequest(url, { method: 'POST', signal }, (response) => {
                    responseBody = response
                    resolve(response)
                    notifyReading()
                })
                request.once('error', reject)
                request.end(body)
            })
        t.mock.timers.enable({ apis: ['setTimeout'] })
        const controller = new AbortController()
        const pending = queryCatalogGraphql(send, { ...query, signal: controller.signal })
        const rejected = assert.rejects(pending, {
            code: mode === 'timeout' ? 'CATALOG_QUERY_TIMEOUT' : 'CATALOG_DISCONNECTED'
        })
        await reading
        if (mode === 'timeout') t.mock.timers.tick(WA_CATALOG.QUERY_TIMEOUT_MS)
        else controller.abort(new Error('private disconnect details'))
        await rejected
        assert.equal(responseBody?.destroyed, true)
    })
}

test('catalog HTTP normalizes transport and body failures without leaking details', async () => {
    const failedUpload: WaCatalogHttpRequest = async () => {
        throw new Error('private transport details')
    }
    const failedBody: WaCatalogHttpRequest = async () =>
        Object.assign(
            Readable.from(
                (async function* () {
                    yield TEXT_ENCODER.encode('{"data":')
                    throw new Error('private body details')
                })()
            ),
            { statusCode: 200 }
        )
    for (const send of [failedUpload, failedBody]) {
        await assert.rejects(queryCatalogGraphql(send, query), {
            name: 'WaCatalogError',
            code: 'CATALOG_QUERY_FAILED',
            message: 'catalog transport failed'
        })
    }
})

test('catalog HTTP does not send an already cancelled query', async () => {
    const controller = new AbortController()
    controller.abort()
    let uploadCalls = 0
    const send: WaCatalogHttpRequest = async () => {
        uploadCalls += 1
        throw new Error('unexpected upload')
    }
    await assert.rejects(queryCatalogGraphql(send, { ...query, signal: controller.signal }), {
        code: 'CATALOG_DISCONNECTED'
    })
    assert.equal(uploadCalls, 0)
})

test('catalog HTTP routes requests through the configured http.Agent proxy', async () => {
    const hosts: unknown[] = []
    const agent = Object.assign(new https.Agent(), {
        addRequest: (
            request: { emit: (event: 'error', error: Error) => boolean },
            options: { host?: string }
        ) => {
            hosts.push(options.host)
            process.nextTick(() => request.emit('error', new Error('proxy reached')))
        }
    })
    await assert.rejects(queryCatalogGraphql(createCatalogHttpRequest(agent), query), {
        code: 'CATALOG_QUERY_FAILED'
    })
    assert.deepEqual(hosts, ['graph.whatsapp.com'])
})

test('catalog HTTP refuses a proxy it cannot honour without sending a request', async (t) => {
    const direct = t.mock.method(https, 'request')
    let dispatched = 0
    const dispatcher = {
        dispatch: () => {
            dispatched += 1
            return true
        }
    }
    await assert.rejects(queryCatalogGraphql(createCatalogHttpRequest(dispatcher), query), {
        name: 'WaCatalogError',
        code: 'CATALOG_PROXY_UNSUPPORTED'
    })
    assert.equal(direct.mock.callCount(), 0)
    assert.equal(dispatched, 0)
})

test('catalog HTTP reports an invalid token only from GraphQL error codes', async () => {
    for (const [body, status, expected] of [
        ['{"errors":[{"code":1},{"code":190}]}', 200, 1],
        ['{"error":{"code":400}}', 400, 1],
        ['{"errors":[{"code":2498052}]}', 400, 0],
        ['not json', 400, 0],
        ['{}', 400, 0]
    ] as const) {
        let invalidated = 0
        await assert.rejects(
            queryCatalogGraphql(transfer(body, status), {
                ...query,
                onInvalidToken: () => {
                    invalidated += 1
                }
            })
        )
        assert.equal(invalidated, expected, body)
    }
})

test('catalog proxy picks the first http.Agent and never drops an incompatible proxy', () => {
    const agent = new https.Agent()
    const other = new https.Agent()
    const dispatcher = { dispatch: () => true } as unknown as WaProxyTransport
    assert.equal(resolveCatalogProxy(undefined), undefined)
    assert.equal(resolveCatalogProxy({}), undefined)
    assert.equal(resolveCatalogProxy({ ws: agent, mediaUpload: other }), agent)
    assert.equal(resolveCatalogProxy({ ws: dispatcher, mediaUpload: agent }), agent)
    assert.equal(resolveCatalogProxy({ mediaDownload: dispatcher }), dispatcher)
    assert.equal(resolveCatalogProxy({ catalog: dispatcher, ws: agent }), dispatcher)
})

test('catalog HTTP keeps the error status when the body breaks mid-stream', async () => {
    for (const [status, remoteCode] of [
        [503, 503],
        [200, null]
    ] as const) {
        const send: WaCatalogHttpRequest = async () =>
            Object.assign(
                new Readable({
                    read() {
                        this.destroy(new Error('socket closed'))
                    }
                }),
                { statusCode: status }
            )
        await assert.rejects(queryCatalogGraphql(send, query), {
            code: 'CATALOG_QUERY_FAILED',
            remoteCode
        })
    }
})
