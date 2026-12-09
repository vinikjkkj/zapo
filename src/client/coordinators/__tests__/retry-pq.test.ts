import assert from 'node:assert/strict'
import test from 'node:test'

import { WaRetryCoordinator } from '@client/coordinators/WaRetryCoordinator'
import { createNoopLogger } from '@infra/log/types'
import type { WaMessageClient } from '@message/WaMessageClient'
import { WA_MESSAGE_TYPES } from '@protocol/constants'
import { parseJidFull } from '@protocol/jid'
import { encodeRetryReplayPayload } from '@retry/codec'
import { WaRetryReplayService } from '@retry/replay'
import type {
    WaParsedRetryRequest,
    WaRetryDecryptFailureContext,
    WaRetryOutboundMessageRecord
} from '@retry/types'
import { type SignalPqPolicy, toPqSessionAddress } from '@signal/session/pq-scope'
import type { SignalProtocol } from '@signal/session/SignalProtocol'
import type { KyberPreKeyRecord, SignalAddress, SignalPreKeyBundle } from '@signal/types'
import type { WaRetryStore } from '@store/contracts/retry.store'
import type { BinaryNode } from '@transport/types'

const ON: SignalPqPolicy = { isKeyUploadEnabled: () => true, isOneToOneEnabled: () => true }
const OFF: SignalPqPolicy = { isKeyUploadEnabled: () => false, isOneToOneEnabled: () => false }

const LID_REQUESTER = '551100000000:3@lid'
const PN_REQUESTER = '551100000000:3@s.whatsapp.net'

const KYBER_KEY = {
    id: 777,
    publicKey: new Uint8Array(1568).fill(7),
    signature: new Uint8Array(64).fill(8)
}

function bundleRequest(
    requesterJid: string,
    overrides: Partial<WaParsedRetryRequest> = {},
    withKyber = true
): WaParsedRetryRequest {
    return {
        type: WA_MESSAGE_TYPES.RECEIPT_TYPE_RETRY,
        stanzaId: 'retry-1',
        from: requesterJid,
        offline: false,
        isLid: false,
        originalMsgId: 'msg-1',
        retryCount: 1,
        regId: 555,
        keyBundle: {
            identity: new Uint8Array(32).fill(1),
            key: { id: 1, publicKey: new Uint8Array(32).fill(2) },
            skey: { id: 2, publicKey: new Uint8Array(32).fill(3), signature: new Uint8Array(64) },
            ...(withKyber ? { kyberKey: KYBER_KEY } : {})
        },
        ...overrides
    }
}

interface Calls {
    readonly deleted: string[]
    readonly established: { address: SignalAddress; bundle: SignalPreKeyBundle }[]
    readonly missingFetchOptions: unknown[]
    readonly encryptedFor: string[]
    readonly resentTo: string[]
}

const OUTBOUND_TO = '551100000000@lid'

function buildOutbound(): WaRetryOutboundMessageRecord {
    const now = Date.now()
    return {
        messageId: 'msg-1',
        toJid: OUTBOUND_TO,
        replayMode: 'plaintext',
        replayPayload: encodeRetryReplayPayload({
            mode: 'plaintext',
            to: OUTBOUND_TO,
            type: 'text',
            plaintext: new Uint8Array([1, 2, 3])
        }),
        state: 'pending',
        updatedAtMs: now,
        expiresAtMs: now + 60_000
    }
}

