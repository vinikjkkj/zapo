import {
    WaCoexSmbTokenError,
    type WaSmbSessionCoordinator
} from '@client/coordinators/WaSmbSessionCoordinator'
import {
    parseBusinessProfileNode,
    parseVerifiedNameNode,
    VN_ISSUER_SMB
} from '@client/events/business'
import {
    assertCatalogMutationSuccess,
    parseCatalogDeletedCount,
    parseCatalogPage,
    parseCatalogProductMutation,
    parseCatalogProductResponse
} from '@client/events/catalog'
import type { WaSmbSession } from '@client/events/smb-token'
import {
    buildCatalogPageVariables,
    buildCatalogProductInfo,
    buildCatalogProductMutation,
    buildCatalogProductVariables,
    isCatalogImageUrl,
    isCatalogNotFound,
    isCatalogTokenRejected,
    requireProductId,
    resolveCatalogTarget,
    toCatalogQueryError,
    WaCatalogError,
    type WaCatalogImageInput,
    type WaCatalogPage,
    type WaCatalogPageOptions,
    type WaCatalogProduct,
    type WaCatalogProductEdit,
    type WaCatalogProductInput,
    type WaCatalogQueryOptions
} from '@client/graph/catalog-operations'
import type { WaMetaGraphClient } from '@client/graph/graph-client'
import {
    assertMediaUploadStatus,
    parseMediaUploadJsonBody,
    performPlaintextMediaUpload,
    type WaUploadMediaSource
} from '@client/media'
import type { WaBusinessProfileResult, WaVerifiedNameResult } from '@client/types'
import { randomIntAsync, type SignalKeyPair, xeddsaSign } from '@crypto'
import type { Logger } from '@infra/log/types'
import { CATALOG_IMAGE_UPLOAD_PATH, PPS_UPLOAD_PATHS } from '@media/constants'
import type { WaMediaTransferClient } from '@media/transfer/WaMediaTransferClient'
import type { WaMediaConn } from '@media/types'
import { proto } from '@proto'
import { WA_CATALOG } from '@protocol/catalog'
import { WA_COEX_SMB_IQ } from '@protocol/coex-graph'
import { WA_NODE_TAGS } from '@protocol/nodes'
import { WA_BUSINESS_NOTIFICATION_TAGS } from '@protocol/notification'
import {
    buildCoverPhotoIq,
    buildEditBusinessProfileIq,
    buildGetBusinessProfileIq,
    buildGetBusinessUsyncQueryNode,
    buildGetVerifiedNameIq,
    buildSetVerifiedNameIq,
    type WaEditBusinessProfileInput
} from '@transport/node/builders/business'
import {
    buildUsyncIq,
    iterateUsyncUsers,
    parseUsyncResultEnvelope
} from '@transport/node/builders/usync'
import { findNodeChild, getNodeChildren } from '@transport/node/helpers'
import { assertIqResult } from '@transport/node/query'
import { logUsyncProtocolErrors } from '@transport/node/usync'
import type { BinaryNode } from '@transport/types'

export interface WaVerifiedNameBatchEntry {
    readonly jid: string
    readonly verifiedName: WaVerifiedNameResult | null
}

/**
 * Coordinates WhatsApp Business profile reads/writes (profile body, verified
 * name, cover photo) and the catalog. Accessed via {@link WaClient.business}.
 *
 * Read methods (`getBusinessProfile`, `getVerifiedName`, `getVerifiedNames`)
 * work from any account. Catalog reads (`getCatalog`, `getProduct`) use the public
 * view for other accounts; the current account's owner view requires server-side
 * Business eligibility and successful catalog authentication.
 * Write methods (`editBusinessProfile`,
 * `updateCoverPhoto`, `deleteCoverPhoto` and the catalog changes) are **business-only**: they target
 * the current account's own business profile and the server rejects them
 * when the account is not registered as a WhatsApp Business account.
 */
