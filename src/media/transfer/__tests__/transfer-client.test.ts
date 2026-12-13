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

test('early upload response destroys the upload body and stays readable', async () => {
    await withServer(
        (_req, res) => {
            res.writeHead(413)
            res.end('too large')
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
            const responseBytes = await client.readResponseBytes(response)
            assert.equal(new TextDecoder().decode(responseBytes), 'too large')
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
            assert.equal(outcome, 'rejected')
            plaintext.destroy()
        }
    )
})

test('uploadEncrypted settles when the plaintext source stalls', async () => {
    await withServer(
        (_req, res) => {
            res.writeHead(500)
            res.end('nope')
        },
        async (baseUrl) => {
            const client = new WaMediaTransferClient()
            let pushed = false
            const plaintext = new Readable({
                read() {
                    // One chunk so the request reaches the server, then the
                    // source stalls and never ends.
                    if (!pushed) {
                        pushed = true
                        this.push(new Uint8Array(64 * 1024).fill(1))
                    }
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
            assert.equal(outcome, 'rejected')
            assert.equal(plaintext.destroyed, true)
        }
    )
})

test('uploadEncrypted request failure rejects without an unhandled body error', async () => {
    await withServer(
        (req) => {
            req.socket.destroy()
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
            assert.equal(outcome, 'rejected')
            assert.equal(plaintext.destroyed, true)
        }
    )
})

test('genuine upload source failure still propagates to the request', async () => {
    await withServer(
        () => {
            // Never respond; only the source failure can settle the upload.
        },
        async (baseUrl) => {
            const client = new WaMediaTransferClient()
            const body = new PassThrough()
            body.write(new Uint8Array(1024))
            const upload = client.uploadStream({
                url: `${baseUrl}/upload`,
                body,
                timeoutMs: 5_000
            })
            body.destroy(new Error('source exploded'))
            await assert.rejects(upload, /source exploded/)
        }
    )
})
