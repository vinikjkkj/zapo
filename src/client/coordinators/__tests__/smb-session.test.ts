import assert from 'node:assert/strict'
import test from 'node:test'

import { WaIncomingNodeCoordinator } from '@client/coordinators/WaIncomingNodeCoordinator'
import {
    WaCoexSmbTokenError,
    WaSmbSessionCoordinator,
    type WaSmbSessionCoordinatorDeps
} from '@client/coordinators/WaSmbSessionCoordinator'
import { createNoopLogger } from '@infra/log/types'
import type { BinaryNode } from '@transport/types'

import {
    createHarness,
    deliverLater,
    iqError,
    nonceBulletin,
    nonceNotification,
    type QueryScript,
    RESULT,
    sessionResult
} from './smb-session.harness'

test('getSession runs nonce request, waits for the notification, then exchanges the nonce', async () => {
    const harness = createHarness({
        script: ({ context }) => {
            if (context === 'smb.nonce-request') {
                deliverLater(() => harness.deliver(nonceNotification('NONCE-1')))
                return RESULT
            }
            return sessionResult('token-1')
        }
    })
    const session = await harness.session.getSession()
    assert.deepEqual(session, {
        businessPersonId: '4242',
        accessToken: 'token-1'
    })
    const [request, exchange] = harness.queries
    assert.equal(request.context, 'smb.nonce-request')
    assert.equal(request.node.attrs.smax_id, '118')
    assert.equal(request.node.attrs.from, '5511999999999@s.whatsapp.net')
    assert.equal(exchange.context, 'smb.access-token')
    assert.equal(exchange.node.attrs.smax_id, '104')
    assert.deepEqual(exchange.node.content, [
        { tag: 'parameters', attrs: {}, content: [{ tag: 'code', attrs: {}, content: 'NONCE-1' }] }
    ])
})

test('the nonce notification is consumed and acked while a handshake waits', async () => {
    let delivery: Promise<boolean> | undefined
    const harness = createHarness({
        script: ({ context }) => {
            if (context === 'smb.nonce-request') {
                delivery = deliverLater(() => harness.deliver(nonceNotification('NONCE-1')))
                return RESULT
            }
            return sessionResult('token-1')
        }
    })
    await harness.session.getSession()
    assert.equal(await delivery, true)
    assert.equal(harness.acks.length, 1)
    assert.equal(harness.acks[0].tag, 'ack')
    assert.equal(harness.acks[0].attrs.class, 'notification')
    assert.equal(harness.acks[0].attrs.id, 'notif-1')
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
            if (context === 'smb.nonce-request') {
                void deliverLater(async () => {
                    profileConsumed = await harness.deliver(profile)
                    return harness.deliver(nonceNotification('NONCE-1'))
                })
                return RESULT
            }
            return sessionResult('token-1')
        }
    })
    await harness.session.getSession()
    assert.equal(profileConsumed, false)
    assert.equal(harness.acks.length, 1)
    assert.equal(harness.acks[0].attrs.id, 'notif-1')
})

test('getSession takes the nonce from the recovery_nonce bulletin too', async () => {
    const harness = createHarness({
        script: ({ context }) => {
            if (context === 'smb.nonce-request') {
                deliverLater(() => harness.deliver(nonceBulletin('REC-NONCE')))
                return RESULT
            }
            return sessionResult('token-b')
        }
    })
    const session = await harness.session.getSession()
    assert.equal(session.accessToken, 'token-b')
    assert.equal(harness.queriesFor('smb.access-token')[0].node.content?.length, 1)
    const code = (harness.queries[1].node.content as BinaryNode[])[0].content as BinaryNode[]
    assert.equal(code[0].content, 'REC-NONCE')
    assert.equal(harness.acks.length, 0)
})

test('a nonce that arrives before the nonce request is answered is not lost', async () => {
    const harness = createHarness({
        script: async ({ context }) => {
            if (context === 'smb.nonce-request') {
                await harness.deliver(nonceNotification('EARLY-NONCE'))
                return RESULT
            }
            return sessionResult('token-early')
        }
    })
    const session = await harness.session.getSession()
    assert.equal(session.accessToken, 'token-early')
})

