import assert from 'node:assert/strict'
import test from 'node:test'

import { WA_APP_STATE_COLLECTIONS } from '@protocol/constants'
import { signalAddressKey } from '@protocol/jid'
import type { SenderKeyRecord, SignalAddress, SignalSessionRecord } from '@signal/types'
import { WaAppStateMemoryStore } from '@store/memory/appstate.store'
import { WaAuthMemoryStore } from '@store/memory/auth.store'
import { WaContactMemoryStore } from '@store/memory/contact.store'
import { WaDeviceListMemoryStore } from '@store/memory/device-list.store'
import { WaIdentityMemoryStore } from '@store/memory/identity.store'
import { WaMessageSecretMemoryStore } from '@store/memory/message-secret.store'
import { WaMessageMemoryStore } from '@store/memory/message.store'
import { WaPreKeyMemoryStore } from '@store/memory/pre-key.store'
import { WaPrivacyTokenMemoryStore } from '@store/memory/privacy-token.store'
import { WaRetryMemoryStore } from '@store/memory/retry.store'
import { SenderKeyMemoryStore } from '@store/memory/sender-key.store'
import { WaSessionMemoryStore } from '@store/memory/session.store'
import { WaThreadMemoryStore } from '@store/memory/thread.store'

test('memory auth store roundtrips credentials and clears', async () => {
    const store = new WaAuthMemoryStore()
    assert.equal(await store.load(), null)

    const credentials = {
        noiseKeyPair: { pubKey: new Uint8Array(32), privKey: new Uint8Array(32) },
        registrationInfo: {
            registrationId: 7,
            identityKeyPair: { pubKey: new Uint8Array(33), privKey: new Uint8Array(32) }
        },
        signedPreKey: {
            keyId: 11,
            keyPair: { pubKey: new Uint8Array(33), privKey: new Uint8Array(32) },
            signature: new Uint8Array(64)
        },
        advSecretKey: new Uint8Array(32),
        meJid: '5511@s.whatsapp.net',
        serverStaticKey: new Uint8Array(32).fill(13),
        serverStaticPqKey: new Uint8Array(800).fill(14)
    } as const
    await store.save(credentials)
    assert.deepEqual(await store.load(), credentials)

    await store.save({ ...credentials, serverStaticPqKey: undefined })
    assert.equal((await store.load())?.serverStaticPqKey, undefined)

    await store.clear()
    assert.equal(await store.load(), null)
})

test('memory message/thread stores enforce limits and ordering', async () => {
    const messageStore = new WaMessageMemoryStore({ maxMessages: 2 })
    await messageStore.upsert({ id: 'm1', threadJid: 't1', fromMe: true, timestampMs: 10 })
    await messageStore.upsert({ id: 'm2', threadJid: 't1', fromMe: true, timestampMs: 20 })
    await messageStore.upsert({ id: 'm3', threadJid: 't1', fromMe: true, timestampMs: 30 })

    assert.equal(await messageStore.getById('m1'), null)
    const list = await messageStore.listByThread('t1', 2)
    assert.deepEqual(
        list.map((entry) => entry.id),
        ['m3', 'm2']
    )

    const threadStore = new WaThreadMemoryStore({ maxThreads: 1 })
    await threadStore.upsert({ jid: 'a', unreadCount: 1 })
    await threadStore.upsert({ jid: 'b', unreadCount: 2 })
    assert.equal(await threadStore.getByJid('a'), null)
    assert.ok(await threadStore.getByJid('b'))
})