function buildCoordinator(
    policy: SignalPqPolicy | undefined,
    options: {
        readonly failPqEstablish?: boolean
        readonly failPqDelete?: boolean
        /** Session address servers (`lid`, `lid_pq`) that already exist for the requester. */
        readonly existingSessions?: readonly string[]
        /** Sessions carry a base key, rebuilt on every handshake except a reused classic one. */
        readonly trackBaseKeys?: boolean
    } = {}
) {
    const calls: Calls = {
        deleted: [],
        established: [],
        missingFetchOptions: [],
        encryptedFor: [],
        resentTo: []
    }
    const sessions = new Set(options.existingSessions ?? [])
    const baseKeys = new Map<string, Uint8Array>()
    let baseKeyCount = 0
    const freshBaseKey = () => new Uint8Array(33).fill(++baseKeyCount)
    if (options.trackBaseKeys) {
        for (const server of sessions) {
            baseKeys.set(server, freshBaseKey())
        }
    }
    const key = (address: SignalAddress) => `${address.user}|${address.server}|${address.device}`
    const coordinator = new WaRetryCoordinator({
        logger: createNoopLogger(),
        retryStore: {
            getTtlMs: () => 60_000,
            getOutboundMessage: async () => buildOutbound(),
            getOutboundRequesterStatus: async () => ({ eligible: true, delivered: false })
        } as unknown as WaRetryStore,
        signalStore: {} as never,
        preKeyStore: {} as never,
        sessionStore: {
            getSession: async (address: SignalAddress) => {
                const aliceBaseKey = baseKeys.get(address.server ?? '')
                return aliceBaseKey && sessions.has(address.server ?? '')
                    ? { aliceBaseKey, remote: { regId: 555 } }
                    : null
            },
            hasSession: async (address: SignalAddress) => sessions.has(address.server ?? ''),
            deleteSession: async (address: SignalAddress) => {
                if (options.failPqDelete && address.server === 'lid_pq') {
                    throw new Error('store failure')
                }
                calls.deleted.push(key(address))
                sessions.delete(address.server ?? '')
            }
        } as never,
        senderKeyStore: {} as never,
        signalProtocol: {
            establishOutgoingSession: async (
                address: SignalAddress,
                bundle: SignalPreKeyBundle,
                establishOptions?: { readonly reuseExisting?: boolean }
            ) => {
                if (options.failPqEstablish && address.server === 'lid_pq') {
                    throw new Error('signal pqxdh pre-key signature invalid')
                }
                calls.established.push({ address, bundle })
                const server = address.server ?? ''
                if (
                    options.trackBaseKeys &&
                    !(establishOptions?.reuseExisting && sessions.has(server))
                ) {
                    baseKeys.set(server, freshBaseKey())
                }
                sessions.add(server)
                return {}
            },
            encryptMessage: async (address: SignalAddress) => {
                calls.encryptedFor.push(address.server ?? '')
                return { type: 'msg' as const, ciphertext: new Uint8Array([1]) }
            }
        } as never,
        sessionResolver: { ensureSession: async () => undefined } as never,
        signalDeviceSync: {} as never,
        signalMissingPreKeysSync: {
            fetchMissingPreKeys: async (_targets: unknown, _timeout: unknown, opts: unknown) => {
                calls.missingFetchOptions.push(opts)
                return []
            }
        } as never,
        messageClient: {
            sendEncrypted: async (params: { readonly to: string }) => {
                calls.resentTo.push(params.to)
            }
        } as never,
        sendNode: async () => undefined,
        getCurrentCredentials: () => null,
        ...(policy ? { pqPolicy: policy } : {})
    })
    const internals = coordinator as unknown as {
        updateLocalSessionFromRetryRequest: (
            request: WaParsedRetryRequest,
            requesterJid: string,
            requesterAddress: SignalAddress,
            requesterNormalizedDeviceJid: string
        ) => Promise<boolean>
        processRetryRequest: (request: WaParsedRetryRequest) => Promise<void>
    }
    const run = (request: WaParsedRetryRequest, requesterJid: string) => {
        const parsed = parseJidFull(requesterJid)
        return internals.updateLocalSessionFromRetryRequest(
            request,
            requesterJid,
            parsed.address,
            parsed.normalizedJid
        )
    }
    const resend = (request: WaParsedRetryRequest) => internals.processRetryRequest(request)
    const hasSession = (server: string) => sessions.has(server)
    const rotateBaseKey = (server: string) => baseKeys.set(server, freshBaseKey())
    return { calls, run, resend, hasSession, rotateBaseKey }
}

test('a retry bundle with a Kyber key rebuilds the post-quantum session', async () => {
    const { calls, run } = buildCoordinator(ON)

    assert.equal(await run(bundleRequest(LID_REQUESTER), LID_REQUESTER), true)

    const pqAddress = toPqSessionAddress(parseJidFull(LID_REQUESTER).address)!
    assert.deepEqual(calls.deleted, ['551100000000|lid_pq|3'])
    assert.equal(calls.established.length, 2)
    assert.equal(calls.established[0].address.server, 'lid')
    assert.deepEqual(calls.established[1].address, pqAddress)
    assert.deepEqual(calls.established[1].bundle.kyberKey, KYBER_KEY)
    assert.equal(calls.established[1].bundle.oneTimeKey?.id, 1)
    assert.equal(calls.established[0].bundle.kyberKey, undefined)
})

