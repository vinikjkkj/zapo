import http from 'node:http'
import https from 'node:https'
import type { Readable } from 'node:stream'

import type { Logger } from '@infra/log/types'
import { DEFAULT_MEDIA_HOSTS } from '@media/constants'
import { WaMediaCrypto } from '@media/crypto/WaMediaCrypto'
import type {
    MediaCryptoType,
    WaMediaReadableDecryptionResult,
    WaMediaTransferClientOptions
} from '@media/types'
import { WA_DEFAULTS } from '@protocol/constants'
import type { WaProxyAgent } from '@transport/types'
import { EMPTY_BYTES, readAllBytes } from '@util/bytes'
import { toError } from '@util/primitives'

interface StreamDownloadRequest {
    readonly url?: string
    readonly directPath?: string
    readonly hosts?: readonly string[]
    readonly headers?: Readonly<Record<string, string>>
    readonly agent?: WaMediaTransferClientOptions['defaultDownloadAgent']
    readonly timeoutMs?: number
    readonly signal?: AbortSignal
    readonly maxBytes?: number
}

interface StreamUploadRequest extends StreamDownloadRequest {
    readonly method?: 'POST' | 'PUT'
    readonly body: Uint8Array | Readable
    readonly contentLength?: number
    readonly contentType?: string
}

interface StreamTransferResponse {
    readonly url: string
    readonly status: number
    readonly ok: boolean
    readonly headers: Readonly<Record<string, string>>
    readonly body: Readable | null
}

interface TransferRequestInit {
    readonly method?: string
    readonly headers?: Readonly<Record<string, string>>
    readonly body?: Uint8Array | Readable
    readonly signal?: AbortSignal
}

interface InternalTransferResponse {
    readonly status: number
    readonly ok: boolean
    readonly headers: Readonly<Record<string, string>>
    readonly body: Readable | null
    cancel(): Promise<void>
}

interface EncryptedUploadRequest extends StreamDownloadRequest {
    readonly mediaType: MediaCryptoType
    readonly method?: 'POST' | 'PUT'
    readonly plaintext: Uint8Array | Readable
    readonly mediaKey?: Uint8Array
    readonly contentLength?: number
    readonly contentType?: string
}

interface EncryptedUploadResult {
    readonly transfer: StreamTransferResponse
    readonly mediaKey: Uint8Array
    readonly fileSha256: Uint8Array
    readonly fileEncSha256: Uint8Array
    readonly plaintextLength: number
}

interface EncryptedDownloadRequest extends StreamDownloadRequest {
    readonly mediaType: MediaCryptoType
    readonly mediaKey: Uint8Array
    readonly fileSha256?: Uint8Array
    readonly fileEncSha256?: Uint8Array
}

function normalizeHeaderRecord(
    headers: Readonly<Record<string, string>> | undefined
): Readonly<Record<string, string>> {
    if (!headers) {
        return {}
    }
    const normalized: Record<string, string> = {}
    for (const key in headers) {
        normalized[key.toLowerCase()] = headers[key]
    }
    return normalized
}

/**
 * Streaming media uploader/downloader. Handles host failover, encryption
 * (`WaMediaCrypto`), and MAC verification. Used internally by the message
 * coordinator and exposed for direct media transfer use cases.
 */
export class WaMediaTransferClient {
    private readonly logger?: Logger
    private readonly defaultHosts: readonly string[]
    private readonly defaultTimeoutMs: number
    private readonly defaultMaxReadBytes: number | undefined
    private readonly defaultHeaders: Readonly<Record<string, string>>
    private readonly defaultUploadAgent: WaMediaTransferClientOptions['defaultUploadAgent']
    private readonly defaultDownloadAgent: WaMediaTransferClientOptions['defaultDownloadAgent']
    private readonly skipMacVerification: boolean

    public constructor(options: WaMediaTransferClientOptions = {}) {
        this.logger = options.logger
        this.defaultHosts = options.defaultHosts ?? DEFAULT_MEDIA_HOSTS
        this.defaultTimeoutMs = options.defaultTimeoutMs ?? WA_DEFAULTS.MEDIA_TIMEOUT_MS
        this.defaultMaxReadBytes = options.defaultMaxReadBytes
        this.defaultHeaders = normalizeHeaderRecord(options.defaultHeaders)
        this.defaultUploadAgent = options.defaultUploadAgent
        this.defaultDownloadAgent = options.defaultDownloadAgent
        this.skipMacVerification = options.skipMacVerification === true
    }