test('memory retry/device-list stores expire entries and support cleanup', async () => {
    const retryStore = new WaRetryMemoryStore(50)
    const replayPayload = {
        mode: 'plaintext' as const,
        to: 'to',
        type: 'text',
        plaintext: new Uint8Array([1])
    }
    await retryStore.upsertOutboundMessage({
        messageId: 'id-1',
        toJid: 'to',
        eligibleRequesterDeviceJids: ['5511@s.whatsapp.net'],
        replayMode: 'plaintext',
        replayPayload,
        state: 'pending',
        updatedAtMs: 1,
        expiresAtMs: 5
    })
    await retryStore.markOutboundRequesterDelivered?.('id-1', '5511@s.whatsapp.net', 2, 5)
    const tracked = await retryStore.getOutboundMessage('id-1')
    assert.deepEqual(tracked?.deliveredRequesterDeviceJids, ['5511@s.whatsapp.net'])
    assert.deepEqual(tracked?.replayPayload, replayPayload)
    assert.equal(retryStore.supportsRawReplayPayload?.(), true)
    assert.deepEqual(await retryStore.getOutboundRequesterStatus?.('id-1', '5511@s.whatsapp.net'), {
        eligible: true,
        delivered: true
    })
    assert.deepEqual(await retryStore.getOutboundRequesterStatus?.('id-1', '5522@s.whatsapp.net'), {
        eligible: false,
        delivered: false
    })
    const count = await retryStore.incrementInboundCounter('id-1', 'requester', 0, 5)
    assert.equal(count, 1)
    assert.equal(await retryStore.cleanupExpired(10), 2)
    await retryStore.destroy()

    const deviceListStore = new WaDeviceListMemoryStore(10, { maxUsers: 1 })
    await deviceListStore.upsertUserDevicesBatch([
        {
            userJid: 'u1@s.whatsapp.net',
            deviceJids: ['u1:1@s.whatsapp.net'],
            updatedAtMs: 0
        },
        {
            userJid: 'u2@s.whatsapp.net',
            deviceJids: ['u2:1@s.whatsapp.net'],
            updatedAtMs: 0
        }
    ])

    const [u1Devices, u2Devices] = await deviceListStore.getUserDevicesBatch(
        ['u1@s.whatsapp.net', 'u2@s.whatsapp.net'],
        0
    )
    assert.equal(u1Devices, null)
    assert.ok(u2Devices)
    await deviceListStore.destroy()
})