test('a retry bundle without a Kyber key only drops the post-quantum session', async () => {
    const { calls, run } = buildCoordinator(ON)

    await run(bundleRequest(LID_REQUESTER, {}, false), LID_REQUESTER)

    assert.deepEqual(calls.deleted, ['551100000000|lid_pq|3'])
    assert.equal(calls.established.length, 1)
    assert.equal(calls.established[0].address.server, 'lid')
})

test('refetching missing keys for a retry marks the request post-quantum capable', async () => {
    const on = buildCoordinator(ON)
    await on.run(bundleRequest(LID_REQUESTER, { keyBundle: undefined }), LID_REQUESTER)
    assert.deepEqual(on.calls.missingFetchOptions, [{ pqSupport: true }])

    const off = buildCoordinator(OFF)
    await off.run(bundleRequest(LID_REQUESTER, { keyBundle: undefined }), LID_REQUESTER)
    assert.deepEqual(off.calls.missingFetchOptions, [{ pqSupport: false }])
})

const STALE_SESSIONS = ['lid', 'lid_pq'] as const

test('a rejected Kyber key refuses the retry and keeps the classic session', async () => {
    const { calls, run } = buildCoordinator(ON, { failPqEstablish: true })

    assert.equal(await run(bundleRequest(LID_REQUESTER), LID_REQUESTER), false)

    assert.equal(calls.established.length, 1)
    assert.equal(calls.established[0].address.server, 'lid')
})

test('a retry bundle with an invalid Kyber signature produces no resend', async () => {
    const { calls, resend, hasSession } = buildCoordinator(ON, {
        failPqEstablish: true,
        existingSessions: STALE_SESSIONS
    })

    await resend(bundleRequest(LID_REQUESTER))

    assert.deepEqual(calls.resentTo, [])
    assert.deepEqual(calls.encryptedFor, [])
    assert.equal(hasSession('lid_pq'), false)
})

test('a failed deletion of the stale post-quantum session refuses the retry', async () => {
    const refused = buildCoordinator(ON, { failPqDelete: true })
    assert.equal(await refused.run(bundleRequest(LID_REQUESTER), LID_REQUESTER), false)
    assert.deepEqual(
        refused.calls.established.map((entry) => entry.address.server),
        ['lid']
    )

    const { calls, resend, hasSession } = buildCoordinator(ON, {
        failPqDelete: true,
        existingSessions: STALE_SESSIONS
    })
    await resend(bundleRequest(LID_REQUESTER))

    assert.equal(hasSession('lid_pq'), true)
    assert.deepEqual(calls.resentTo, [])
    assert.deepEqual(calls.encryptedFor, [])
})

test('a valid Kyber retry bundle resends through the rebuilt post-quantum session', async () => {
    const { calls, resend } = buildCoordinator(ON, { existingSessions: STALE_SESSIONS })

    await resend(bundleRequest(LID_REQUESTER))

    assert.deepEqual(calls.resentTo, [LID_REQUESTER])
    assert.deepEqual(calls.encryptedFor, ['lid_pq'])
})

test('a retry bundle without a Kyber key resends on the classic session', async () => {
    const { calls, resend, hasSession } = buildCoordinator(ON, {
        existingSessions: STALE_SESSIONS
    })

    await resend(bundleRequest(LID_REQUESTER, {}, false))

    assert.deepEqual(calls.resentTo, [LID_REQUESTER])
    assert.deepEqual(calls.encryptedFor, ['lid'])
    assert.equal(hasSession('lid_pq'), false)
})

test('a failed deletion of the stale post-quantum session refuses a retry without a Kyber key', async () => {
    const { calls, resend, hasSession } = buildCoordinator(ON, {
        failPqDelete: true,
        existingSessions: STALE_SESSIONS
    })

    await resend(bundleRequest(LID_REQUESTER, {}, false))

    assert.equal(hasSession('lid_pq'), true)
    assert.deepEqual(calls.resentTo, [])
    assert.deepEqual(calls.encryptedFor, [])
})