    /**
     * Streams an encrypted media payload from the first responsive media host.
     * Returns the raw transfer response – caller is responsible for piping the body.
     */
    public async downloadStream(request: StreamDownloadRequest): Promise<StreamTransferResponse> {
        const { urls, headers, timeoutMs } = this.resolveTransferRequest(request)
        const agent = request.agent ?? this.defaultDownloadAgent
        this.logger?.debug('media download stream start', {
            urls: urls.length,
            timeoutMs
        })
        const result = await this.fetchWithFallback(
            urls,
            timeoutMs,
            request.signal,
            (url, signal) => this.httpRequest(url, { method: 'GET', headers, signal }, agent)
        )
        this.logger?.trace('media download stream response', {
            url: result.url,
            status: result.status
        })
        return result
    }

    /** Convenience wrapper: downloads the encrypted body and returns it as a Uint8Array. */
    public async downloadBytes(request: StreamDownloadRequest): Promise<Uint8Array> {
        const response = await this.downloadStream(request)
        await this.assertSuccessfulResponse(response)
        if (!response.body) {
            return EMPTY_BYTES
        }
        return readAllBytes(response.body, {
            maxBytes: request.maxBytes ?? this.defaultMaxReadBytes
        })
    }

    /**
     * Uploads a raw (already-encrypted or plaintext) body to the requested
     * media URL. Returns the server's transfer response unchanged.
     */
    public async uploadStream(request: StreamUploadRequest): Promise<StreamTransferResponse> {
        const bodyIsBytes = request.body instanceof Uint8Array
        const { urls, headers, timeoutMs } = this.resolveTransferRequest(request, {
            'content-type': request.contentType,
            'content-length':
                request.contentLength !== null && request.contentLength !== undefined
                    ? String(request.contentLength)
                    : undefined
        })
        const agent = request.agent ?? this.defaultUploadAgent
        const uploadUrls = bodyIsBytes ? urls : urls.slice(0, 1)
        if (!bodyIsBytes && urls.length > 1) {
            this.logger?.warn('upload stream fallback disabled for non-replayable body', {
                attemptedHosts: urls.length
            })
        }

        const method = request.method ?? 'POST'
        this.logger?.debug('media upload stream start', {
            urls: uploadUrls.length,
            timeoutMs,
            method
        })
        const result = await this.fetchWithFallback(
            uploadUrls,
            timeoutMs,
            request.signal,
            (url, signal) =>
                this.httpRequest(url, { method, headers, signal, body: request.body }, agent)
        )
        this.logger?.trace('media upload stream response', {
            url: result.url,
            status: result.status
        })
        return result
    }

    /**
     * Encrypts the plaintext body with the per-`mediaType` HKDF keys (a new
     * media key is generated when none is supplied) and uploads it. Returns
     * the upload response plus the derived key/hashes for the message stanza.
     */
    public async uploadEncrypted(request: EncryptedUploadRequest): Promise<EncryptedUploadResult> {
        this.logger?.info('media encrypted upload start', {
            mediaType: request.mediaType
        })
        const mediaKey = request.mediaKey ?? (await WaMediaCrypto.generateMediaKey())
        const prepared = await this.prepareEncryptedUpload(request, mediaKey)
        const bodyStream = prepared.body instanceof Uint8Array ? undefined : prepared.body
        const onBodyError = (error: Error): void => {
            void prepared.cleanup(error)
        }
        bodyStream?.once('error', onBodyError)

        let transfer: StreamTransferResponse
        try {
            transfer = await this.uploadStream({
                url: request.url,
                directPath: request.directPath,
                hosts: request.hosts,
                headers: request.headers,
                agent: request.agent,
                timeoutMs: request.timeoutMs,
                signal: request.signal,
                method: request.method,
                body: prepared.body,
                contentLength: prepared.contentLength,
                contentType: request.contentType
            })
        } catch (error) {
            // Cleanup destroys the body stream; keep the error listener
            // attached until it completes so the pending destroy(error)
            // event always has a listener and cannot crash the process.
            await prepared.cleanup(toError(error))
            if (bodyStream && bodyStream.listenerCount('error') <= 1) {
                // destroy(error) emits 'error' on a later tick, possibly
                // after cleanup resolved; never leave it without a listener.
                bodyStream.once('error', () => undefined)
            }
            bodyStream?.removeListener('error', onBodyError)
            throw error
        }
        if (bodyStream?.errored) {
            void prepared.cleanup(bodyStream.errored)
        }

        let metadata: Awaited<typeof prepared.metadata>
        let metadataSettled = false
        const onTransferClose = () => {
            if (!metadataSettled) {
                void prepared.cleanup(new Error('upload response closed before body finished'))
            }
        }
        transfer.body?.once('close', onTransferClose)
        try {
            metadata = await prepared.metadata
            metadataSettled = true
        } catch (error) {
            metadataSettled = true
            transfer.body?.destroy(toError(error))
            throw error
        } finally {
            transfer.body?.removeListener('close', onTransferClose)
            if (
                bodyStream &&
                (bodyStream.errored || bodyStream.destroyed) &&
                bodyStream.listenerCount('error') <= 1
            ) {
                // A destroy(error) may still be pending emission; never leave
                // the stream without an error listener.
                bodyStream.once('error', () => undefined)
            }
            bodyStream?.removeListener('error', onBodyError)
        }
        this.logger?.info('media encrypted upload completed', {
            status: transfer.status
        })
        return {
            transfer,
            mediaKey,
            fileSha256: metadata.fileSha256,
            fileEncSha256: metadata.fileEncSha256,
            plaintextLength: metadata.plaintextLength
        }
    }

