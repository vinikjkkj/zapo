import assert from 'node:assert/strict'
import { createServer, type RequestListener, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { PassThrough, Readable } from 'node:stream'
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

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test('download timeout bounds time to headers, not the body stream', async () => {
    await withServer(
        (_req, res) => {
            res.writeHead(200, { 'content-type': 'application/octet-stream' })
            res.write('first')
            setTimeout(() => res.end('second'), 150)
        },
        async (baseUrl) => {
            const client = new WaMediaTransferClient()
            const bytes = await client.downloadBytes({ url: `${baseUrl}/slow`, timeoutMs: 50 })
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
            await assert.rejects(reading)
        }
    )
})

test('early upload response close destroys the upload body', async () => {
    await withServer(
        (_req, res) => {
            res.writeHead(413)
            res.end('too large', () => res.destroy())
        },
        async (baseUrl) => {
            const client = new WaMediaTransferClient()
            const body = new PassThrough()
            body.write(new Uint8Array(1024))
            const destroyed = new Promise<Error>((resolve) =>
                body.once('error', (error) => resolve(error))
            )
            const response = await client.uploadStream({
                url: `${baseUrl}/upload`,
                body,
                timeoutMs: 5_000
            })
            assert.equal(response.status, 413)
            const error = await Promise.race([
                destroyed,
                delay(2_000).then(() => new Error('body was not destroyed'))
            ])
            assert.notEqual(error.message, 'body was not destroyed')
            response.body?.destroy()
        }
    )
})

test('uploadEncrypted settles when the server closes early', async () => {
    await withServer(
        (_req, res) => {
            res.writeHead(500)
            res.end('nope', () => res.destroy())
        },
        async (baseUrl) => {
            const client = new WaMediaTransferClient()
            const plaintext = new Readable({
                read() {
                    this.push(new Uint8Array(64 * 1024).fill(1))
                }
            })
            const outcome = await Promise.race([
                client
                    .uploadEncrypted({
                        url: `${baseUrl}/upload`,
                        mediaType: 'image',
                        plaintext,
                        timeoutMs: 5_000
                    })
                    .then(
                        () => 'resolved',
                        () => 'rejected'
                    ),
                delay(3_000).then(() => 'hung')
            ])
            assert.notEqual(outcome, 'hung')
            plaintext.destroy()
        }
    )
})