test('the retry leaves post-quantum sessions alone off policy, off LID and in groups', async () => {
    const off = buildCoordinator(OFF)
    await off.run(bundleRequest(LID_REQUESTER), LID_REQUESTER)
    assert.deepEqual(off.calls.deleted, [])
    assert.equal(off.calls.established.length, 1)

    const unset = buildCoordinator(undefined)
    await unset.run(bundleRequest(LID_REQUESTER), LID_REQUESTER)
    assert.deepEqual(unset.calls.deleted, [])

    const pn = buildCoordinator(ON)
    await pn.run(bundleRequest(PN_REQUESTER), PN_REQUESTER)
    assert.deepEqual(pn.calls.deleted, [])
    assert.equal(pn.calls.established.length, 1)

    const group = buildCoordinator(ON)
    await group.run(bundleRequest('120363000000000000@g.us'), LID_REQUESTER)
    assert.deepEqual(group.calls.deleted, [])
    assert.equal(group.calls.established.length, 1)
})

const CLASSIC_KEY = '551100000000|lid|3'
const PQ_KEY = '551100000000|lid_pq|3'

test('a Kyber bundle on retries 2 and 3 compares the rebuilt post-quantum base key', async () => {
    const { calls, resend } = buildCoordinator(ON, {
        existingSessions: STALE_SESSIONS,
        trackBaseKeys: true
    })

    await resend(bundleRequest(LID_REQUESTER, { retryCount: 2 }))
    await resend(bundleRequest(LID_REQUESTER, { retryCount: 3 }))

    assert.deepEqual(calls.deleted, [PQ_KEY, PQ_KEY])
    assert.deepEqual(calls.missingFetchOptions, [])
    assert.deepEqual(calls.resentTo, [LID_REQUESTER, LID_REQUESTER])
    assert.deepEqual(calls.encryptedFor, ['lid_pq', 'lid_pq'])
})

test('without a Kyber key or off policy a repeated classic base key resets the session', async () => {
    for (const [policy, withKyber] of [
        [ON, false],
        [OFF, true]
    ] as const) {
        const { calls, run } = buildCoordinator(policy, {
            existingSessions: STALE_SESSIONS,
            trackBaseKeys: true
        })

        assert.equal(
            await run(bundleRequest(LID_REQUESTER, { retryCount: 2 }, withKyber), LID_REQUESTER),
            true
        )
        assert.equal(calls.missingFetchOptions.length, 0)
        assert.equal(
            await run(bundleRequest(LID_REQUESTER, { retryCount: 3 }, withKyber), LID_REQUESTER),
            false
        )

        assert.ok(calls.deleted.includes(CLASSIC_KEY))
        assert.equal(calls.missingFetchOptions.length, 1)
    }
})

test('without a bundle the post-quantum session in use decides whether the retry resets', async () => {
    const request = (retryCount: number) =>
        bundleRequest(LID_REQUESTER, { retryCount, keyBundle: undefined })

    const unchanged = buildCoordinator(ON, {
        existingSessions: STALE_SESSIONS,
        trackBaseKeys: true
    })
    assert.equal(await unchanged.run(request(2), LID_REQUESTER), true)
    assert.equal(await unchanged.run(request(3), LID_REQUESTER), false)
    assert.deepEqual(unchanged.calls.deleted, [CLASSIC_KEY, PQ_KEY])
    assert.equal(unchanged.calls.missingFetchOptions.length, 1)

    const rebuilt = buildCoordinator(ON, {
        existingSessions: STALE_SESSIONS,
        trackBaseKeys: true
    })
    assert.equal(await rebuilt.run(request(2), LID_REQUESTER), true)
    rebuilt.rotateBaseKey('lid_pq')
    assert.equal(await rebuilt.run(request(3), LID_REQUESTER), true)
    assert.deepEqual(rebuilt.calls.deleted, [])
    assert.deepEqual(rebuilt.calls.missingFetchOptions, [])
})