    /**
     * Downloads an encrypted media payload, decrypts it, and verifies the MAC
     * + file SHA-256s. Returns the decrypted bytes.
     */
    public async downloadAndDecrypt(request: EncryptedDownloadRequest): Promise<Uint8Array> {
        this.logger?.info('media encrypted download start', {
            mediaType: request.mediaType
        })
        const decrypted = await this.downloadAndDecryptStream(request)
        try {
            const [plaintext] = await Promise.all([
                readAllBytes(decrypted.plaintext, {
                    maxBytes: request.maxBytes ?? this.defaultMaxReadBytes
                }),
                decrypted.metadata
            ])
            this.logger?.info('media encrypted download completed', {
                byteLength: plaintext.byteLength
            })
            return plaintext
        } catch (error) {
            decrypted.plaintext.destroy(toError(error))
            throw error
        }
    }

    /**
     * Streaming variant of {@link downloadAndDecrypt}: returns a `plaintext`
     * Readable plus a `metadata` promise that resolves after the stream ends
     * with the verified hashes (or rejects on MAC/size failure).
     */
    public async downloadAndDecryptStream(
        request: EncryptedDownloadRequest
    ): Promise<WaMediaReadableDecryptionResult> {
        const response = await this.downloadStream(request)
        await this.assertSuccessfulResponse(response)
        const body = this.requireResponseBody(response)
        const decrypted = await WaMediaCrypto.decryptReadable(body, {
            mediaType: request.mediaType,
            mediaKey: request.mediaKey,
            expectedFileSha256: request.fileSha256,
            expectedFileEncSha256: request.fileEncSha256,
            skipMacVerification: this.skipMacVerification
        })
        decrypted.metadata.catch(() => undefined)
        this.logger?.debug('media encrypted download stream ready', {
            mediaType: request.mediaType
        })
        return {
            plaintext: decrypted.plaintext,
            metadata: decrypted.metadata
        }
    }

    /** Drains a streaming response body to a Uint8Array (respects `maxBytes`). */
    public async readResponseBytes(
        response: StreamTransferResponse,
        maxBytes?: number
    ): Promise<Uint8Array> {
        if (!response.body) {
            return EMPTY_BYTES
        }
        return readAllBytes(response.body, { maxBytes: maxBytes ?? this.defaultMaxReadBytes })
    }

