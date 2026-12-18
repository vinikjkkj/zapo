import assert from 'node:assert/strict'
import { createServer, type RequestListener, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import test from 'node:test'

import { WaMediaTransferClient } from '@media/transfer/WaMediaTransferClient'

async function withServer(
    handler: RequestListener,
    run: (baseUrl: string) => Promise<void>
): Promise<void> {
    const server: Server = createServer(handler)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
        const { port } = server.address() as AddressInfo
        await run(`http://127.0.0.1:${port}`)
    } finally {
        server.closeAllConnections()
        await new Promise<void>((resolve) => server.close(() => resolve()))
    }
}

const delay = (ms: number): Promise<void> =>
    new Promise((resolve) => {
        const timer = setTimeout(resolve, ms)
        timer.unref()
    })

test('download timeout bounds time to headers, not the body stream', async () => {
    await withServer(
        (_req, res) => {
            res.writeHead(200, { 'content-type': 'application/octet-stream' })
            res.write('first')
            setTimeout(() => res.end('second'), 600)
        },
        async (baseUrl) => {
            const client = new WaMediaTransferClient()
            const bytes = await client.downloadBytes({ url: `${baseUrl}/slow`, timeoutMs: 200 })
            assert.equal(new TextDecoder().decode(bytes), 'firstsecond')
        }
    )
})

test('external abort still cancels a download body after headers', async () => {
    await withServer(
        (_req, res) => {
            res.writeHead(200)
            res.write('first')
        },
        async (baseUrl) => {
            const client = new WaMediaTransferClient()
            const controller = new AbortController()
            const response = await client.downloadStream({
                url: `${baseUrl}/hang`,
                timeoutMs: 5_000,
                signal: controller.signal
            })
            assert.equal(response.status, 200)
            const reading = client.readResponseBytes(response)
            controller.abort(new Error('caller cancelled'))
            const outcome = await Promise.race([
                reading.then(
                    () => 'resolved',
                    () => 'rejected'
                ),
                delay(2_000).then(() => 'hung')
            ])
            assert.equal(outcome, 'rejected')
        }
    )
})