test('a group retry compares the classic base key even when a post-quantum twin exists', async () => {
    const { calls, run, rotateBaseKey } = buildCoordinator(ON, {
        existingSessions: STALE_SESSIONS,
        trackBaseKeys: true
    })
    const request = (retryCount: number) =>
        bundleRequest('120363000000000000@g.us', { retryCount, keyBundle: undefined })

    assert.equal(await run(request(2), LID_REQUESTER), true)
    rotateBaseKey('lid_pq')
    assert.equal(await run(request(3), LID_REQUESTER), false)

    assert.deepEqual(calls.deleted, [CLASSIC_KEY, PQ_KEY])
})

interface KeysHarnessOptions {
    readonly policy: SignalPqPolicy | undefined
    readonly migrated: boolean
    readonly lastResort: KyberPreKeyRecord | null
    /** `false` models a store written before the post-quantum methods existed. */
    readonly storeHasPqMethods?: boolean
}

async function sendRetryKeys(options: KeysHarnessOptions, from: string): Promise<BinaryNode> {
    const sent: BinaryNode[] = []
    const coordinator = new WaRetryCoordinator({
        logger: createNoopLogger(),
        retryStore: {
            getTtlMs: () => 60_000,
            incrementInboundCounter: async () => 2,
            cleanupExpired: async () => 0
        } as unknown as WaRetryStore,
        signalStore: {
            getRegistrationInfo: async () => ({
                registrationId: 42,
                identityKeyPair: { pubKey: new Uint8Array(32), privKey: new Uint8Array(32) }
            }),
            getSignedPreKey: async () => ({
                keyId: 7,
                keyPair: { pubKey: new Uint8Array(32), privKey: new Uint8Array(32) },
                signature: new Uint8Array(64)
            })
        } as never,
        preKeyStore: {
            getOrGenSinglePreKey: async () => ({
                keyId: 11,
                keyPair: { pubKey: new Uint8Array(32), privKey: new Uint8Array(32) }
            }),
            markKeyAsUploaded: async () => undefined,
            ...(options.storeHasPqMethods === false
                ? {}
                : {
                      putKyberPreKeys: async () => undefined,
                      getKyberPreKeyById: async () => null,
                      consumeKyberPreKeyById: async () => null,
                      removeKyberPreKeys: async () => undefined,
                      reserveKyberPreKeyIds: async () => 1,
                      setPqMigrated: async () => undefined,
                      getPqMigrated: async () => options.migrated,
                      getLatestKyberLastResortKey: async () => options.lastResort
                  })
        } as never,
        sessionStore: {} as never,
        senderKeyStore: {} as never,
        signalProtocol: {} as never,
        sessionResolver: {} as never,
        signalDeviceSync: {} as never,
        signalMissingPreKeysSync: {} as never,
        messageClient: {} as never,
        sendNode: async (node: BinaryNode) => {
            sent.push(node)
        },
        getCurrentCredentials: () => null,
        ...(options.policy ? { pqPolicy: options.policy } : {})
    })
    const context: WaRetryDecryptFailureContext = {
        messageNode: { tag: 'message', attrs: {} },
        stanzaId: 'incoming-1',
        from,
        t: String(Math.trunc(Date.now() / 1000))
    }
    assert.equal(await coordinator.onDecryptFailure(context, new Error('boom')), true)
    for (let attempts = 0; attempts < 200 && sent.length === 0; attempts += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5))
    }
    return sent.find((node) => node.tag === 'receipt')!
}

const LAST_RESORT: KyberPreKeyRecord = {
    keyId: 4242,
    keyPair: { pubKey: new Uint8Array(1568).fill(5), privKey: new Uint8Array(32) },
    signature: new Uint8Array(64).fill(6),
    lastResort: true
}

function keysChildren(receipt: BinaryNode): BinaryNode[] {
    const keys = (receipt.content as BinaryNode[]).find((child) => child.tag === 'keys')!
    return keys.content as BinaryNode[]
}

test('a 1:1 retry receipt offers the last-resort Kyber key once migrated', async () => {
    const receipt = await sendRetryKeys(
        { policy: ON, migrated: true, lastResort: LAST_RESORT },
        '5511999999999@lid'
    )

    const children = keysChildren(receipt)
    assert.deepEqual(
        children.map((child) => child.tag),
        ['type', 'identity', 'skey', 'key', 'pqkey']
    )
    assert.deepEqual(children[4], {
        tag: 'pqkey',
        attrs: {},
        content: [
            { tag: 'id', attrs: {}, content: new Uint8Array([0, 0x10, 0x92]) },
            { tag: 'value', attrs: {}, content: LAST_RESORT.keyPair.pubKey },
            { tag: 'signature', attrs: {}, content: LAST_RESORT.signature }
        ]
    })
})

