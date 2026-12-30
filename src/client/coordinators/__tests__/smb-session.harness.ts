import { WaCoexGraphCoordinator } from '@client/coordinators/WaCoexGraphCoordinator'
import {
    WaSmbSessionCoordinator,
    type WaSmbSessionCoordinatorDeps
} from '@client/coordinators/WaSmbSessionCoordinator'
import type { WaMetaGraphRequest } from '@client/graph/graph-client'
import { createNoopLogger } from '@infra/log/types'
import type { BinaryNode } from '@transport/types'

interface Query {
    readonly context: string
    readonly node: BinaryNode
}

export type QueryScript = (query: Query, attempt: number) => Promise<BinaryNode> | BinaryNode

export const RESULT: BinaryNode = {
    tag: 'iq',
    attrs: { type: 'result' },
    content: [{ tag: 'result', attrs: { status: 'Success' } }]
}

export function iqError(code: string, text: string): BinaryNode {
    return {
        tag: 'iq',
        attrs: { type: 'error' },
        content: [{ tag: 'error', attrs: { code, text } }]
    }
}

export function sessionResult(token: string): BinaryNode {
    return {
        tag: 'iq',
        attrs: { type: 'result' },
        content: [
            { tag: 'business_person', attrs: { id: '4242' } },
            { tag: 'access_token', attrs: {}, content: token },
            { tag: 'session_cookies', attrs: {}, content: '[{"name":"c_user"}]' }
        ]
    }
}

export function nonceNotification(nonce: string): BinaryNode {
    return {
        tag: 'notification',
        attrs: { type: 'business', id: 'notif-1', from: 's.whatsapp.net' },
        content: [{ tag: 'wa_ad_account_nonce', attrs: {}, content: nonce }]
    }
}

export function nonceBulletin(nonce: string): BinaryNode {
    return {
        tag: 'ib',
        attrs: {},
        content: [{ tag: 'recovery_nonce', attrs: { code: nonce, use_case: '547' } }]
    }
}

export function createHarness(
    config: {
        readonly script?: QueryScript
        readonly graph?: (request: WaMetaGraphRequest, call: number) => unknown
        readonly nonceTimeoutMs?: number
        readonly primary?: boolean
    } = {}
) {
    const queries: Query[] = []
    const acks: BinaryNode[] = []
    const graphRequests: WaMetaGraphRequest[] = []
    const attempts = new Map<string, number>()
    const state = { meJid: '5511999999999:0@s.whatsapp.net' as string | undefined }
    const authClient = {
        getCurrentCredentials: () => (state.meJid ? { meJid: state.meJid } : null)
    } as unknown as WaSmbSessionCoordinatorDeps['authClient']
    const session = new WaSmbSessionCoordinator({
        logger: createNoopLogger(),
        authClient,
        isMobilePrimary: () => config.primary ?? true,
        queryWithContext: async (context, node) => {
            const query = { context, node }
            queries.push(query)
            const attempt = (attempts.get(context) ?? 0) + 1
            attempts.set(context, attempt)
            return (config.script ?? (() => RESULT))(query, attempt)
        },
        sendNode: (node) => {
            acks.push(node)
            return Promise.resolve()
        },
        retryDelaysMs: [1, 1, 1],
        nonceTimeoutMs: config.nonceTimeoutMs ?? 500
    })
    const coordinator = new WaCoexGraphCoordinator({
        logger: createNoopLogger(),
        authClient,
        smbSession: session,
        graphClient: {
            execute: async (request) => {
                graphRequests.push(request)
                const outcome = (config.graph ?? (() => ({})))(request, graphRequests.length)
                if (outcome instanceof Error) {
                    throw outcome
                }
                return outcome as Record<string, unknown>
            }
        }
    })
    return {
        coordinator,
        session,
        queries,
        acks,
        graphRequests,
        state,
        deliver: (node: BinaryNode) => session.handleNonceNode(node),
        queriesFor: (context: string) => queries.filter((query) => query.context === context)
    }
}

export function deliverLater(deliver: () => Promise<boolean>, ms = 5): Promise<boolean> {
    return new Promise((resolve, reject) => {
        setTimeout(() => deliver().then(resolve, reject), ms)
    })
}