test('memory signal/sender-key/appstate stores cover key workflows', async () => {
    const preKeyStore = new WaPreKeyMemoryStore({ maxPreKeys: 4 })
    const sessionStore = new WaSessionMemoryStore()
    const identityStore = new WaIdentityMemoryStore()
    const generated = await preKeyStore.getOrGenPreKeys(2, async (keyId) => ({
        keyId,
        keyPair: {
            pubKey: new Uint8Array(32).fill(keyId),
            privKey: new Uint8Array(32).fill(keyId + 1)
        },
        uploaded: false
    }))

    assert.equal(generated.length, 2)
    await preKeyStore.markKeyAsUploaded(generated[1].keyId)
    assert.equal(await preKeyStore.getServerHasPreKeys(), false)
    await preKeyStore.setServerHasPreKeys(true)
    assert.equal(await preKeyStore.getServerHasPreKeys(), true)
    const addressA = { user: '5511', server: 's.whatsapp.net', device: 0 } as const
    const addressB = { user: '5522', server: 's.whatsapp.net', device: 0 } as const
    const sessionA = {
        local: { regId: 1, pubKey: new Uint8Array(33) },
        remote: { regId: 2, pubKey: new Uint8Array(33) },
        rootKey: new Uint8Array(32),
        recvChains: [
            {
                senderRatchetKey: new Uint8Array(33),
                chainKey: { index: 0, key: new Uint8Array(32) },
                messageKeys: []
            }
        ],
        sendChain: {
            ratchetKey: { pubKey: new Uint8Array(33), privKey: new Uint8Array(32) },
            nextMsgIndex: 0,
            chainKey: new Uint8Array(32)
        },
        initialExchangeInfo: null,
        prevSendChainHighestIndex: 0,
        aliceBaseKey: null,
        prevSessions: []
    }
    await sessionStore.setSession(addressA, sessionA)
    assert.deepEqual(await sessionStore.getSessionsBatch([]), [])
    assert.deepEqual(await sessionStore.getSessionsBatch([addressA, addressB]), [sessionA, null])
    const sessionB = {
        ...sessionA,
        remote: { ...sessionA.remote, regId: 3 }
    }
    await sessionStore.setSessionsBatch([{ address: addressB, session: sessionB }])
    assert.deepEqual(await sessionStore.getSessionsBatch([addressA, addressB]), [
        sessionA,
        sessionB
    ])
    await identityStore.setRemoteIdentity(addressA, new Uint8Array([7]))
    assert.deepEqual(await identityStore.getRemoteIdentities([]), [])
    assert.deepEqual(await identityStore.getRemoteIdentities([addressA, addressB, addressA]), [
        new Uint8Array([7]),
        null,
        new Uint8Array([7])
    ])

    const senderKeyStore = new SenderKeyMemoryStore({
        maxSenderKeys: 10,
        maxSenderDistributions: 10
    })
    await senderKeyStore.upsertSenderKey({
        groupId: 'g1',
        sender: { user: 'u', server: 's.whatsapp.net', device: 1 },
        keyId: 1,
        iteration: 0,
        chainKey: new Uint8Array(32),
        signingPublicKey: new Uint8Array(33)
    })
    const senderKey = await senderKeyStore.getDeviceSenderKey('g1', {
        user: 'u',
        server: 's.whatsapp.net',
        device: 1
    })
    assert.ok(senderKey)

    const appStateStore = new WaAppStateMemoryStore(undefined, {
        maxSyncKeys: 10,
        maxCollectionEntries: 10
    })
    const keyId = new Uint8Array([0, 1, 0, 0, 0, 1])
    const inserted = await appStateStore.upsertSyncKeys([
        {
            keyId,
            keyData: new Uint8Array([9]),
            timestamp: 1
        }
    ])
    assert.equal(inserted, 1)
    assert.deepEqual(await appStateStore.getSyncKeyDataBatch([]), [])
    assert.deepEqual(
        await appStateStore.getSyncKeyDataBatch([keyId, new Uint8Array([9, 9, 9]), keyId]),
        [new Uint8Array([9]), null, new Uint8Array([9])]
    )

    await appStateStore.setCollectionStates([
        {
            collection: WA_APP_STATE_COLLECTIONS.REGULAR,
            version: 2,
            hash: new Uint8Array(128),
            indexValueMap: new Map([['a', new Uint8Array([1])]])
        }
    ])
    const state = await appStateStore.getCollectionState(WA_APP_STATE_COLLECTIONS.REGULAR)
    assert.equal(state.version, 2)
    const states = await appStateStore.getCollectionStates([
        WA_APP_STATE_COLLECTIONS.REGULAR,
        WA_APP_STATE_COLLECTIONS.CRITICAL_BLOCK
    ])
    assert.equal(states.length, 2)
    assert.equal(states[0].version, 2)
    assert.equal(states[1].initialized, false)
})

test('memory message secret store covers set/get, batch, TTL expiry, bounds and cleanup', async () => {
    const store = new WaMessageSecretMemoryStore(100, { maxSecrets: 2 })

    const entryA = { secret: new Uint8Array([1, 2, 3]), senderJid: 'alice@s.whatsapp.net' }
    const entryB = { secret: new Uint8Array([4, 5, 6]), senderJid: 'bob@s.whatsapp.net' }
    const entryC = { secret: new Uint8Array([7, 8, 9]), senderJid: 'carol@s.whatsapp.net' }

    await store.set('msg-1', entryA)
    await store.set('msg-2', entryB)
    assert.deepEqual(await store.get('msg-1'), entryA)
    assert.deepEqual(await store.get('msg-2'), entryB)
    assert.equal(await store.get('missing'), null)

    // bounds eviction – maxSecrets=2, so msg-1 gets evicted
    await store.set('msg-3', entryC)
    assert.equal(await store.get('msg-1'), null)
    assert.deepEqual(await store.get('msg-3'), entryC)

    // getBatch preserves order and handles missing
    const batch = await store.getBatch(['msg-3', 'missing', 'msg-2'])
    assert.deepEqual(batch, [entryC, null, entryB])

    // empty getBatch
    assert.deepEqual(await store.getBatch([]), [])

    // setBatch
    await store.clear()
    await store.setBatch([
        { messageId: 'b-1', entry: entryA },
        { messageId: 'b-2', entry: entryB }
    ])
    assert.deepEqual(await store.get('b-1'), entryA)
    assert.deepEqual(await store.get('b-2'), entryB)

    // TTL expiry on get
    const expired = await store.get('b-1', Date.now() + 200)
    assert.equal(expired, null)

    // TTL expiry on getBatch
    const expiredBatch = await store.getBatch(['b-2'], Date.now() + 200)
    assert.deepEqual(expiredBatch, [null])

    // cleanupExpired
    await store.clear()
    await store.set('c-1', entryA)
    await store.set('c-2', entryB)
    const removed = await store.cleanupExpired(Date.now() + 200)
    assert.equal(removed, 2)
    assert.equal(await store.get('c-1'), null)

    // clear
    await store.set('d-1', entryA)
    await store.clear()
    assert.equal(await store.get('d-1'), null)

    await store.destroy()
})