export interface WaBusinessCoordinator {
    /** Batched fetch of business profile bodies (about, address, hours, ...). */
    readonly getBusinessProfile: (
        jids: readonly string[]
    ) => Promise<readonly WaBusinessProfileResult[]>
    /**
     * Edits the current account's business profile. **Business-only** - throws
     * on regular WhatsApp accounts.
     */
    readonly editBusinessProfile: (input: WaEditBusinessProfileInput) => Promise<void>
    /** Fetches a single business verified-name record (or `null`). */
    readonly getVerifiedName: (jid: string) => Promise<WaVerifiedNameResult | null>
    /**
     * Sets the current account's business name. **Business-only**, and only from a
     * mobile-primary session: the certificate is signed with the primary identity key.
     */
    readonly setVerifiedName: (name: string) => Promise<void>
    /** Batched verified-name lookup over many JIDs (usync). */
    readonly getVerifiedNames: (
        jids: readonly string[]
    ) => Promise<readonly WaVerifiedNameBatchEntry[]>
    /**
     * Uploads and binds a new business cover photo. Returns the server-side
     * upload id – feed it back into {@link deleteCoverPhoto} to remove the
     * cover later. **Business-only** - throws on regular WhatsApp accounts.
     */
    readonly updateCoverPhoto: (media: WaUploadMediaSource) => Promise<{ readonly id: string }>
    /**
     * Deletes the business cover photo by upload id (returned from
     * {@link updateCoverPhoto}). **Business-only** - throws on regular
     * WhatsApp accounts.
     */
    readonly deleteCoverPhoto: (id: string) => Promise<void>
    /** Reads one catalog page (owner view for the current account); empty when there is no catalog.
     * @throws WaCatalogError on query, authentication, recovery or malformed-response failures.
     */
    readonly getCatalog: (jid: string, options?: WaCatalogPageOptions) => Promise<WaCatalogPage>
    /** Reads a product, or null when the product or the catalog does not exist.
     * @throws WaCatalogError on other query/authentication failures.
     */
    readonly getProduct: (
        jid: string,
        productId: string,
        options?: WaCatalogQueryOptions
    ) => Promise<WaCatalogProduct | null>
    /** Creates the current account's catalog, required once before its first product.
     * @throws WaCatalogError like every catalog write; after a timeout the change may have applied.
     */
    readonly createCatalog: () => Promise<void>
    /** Adds a product to the current account's catalog, uploading its new images. */
    readonly createProduct: (input: WaCatalogProductInput) => Promise<WaCatalogProduct>
    /** Replaces the whole product: omitted fields are cleared. Pass `{ url: image.originalUrl }`
     * to keep an image.
     */
    readonly editProduct: (
        productId: string,
        input: WaCatalogProductEdit
    ) => Promise<WaCatalogProduct>
    /** Deletes products and returns how many the server removed. */
    readonly deleteProducts: (productIds: readonly string[]) => Promise<number>
    /** Hides a product from the public catalog, or shows it again. */
    readonly setProductHidden: (productId: string, isHidden: boolean) => Promise<void>
}

/** Internal lifecycle hooks for the business coordinator. */
export interface WaBusinessCoordinatorRuntime extends WaBusinessCoordinator {
    /** Fails the catalog requests in flight, so none completes on a new connection. */
    readonly resetCatalog: () => void
}

interface WaBusinessCoordinatorOptions {
    readonly smbSession: Pick<WaSmbSessionCoordinator, 'getSession' | 'discard'>
    readonly isOwnJid: (jid: string) => boolean
    /** User JID that catalog writes take: the LID when the server enables it, else the number. */
    readonly getOwnJid: () => Promise<string | null>
    /** Identity key of a mobile-primary session, null on a companion. */
    readonly getPrimaryIdentityKeyPair: () => SignalKeyPair | null
    readonly isConnected: () => boolean
    readonly catalogGraph: Pick<WaMetaGraphClient, 'execute'>
    readonly queryWithContext: (
        context: string,
        node: BinaryNode,
        timeoutMs?: number,
        contextData?: Readonly<Record<string, unknown>>
    ) => Promise<BinaryNode>
    readonly mediaTransfer: WaMediaTransferClient
    readonly getMediaConn: () => Promise<WaMediaConn>
    readonly logger: Logger
    readonly generateSid: () => Promise<string>
}

