import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import test from 'node:test'

import { WaMetaGraphClient, WaMetaGraphError } from '@client/graph/graph-client'
import type { WaProxyTransport } from '@transport/types'

interface CapturedRequest {
    readonly method: string | undefined
    readonly url: string | undefined
    readonly headers: http.IncomingHttpHeaders
    readonly body: string
}

async function withServer(
    respond: (request: CapturedRequest) => { status: number; body: string },
    run: (endpoint: string, requests: CapturedRequest[]) => Promise<void>
): Promise<void> {
    const requests: CapturedRequest[] = []
    const server = http.createServer((req, res) => {
        const chunks: Uint8Array[] = []
        req.on('data', (chunk: Uint8Array) => chunks.push(chunk))
        req.on('end', () => {
            const captured: CapturedRequest = {
                method: req.method,
                url: req.url,
                headers: req.headers,
                body: new TextDecoder().decode(Buffer.concat(chunks))
            }
            requests.push(captured)
            const { status, body } = respond(captured)
            res.writeHead(status, { 'content-type': 'application/json' })
            res.end(body)
        })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    try {
        await run(`http://127.0.0.1:${port}/graphql`, requests)
    } finally {
        server.closeAllConnections()
        await new Promise<void>((resolve) => server.close(() => resolve()))
    }
}

const DOC_ID = '24543378335258478'

test('execute posts the body with the doc id as a raw integer literal', async () => {
    await withServer(
        () => ({ status: 200, body: '{"data":{"field":{"ok":true}}}' }),
        async (endpoint, requests) => {
            const client = new WaMetaGraphClient({ endpoint, lang: 'pt_BR' })
            const data = await client.execute({
                docId: DOC_ID,
                variables: { request: { phone_number: '5511999999999' } },
                accessToken: 'EAAG-token'
            })
            assert.deepEqual(data, { field: { ok: true } })
            assert.equal(requests.length, 1)
            assert.equal(requests[0].method, 'POST')
            assert.equal(requests[0].url, '/graphql')
            assert.equal(requests[0].headers['content-type'], 'application/json')
            assert.equal(
                requests[0].body,
                '{"variables":{"request":{"phone_number":"5511999999999"}},' +
                    '"access_token":"EAAG-token","doc_id":24543378335258478,"lang":"pt_BR"}'
            )
            assert.equal(Number(DOC_ID).toString() === DOC_ID, false)
        }
    )
})

test('execute merges extra headers over the content type default', async () => {
    await withServer(
        () => ({ status: 200, body: '{"data":{}}' }),
        async (endpoint, requests) => {
            const client = new WaMetaGraphClient({
                endpoint,
                headers: {
                    'User-Agent': 'unit-test',
                    'Content-Type': 'application/json; charset=utf-8'
                }
            })
            await client.execute({ docId: DOC_ID, variables: {}, accessToken: 't' })
            assert.equal(requests[0].headers['user-agent'], 'unit-test')
            assert.equal(requests[0].headers['content-type'], 'application/json; charset=utf-8')
        }
    )
})

test('execute rejects a doc id that is not plain digits', async () => {
    const client = new WaMetaGraphClient({ endpoint: 'http://127.0.0.1:1/graphql' })
    for (const docId of ['', '0123', '12e3', '1,2', '12.5', '1}']) {
        await assert.rejects(
            () => client.execute({ docId, variables: {}, accessToken: 't' }),
            /doc id must be a positive integer/
        )
    }
})

test('execute maps GraphQL errors with the extensions error code', async () => {
    await withServer(
        () => ({
            status: 200,
            body: '{"errors":[{"message":"bad input","extensions":{"error_code":2593109}}],"data":null}'
        }),
        async (endpoint) => {
            const client = new WaMetaGraphClient({ endpoint })
            await assert.rejects(
                () => client.execute({ docId: DOC_ID, variables: {}, accessToken: 't' }),
                (error: unknown) => {
                    assert.ok(error instanceof WaMetaGraphError)
                    assert.equal(error.code, 'graphql_error')
                    assert.equal(error.errorCode, 2593109)
                    assert.equal(error.isOAuthError, false)
                    assert.deepEqual(error.errors, [{ message: 'bad input', errorCode: 2593109 }])
                    return true
                }
            )
        }
    )
})

test('execute defaults a GraphQL error without a code to 417', async () => {
    await withServer(
        () => ({ status: 200, body: '{"errors":[{"message":"nope"}]}' }),
        async (endpoint) => {
            const client = new WaMetaGraphClient({ endpoint })
            await assert.rejects(
                () => client.execute({ docId: DOC_ID, variables: {}, accessToken: 't' }),
                (error: unknown) => {
                    assert.ok(error instanceof WaMetaGraphError)
                    assert.equal(error.errorCode, 417)
                    return true
                }
            )
        }
    )
})

test('execute flags OAuth error 190 from both error shapes', async () => {
    const bodies = [
        '{"errors":[{"message":"expired","extensions":{"error_code":190}}]}',
        '{"error":{"message":"Invalid OAuth access token.","type":"OAuthException","code":190}}'
    ]
    for (const body of bodies) {
        await withServer(
            () => ({ status: body.startsWith('{"error"') ? 400 : 200, body }),
            async (endpoint) => {
                const client = new WaMetaGraphClient({ endpoint })
                await assert.rejects(
                    () => client.execute({ docId: DOC_ID, variables: {}, accessToken: 't' }),
                    (error: unknown) => {
                        assert.ok(error instanceof WaMetaGraphError)
                        assert.equal(error.code, 'oauth_error')
                        assert.equal(error.isOAuthError, true)
                        assert.equal(error.errorCode, 190)
                        return true
                    }
                )
            }
        )
    }
})

test('execute accepts a bare string error', async () => {
    await withServer(
        () => ({ status: 200, body: '{"error":"service unavailable"}' }),
        async (endpoint) => {
            const client = new WaMetaGraphClient({ endpoint })
            await assert.rejects(
                () => client.execute({ docId: DOC_ID, variables: {}, accessToken: 't' }),
                (error: unknown) => {
                    assert.ok(error instanceof WaMetaGraphError)
                    assert.equal(error.code, 'graphql_error')
                    assert.equal(error.errorCode, 417)
                    assert.match(error.message, /service unavailable/)
                    return true
                }
            )
        }
    )
})

test('execute reports http failures and malformed answers', async () => {
    const cases: ReadonlyArray<{ status: number; body: string; code: string }> = [
        { status: 502, body: '<html>bad gateway</html>', code: 'http_error' },
        { status: 500, body: '{"data":{}}', code: 'http_error' },
        { status: 200, body: 'not json', code: 'invalid_response' },
        { status: 200, body: '[]', code: 'invalid_response' },
        { status: 200, body: '{"extensions":{}}', code: 'invalid_response' }
    ]
    for (const { status, body, code } of cases) {
        await withServer(
            () => ({ status, body }),
            async (endpoint) => {
                const client = new WaMetaGraphClient({ endpoint })
                await assert.rejects(
                    () => client.execute({ docId: DOC_ID, variables: {}, accessToken: 't' }),
                    (error: unknown) => {
                        assert.ok(error instanceof WaMetaGraphError)
                        assert.equal(error.code, code, body)
                        assert.equal(error.httpStatus, status)
                        return true
                    }
                )
            }
        )
    }
})

test('execute turns a connection failure into request_failed', async () => {
    const client = new WaMetaGraphClient({ endpoint: 'http://127.0.0.1:1/graphql' })
    await assert.rejects(
        () => client.execute({ docId: DOC_ID, variables: {}, accessToken: 't' }),
        (error: unknown) => {
            assert.ok(error instanceof WaMetaGraphError)
            assert.equal(error.code, 'request_failed')
            return true
        }
    )
})

test('execute times out a stalled server', async () => {
    const server = http.createServer(() => undefined)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    try {
        const client = new WaMetaGraphClient({
            endpoint: `http://127.0.0.1:${port}/graphql`,
            timeoutMs: 50
        })
        await assert.rejects(
            () => client.execute({ docId: DOC_ID, variables: {}, accessToken: 't' }),
            (error: unknown) => {
                assert.ok(error instanceof WaMetaGraphError)
                assert.equal(error.code, 'request_failed')
                assert.match(error.message, /timed out after 50ms/)
                return true
            }
        )
    } finally {
        server.closeAllConnections()
        await new Promise<void>((resolve) => server.close(() => resolve()))
    }
})

test('execute routes through an http.Agent-style proxy', async () => {
    await withServer(
        () => ({ status: 200, body: '{"data":{"via":"agent"}}' }),
        async (endpoint) => {
            const agent = new http.Agent()
            let handled = 0
            const original = (
                agent as unknown as { addRequest: (...args: readonly unknown[]) => void }
            ).addRequest.bind(agent)
            ;(agent as unknown as { addRequest: unknown }).addRequest = (
                ...args: readonly unknown[]
            ) => {
                handled += 1
                original(...args)
            }
            const client = new WaMetaGraphClient({ endpoint, proxy: agent })
            const data = await client.execute({ docId: DOC_ID, variables: {}, accessToken: 't' })
            assert.deepEqual(data, { via: 'agent' })
            assert.equal(handled, 1)
            agent.destroy()
        }
    )
})

test('execute routes through an undici-style dispatcher with fetch', async () => {
    const dispatcher = { dispatch: () => true } as unknown as WaProxyTransport
    const calls: Array<{ url: string; init: Record<string, unknown> }> = []
    const fetchStub = ((url: string, init: Record<string, unknown>) => {
        calls.push({ url, init })
        return Promise.resolve(
            new Response('{"data":{"via":"dispatcher"}}', {
                status: 200,
                headers: { 'content-type': 'application/json' }
            })
        )
    }) as unknown as typeof fetch
    const client = new WaMetaGraphClient({
        endpoint: 'https://graph.example.test/graphql',
        proxy: dispatcher,
        fetch: fetchStub
    })
    const data = await client.execute({
        docId: DOC_ID,
        variables: { request: {} },
        accessToken: 'EAAG-token'
    })
    assert.deepEqual(data, { via: 'dispatcher' })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, 'https://graph.example.test/graphql')
    assert.equal(calls[0].init.method, 'POST')
    assert.equal(calls[0].init.dispatcher, dispatcher)
    assert.equal(
        new TextDecoder().decode(calls[0].init.body as Uint8Array),
        '{"variables":{"request":{}},"access_token":"EAAG-token","doc_id":24543378335258478,"lang":"en_US"}'
    )
})

test('execute never follows a redirect on the dispatcher path', async () => {
    const dispatcher = { dispatch: () => true } as unknown as WaProxyTransport
    const calls: Array<Record<string, unknown>> = []
    const fetchStub = ((_url: string, init: Record<string, unknown>) => {
        calls.push(init)
        return Promise.resolve(
            new Response('', { status: 307, headers: { location: 'https://other.example.test/' } })
        )
    }) as unknown as typeof fetch
    const client = new WaMetaGraphClient({
        endpoint: 'https://graph.example.test/graphql',
        proxy: dispatcher,
        fetch: fetchStub
    })
    await assert.rejects(
        () => client.execute({ docId: DOC_ID, variables: {}, accessToken: 't' }),
        (error: unknown) => {
            assert.ok(error instanceof WaMetaGraphError)
            assert.equal(error.code, 'http_error')
            assert.equal(error.httpStatus, 307)
            return true
        }
    )
    assert.equal(calls[0].redirect, 'manual')
})

test('execute rejects an oversized answer', async () => {
    await withServer(
        () => ({ status: 200, body: `{"data":{"blob":"${'x'.repeat(1_100_000)}"}}` }),
        async (endpoint) => {
            const client = new WaMetaGraphClient({ endpoint })
            await assert.rejects(
                () => client.execute({ docId: DOC_ID, variables: {}, accessToken: 't' }),
                (error: unknown) => {
                    assert.ok(error instanceof WaMetaGraphError)
                    assert.equal(error.code, 'request_failed')
                    assert.match(error.message, /max bytes limit/)
                    return true
                }
            )
        }
    )
})

test('execute rejects an oversized answer on the dispatcher path too', async () => {
    const dispatcher = { dispatch: () => true } as unknown as WaProxyTransport
    const fetchStub = (() =>
        Promise.resolve(
            new Response(`{"data":{"blob":"${'x'.repeat(1_100_000)}"}}`, { status: 200 })
        )) as unknown as typeof fetch
    const client = new WaMetaGraphClient({
        endpoint: 'https://graph.example.test/graphql',
        proxy: dispatcher,
        fetch: fetchStub
    })
    await assert.rejects(
        () => client.execute({ docId: DOC_ID, variables: {}, accessToken: 't' }),
        (error: unknown) => {
            assert.ok(error instanceof WaMetaGraphError)
            assert.equal(error.code, 'request_failed')
            assert.match(error.message, /max bytes limit/)
            return true
        }
    )
})

test('execute takes the endpoint, language field and doc id format per request', async () => {
    await withServer(
        () => ({ status: 200, body: '{"data":{}}' }),
        async (endpoint, requests) => {
            const client = new WaMetaGraphClient({ endpoint: 'http://127.0.0.1:1/graphql' })
            const base = { docId: DOC_ID, variables: {}, accessToken: 't', endpoint }
            await client.execute({ ...base, docIdAsString: true, lang: 'pt_BR' })
            await client.execute({ ...base, docIdAsString: true, locale: 'pt_BR' })
            assert.deepEqual(
                requests.map((request) => request.body),
                [
                    `{"variables":{},"access_token":"t","doc_id":"${DOC_ID}","lang":"pt_BR"}`,
                    `{"variables":{},"access_token":"t","doc_id":"${DOC_ID}","locale":"pt_BR"}`
                ]
            )
        }
    )
})

for (const mode of ['timeout', 'abort', 'reset'] as const) {
    test(`execute ends an unfinished body on ${mode} and keeps the status`, async () => {
        let onClosed!: () => void
        let onReading!: (breakBody: () => void) => void
        const closed = new Promise<void>((resolve) => (onClosed = resolve))
        const reading = new Promise<() => void>((resolve) => (onReading = resolve))
        const server = http.createServer((_req, res) => {
            res.on('close', onClosed)
            res.writeHead(503)
            res.write('{"data":')
            onReading(() => res.destroy())
        })
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
        const { port } = server.address() as AddressInfo
        try {
            const controller = new AbortController()
            const client = new WaMetaGraphClient({
                endpoint: `http://127.0.0.1:${port}/graphql`,
                timeoutMs: mode === 'timeout' ? 200 : 5_000
            })
            const pending = assert.rejects(
                client.execute({
                    docId: DOC_ID,
                    variables: {},
                    accessToken: 't',
                    signal: controller.signal
                }),
                { code: 'request_failed', httpStatus: 503, timedOut: mode === 'timeout' }
            )
            const breakBody = await reading
            await new Promise((resolve) => setTimeout(resolve, 50))
            if (mode === 'abort') controller.abort()
            if (mode === 'reset') breakBody()
            await pending
            await closed
        } finally {
            server.closeAllConnections()
            await new Promise<void>((resolve) => server.close(() => resolve()))
        }
    })
}