test('memory contact store deletes a username on a null write', async () => {
    const store = new WaContactMemoryStore({ maxContacts: 10 })
    await store.upsert({ jid: '1@lid', pushName: 'Alice', username: 'alice', lastUpdatedMs: 1 })
    await store.upsert({ jid: '1@lid', lastUpdatedMs: 2 })
    assert.equal((await store.getByJid('1@lid'))?.username, 'alice')

    await store.upsert({ jid: '1@lid', username: null, lastUpdatedMs: 3 })
    const cleared = await store.getByJid('1@lid')
    assert.equal(cleared?.username, undefined)
    assert.equal(cleared?.pushName, 'Alice')

    await store.upsert({ jid: '2@lid', username: null, lastUpdatedMs: 4 })
    assert.equal((await store.getByJid('2@lid'))?.username, undefined)
})

test('memory privacy token store merges partial updates and enforces bounds', async () => {
    const store = new WaPrivacyTokenMemoryStore(1)

    await store.upsert({
        jid: 'a@s.whatsapp.net',
        tcToken: new Uint8Array([1, 2, 3]),
        tcTokenTimestamp: 11,
        updatedAtMs: 1
    })
    await store.upsert({
        jid: 'a@s.whatsapp.net',
        tcTokenSenderTimestamp: 22,
        updatedAtMs: 2
    })

    const merged = await store.getByJid('a@s.whatsapp.net')
    assert.ok(merged)
    assert.deepEqual(merged?.tcToken, new Uint8Array([1, 2, 3]))
    assert.equal(merged?.tcTokenTimestamp, 11)
    assert.equal(merged?.tcTokenSenderTimestamp, 22)

    await store.upsert({
        jid: 'b@s.whatsapp.net',
        nctSalt: new Uint8Array([9, 9]),
        updatedAtMs: 3
    })

    assert.equal(await store.getByJid('a@s.whatsapp.net'), null)
    assert.ok(await store.getByJid('b@s.whatsapp.net'))
    assert.equal(await store.deleteByJid('b@s.whatsapp.net'), 1)
    assert.equal(await store.deleteByJid('missing@s.whatsapp.net'), 0)
    await store.destroy()
})

test('memory privacy token store rejects a maxEntries that is not a positive safe integer', () => {
    for (const maxEntries of [0, -1, 1.5, Number.NaN]) {
        assert.throws(
            () => new WaPrivacyTokenMemoryStore(maxEntries),
            /WaPrivacyTokenMemoryStore\.maxEntries must be a positive safe integer/
        )
    }
})

test('memory signal stores take no ttlMs, and session/identity/sender-key have no destroy', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    const started = t.mock.method(globalThis, 'setInterval')
    const address = { user: 'a', device: 0 }
    // @ts-expect-error idle expiry is internal to the cacheLayer L1
    const session = new WaSessionMemoryStore({ ttlMs: 1_000 })
    // @ts-expect-error idle expiry is internal to the cacheLayer L1
    const identity = new WaIdentityMemoryStore({ ttlMs: 1_000 })
    // @ts-expect-error idle expiry is internal to the cacheLayer L1
    const senderKey = new SenderKeyMemoryStore({ ttlMs: 1_000 })
    // @ts-expect-error idle expiry is internal to the cacheLayer L1
    const privacyToken = new WaPrivacyTokenMemoryStore(10, { ttlMs: 1_000 })
    assert.equal('destroy' in session, false)
    assert.equal('destroy' in identity, false)
    assert.equal('destroy' in senderKey, false)

    await session.setSession(address, { marker: 1 } as unknown as SignalSessionRecord)
    await identity.setRemoteIdentity(address, new Uint8Array([1]))
    await senderKey.upsertSenderKey({
        groupId: 'g',
        sender: address,
        keyId: 1,
        iteration: 0,
        chainKey: new Uint8Array([1]),
        signingPublicKey: new Uint8Array([2])
    })
    await privacyToken.upsert({ jid: 'a', tcToken: new Uint8Array([1]), updatedAtMs: 1 })
    t.mock.timers.tick(10 * 60_000)

    assert.equal(started.mock.callCount(), 0)
    assert.ok(await session.getSession(address))
    assert.ok(await identity.getRemoteIdentity(address))
    assert.ok(await senderKey.getDeviceSenderKey('g', address))
    assert.ok(await privacyToken.getByJid('a'))
})