test('getSession stops when the nonce request answer is not Success', async () => {
    const harness = createHarness({
        script: () => ({
            tag: 'iq',
            attrs: { type: 'result' },
            content: [{ tag: 'result', attrs: { status: 'Failure' } }]
        })
    })
    await assert.rejects(
        () => harness.session.getSession(),
        (error: unknown) => {
            assert.ok(error instanceof WaCoexSmbTokenError)
            assert.equal(error.code, 'invalid_response')
            return true
        }
    )
    assert.equal(harness.queriesFor('smb.access-token').length, 0)
})

test('getSession fails with nonce_timeout when no nonce arrives', async () => {
    const harness = createHarness({ nonceTimeoutMs: 20 })
    await assert.rejects(
        () => harness.session.getSession(),
        (error: unknown) => {
            assert.ok(error instanceof WaCoexSmbTokenError)
            assert.equal(error.code, 'nonce_timeout')
            return true
        }
    )
    assert.equal(harness.queriesFor('smb.access-token').length, 0)
    assert.equal(await harness.deliver(nonceNotification('LATE')), true)
})

function scriptNonceThenToken(
    harness: () => ReturnType<typeof createHarness>,
    token: (attempt: number) => BinaryNode | Error
): QueryScript {
    return ({ context }, attempt) => {
        if (context === 'smb.nonce-request') {
            void deliverLater(() => harness().deliver(nonceNotification('NONCE-1')))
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
    const session = await harness.session.getSession()
    assert.equal(session.accessToken, 'token-r')
    assert.equal(harness.queriesFor('smb.nonce-request').length, 1)
    assert.equal(harness.queriesFor('smb.access-token').length, 4)
})

test('a rejected access token query is retried like an iq error', async () => {
    const harness = createHarness({
        script: scriptNonceThenToken(
            () => harness,
            (attempt) => (attempt === 1 ? new Error('query timeout') : sessionResult('token-q'))
        )
    })
    assert.equal((await harness.session.getSession()).accessToken, 'token-q')
    assert.equal(harness.queriesFor('smb.access-token').length, 2)
})

test('gives up on the access token after the retry budget is spent', async () => {
    const harness = createHarness({
        script: scriptNonceThenToken(
            () => harness,
            () => iqError('500', 'internal-server-error')
        )
    })
    await assert.rejects(
        () => harness.session.getSession(),
        (error: unknown) => {
            assert.ok(error instanceof WaCoexSmbTokenError)
            assert.equal(error.code, 'iq_failed')
            assert.equal(error.iqCode, 500)
            return true
        }
    )
    assert.equal(harness.queriesFor('smb.nonce-request').length, 1)
    assert.equal(harness.queriesFor('smb.access-token').length, 4)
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
            () => onToken.session.getSession(),
            (error: unknown) => {
                assert.ok(error instanceof WaCoexSmbTokenError)
                assert.equal(error.code, 'rate_limited')
                assert.equal(error.iqCode, Number(code))
                return true
            }
        )
        assert.equal(onToken.queriesFor('smb.access-token').length, 1, code)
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
        await assert.rejects(() => harness.session.getSession(), WaCoexSmbTokenError)
        assert.equal(harness.queries.length, 1)
    }
})

test('forbidden and recovery-required answers are classified', async () => {
    const forbidden = createHarness({ script: () => iqError('403', 'Forbidden') })
    await assert.rejects(
        () => forbidden.session.getSession(),
        (error: unknown) => error instanceof WaCoexSmbTokenError && error.code === 'forbidden'
    )
    const recovery = createHarness({
        script: () => iqError('401', 'Recovery Flow Required')
    })
    await assert.rejects(
        () => recovery.session.getSession(),
        (error: unknown) =>
            error instanceof WaCoexSmbTokenError && error.code === 'recovery_required'
    )
})