function parseBusinessProfiles(result: BinaryNode): readonly WaBusinessProfileResult[] {
    const bizNode = findNodeChild(result, 'business_profile')
    if (!bizNode) {
        return []
    }
    const profileNodes = getNodeChildren(bizNode)
    const results = new Array<WaBusinessProfileResult>(profileNodes.length)
    let count = 0
    for (let i = 0; i < profileNodes.length; i += 1) {
        const parsed = parseBusinessProfileNode(profileNodes[i])
        if (!parsed) continue
        results[count] = parsed
        count += 1
    }
    results.length = count
    return results
}

function parseVerifiedName(result: BinaryNode): WaVerifiedNameResult | null {
    const vnNode = findNodeChild(result, WA_BUSINESS_NOTIFICATION_TAGS.VERIFIED_NAME)
    if (!vnNode) return null
    return parseVerifiedNameNode(vnNode)
}

async function signVerifiedName(name: string, identity: SignalKeyPair): Promise<Uint8Array> {
    const serial = await randomIntAsync(1, 2 ** 48)
    const details = proto.VerifiedNameCertificate.Details.encode({
        serial,
        issuer: VN_ISSUER_SMB,
        verifiedName: name
    }).finish()
    const signature = await xeddsaSign(identity.privKey, details)
    return proto.VerifiedNameCertificate.encode({ details, signature }).finish()
}

function parseUsyncVerifiedNames(result: BinaryNode): readonly WaVerifiedNameBatchEntry[] {
    const userNodes = iterateUsyncUsers(result) ?? []
    const out = new Array<WaVerifiedNameBatchEntry>(userNodes.length)
    let count = 0
    for (let i = 0; i < userNodes.length; i += 1) {
        const userNode = userNodes[i]
        const jid = userNode.attrs.jid as string | undefined
        if (!jid) continue
        const businessNode = findNodeChild(userNode, WA_NODE_TAGS.BUSINESS)
        const errorNode = businessNode ? findNodeChild(businessNode, WA_NODE_TAGS.ERROR) : undefined
        const vnNode =
            businessNode && !errorNode
                ? findNodeChild(businessNode, WA_BUSINESS_NOTIFICATION_TAGS.VERIFIED_NAME)
                : undefined
        out[count] = {
            jid,
            verifiedName: vnNode ? parseVerifiedNameNode(vnNode) : null
        }
        count += 1
    }
    out.length = count
    return out
}

/** Maps a token failure to the catalog error, without the server text it may carry. */
function toCatalogAuthError(error: unknown): WaCatalogError {
    if (!(error instanceof WaCoexSmbTokenError))
        return new WaCatalogError('CATALOG_AUTH_FAILED', 'catalog authentication failed')
    const remoteCode = error.iqCode ?? null
    if (remoteCode === WA_COEX_SMB_IQ.INCORRECT_NONCE_CODE)
        return new WaCatalogError(
            'CATALOG_INCORRECT_NONCE',
            'catalog authentication failed',
            remoteCode
        )
    switch (error.code) {
        case 'rate_limited':
            return new WaCatalogError(
                'CATALOG_THROTTLED',
                'catalog authentication failed',
                remoteCode
            )
        case 'recovery_required':
            return new WaCatalogError(
                'CATALOG_RECOVERY_REQUIRED',
                'catalog account recovery is required',
                remoteCode
            )
        case 'nonce_timeout':
            return new WaCatalogError('CATALOG_NONCE_TIMEOUT', 'catalog nonce timed out')
        case 'invalid_response':
            return new WaCatalogError(
                'CATALOG_INVALID_RESPONSE',
                'catalog authentication response is invalid'
            )
        default:
            return new WaCatalogError(
                'CATALOG_AUTH_FAILED',
                'catalog authentication failed',
                remoteCode
            )
    }
}