test('a retry receipt has no Kyber key before migration, off policy or in a group', async () => {
    for (const [options, from] of [
        [{ policy: ON, migrated: false, lastResort: LAST_RESORT }, '5511999999999@lid'],
        [{ policy: OFF, migrated: true, lastResort: LAST_RESORT }, '5511999999999@lid'],
        [{ policy: undefined, migrated: true, lastResort: LAST_RESORT }, '5511999999999@lid'],
        [{ policy: ON, migrated: true, lastResort: LAST_RESORT }, '120363000000000000@g.us'],
        [{ policy: ON, migrated: true, lastResort: null }, '5511999999999@lid']
    ] as const) {
        const receipt = await sendRetryKeys(options, from)
        assert.ok(
            !keysChildren(receipt).some((child) => child.tag === 'pqkey'),
            `unexpected pqkey for ${from} ${JSON.stringify({ ...options, policy: !!options.policy })}`
        )
    }
})

async function resendDirect(policy: SignalPqPolicy | undefined, existing: readonly string[]) {
    const encryptedFor: string[] = []
    const ensured: string[] = []
    const service = new WaRetryReplayService({
        logger: createNoopLogger(),
        messageClient: { sendEncrypted: async () => undefined } as unknown as WaMessageClient,
        signalProtocol: {
            encryptMessage: async (address: SignalAddress) => {
                encryptedFor.push(`${address.server}`)
                return { type: 'msg' as const, ciphertext: new Uint8Array([1]) }
            }
        } as unknown as SignalProtocol,
        sessionResolver: {
            ensureSession: async (address: SignalAddress) => {
                ensured.push(address.server ?? '')
            },
            ensureSessionsBatch: async () => []
        },
        getCurrentCredentials: () => null,
        sessionStore: {
            hasSession: async (address: SignalAddress) => existing.includes(address.server ?? '')
        },
        ...(policy ? { pqPolicy: policy } : {})
    })
    const now = Date.now()
    const outbound: WaRetryOutboundMessageRecord = {
        messageId: 'm-1',
        toJid: '5511999999999@lid',
        replayMode: 'plaintext',
        replayPayload: encodeRetryReplayPayload({
            mode: 'plaintext',
            to: '5511999999999@lid',
            type: 'text',
            plaintext: new Uint8Array([1, 2, 3])
        }),
        state: 'pending',
        updatedAtMs: now,
        expiresAtMs: now + 60_000
    }
    const result = await service.resendOutboundMessage(outbound, '5511999999999:2@lid', 1)
    return { result, encryptedFor, ensured }
}

test('a direct resend uses the post-quantum session when the requester has one', async () => {
    const outcome = await resendDirect(ON, ['lid', 'lid_pq'])

    assert.equal(outcome.result, 'resent')
    assert.deepEqual(outcome.encryptedFor, ['lid_pq'])
    assert.deepEqual(outcome.ensured, [])
})

test('a direct resend stays classic without a post-quantum session or off policy', async () => {
    const noTwin = await resendDirect(ON, ['lid'])
    assert.deepEqual(noTwin.encryptedFor, ['lid'])
    assert.deepEqual(noTwin.ensured, ['lid'])

    const off = await resendDirect(OFF, ['lid', 'lid_pq'])
    assert.deepEqual(off.encryptedFor, ['lid'])

    const unset = await resendDirect(undefined, ['lid', 'lid_pq'])
    assert.deepEqual(unset.encryptedFor, ['lid'])
})

test('a retry receipt on a store without the post-quantum methods carries no Kyber key', async () => {
    const receipt = await sendRetryKeys(
        { policy: ON, migrated: true, lastResort: LAST_RESORT, storeHasPqMethods: false },
        '5511999999999@lid'
    )

    assert.deepEqual(
        keysChildren(receipt).map((child) => child.tag),
        ['type', 'identity', 'skey', 'key']
    )
})