    private async httpRequest(
        url: string,
        init: TransferRequestInit,
        agent: WaProxyAgent | undefined
    ): Promise<InternalTransferResponse> {
        const parsed = new URL(url)
        const transport = parsed.protocol === 'https:' ? https : http
        return new Promise<InternalTransferResponse>((resolve, reject) => {
            let settled = false
            let request: http.ClientRequest | undefined
            let onBodyError: ((error: Error) => void) | undefined
            const destroyUploadBody = (error: Error, endRequest = false) => {
                const body = init.body
                if (
                    body &&
                    !(body instanceof Uint8Array) &&
                    !body.destroyed &&
                    !body.readableEnded
                ) {
                    // Detach from the request before destroying the producer:
                    // its error must not destroy the request, or an early
                    // server response body becomes unreadable.
                    if (request) {
                        body.unpipe(request)
                    }
                    if (onBodyError) {
                        body.off('error', onBodyError)
                    }
                    if (body.listenerCount('error') === 0) {
                        body.once('error', () => undefined)
                    }
                    body.destroy(error)
                }
                if (endRequest && request && !request.destroyed && !request.writableEnded) {
                    request.end()
                }
            }
            const req = transport.request(
                url,
                {
                    method: init.method ?? 'GET',
                    headers: init.headers,
                    signal: init.signal ?? undefined,
                    agent: agent ?? undefined
                },
                (res) => {
                    settled = true
                    if (!req.writableEnded) {
                        destroyUploadBody(
                            new Error('upload response received before body finished'),
                            true
                        )
                    }
                    res.once('close', () => {
                        if (!req.writableEnded) {
                            destroyUploadBody(
                                new Error('upload response closed before body finished'),
                                true
                            )
                        }
                    })
                    const status = res.statusCode ?? 500
                    const headers: Record<string, string> = {}
                    for (const key in res.headers) {
                        const value = res.headers[key]
                        if (typeof value === 'string') {
                            headers[key] = value
                        } else if (Array.isArray(value)) {
                            headers[key] = value.join(', ')
                        }
                    }
                    resolve({
                        status,
                        ok: status >= 200 && status < 300,
                        headers,
                        body: res,
                        // eslint-disable-next-line @typescript-eslint/require-await
                        cancel: async () => {
                            res.destroy()
                        }
                    })
                }
            )
            request = req
            req.on('error', (error) => {
                const normalized = toError(error)
                destroyUploadBody(normalized)
                if (!settled) {
                    settled = true
                    reject(normalized)
                }
            })
            if (init.signal) {
                const onAbort = () =>
                    destroyUploadBody(
                        init.signal?.reason instanceof Error
                            ? init.signal.reason
                            : new Error('transfer aborted')
                    )
                if (init.signal.aborted) {
                    onAbort()
                } else {
                    init.signal.addEventListener('abort', onAbort, { once: true })
                    req.once('close', () => init.signal?.removeEventListener('abort', onAbort))
                }
            }
            const body = init.body
            if (body instanceof Uint8Array) {
                req.end(body)
            } else if (body) {
                onBodyError = (err) => req.destroy(toError(err))
                body.on('error', onBodyError)
                body.pipe(req)
            } else {
                req.end()
            }
        })
    }

    private resolveTransferRequest(
        request: Pick<
            StreamDownloadRequest,
            'url' | 'directPath' | 'hosts' | 'headers' | 'timeoutMs'
        >,
        extraHeaders?: Readonly<Record<string, string | undefined>>
    ): {
        readonly urls: readonly string[]
        readonly headers: Record<string, string>
        readonly timeoutMs: number
    } {
        const headers: Record<string, string> = { ...this.defaultHeaders }
        if (request.headers) {
            for (const key in request.headers) {
                headers[key.toLowerCase()] = request.headers[key]
            }
        }
        if (extraHeaders) {
            for (const key in extraHeaders) {
                const value = extraHeaders[key]
                if (value !== undefined) {
                    headers[key.toLowerCase()] = value
                }
            }
        }

        return {
            urls: this.resolveUrls(request.url, request.directPath, request.hosts),
            headers,
            timeoutMs: request.timeoutMs ?? this.defaultTimeoutMs
        }
    }

    private async prepareEncryptedUpload(
        request: EncryptedUploadRequest,
        mediaKey: Uint8Array
    ): Promise<{
        readonly body: Uint8Array | Readable
        readonly contentLength: number | undefined
        readonly metadata: Promise<{
            readonly fileSha256: Uint8Array
            readonly fileEncSha256: Uint8Array
            readonly plaintextLength: number
        }>
        cleanup(error: Error): Promise<void>
    }> {
        if (request.plaintext instanceof Uint8Array) {
            const encrypted = await WaMediaCrypto.encryptBytes(
                request.mediaType,
                mediaKey,
                request.plaintext
            )
            return {
                body: encrypted.ciphertextHmac,
                contentLength: encrypted.ciphertextHmac.byteLength,
                metadata: Promise.resolve({
                    fileSha256: encrypted.fileSha256,
                    fileEncSha256: encrypted.fileEncSha256,
                    plaintextLength: request.plaintext.byteLength
                }),
                // eslint-disable-next-line @typescript-eslint/require-await
                cleanup: async () => undefined
            }
        }

        const prepared = await WaMediaCrypto.encryptReadable(
            request.mediaType,
            mediaKey,
            request.plaintext,
            { expectedFileSize: request.contentLength ?? undefined }
        )
        return {
            body: prepared.encrypted,
            contentLength:
                request.contentLength !== null && request.contentLength !== undefined
                    ? WaMediaCrypto.encryptedLength(request.contentLength)
                    : undefined,
            metadata: prepared.metadata,
            cleanup: async (error) => {
                // Destroy both ends: the pump may be blocked writing to the
                // encrypted output or reading a stalled plaintext source, and
                // metadata only settles once one of those waits breaks.
                if (!(request.plaintext instanceof Uint8Array) && !request.plaintext.destroyed) {
                    request.plaintext.destroy(error)
                }
                prepared.encrypted.destroy(error)
                await prepared.metadata.catch(() => undefined)
            }
        }
    }