/** Prevents work from a disconnected session from completing on a new connection. */
function assertCatalogActive(signal: AbortSignal): void {
    if (signal.aborted)
        throw new WaCatalogError('CATALOG_DISCONNECTED', 'catalog connection closed')
}

/** Builds a {@link WaBusinessCoordinator} from its IQ/media dependencies. */
export function createBusinessCoordinator(
    options: WaBusinessCoordinatorOptions
): WaBusinessCoordinatorRuntime {
    const { queryWithContext, mediaTransfer, getMediaConn, logger, generateSid } = options
    const { smbSession, catalogGraph, isOwnJid, getOwnJid, isConnected } = options
    let catalogAbort = new AbortController()

    async function getOwnerSession(signal: AbortSignal): Promise<WaSmbSession> {
        try {
            return await smbSession.getSession({ failFast: true })
        } catch (error) {
            assertCatalogActive(signal)
            throw toCatalogAuthError(error)
        }
    }

    function assertCatalogConnected(): void {
        if (!isConnected())
            throw new WaCatalogError('CATALOG_DISCONNECTED', 'catalog requires a connected client')
    }

    /** Runs the public query, or the owner one with the account's token. */
    async function queryCatalog(input: {
        readonly owner: boolean
        readonly publicId: string
        readonly ownerId: string
        readonly locale: string
        readonly variables: Readonly<Record<string, unknown>>
    }): Promise<Readonly<Record<string, unknown>>> {
        assertCatalogConnected()
        const { signal } = catalogAbort
        const session = input.owner ? await getOwnerSession(signal) : null
        assertCatalogActive(signal)
        try {
            const data = await catalogGraph.execute({
                docId: input.owner ? input.ownerId : input.publicId,
                docIdAsString: true,
                variables: input.variables,
                signal,
                ...(session
                    ? { accessToken: session.accessToken, locale: input.locale }
                    : {
                          accessToken: WA_CATALOG.PUBLIC_APPLICATION_TOKEN,
                          endpoint: WA_CATALOG.PUBLIC_ENDPOINT,
                          lang: input.locale
                      })
            })
            assertCatalogActive(signal)
            return data
        } catch (error) {
            if (session && isCatalogTokenRejected(error)) smbSession.discard(session)
            assertCatalogActive(signal)
            throw toCatalogQueryError(error)
        }
    }

    async function requireOwnJid(): Promise<string> {
        const jid = await getOwnJid()
        if (!jid)
            throw new WaCatalogError('CATALOG_DISCONNECTED', 'catalog requires a paired client')
        return jid
    }

    /** Fails when the connection it started on closes, even if a new one opens meanwhile. */
    async function mutateCatalog(
        docId: string,
        buildInput: (ownJid: string) => Readonly<Record<string, unknown>>
    ): Promise<Readonly<Record<string, unknown>>> {
        assertCatalogConnected()
        const { signal } = catalogAbort
        const input = buildInput(await requireOwnJid())
        assertCatalogActive(signal)
        return queryCatalog({
            owner: true,
            publicId: docId,
            ownerId: docId,
            locale: 'en_US',
            variables: { input }
        })
    }

    async function resolveCatalogImage(image: WaCatalogImageInput): Promise<string> {
        if (isCatalogImageUrl(image)) return image.url
        const mediaConn = await getMediaConn()
        const upload = await performPlaintextMediaUpload(
            { mediaTransfer, mediaConn, logger },
            {
                source: image,
                path: CATALOG_IMAGE_UPLOAD_PATH,
                logLabel: 'sending catalog image upload'
            }
        )
        assertMediaUploadStatus(upload.status, 'catalog image upload')
        const { direct_path: directPath } = parseMediaUploadJsonBody<{
            readonly direct_path?: string
        }>(upload.responseBytes, 'catalog image upload')
        if (!directPath) throw new Error('catalog image upload response missing direct_path')
        return new URL(directPath, WA_CATALOG.IMAGE_ORIGIN).toString()
    }

    /** Authenticates before uploading, so an ineligible account never uploads images. */
    async function saveProduct(
        input: WaCatalogProductInput,
        productId?: string
    ): Promise<WaCatalogProduct> {
        const info = buildCatalogProductInfo(input)
        assertCatalogConnected()
        const { signal } = catalogAbort
        await getOwnerSession(signal)
        const imageUrls: string[] = []
        for (const image of input.images) {
            assertCatalogActive(signal)
            imageUrls.push(await resolveCatalogImage(image))
        }
        assertCatalogActive(signal)
        const adding = productId === undefined
        const data = await mutateCatalog(
            adding ? WA_CATALOG.ADD_PRODUCT_MUTATION : WA_CATALOG.EDIT_PRODUCT_MUTATION,
            (ownJid) => buildCatalogProductMutation(ownJid, info, imageUrls, productId)
        )
        return parseCatalogProductMutation(
            data,
            adding ? 'xfb_whatsapp_catalog_add_product' : 'xfb_whatsapp_catalog_edit_product'
        )
    }

    return {
        createCatalog: async () => {
            const data = await mutateCatalog(WA_CATALOG.CREATE_CATALOG_MUTATION, (ownJid) => ({
                product_catalog: { biz_jid: ownJid },
                platform: 'WEB'
            }))
            assertCatalogMutationSuccess(data, 'xfb_whatsapp_catalog_create')
        },

        createProduct: (input) => saveProduct(input),

        editProduct: async (productId, input) => {
            if (typeof input.isHidden !== 'boolean')
                throw new Error('product edit requires isHidden')
            return saveProduct(input, requireProductId(productId))
        },

        deleteProducts: async (productIds) => {
            if (productIds.length === 0) return 0
            const ids = productIds.map(requireProductId)
            const data = await mutateCatalog(WA_CATALOG.DELETE_PRODUCTS_MUTATION, (ownJid) => ({
                biz_jid: ownJid,
                product_ids: ids
            }))
            return parseCatalogDeletedCount(data)
        },

        setProductHidden: async (productId, isHidden) => {
            const id = requireProductId(productId)
            const data = await mutateCatalog(WA_CATALOG.PRODUCT_VISIBILITY_MUTATION, (ownJid) => ({
                jid: ownJid,
                products: [{ product_id: id, is_hidden: isHidden }]
            }))
            assertCatalogMutationSuccess(data, 'xfb_whatsapp_catalog_product_visibility_update')
        },

        getCatalog: async (jid, pageOptions) => {
            const target = resolveCatalogTarget(jid, pageOptions)
            const owner = isOwnJid(target.jid)
            try {
                const data = await queryCatalog({
                    owner,
                    publicId: WA_CATALOG.PUBLIC_CATALOG_QUERY,
                    ownerId: WA_CATALOG.OWNER_CATALOG_QUERY,
                    locale: target.locale,
                    variables: buildCatalogPageVariables(target, owner, pageOptions?.after)
                })
                return parseCatalogPage(data, owner)
            } catch (error) {
                if (!isCatalogNotFound(error, [WA_CATALOG.NO_CATALOG_ERROR])) throw error
                return {
                    products: [],
                    after: null,
                    before: null,
                    catalogId: null,
                    catalogName: null
                }
            }
        },

        getProduct: async (jid, productId, queryOptions) => {
            const target = resolveCatalogTarget(jid, queryOptions)
            const variables = buildCatalogProductVariables(target, productId)
            const owner = isOwnJid(target.jid)
            try {
                const data = await queryCatalog({
                    owner,
                    publicId: WA_CATALOG.PUBLIC_PRODUCT_QUERY,
                    ownerId: WA_CATALOG.OWNER_PRODUCT_QUERY,
                    locale: target.locale,
                    variables
                })
                return parseCatalogProductResponse(data, owner)
            } catch (error) {
                const missing = [WA_CATALOG.NO_CATALOG_ERROR, WA_CATALOG.PRODUCT_NOT_FOUND_ERROR]
                if (isCatalogNotFound(error, missing)) return null
                throw error
            }
        },

        resetCatalog: () => {
            catalogAbort.abort()
            catalogAbort = new AbortController()
        },

        getBusinessProfile: async (jids) => {
            if (jids.length === 0) return []
            const node = buildGetBusinessProfileIq(jids)
            const result = await queryWithContext('business.getProfile', node, undefined, {
                count: jids.length
            })
            assertIqResult(result, 'business.getProfile')
            return parseBusinessProfiles(result)
        },

        editBusinessProfile: async (input) => {
            const node = buildEditBusinessProfileIq(input)
            const result = await queryWithContext('business.editProfile', node)
            assertIqResult(result, 'business.editProfile')
        },

        getVerifiedName: async (jid) => {
            const node = buildGetVerifiedNameIq(jid)
            const result = await queryWithContext('business.getVerifiedName', node, undefined, {
                jid
            })
            assertIqResult(result, 'business.getVerifiedName')
            return parseVerifiedName(result)
        },

        setVerifiedName: async (name) => {
            if (!name.trim()) throw new Error('verified name cannot be empty')
            const identity = options.getPrimaryIdentityKeyPair()
            if (!identity) throw new Error('setVerifiedName requires a mobile-primary session')
            const node = buildSetVerifiedNameIq(await signVerifiedName(name, identity))
            const result = await queryWithContext('business.setVerifiedName', node)
            assertIqResult(result, 'business.setVerifiedName')
        },

        getVerifiedNames: async (jids) => {
            if (jids.length === 0) return []
            const sid = await generateSid()
            const usyncNode = buildUsyncIq({
                sid,
                queryProtocolNodes: [buildGetBusinessUsyncQueryNode()],
                users: jids.map((jid) => ({ jid }))
            })
            const result = await queryWithContext(
                'business.getVerifiedNames',
                usyncNode,
                undefined,
                { count: jids.length }
            )
            assertIqResult(result, 'business.getVerifiedNames')
            logUsyncProtocolErrors(
                parseUsyncResultEnvelope(result),
                logger,
                'business.getVerifiedNames'
            )
            return parseUsyncVerifiedNames(result)
        },

        updateCoverPhoto: async (media) => {
            const mediaConn = await getMediaConn()
            const upload = await performPlaintextMediaUpload(
                { mediaTransfer, mediaConn, logger },
                {
                    source: media,
                    path: PPS_UPLOAD_PATHS['biz-cover-photo'],
                    logLabel: 'sending business cover photo upload'
                }
            )
            assertMediaUploadStatus(upload.status, 'business cover photo upload')
            const parsed = parseMediaUploadJsonBody<{
                readonly fbid?: string | number
                readonly ts?: string | number
                readonly meta_hmac?: string
            }>(upload.responseBytes, 'business cover photo upload')
            if (
                parsed.fbid === undefined ||
                parsed.fbid === null ||
                parsed.fbid === '' ||
                parsed.ts === undefined ||
                parsed.ts === null ||
                parsed.ts === '' ||
                !parsed.meta_hmac
            ) {
                throw new Error('business cover photo upload response missing fbid/ts/meta_hmac')
            }
            const id = String(parsed.fbid)
            const ts = String(parsed.ts)
            const node = buildCoverPhotoIq({
                op: 'update',
                id,
                timestamp: ts,
                token: parsed.meta_hmac
            })
            const result = await queryWithContext('business.updateCoverPhoto', node, undefined, {
                id
            })
            assertIqResult(result, 'business.updateCoverPhoto')
            return { id }
        },

        deleteCoverPhoto: async (id) => {
            const node = buildCoverPhotoIq({ op: 'delete', id })
            const result = await queryWithContext('business.deleteCoverPhoto', node, undefined, {
                id
            })
            assertIqResult(result, 'business.deleteCoverPhoto')
        }
    }
}