test('an incomplete token answer fails without a retry', async () => {
    const harness = createHarness({
        script: ({ context }) => {
            if (context === 'smb.nonce-request') {
                deliverLater(() => harness.deliver(nonceNotification('NONCE-1')))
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
        () => harness.session.getSession(),
        (error: unknown) => {
            assert.ok(error instanceof WaCoexSmbTokenError)
            assert.equal(error.code, 'invalid_response')
            return true
        }
    )
    assert.equal(harness.queriesFor('smb.access-token').length, 1)
})

test('a nonce outside 4-64 characters is an invalid response', async () => {
    const harness = createHarness({
        script: ({ context }) => {
            if (context === 'smb.nonce-request') {
                deliverLater(() => harness.deliver(nonceNotification('abc')))
                return RESULT
            }
            return sessionResult('never')
        }
    })
    await assert.rejects(
        () => harness.session.getSession(),
        (error: unknown) =>
            error instanceof WaCoexSmbTokenError && error.code === 'invalid_response'
    )
    assert.equal(harness.queriesFor('smb.access-token').length, 0)
})

test('the session is cached and concurrent callers share one handshake', async () => {
    const harness = createHarness({
        script: ({ context }) => {
            if (context === 'smb.nonce-request') {
                deliverLater(() => harness.deliver(nonceNotification('NONCE-1')))
                return RESULT
            }
            return sessionResult('token-1')
        }
    })
    const [first, second] = await Promise.all([
        harness.session.getSession(),
        harness.session.getSession()
    ])
    assert.equal(first, second)
    assert.equal(await harness.session.getSession(), first)
    assert.equal(harness.queriesFor('smb.nonce-request').length, 1)
})

test('a reset, forceRefresh and an account change each trigger a new handshake', async () => {
    let issued = 0
    const harness = createHarness({
        script: ({ context }) => {
            if (context === 'smb.nonce-request') {
                deliverLater(() => harness.deliver(nonceNotification('NONCE-1')))
                return RESULT
            }
            issued += 1
            return sessionResult(`token-${issued}`)
        }
    })
    assert.equal((await harness.session.getSession()).accessToken, 'token-1')
    harness.session.reset()
    assert.equal((await harness.session.getSession()).accessToken, 'token-2')
    assert.equal((await harness.session.getSession({ forceRefresh: true })).accessToken, 'token-3')
    harness.state.meJid = '5511888888888@s.whatsapp.net'
    assert.equal((await harness.session.getSession()).accessToken, 'token-4')
})

test('getSession requires a registered session', async () => {
    const harness = createHarness()
    harness.state.meJid = undefined
    await assert.rejects(() => harness.session.getSession(), /no meJid/)
})

test('a reset overtakes the handshake in flight and its token is never cached', async () => {
    let started = 0
    const harness = createHarness({
        script: ({ context }) => {
            if (context === 'smb.nonce-request') {
                started += 1
                if (started === 2) {
                    void deliverLater(() => harness.deliver(nonceNotification('NONCE-2')))
                }
                return RESULT
            }
            return sessionResult('token-new')
        }
    })

    const first = harness.session.getSession()
    const firstFailed = assert.rejects(
        first,
        (error: unknown) => error instanceof WaCoexSmbTokenError && error.code === 'superseded'
    )
    await new Promise((resolve) => setTimeout(resolve, 5))
    harness.session.reset()
    const second = await harness.session.getSession()

    await firstFailed
    assert.equal(second.accessToken, 'token-new')
    assert.equal(await harness.session.getSession(), second)
    assert.equal(harness.queriesFor('smb.nonce-request').length, 2)
})

test('an account that asks while another one is still being served gets its own handshake', async () => {
    let started = 0
    const harness = createHarness({
        script: ({ context, node }) => {
            if (context === 'smb.nonce-request') {
                started += 1
                if (started === 2) {
                    void deliverLater(() => harness.deliver(nonceNotification('NONCE-B')))
                }
                return RESULT
            }
            return sessionResult(
                node.attrs.from === '5511888888888@s.whatsapp.net' ? 'token-b' : 'token-a'
            )
        }
    })

    const first = harness.session.getSession()
    const firstFailed = assert.rejects(first, WaCoexSmbTokenError)
    await new Promise((resolve) => setTimeout(resolve, 5))
    harness.state.meJid = '5511888888888@s.whatsapp.net'
    const second = await harness.session.getSession()

    await firstFailed
    assert.equal(second.accessToken, 'token-b')
    assert.equal(harness.queriesFor('smb.nonce-request').length, 2)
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

function createWiredSession(
    incoming: WaIncomingNodeCoordinator,
    sendNode: (node: BinaryNode) => Promise<void>,
    onNonceRequest: () => void
) {
    const session = new WaSmbSessionCoordinator({
        logger: createNoopLogger(),
        authClient: {
            getCurrentCredentials: () => ({ meJid: '5511999999999@s.whatsapp.net' })
        } as unknown as WaSmbSessionCoordinatorDeps['authClient'],
        queryWithContext: async (context) => {
            if (context === 'smb.nonce-request') {
                onNonceRequest()
                return RESULT
            }
            return sessionResult('token-wired')
        },
        sendNode,
        isMobilePrimary: () => true,
        retryDelaysMs: [1],
        nonceTimeoutMs: 500
    })
    const handler = (node: BinaryNode) => session.handleNonceNode(node)
    incoming.registerIncomingHandler({
        tag: 'notification',
        subtype: 'business',
        prepend: true,
        handler
    })
    incoming.registerIncomingHandler({ tag: 'ib', prepend: true, handler })
    return session
}

test('wired into the incoming coordinator, the nonce notification is acked once and not reported unhandled', async () => {
    const { incoming, sent, unhandled } = createWiredIncoming()
    const session = createWiredSession(
        incoming,
        async (node) => void sent.push(node),
        () =>
            deliverLater(() =>
                incoming.handleIncomingNode(nonceNotification('NONCE-1')).then(() => true)
            )
    )
    assert.equal((await session.getSession()).accessToken, 'token-wired')
    assert.equal(sent.length, 1)
    assert.equal(sent[0].tag, 'ack')
    assert.equal(sent[0].attrs.class, 'notification')
    assert.equal(sent[0].attrs.id, 'notif-1')
    assert.deepEqual(unhandled, [])
})

test('wired into the incoming coordinator, the recovery_nonce bulletin reaches the handshake', async () => {
    const { incoming, sent, unhandled } = createWiredIncoming()
    const session = createWiredSession(
        incoming,
        async (node) => void sent.push(node),
        () =>
            deliverLater(() =>
                incoming.handleIncomingNode(nonceBulletin('REC-NONCE')).then(() => true)
            )
    )
    assert.equal((await session.getSession()).accessToken, 'token-wired')
    assert.deepEqual(unhandled, [])
    assert.equal(sent.length, 0)
})

test('nonces nobody waits for are consumed and never reach the generic events', async () => {
    const { incoming, sent, unhandled } = createWiredIncoming()
    createWiredSession(
        incoming,
        async (node) => void sent.push(node),
        () => undefined
    )
    await incoming.handleIncomingNode(nonceNotification('NONCE-1'))
    await incoming.handleIncomingNode(nonceNotification(''))
    await incoming.handleIncomingNode(nonceBulletin('NONCE-1'))
    assert.deepEqual(unhandled, [])
    assert.equal(sent.length, 2)
    assert.doesNotMatch(JSON.stringify(sent), /NONCE-1/)
})

test('a nonce from any sender but the server is not consumed', async () => {
    const harness = createHarness()
    const forged = nonceNotification('NONCE-1')
    assert.equal(
        await harness.deliver({
            ...forged,
            attrs: { ...forged.attrs, from: '5511888888888@s.whatsapp.net' }
        }),
        false
    )
    assert.equal(harness.acks.length, 0)
})

test('only the first nonce of a handshake is exchanged', async () => {
    const harness = createHarness({
        script: async ({ context }) => {
            if (context === 'smb.nonce-request') {
                await harness.deliver(nonceBulletin('FIRST'))
                await harness.deliver(nonceNotification('SECOND'))
                return RESULT
            }
            return sessionResult('token-first')
        }
    })
    await harness.session.getSession()
    assert.match(JSON.stringify(harness.queriesFor('smb.access-token')), /FIRST/)
    assert.doesNotMatch(JSON.stringify(harness.queries), /SECOND/)
})

test('a companion sends the token stanzas without from', async () => {
    const harness = createHarness({
        primary: false,
        script: scriptNonceThenToken(
            () => harness,
            () => sessionResult('token-c')
        )
    })
    await harness.session.getSession()
    assert.deepEqual(
        harness.queries.map((query) => 'from' in query.node.attrs),
        [false, false]
    )
})

test('a rejected nonce (432) restarts the handshake once and is never sent again', async () => {
    const recovered = createHarness({
        script: scriptNonceThenToken(
            () => recovered,
            (attempt) => (attempt === 1 ? iqError('432', 'nonce') : sessionResult('token-2'))
        )
    })
    assert.equal((await recovered.session.getSession()).accessToken, 'token-2')
    assert.equal(recovered.queriesFor('smb.nonce-request').length, 2)

    const refused = createHarness({
        script: scriptNonceThenToken(
            () => refused,
            () => iqError('432', 'nonce')
        )
    })
    await assert.rejects(() => refused.session.getSession(), { code: 'iq_failed', iqCode: 432 })
    assert.equal(refused.queries.length, 4)
})

test('a RecoveryRequired status is classified without the account email', async () => {
    const harness = createHarness({
        script: () => ({
            tag: 'iq',
            attrs: { type: 'result' },
            content: [
                { tag: 'result', attrs: { status: 'RecoveryRequired', email: 'a@example.com' } }
            ]
        })
    })
    await assert.rejects(
        () => harness.session.getSession(),
        (error: unknown) => {
            assert.ok(error instanceof WaCoexSmbTokenError)
            assert.equal(error.code, 'recovery_required')
            assert.doesNotMatch(error.message, /example/)
            return true
        }
    )
})

test('failFast rethrows a recent failure of the account, other callers ask again', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000 })
    const harness = createHarness({ script: () => iqError('431', 'rate-overlimit') })
    const { session, queries, state } = harness
    const limited = { code: 'rate_limited', iqCode: 431 }
    await assert.rejects(() => session.getSession(), limited)
    await assert.rejects(() => session.getSession({ failFast: true }), limited)
    assert.equal(queries.length, 1)
    await assert.rejects(() => session.getSession(), limited)
    assert.equal(queries.length, 2)
    state.meJid = '5511888888888@s.whatsapp.net'
    await assert.rejects(() => session.getSession({ failFast: true }), limited)
    assert.equal(queries.length, 3)
    t.mock.timers.tick(60_000)
    await assert.rejects(() => session.getSession({ failFast: true }), limited)
    assert.equal(queries.length, 4)
})

test('a reset fails the handshake in flight at once and stops its retries', async () => {
    const waiting = createHarness()
    const pending = waiting.session.getSession()
    await new Promise((resolve) => setTimeout(resolve, 5))
    waiting.session.reset()
    await assert.rejects(pending, { code: 'superseded' })

    const retrying = createHarness({
        script: scriptNonceThenToken(
            () => retrying,
            () => {
                retrying.session.reset()
                return iqError('500', 'failed')
            }
        )
    })
    await assert.rejects(() => retrying.session.getSession(), { code: 'superseded' })
    assert.equal(retrying.queriesFor('smb.access-token').length, 1)
})

test('discard drops only the session it names', async () => {
    let issued = 0
    const harness = createHarness({
        script: scriptNonceThenToken(
            () => harness,
            () => sessionResult(`token-${(issued += 1)}`)
        )
    })
    const first = await harness.session.getSession()
    harness.session.discard(first)
    const second = await harness.session.getSession()
    assert.equal(second.accessToken, 'token-2')
    harness.session.discard(first)
    assert.equal(await harness.session.getSession(), second)
})