    private async assertSuccessfulResponse(response: StreamTransferResponse): Promise<void> {
        if (response.ok) {
            return
        }
        await this.drainBody(response.body)
        throw new Error(`download failed with status ${response.status} for ${response.url}`)
    }

    private requireResponseBody(response: StreamTransferResponse): Readable {
        if (response.body) {
            return response.body
        }
        throw new Error(`download response body is empty for ${response.url}`)
    }

    private resolveUrls(
        url: string | undefined,
        directPath: string | undefined,
        hosts: readonly string[] | undefined
    ): readonly string[] {
        const resolved: string[] = []
        if (url && resolved.indexOf(url) === -1) resolved.push(url)
        if (directPath) {
            if (directPath.startsWith('https://') || directPath.startsWith('http://')) {
                if (resolved.indexOf(directPath) === -1) resolved.push(directPath)
            } else {
                const normalizedPath = directPath.startsWith('/') ? directPath : `/${directPath}`
                for (const host of hosts ?? this.defaultHosts) {
                    const candidate = `https://${host}${normalizedPath}`
                    if (resolved.indexOf(candidate) === -1) resolved.push(candidate)
                }
            }
        }
        if (resolved.length === 0) {
            throw new Error('missing transfer url/directPath')
        }

        return resolved
    }

    private async fetchWithFallback(
        urls: readonly string[],
        timeoutMs: number,
        signal: AbortSignal | undefined,
        send: (url: string, signal: AbortSignal) => Promise<InternalTransferResponse>
    ): Promise<StreamTransferResponse> {
        let lastError: Error | null = null

        for (let index = 0; index < urls.length; index += 1) {
            const url = urls[index]
            const abort = this.createAbortContext(timeoutMs, signal)
            let cleanupDeferred = false
            try {
                const response = await send(url, abort.signal)
                abort.headersReceived()
                const shouldFallback = response.status >= 500 && index < urls.length - 1
                if (!shouldFallback) {
                    if (response.body) {
                        cleanupDeferred = true
                        response.body.once('close', () => abort.cleanup())
                    }
                    return {
                        url,
                        status: response.status,
                        ok: response.ok,
                        headers: response.headers,
                        body: response.body
                    }
                }
                await response.cancel()
                this.logger?.warn('transfer fallback to next host', {
                    url,
                    status: response.status
                })
            } catch (error) {
                const normalized = toError(error)
                lastError = normalized
                if (abort.signal.aborted && signal?.aborted) {
                    throw normalized
                }
                if (index === urls.length - 1) {
                    throw normalized
                }
                this.logger?.warn('transfer host failed, trying next host', {
                    url,
                    message: normalized.message
                })
            } finally {
                if (!cleanupDeferred) abort.cleanup()
            }
        }

        throw lastError ?? new Error('transfer failed')
    }

    private createAbortContext(
        timeoutMs: number,
        externalSignal: AbortSignal | undefined
    ): {
        readonly signal: AbortSignal
        headersReceived(): void
        cleanup(): void
    } {
        const controller = new AbortController()
        const timer = setTimeout(() => {
            controller.abort(new Error(`transfer timed out after ${timeoutMs}ms`))
        }, timeoutMs)
        timer.unref?.()

        let onExternalAbort: (() => void) | null = null
        if (externalSignal) {
            onExternalAbort = () => controller.abort(externalSignal.reason)
            if (externalSignal.aborted) {
                onExternalAbort()
            } else {
                externalSignal.addEventListener('abort', onExternalAbort, { once: true })
            }
        }

        return {
            signal: controller.signal,
            headersReceived: () => {
                clearTimeout(timer)
            },
            cleanup: () => {
                clearTimeout(timer)
                if (externalSignal && onExternalAbort) {
                    externalSignal.removeEventListener('abort', onExternalAbort)
                }
            }
        }
    }

    private async drainBody(body: Readable | null): Promise<void> {
        if (!body) {
            return
        }
        try {
            for await (const chunk of body) {
                void chunk
            }
        } catch {
            // ignore drain errors
        }
    }
}