test('memory signal stores report hits, writes, removals and clears to their entry hooks', async () => {
    const addr = (user: string): SignalAddress => ({ user, device: 0 })
    const key = (user: string): string => signalAddressKey(addr(user))
    class Session extends WaSessionMemoryStore {
        public readonly events: string[] = []
        protected override onEntryAccess(k: string): void {
            this.events.push(`access ${k}`)
        }
        protected override onEntryRemove(k: string): void {
            this.events.push(`remove ${k}`)
        }
        protected override onEntriesClear(): void {
            this.events.push('clear')
        }
    }
    class Identity extends WaIdentityMemoryStore {
        public readonly events: string[] = []
        protected override onEntryAccess(k: string): void {
            this.events.push(`access ${k}`)
        }
        protected override onEntryRemove(k: string): void {
            this.events.push(`remove ${k}`)
        }
        protected override onEntriesClear(): void {
            this.events.push('clear')
        }
    }
    class SenderKey extends SenderKeyMemoryStore {
        public readonly events: string[] = []
        protected override onEntryAccess(entries: Map<string, unknown>, k: string): void {
            this.events.push(`${entries === this.senderKeys ? 'key' : 'dist'} access ${k}`)
        }
        protected override onEntryRemove(entries: Map<string, unknown>, k: string): void {
            this.events.push(`${entries === this.senderKeys ? 'key' : 'dist'} remove ${k}`)
        }
        protected override onEntriesClear(): void {
            this.events.push('clear')
        }
    }
    class PrivacyToken extends WaPrivacyTokenMemoryStore {
        public readonly events: string[] = []
        protected override onEntryAccess(jid: string): void {
            this.events.push(`access ${jid}`)
        }
        protected override onEntryRemove(jid: string): void {
            this.events.push(`remove ${jid}`)
        }
        protected override onEntriesClear(): void {
            this.events.push('clear')
        }
    }
    const session = new Session({ maxSessions: 2 })
    await session.setSession(addr('a'), {} as SignalSessionRecord)
    await session.setSessionsBatch([{ address: addr('b'), session: {} as SignalSessionRecord }])
    await session.getSession(addr('a'))
    await session.getSession(addr('x'))
    await session.getSessionsBatch([addr('b'), addr('x')])
    await session.hasSession(addr('a'))
    await session.hasSessions([addr('x'), addr('b')])
    await session.setSession(addr('c'), {} as SignalSessionRecord)
    await session.deleteSession(addr('b'))
    await session.deleteSession(addr('x'))
    await session.clear()
    assert.deepEqual(session.events, [
        `access ${key('a')}`,
        `access ${key('b')}`,
        `access ${key('a')}`,
        `access ${key('b')}`,
        `access ${key('a')}`,
        `access ${key('b')}`,
        `remove ${key('a')}`,
        `access ${key('c')}`,
        `remove ${key('b')}`,
        'clear'
    ])

    const identity = new Identity({ maxRemoteIdentities: 1 })
    await identity.setRemoteIdentity(addr('a'), new Uint8Array([1]))
    await identity.getRemoteIdentities([addr('a'), addr('x')])
    await identity.setRemoteIdentities([{ address: addr('b'), identityKey: new Uint8Array([2]) }])
    await identity.getRemoteIdentity(addr('b'))
    await identity.clear()
    assert.deepEqual(identity.events, [
        `access ${key('a')}`,
        `access ${key('a')}`,
        `remove ${key('a')}`,
        `access ${key('b')}`,
        `access ${key('b')}`,
        'clear'
    ])

    const senderKey = new SenderKey({ maxSenderKeys: 1, maxSenderDistributions: 1 })
    const record = (user: string): SenderKeyRecord => ({
        groupId: 'g',
        sender: addr(user),
        keyId: 1,
        iteration: 0,
        chainKey: new Uint8Array([1]),
        signingPublicKey: new Uint8Array([2])
    })
    await senderKey.upsertSenderKey(record('a'))
    await senderKey.upsertSenderKeyDistributions([
        { groupId: 'g', sender: addr('a'), keyId: 1, timestampMs: 1 }
    ])
    await senderKey.getDeviceSenderKey('g', addr('a'))
    await senderKey.getDeviceSenderKeyDistributions('g', [addr('a'), addr('x')])
    await senderKey.getGroupSenderKeyList('g')
    await senderKey.upsertSenderKey(record('b'))
    await senderKey.markForgetSenderKey('g', [addr('b')])
    await senderKey.deleteDeviceSenderKey(addr('a'))
    await senderKey.clear()
    assert.deepEqual(senderKey.events, [
        `key access g|${key('a')}`,
        `dist access g|${key('a')}`,
        `key access g|${key('a')}`,
        `dist access g|${key('a')}`,
        `key remove g|${key('a')}`,
        `key access g|${key('b')}`,
        `key remove g|${key('b')}`,
        `dist remove g|${key('a')}`,
        'clear'
    ])

    const privacyToken = new PrivacyToken(1)
    await privacyToken.upsert({ jid: 'a', updatedAtMs: 1 })
    await privacyToken.getByJid('a')
    await privacyToken.getByJid('x')
    await privacyToken.upsertBatch([{ jid: 'b', updatedAtMs: 2 }])
    await privacyToken.deleteByJid('b')
    await privacyToken.deleteByJid('x')
    await privacyToken.destroy()
    assert.deepEqual(privacyToken.events, [
        'access a',
        'access a',
        'remove a',
        'access b',
        'remove b',
        'clear'
    ])
})

