import assert from 'node:assert/strict'
import test from 'node:test'

import { WaMetaGraphError, type WaMetaGraphRequest } from '@client/coex/graph-client'
import { createBusinessCatalogCoordinator } from '@client/coordinators/WaBusinessCatalogCoordinator'
import {
    WaCoexGraphCoordinator,
    type WaCoexGraphCoordinatorDeps,
    WaCoexSmbTokenError
} from '@client/coordinators/WaCoexGraphCoordinator'
import { WaIncomingNodeCoordinator } from '@client/coordinators/WaIncomingNodeCoordinator'
import { createNoopLogger } from '@infra/log/types'
import type { BinaryNode } from '@transport/types'

interface Registration {
    readonly tag: string
    readonly subtype?: string
    readonly prepend?: boolean
    readonly handler: (node: BinaryNode) => Promise<boolean>
}

interface Query {
    readonly context: string
    readonly node: BinaryNode
}

type QueryScript = (query: Query, attempt: number) => Promise<BinaryNode> | BinaryNode

const RESULT: BinaryNode = {
    tag: 'iq',
    attrs: { type: 'result' },
    content: [{ tag: 'result', attrs: { status: 'Success' } }]
}

function iqError(code: string, text: string): BinaryNode {
    return {
        tag: 'iq',
        attrs: { type: 'error' },
        content: [{ tag: 'error', attrs: { code, text } }]
    }
}