test('memory prekey store persists and consumes kyber prekeys', async () => {
    const store = new WaPreKeyMemoryStore()
    const oneTime = {
        keyId: 1,
        keyPair: { pubKey: new Uint8Array([1, 1]), privKey: new Uint8Array([2, 2]) },
        signature: new Uint8Array([3, 3]),
        lastResort: false
    }
    const lastResort = {
        keyId: 2,
        keyPair: { pubKey: new Uint8Array([4, 4]), privKey: new Uint8Array([5, 5]) },
        signature: new Uint8Array([6, 6]),
        lastResort: true
    }
    await store.putKyberPreKeys([oneTime, lastResort])
    assert.deepEqual(await store.getKyberPreKeyById(1), oneTime)
    assert.deepEqual(await store.getKyberPreKeyById(2), lastResort)

    // one-time key is deleted on consume
    assert.deepEqual(await store.consumeKyberPreKeyById(1), oneTime)
    assert.equal(await store.getKyberPreKeyById(1), null)

    // last-resort key is returned but kept
    assert.deepEqual(await store.consumeKyberPreKeyById(2), lastResort)
    assert.ok(await store.getKyberPreKeyById(2))
    assert.equal(await store.consumeKyberPreKeyById(99), null)

    await store.clear()
    assert.equal(await store.getKyberPreKeyById(2), null)
})

test('memory prekey store keeps last-resort kyber keys out of the one-time eviction bound', async () => {
    const store = new WaPreKeyMemoryStore({ maxPreKeys: 3 })
    const key = (keyId: number, lastResort: boolean) => ({
        keyId,
        keyPair: { pubKey: new Uint8Array([keyId]), privKey: new Uint8Array([keyId]) },
        signature: new Uint8Array([keyId]),
        lastResort
    })

    await store.putKyberPreKeys([key(100, true), key(1, false), key(2, false), key(3, false)])
    await store.putKyberPreKeys([key(4, false), key(5, false)])

    assert.equal((await store.getKyberPreKeyById(100))?.lastResort, true)
    assert.equal((await store.getLatestKyberLastResortKey())?.keyId, 100)
    assert.equal(await store.getKyberPreKeyById(1), null)
    assert.equal(await store.getKyberPreKeyById(2), null)
    for (const keyId of [3, 4, 5]) {
        assert.equal((await store.getKyberPreKeyById(keyId))?.keyId, keyId)
    }

    assert.equal((await store.consumeKyberPreKeyById(3))?.keyId, 3)
    assert.equal(await store.getKyberPreKeyById(3), null)
    assert.equal((await store.consumeKyberPreKeyById(100))?.keyId, 100)
    assert.equal((await store.getKyberPreKeyById(100))?.keyId, 100)
    assert.equal((await store.getLatestKyberLastResortKey())?.keyId, 100)

    await store.removeKyberPreKeys([100, 4])
    assert.equal(await store.getKyberPreKeyById(100), null)
    assert.equal(await store.getKyberPreKeyById(4), null)
    assert.equal(await store.getLatestKyberLastResortKey(), null)
    assert.equal((await store.getKyberPreKeyById(5))?.keyId, 5)

    await store.putKyberPreKeys([key(200, true), key(201, true), key(6, false)])
    assert.equal((await store.getLatestKyberLastResortKey())?.keyId, 201)
    await store.clear()
    assert.equal(await store.getKyberPreKeyById(200), null)
    assert.equal(await store.getKyberPreKeyById(6), null)
    assert.equal(await store.getLatestKyberLastResortKey(), null)
})

test('memory prekey store bounds superseded last-resort kyber keys and keeps the newest', async () => {
    const store = new WaPreKeyMemoryStore()
    const key = (keyId: number) => ({
        keyId,
        keyPair: { pubKey: new Uint8Array([keyId]), privKey: new Uint8Array([keyId]) },
        signature: new Uint8Array([keyId]),
        lastResort: true
    })

    for (let keyId = 1; keyId <= 12; keyId += 1) {
        await store.putKyberPreKeys([key(keyId)])
    }

    assert.equal((await store.getLatestKyberLastResortKey())?.keyId, 12)
    for (let keyId = 1; keyId <= 4; keyId += 1) {
        assert.equal(await store.getKyberPreKeyById(keyId), null)
    }
    for (let keyId = 5; keyId <= 12; keyId += 1) {
        assert.equal((await store.getKyberPreKeyById(keyId))?.keyId, keyId)
    }
})

test('memory prekey store tracks kyber ids, the last-resort key and the migrated flag', async () => {
    const store = new WaPreKeyMemoryStore()
    const key = (keyId: number, lastResort: boolean) => ({
        keyId,
        keyPair: { pubKey: new Uint8Array([keyId]), privKey: new Uint8Array([keyId]) },
        signature: new Uint8Array([keyId]),
        lastResort
    })

    assert.equal(await store.reserveKyberPreKeyIds(201), 1)
    assert.equal(await store.reserveKyberPreKeyIds(10), 202)
    await assert.rejects(() => store.reserveKyberPreKeyIds(0), /invalid kyber prekey count/)
    // the counter wraps at 16777215
    assert.equal(await store.reserveKyberPreKeyIds(16_777_215 - 212), 212)
    assert.equal(await store.reserveKyberPreKeyIds(1), 0)

    assert.equal(await store.getLatestKyberLastResortKey(), null)
    await store.putKyberPreKeys([key(5, true), key(9, true), key(7, false)])
    assert.equal((await store.getLatestKyberLastResortKey())?.keyId, 9)

    await store.removeKyberPreKeys([9, 7, 1234])
    assert.equal((await store.getLatestKyberLastResortKey())?.keyId, 5)
    assert.equal(await store.getKyberPreKeyById(7), null)

    assert.equal(await store.getPqMigrated(), false)
    await store.setPqMigrated(true)
    assert.equal(await store.getPqMigrated(), true)
    await store.clear()
    assert.equal(await store.getPqMigrated(), false)
    assert.equal(await store.reserveKyberPreKeyIds(1), 1)
})