function sessionResult(token: string): BinaryNode {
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

function nonceNotification(nonce: string): BinaryNode {
    return {
        tag: 'notification',
        attrs: { type: 'business', id: 'notif-1', from: 's.whatsapp.net' },
        content: [{ tag: 'wa_ad_account_nonce', attrs: {}, content: nonce }]
    }
}

function nonceBulletin(nonce: string): BinaryNode {
    return {
        tag: 'ib',
        attrs: {},
        content: [{ tag: 'recovery_nonce', attrs: { code: nonce, use_case: '547' } }]
    }
}

function createHarness(
    config: {
        readonly script?: QueryScript
        readonly graph?: (request: WaMetaGraphRequest, call: number) => unknown
        readonly nonceTimeoutMs?: number
    } = {}
) {
    const registrations: Registration[] = []
    const queries: Query[] = []
    const acks: BinaryNode[] = []
    const graphRequests: WaMetaGraphRequest[] = []
    const attempts = new Map<string, number>()
    const state = { meJid: '5511999999999:0@s.whatsapp.net' as string | undefined }
    const deps: WaCoexGraphCoordinatorDeps = {
        logger: createNoopLogger(),
        authClient: {
            getCurrentCredentials: () => (state.meJid ? { meJid: state.meJid } : null)
        } as unknown as WaCoexGraphCoordinatorDeps['authClient'],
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
        registerIncomingHandler: (registration) => {
            registrations.push(registration)
            return () => undefined
        },
        graphClient: {
            execute: async (request) => {
                graphRequests.push(request)
                const outcome = (config.graph ?? (() => ({})))(request, graphRequests.length)
                if (outcome instanceof Error) {
                    throw outcome
                }
                return outcome as Record<string, unknown>
            }
        },
        retryDelaysMs: [1, 1, 1],
        nonceTimeoutMs: config.nonceTimeoutMs ?? 500
    }
    const coordinator = new WaCoexGraphCoordinator(deps)
    const notificationHandler = registrations.find((entry) => entry.tag === 'notification')
    const bulletinHandler = registrations.find((entry) => entry.tag === 'ib')
    assert.ok(notificationHandler)
    assert.ok(bulletinHandler)
    return {
        coordinator,
        registrations,
        queries,
        acks,
        graphRequests,
        state,
        deliverNotification: (node: BinaryNode) => notificationHandler.handler(node),
        deliverBulletin: (node: BinaryNode) => bulletinHandler.handler(node),
        queriesFor: (context: string) => queries.filter((query) => query.context === context)
    }
}

function deliverLater(deliver: () => Promise<boolean>, ms = 5): Promise<boolean> {
    return new Promise((resolve, reject) => {
        setTimeout(() => deliver().then(resolve, reject), ms)
    })
}

test('registers a prepended business notification handler and an ib handler', () => {
    const { registrations } = createHarness()
    assert.equal(registrations.length, 2)
    assert.equal(registrations[0].tag, 'notification')
    assert.equal(registrations[0].subtype, 'business')
    assert.equal(registrations[0].prepend, true)
    assert.equal(registrations[1].tag, 'ib')
})

test('getSmbSession runs nonce request, waits for the notification, then exchanges the nonce', async () => {
    const harness = createHarness({
        script: ({ context }) => {
            if (context === 'coex.smb-nonce-request') {
                deliverLater(() => harness.deliverNotification(nonceNotification('NONCE-1')))
                return RESULT
            }
            return sessionResult('token-1')
        }
    })
    const session = await harness.coordinator.getSmbSession()
    assert.deepEqual(session, {
        businessPersonId: '4242',
        accessToken: 'token-1'
    })
    const [request, exchange] = harness.queries
    assert.equal(request.context, 'coex.smb-nonce-request')
    assert.equal(request.node.attrs.smax_id, '118')
    assert.equal(request.node.attrs.from, '5511999999999@s.whatsapp.net')
    assert.equal(exchange.context, 'coex.smb-access-token')
    assert.equal(exchange.node.attrs.smax_id, '104')
    assert.deepEqual(exchange.node.content, [
        { tag: 'parameters', attrs: {}, content: [{ tag: 'code', attrs: {}, content: 'NONCE-1' }] }
    ])
})

test('the nonce notification is consumed and acked while a handshake waits', async () => {
    let delivery: Promise<boolean> | undefined
    const harness = createHarness({
        script: ({ context }) => {
            if (context === 'coex.smb-nonce-request') {
                delivery = deliverLater(() =>
                    harness.deliverNotification(nonceNotification('NONCE-1'))
                )
                return RESULT
            }
            return sessionResult('token-1')
        }
    })
    await harness.coordinator.getSmbSession()
    assert.equal(await delivery, true)
    assert.equal(harness.acks.length, 1)
    assert.equal(harness.acks[0].tag, 'ack')
    assert.equal(harness.acks[0].attrs.class, 'notification')
    assert.equal(harness.acks[0].attrs.id, 'notif-1')
})

test('the nonce notification flows on untouched when nobody waits for it', async () => {
    const harness = createHarness()
    assert.equal(await harness.deliverNotification(nonceNotification('NONCE-1')), false)
    assert.equal(harness.acks.length, 0)
    assert.equal(await harness.deliverBulletin(nonceBulletin('NONCE-1')), false)
})

test('other business notifications are never consumed', async () => {
    const profile: BinaryNode = {
        tag: 'notification',
        attrs: { type: 'business', id: 'n2' },
        content: [{ tag: 'profile', attrs: { hash: 'h' } }]
    }
    let profileConsumed: boolean | undefined
    const harness = createHarness({
        script: ({ context }) => {
            if (context === 'coex.smb-nonce-request') {
                void deliverLater(async () => {
                    profileConsumed = await harness.deliverNotification(profile)
                    return harness.deliverNotification(nonceNotification('NONCE-1'))
                })
                return RESULT
            }
            return sessionResult('token-1')
        }
    })
    await harness.coordinator.getSmbSession()
    assert.equal(profileConsumed, false)
    assert.equal(harness.acks.length, 1)
    assert.equal(harness.acks[0].attrs.id, 'notif-1')
})

test('getSmbSession takes the nonce from the recovery_nonce bulletin too', async () => {
    const harness = createHarness({
        script: ({ context }) => {
            if (context === 'coex.smb-nonce-request') {
                deliverLater(() => harness.deliverBulletin(nonceBulletin('REC-NONCE')))
                return RESULT
            }
            return sessionResult('token-b')
        }
    })
    const session = await harness.coordinator.getSmbSession()
    assert.equal(session.accessToken, 'token-b')
    assert.equal(harness.queriesFor('coex.smb-access-token')[0].node.content?.length, 1)
    const code = (harness.queries[1].node.content as BinaryNode[])[0].content as BinaryNode[]
    assert.equal(code[0].content, 'REC-NONCE')
    assert.equal(harness.acks.length, 0)
})

test('a nonce that arrives before the nonce request is answered is not lost', async () => {
    const harness = createHarness({
        script: async ({ context }) => {
            if (context === 'coex.smb-nonce-request') {
                await harness.deliverNotification(nonceNotification('EARLY-NONCE'))
                return RESULT
            }
            return sessionResult('token-early')
        }
    })
    const session = await harness.coordinator.getSmbSession()
    assert.equal(session.accessToken, 'token-early')
})

test('getSmbSession stops when the nonce request answer is not Success', async () => {
    const harness = createHarness({
        script: () => ({
            tag: 'iq',
            attrs: { type: 'result' },
            content: [{ tag: 'result', attrs: { status: 'Failure' } }]
        })
    })
    await assert.rejects(
        () => harness.coordinator.getSmbSession(),
        (error: unknown) => {
            assert.ok(error instanceof WaCoexSmbTokenError)
            assert.equal(error.code, 'invalid_response')
            return true
        }
    )
    assert.equal(harness.queriesFor('coex.smb-access-token').length, 0)
})

test('getSmbSession fails with nonce_timeout when no nonce arrives', async () => {
    const harness = createHarness({ nonceTimeoutMs: 20 })
    await assert.rejects(
        () => harness.coordinator.getSmbSession(),
        (error: unknown) => {
            assert.ok(error instanceof WaCoexSmbTokenError)
            assert.equal(error.code, 'nonce_timeout')
            return true
        }
    )
    assert.equal(harness.queriesFor('coex.smb-access-token').length, 0)
    assert.equal(await harness.deliverNotification(nonceNotification('LATE')), false)
})

function scriptNonceThenToken(
    harness: () => ReturnType<typeof createHarness>,
    token: (attempt: number) => BinaryNode | Error
): QueryScript {
    return ({ context }, attempt) => {
        if (context === 'coex.smb-nonce-request') {
            void deliverLater(() => harness().deliverNotification(nonceNotification('NONCE-1')))
            return RESULT
        }
        const outcome = token(attempt)
        if (outcome instanceof Error) {
            throw outcome
        }
        return outcome
    }
}

test('failed access token attempts are retried and a later success wins, 403 included', async () => {
    const codes = ['500', '403', '503']
    const harness = createHarness({
        script: scriptNonceThenToken(
            () => harness,
            (attempt) =>
                attempt <= codes.length
                    ? iqError(codes[attempt - 1], 'failed')
                    : sessionResult('token-r')
        )
    })
    const session = await harness.coordinator.getSmbSession()
    assert.equal(session.accessToken, 'token-r')
    assert.equal(harness.queriesFor('coex.smb-nonce-request').length, 1)
    assert.equal(harness.queriesFor('coex.smb-access-token').length, 4)
})

test('a rejected access token query is retried like an iq error', async () => {
    const harness = createHarness({
        script: scriptNonceThenToken(
            () => harness,
            (attempt) => (attempt === 1 ? new Error('query timeout') : sessionResult('token-q'))
        )
    })
    assert.equal((await harness.coordinator.getSmbSession()).accessToken, 'token-q')
    assert.equal(harness.queriesFor('coex.smb-access-token').length, 2)
})

test('gives up on the access token after the retry budget is spent', async () => {
    const harness = createHarness({
        script: scriptNonceThenToken(
            () => harness,
            () => iqError('500', 'internal-server-error')
        )
    })
    await assert.rejects(
        () => harness.coordinator.getSmbSession(),
        (error: unknown) => {
            assert.ok(error instanceof WaCoexSmbTokenError)
            assert.equal(error.code, 'iq_failed')
            assert.equal(error.iqCode, 500)
            return true
        }
    )
    assert.equal(harness.queriesFor('coex.smb-nonce-request').length, 1)
    assert.equal(harness.queriesFor('coex.smb-access-token').length, 4)
})

test('rate-limit codes 429 and 431 are not retried', async () => {
    for (const code of ['429', '431']) {
        const onToken = createHarness({
            script: scriptNonceThenToken(
                () => onToken,
                () => iqError(code, 'rate-overlimit')
            )
        })
        await assert.rejects(
            () => onToken.coordinator.getSmbSession(),
            (error: unknown) => {
                assert.ok(error instanceof WaCoexSmbTokenError)
                assert.equal(error.code, 'rate_limited')
                assert.equal(error.iqCode, Number(code))
                return true
            }
        )
        assert.equal(onToken.queriesFor('coex.smb-access-token').length, 1, code)
    }
})

test('the nonce request is never retried', async () => {
    const answers: Array<() => BinaryNode> = [
        () => iqError('500', 'internal-server-error'),
        () => iqError('403', 'Forbidden'),
        () => iqError('401', 'Recovery Flow Required'),
        () => {
            throw new Error('query timeout')
        }
    ]
    for (const answer of answers) {
        const harness = createHarness({ script: () => answer() })
        await assert.rejects(() => harness.coordinator.getSmbSession(), WaCoexSmbTokenError)
        assert.equal(harness.queries.length, 1)
    }
})

test('forbidden and recovery-required answers are classified', async () => {
    const forbidden = createHarness({ script: () => iqError('403', 'Forbidden') })
    await assert.rejects(
        () => forbidden.coordinator.getSmbSession(),
        (error: unknown) => error instanceof WaCoexSmbTokenError && error.code === 'forbidden'
    )
    const recovery = createHarness({
        script: () => iqError('401', 'Recovery Flow Required')
    })
    await assert.rejects(
        () => recovery.coordinator.getSmbSession(),
        (error: unknown) =>
            error instanceof WaCoexSmbTokenError && error.code === 'recovery_required'
    )
})

test('an incomplete token answer fails without a retry', async () => {
    const harness = createHarness({
        script: ({ context }) => {
            if (context === 'coex.smb-nonce-request') {
                deliverLater(() => harness.deliverNotification(nonceNotification('NONCE-1')))
                return RESULT
            }
            return {
                tag: 'iq',
                attrs: { type: 'result' },
                content: [{ tag: 'business_person', attrs: { id: '1' } }]
            }
        }
    })
    await assert.rejects(
        () => harness.coordinator.getSmbSession(),
        (error: unknown) => {
            assert.ok(error instanceof WaCoexSmbTokenError)
            assert.equal(error.code, 'invalid_response')
            return true
        }
    )
    assert.equal(harness.queriesFor('coex.smb-access-token').length, 1)
})

test('a nonce outside 4-64 characters is an invalid response', async () => {
    const harness = createHarness({
        script: ({ context }) => {
            if (context === 'coex.smb-nonce-request') {
                deliverLater(() => harness.deliverNotification(nonceNotification('abc')))
                return RESULT
            }
            return sessionResult('never')
        }
    })
    await assert.rejects(
        () => harness.coordinator.getSmbSession(),
        (error: unknown) =>
            error instanceof WaCoexSmbTokenError && error.code === 'invalid_response'
    )
    assert.equal(harness.queriesFor('coex.smb-access-token').length, 0)
})

test('the session is cached and concurrent callers share one handshake', async () => {
    const harness = createHarness({
        script: ({ context }) => {
            if (context === 'coex.smb-nonce-request') {
                deliverLater(() => harness.deliverNotification(nonceNotification('NONCE-1')))
                return RESULT
            }
            return sessionResult('token-1')
        }
    })
    const [first, second] = await Promise.all([
        harness.coordinator.getSmbSession(),
        harness.coordinator.getSmbSession()
    ])
    assert.equal(first, second)
    assert.equal(await harness.coordinator.getSmbSession(), first)
    assert.equal(harness.queriesFor('coex.smb-nonce-request').length, 1)
})

test('invalidateSmbSession, forceRefresh and an account change each trigger a new handshake', async () => {
    let issued = 0
    const harness = createHarness({
        script: ({ context }) => {
            if (context === 'coex.smb-nonce-request') {
                deliverLater(() => harness.deliverNotification(nonceNotification('NONCE-1')))
                return RESULT
            }
            issued += 1
            return sessionResult(`token-${issued}`)
        }
    })
    assert.equal((await harness.coordinator.getSmbSession()).accessToken, 'token-1')
    harness.coordinator.invalidateSmbSession()
    assert.equal((await harness.coordinator.getSmbSession()).accessToken, 'token-2')
    assert.equal(
        (await harness.coordinator.getSmbSession({ forceRefresh: true })).accessToken,
        'token-3'
    )
    harness.state.meJid = '5511888888888@s.whatsapp.net'
    assert.equal((await harness.coordinator.getSmbSession()).accessToken, 'token-4')
})

test('getSmbSession requires a registered session', async () => {
    const harness = createHarness()
    harness.state.meJid = undefined
    await assert.rejects(() => harness.coordinator.getSmbSession(), /no meJid/)
})

test('callGraph sends the cached token and returns data', async () => {
    const harness = createHarness({
        script: ({ context }) => {
            if (context === 'coex.smb-nonce-request') {
                deliverLater(() => harness.deliverNotification(nonceNotification('NONCE-1')))
                return RESULT
            }
            return sessionResult('token-1')
        },
        graph: () => ({ field: 1 })
    })
    assert.deepEqual(await harness.coordinator.callGraph('123', { a: 1 }), { field: 1 })
    await harness.coordinator.callGraph('456', { b: 2 })
    assert.deepEqual(
        harness.graphRequests.map((request) => [request.docId, request.accessToken]),
        [
            ['123', 'token-1'],
            ['456', 'token-1']
        ]
    )
    assert.equal(harness.queriesFor('coex.smb-nonce-request').length, 1)
})

test('callGraph renews the token once on OAuth error 190 and retries', async () => {
    let issued = 0
    const oauth = new WaMetaGraphError('oauth_error', 'meta graph error 190: expired', {
        errors: [{ message: 'expired', errorCode: 190 }]
    })
    const harness = createHarness({
        script: ({ context }) => {
            if (context === 'coex.smb-nonce-request') {
                deliverLater(() => harness.deliverNotification(nonceNotification('NONCE-1')))
                return RESULT
            }
            issued += 1
            return sessionResult(`token-${issued}`)
        },
        graph: (_request, call) => (call === 1 ? oauth : { ok: true })
    })
    assert.deepEqual(await harness.coordinator.callGraph('123', {}), { ok: true })
    assert.deepEqual(
        harness.graphRequests.map((request) => request.accessToken),
        ['token-1', 'token-2']
    )
    assert.equal((await harness.coordinator.getSmbSession()).accessToken, 'token-2')
})

test('an invalidation overtakes the handshake in flight and its token is never cached', async () => {
    let started = 0
    const harness = createHarness({
        script: ({ context }) => {
            if (context === 'coex.smb-nonce-request') {
                started += 1
                if (started === 2) {
                    void deliverLater(() =>
                        harness.deliverNotification(nonceNotification('NONCE-2'))
                    )
                }
                return RESULT
            }
            return sessionResult('token-new')
        }
    })

    const first = harness.coordinator.getSmbSession()
    const firstFailed = assert.rejects(
        first,
        (error: unknown) => error instanceof WaCoexSmbTokenError && error.code === 'superseded'
    )
    await new Promise((resolve) => setTimeout(resolve, 5))
    harness.coordinator.invalidateSmbSession()
    const second = await harness.coordinator.getSmbSession()

    await firstFailed
    assert.equal(second.accessToken, 'token-new')
    assert.equal(await harness.coordinator.getSmbSession(), second)
    assert.equal(harness.queriesFor('coex.smb-nonce-request').length, 2)
})

test('an account that asks while another one is still being served gets its own handshake', async () => {
    let started = 0
    const harness = createHarness({
        script: ({ context, node }) => {
            if (context === 'coex.smb-nonce-request') {
                started += 1
                if (started === 2) {
                    void deliverLater(() =>
                        harness.deliverNotification(nonceNotification('NONCE-B'))
                    )
                }
                return RESULT
            }
            return sessionResult(
                node.attrs.from === '5511888888888@s.whatsapp.net' ? 'token-b' : 'token-a'
            )
        }
    })

    const first = harness.coordinator.getSmbSession()
    const firstFailed = assert.rejects(first, WaCoexSmbTokenError)
    await new Promise((resolve) => setTimeout(resolve, 5))
    harness.state.meJid = '5511888888888@s.whatsapp.net'
    const second = await harness.coordinator.getSmbSession()

    await firstFailed
    assert.equal(second.accessToken, 'token-b')
    assert.equal(harness.queriesFor('coex.smb-nonce-request').length, 2)
})

test('callGraph does not renew a rejected token with the handshake of another account', async () => {
    const oauth = new WaMetaGraphError('oauth_error', 'meta graph error 190: expired', {
        errors: [{ message: 'expired', errorCode: 190 }]
    })
    const harness = createHarness({
        script: ({ context }) => {
            if (context === 'coex.smb-nonce-request') {
                void deliverLater(() => harness.deliverNotification(nonceNotification('NONCE-1')))
                return RESULT
            }
            return sessionResult('token-a')
        },
        graph: () => {
            harness.state.meJid = '5511888888888@s.whatsapp.net'
            return oauth
        }
    })

    await assert.rejects(
        () => harness.coordinator.callGraph('123', {}),
        (error: unknown) => error === oauth
    )
    assert.equal(harness.graphRequests.length, 1, 'no retry under the other account')
    assert.equal(harness.queriesFor('coex.smb-nonce-request').length, 1)
})

test('callGraph keeps the OAuth error when the credentials were cleared during the request', async () => {
    const oauth = new WaMetaGraphError('oauth_error', 'meta graph error 190: expired', {
        errors: [{ message: 'expired', errorCode: 190 }]
    })
    const harness = createHarness({
        script: ({ context }) => {
            if (context === 'coex.smb-nonce-request') {
                void deliverLater(() => harness.deliverNotification(nonceNotification('NONCE-1')))
                return RESULT
            }
            return sessionResult('token-a')
        },
        graph: () => {
            harness.state.meJid = undefined
            return oauth
        }
    })

    await assert.rejects(
        () => harness.coordinator.callGraph('123', {}),
        (error: unknown) => error === oauth
    )
    assert.equal(harness.graphRequests.length, 1)
})

test('callGraph gives up when the renewed token is rejected too', async () => {
    const oauth = new WaMetaGraphError('oauth_error', 'meta graph error 190: expired', {
        errors: [{ message: 'expired', errorCode: 190 }]
    })
    const harness = createHarness({
        script: ({ context }) => {
            if (context === 'coex.smb-nonce-request') {
                deliverLater(() => harness.deliverNotification(nonceNotification('NONCE-1')))
                return RESULT
            }
            return sessionResult('token')
        },
        graph: () => oauth
    })
    await assert.rejects(
        () => harness.coordinator.callGraph('123', {}),
        (error: unknown) => error === oauth
    )
    assert.equal(harness.graphRequests.length, 2)
})

test('callGraph does not renew the token for other Graph errors', async () => {
    const failure = new WaMetaGraphError('graphql_error', 'meta graph error 417: nope', {
        errors: [{ message: 'nope', errorCode: 417 }]
    })
    const harness = createHarness({
        script: ({ context }) => {
            if (context === 'coex.smb-nonce-request') {
                deliverLater(() => harness.deliverNotification(nonceNotification('NONCE-1')))
                return RESULT
            }
            return sessionResult('token-1')
        },
        graph: () => failure
    })
    await assert.rejects(
        () => harness.coordinator.callGraph('123', {}),
        (error: unknown) => error === failure
    )
    assert.equal(harness.graphRequests.length, 1)
    assert.equal(harness.queriesFor('coex.smb-nonce-request').length, 1)
})

function handshakeAnswer(context: string, deliver: () => Promise<boolean>): BinaryNode {
    if (context === 'coex.smb-nonce-request') {
        deliverLater(deliver)
        return RESULT
    }
    return sessionResult('token-1')
}

test('processAuthChallenge calls its doc id with wire-named variables and parses the answer', async () => {
    const harness = createHarness({
        script: ({ context }) =>
            handshakeAnswer(context, () =>
                harness.deliverNotification(nonceNotification('NONCE-1'))
            ),
        graph: () => ({
            xfb_whatsapp_coexistence_process_auth_challenge: {
                companion_pairing_info: ['CAPI_x,y'],
                callback_metadata: { is_critical: false }
            }
        })
    })
    const result = await harness.coordinator.processAuthChallenge({
        nonce: 'n',
        serverSignedData: 's',
        phoneNumber: '5511999999999',
        loggingContext: { sessionId: 'a', smbClientSessionId: 'b' }
    })
    assert.deepEqual(result, { companionPairingInfo: ['CAPI_x,y'], isCritical: false })
    assert.equal(harness.graphRequests[0].docId, '24543378335258478')
    assert.deepEqual(harness.graphRequests[0].variables, {
        request: {
            nonce: { sensitive_string_value: 'n' },
            server_signed_data: { sensitive_string_value: 's' },
            phone_number: '5511999999999',
            logging_context: { session_id: 'a', smb_client_session_id: 'b' }
        }
    })
})

test('setupPreOnboarding and reportPairingStatus use their own doc ids', async () => {
    const harness = createHarness({
        script: ({ context }) =>
            handshakeAnswer(context, () =>
                harness.deliverNotification(nonceNotification('NONCE-1'))
            ),
        graph: (request) =>
            request.docId === '7561363953900832'
                ? { xfb_coex_pre_onboarding_setup_mutation: { success: true } }
                : { acknowledged: true }
    })
    assert.equal(
        await harness.coordinator.setupPreOnboarding({ phoneNumber: '5511999999999' }),
        true
    )
    const status = await harness.coordinator.reportPairingStatus({
        processAuthRequest: {
            nonce: 'n',
            serverSignedData: 's',
            phoneNumber: '5511999999999',
            loggingContext: { sessionId: 'a', smbClientSessionId: 'b' }
        },
        pairingStatus: 'ERROR',
        errorMessage: 'boom'
    })
    assert.deepEqual(status, { acknowledged: true })
    assert.deepEqual(
        harness.graphRequests.map((request) => request.docId),
        ['7561363953900832', '31078063165141699']
    )
    const request = harness.graphRequests[1].variables.request as Record<string, unknown>
    assert.equal(request.pairing_status, 'ERROR')
    assert.equal(request.error_message, 'boom')
})

function createWiredIncoming() {
    const sent: BinaryNode[] = []
    const unhandled: Array<{ readonly reason: string }> = []
    const noop = () => undefined
    const asyncNoop = async () => undefined
    const asyncFalse = async () => false
    const runtime = {
        handleStreamControlResult: asyncNoop,
        persistSuccessAttributes: asyncNoop,
        emitSuccessNode: noop,
        updateClockSkewFromSuccess: noop,
        shouldWarmupMediaConn: () => false,
        warmupMediaConn: asyncNoop,
        persistRoutingInfo: asyncNoop,
        tryResolvePendingNode: () => false,
        handleGenericIncomingNode: asyncFalse,
        handleIncomingIqSetNode: asyncFalse,
        handleLinkCodeNotificationNode: asyncFalse,
        handleCompanionRegRefreshNotificationNode: asyncFalse,
        handleIncomingMessageNode: asyncFalse,
        sendNode: async (node: BinaryNode) => {
            sent.push(node)
        },
        emitBusinessEvent: noop,
        emitIncomingNotification: noop,
        emitOfflineThreadMetadata: noop,
        emitUnhandledIncomingNode: (event: { readonly reason: string }) => {
            unhandled.push(event)
        },
        parseDirtyBits: () => [],
        handleDirtyBits: asyncNoop
    }
    const incoming = new WaIncomingNodeCoordinator({
        logger: createNoopLogger(),
        runtime: runtime as never,
        offlineResume: {
            trackOfflineStanza() {},
            handleOfflinePreview() {},
            handleOfflineComplete() {},
            reset() {},
            isComplete: false,
            isResuming: false
        } as never
    })
    return { incoming, sent, unhandled }
}

function createWiredCoordinator(
    incoming: WaIncomingNodeCoordinator,
    sendNode: (node: BinaryNode) => Promise<void>,
    onNonceRequest: () => void
) {
    return new WaCoexGraphCoordinator({
        logger: createNoopLogger(),
        authClient: {
            getCurrentCredentials: () => ({ meJid: '5511999999999@s.whatsapp.net' })
        } as unknown as WaCoexGraphCoordinatorDeps['authClient'],
        queryWithContext: async (context) => {
            if (context === 'coex.smb-nonce-request') {
                onNonceRequest()
                return RESULT
            }
            return sessionResult('token-wired')
        },
        sendNode,
        registerIncomingHandler: (registration) => incoming.registerIncomingHandler(registration),
        graphClient: { execute: () => Promise.resolve({}) },
        retryDelaysMs: [1],
        nonceTimeoutMs: 500
    })
}

test('wired into the incoming coordinator, the nonce notification is acked once and not reported unhandled', async () => {
    const { incoming, sent, unhandled } = createWiredIncoming()
    const coordinator = createWiredCoordinator(
        incoming,
        async (node) => void sent.push(node),
        () =>
            deliverLater(() =>
                incoming.handleIncomingNode(nonceNotification('NONCE-1')).then(() => true)
            )
    )
    assert.equal((await coordinator.getSmbSession()).accessToken, 'token-wired')
    assert.equal(sent.length, 1)
    assert.equal(sent[0].tag, 'ack')
    assert.equal(sent[0].attrs.class, 'notification')
    assert.equal(sent[0].attrs.id, 'notif-1')
    assert.deepEqual(unhandled, [])
})

test('wired into the incoming coordinator, the recovery_nonce bulletin reaches the handshake', async () => {
    const { incoming, sent, unhandled } = createWiredIncoming()
    const coordinator = createWiredCoordinator(
        incoming,
        async (node) => void sent.push(node),
        () =>
            deliverLater(() =>
                incoming.handleIncomingNode(nonceBulletin('REC-NONCE')).then(() => true)
            )
    )
    assert.equal((await coordinator.getSmbSession()).accessToken, 'token-wired')
    assert.deepEqual(unhandled, [])
    assert.equal(sent.length, 0)
})

test('wired into the incoming coordinator, an unsolicited nonce notification keeps its old handling', async () => {
    const { incoming, sent, unhandled } = createWiredIncoming()
    createWiredCoordinator(
        incoming,
        async (node) => void sent.push(node),
        () => undefined
    )
    await incoming.handleIncomingNode(nonceNotification('NONCE-1'))
    assert.deepEqual(
        unhandled.map((event) => event.reason),
        ['notification.business.wa_ad_account_nonce.not_supported']
    )
    assert.equal(sent.length, 1)
    assert.equal(sent[0].attrs.class, 'notification')
    await incoming.handleIncomingNode(nonceBulletin('NONCE-1'))
    assert.equal(unhandled.length, 2)
})

test('a waiting handshake gets the recovery_nonce bulletin before the catalog handler', async () => {
    const { incoming, sent } = createWiredIncoming()
    const catalog = createBusinessCatalogCoordinator({
        logger: createNoopLogger(),
        queryWithContext: async () => RESULT,
        sendNode: async () => undefined,
        catalogRequest: () => Promise.reject(new Error('unused')),
        isOwnJid: () => true,
        isConnected: () => true
    })
    incoming.registerIncomingHandler({
        tag: 'ib',
        prepend: true,
        handler: catalog.handleCatalogNotification
    })
    const coordinator = createWiredCoordinator(
        incoming,
        async (node) => void sent.push(node),
        () =>
            deliverLater(() =>
                incoming.handleIncomingNode(nonceBulletin('REC-NONCE')).then(() => true)
            )
    )
    assert.equal((await coordinator.getSmbSession()).accessToken, 'token-wired')
})

test('a handshake that already has its nonce lets later nonces through', async () => {
    const consumed: boolean[] = []
    const harness = createHarness({
        script: async ({ context }) => {
            if (context === 'coex.smb-nonce-request') {
                consumed.push(await harness.deliverBulletin(nonceBulletin('FIRST')))
                return RESULT
            }
            consumed.push(await harness.deliverBulletin(nonceBulletin('SECOND')))
            consumed.push(await harness.deliverNotification(nonceNotification('THIRD')))
            return sessionResult('token-first')
        }
    })
    assert.equal((await harness.coordinator.getSmbSession()).accessToken, 'token-first')
    assert.deepEqual(consumed, [true, false, false])
})
