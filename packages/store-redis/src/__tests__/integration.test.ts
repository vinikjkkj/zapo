import assert from 'node:assert/strict'
import { after, before, describe, it, mock, type TestContext } from 'node:test'

import Redis, { ReplyError } from 'ioredis'
import type { WaAuthCredentials } from 'zapo-js/auth'
import { toSerializedPubKey, X25519 } from 'zapo-js/crypto'
import { proto } from 'zapo-js/proto'
import { WA_APP_STATE_COLLECTIONS } from 'zapo-js/protocol'
import type { SignalAddress, SignalSessionRecord } from 'zapo-js/signal'
import { hasPqPreKeyStore, type WaPqPreKeyStore } from 'zapo-js/store'

import { escapeGlob, isUnknownCommandError } from '../helpers'
import { createRedisStore, type WaRedisStoreResult } from '../index'

const host = process.env.ZAPO_TEST_REDIS_HOST
const port = process.env.ZAPO_TEST_REDIS_PORT
let sessionSeed = 0

function nextSessionId(label: string): string {
    sessionSeed += 1
    return `test-session-${label}-${Date.now()}-${sessionSeed}`
}

function kyberRecord(keyId: number, lastResort: boolean) {
    return {
        keyId,
        keyPair: {
            pubKey: new Uint8Array(1568).fill(keyId & 0xff),
            privKey: new Uint8Array(3266).fill(7)
        },
        signature: new Uint8Array(64).fill(3),
        lastResort
    }
}

function makeAddress(user: string, device: number): SignalAddress {
    return { user, server: 's.whatsapp.net', device }
}

async function makeSessionRecord(seed: number): Promise<SignalSessionRecord> {
    const [localIdentity, remoteIdentity, sendRatchet, recvRatchet, baseKey] = await Promise.all([
        X25519.generateKeyPair(),
        X25519.generateKeyPair(),
        X25519.generateKeyPair(),
        X25519.generateKeyPair(),
        X25519.generateKeyPair()
    ])

    return {
        local: {
            regId: 100 + seed,
            pubKey: toSerializedPubKey(localIdentity.pubKey)
        },
        remote: {
            regId: 200 + seed,
            pubKey: toSerializedPubKey(remoteIdentity.pubKey)
        },
        rootKey: new Uint8Array(32).fill((10 + seed) & 0xff),
        sendChain: {
            ratchetKey: {
                pubKey: toSerializedPubKey(sendRatchet.pubKey),
                privKey: sendRatchet.privKey
            },
            nextMsgIndex: 0,
            chainKey: new Uint8Array(32).fill((11 + seed) & 0xff)
        },
        recvChains: [
            {
                senderRatchetKey: toSerializedPubKey(recvRatchet.pubKey),
                chainKey: { index: 0, key: new Uint8Array(32).fill((12 + seed) & 0xff) },
                messageKeys: []
            }
        ],
        initialExchangeInfo: {
            remoteOneTimeId: 1,
            remoteSignedId: 1,
            localOneTimePubKey: toSerializedPubKey(baseKey.pubKey)
        },
        prevSendChainHighestIndex: 0,
        aliceBaseKey: toSerializedPubKey(baseKey.pubKey),
        prevSessions: []
    }
}

describe('store-redis integration', { timeout: 60_000 }, () => {
    let redis: Redis | undefined
    let store: WaRedisStoreResult | undefined

    before(async () => {
        if (!host || !port) return

        redis = new Redis({
            host,
            port: Number(port)
        })

        store = createRedisStore({ redis })
    })

    after(async () => {
        if (store) await store.destroy()
        if (redis) await redis.quit()
    })

    it('auth: save, load, clear', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const auth = store.stores.auth('test-session')
        assert.ok((await auth.load()) === null)

        const creds = {
            noiseKeyPair: { pubKey: new Uint8Array(32), privKey: new Uint8Array(32) },
            registrationInfo: {
                registrationId: 12345,
                identityKeyPair: { pubKey: new Uint8Array(33), privKey: new Uint8Array(32) }
            },
            signedPreKey: {
                keyId: 1,
                keyPair: { pubKey: new Uint8Array(33), privKey: new Uint8Array(32) },
                signature: new Uint8Array(64),
                uploaded: false
            },
            advSecretKey: new Uint8Array(32)
        }
        await auth.save(creds)

        const loaded = await auth.load()
        assert.ok(loaded)
        assert.equal(loaded.registrationInfo.registrationId, 12345)
        assert.equal(loaded.noiseKeyPair.pubKey.length, creds.noiseKeyPair.pubKey.length)
        assert.ok(loaded.noiseKeyPair.pubKey.every((b, i) => b === creds.noiseKeyPair.pubKey[i]))

        await auth.clear()
        assert.ok((await auth.load()) === null)
    })

    it('messages: upsert, getById, listByThread, deleteById', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const messages = store.stores.messages('test-session')

        await messages.upsert({
            id: 'msg-1',
            threadJid: 'thread-1',
            fromMe: true,
            timestampMs: 1000
        })
        await messages.upsert({
            id: 'msg-2',
            threadJid: 'thread-1',
            fromMe: false,
            timestampMs: 2000
        })

        const msg = await messages.getById('msg-1')
        assert.ok(msg)
        assert.equal(msg.id, 'msg-1')
        assert.equal(msg.fromMe, true)

        const list = await messages.listByThread('thread-1')
        assert.equal(list.length, 2)
        assert.equal(list[0].id, 'msg-2')

        const deleted = await messages.deleteById('msg-1')
        assert.equal(deleted, 1)
        assert.equal(await messages.getById('msg-1'), null)

        await messages.clear()
    })

    it('retry: upsertOutbound, getOutbound, incrementInbound, cleanupExpired', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const retry = store.caches.retry('test-session')
        await retry.clear()
        const now = Date.now()

        await retry.upsertOutboundMessage({
            messageId: 'retry-1',
            toJid: 'to@s.whatsapp.net',
            replayMode: 'plaintext',
            replayPayload: new Uint8Array([1, 2, 3]),
            state: 'pending',
            updatedAtMs: now,
            expiresAtMs: now + 60_000,
            eligibleRequesterDeviceJids: ['dev1@s.whatsapp.net'],
            deliveredRequesterDeviceJids: undefined
        })

        const outbound = await retry.getOutboundMessage('retry-1')
        assert.ok(outbound)
        assert.equal(outbound.messageId, 'retry-1')
        assert.equal(outbound.state, 'pending')

        const count = await retry.incrementInboundCounter(
            'inbound-1',
            'requester@s.whatsapp.net',
            now,
            now + 60_000
        )
        assert.equal(count, 1)

        const count2 = await retry.incrementInboundCounter(
            'inbound-1',
            'requester@s.whatsapp.net',
            now,
            now + 60_000
        )
        assert.equal(count2, 2)

        const cleaned = await retry.cleanupExpired(now + 120_000)
        assert.equal(cleaned, 0) // Redis uses native TTL, cleanupExpired is a no-op

        await retry.clear()
    })

    it('signal: registration and prekeys', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const signal = store.stores.signal('test-session')

        assert.equal(await signal.getRegistrationInfo(), null)

        const regInfo = {
            registrationId: 42,
            identityKeyPair: {
                pubKey: new Uint8Array(33).fill(1),
                privKey: new Uint8Array(32).fill(2)
            }
        }
        await signal.setRegistrationInfo(regInfo)

        const loaded = await signal.getRegistrationInfo()
        assert.ok(loaded)
        assert.equal(loaded.registrationId, 42)

        await signal.clear()
    })

    it('mailbox stores: thread/contact/privacy-token coalesce updates', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const sessionId = nextSessionId('mailbox')
        const threads = store.stores.threads(sessionId)
        const contacts = store.stores.contacts(sessionId)
        const privacyTokens = store.stores.privacyToken(sessionId)

        await threads.upsert({
            jid: 'chat-1@s.whatsapp.net',
            name: 'Chat 1',
            unreadCount: 3
        })
        await threads.upsert({
            jid: 'chat-1@s.whatsapp.net',
            archived: true
        })
        const thread = await threads.getByJid('chat-1@s.whatsapp.net')
        assert.ok(thread)
        assert.equal(thread.name, 'Chat 1')
        assert.equal(thread.unreadCount, 3)
        assert.equal(thread.archived, true)

        await contacts.upsert({
            jid: 'alice@s.whatsapp.net',
            displayName: 'Alice',
            lastUpdatedMs: 1_000
        })
        await contacts.upsert({
            jid: 'alice@s.whatsapp.net',
            phoneNumber: '5511999999999',
            lastUpdatedMs: 2_000
        })
        const contact = await contacts.getByJid('alice@s.whatsapp.net')
        assert.ok(contact)
        assert.equal(contact.displayName, 'Alice')
        assert.equal(contact.phoneNumber, '5511999999999')
        assert.equal(contact.lastUpdatedMs, 2_000)

        await privacyTokens.upsert({
            jid: 'alice@s.whatsapp.net',
            tcToken: new Uint8Array([1, 2, 3]),
            updatedAtMs: 10
        })
        await privacyTokens.upsert({
            jid: 'alice@s.whatsapp.net',
            nctSalt: new Uint8Array([7, 8, 9]),
            updatedAtMs: 11
        })
        const privacy = await privacyTokens.getByJid('alice@s.whatsapp.net')
        assert.ok(privacy)
        assert.deepEqual(Array.from(privacy.tcToken ?? []), [1, 2, 3])
        assert.deepEqual(Array.from(privacy.nctSalt ?? []), [7, 8, 9])
        assert.equal(privacy.updatedAtMs, 11)

        await Promise.all([threads.clear(), contacts.clear(), privacyTokens.clear()])
    })

    it('appstate: sync keys and collection state roundtrip', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const sessionId = nextSessionId('appstate')
        const appState = store.stores.appState(sessionId)
        await appState.clear()

        const keyId = new Uint8Array([1, 2, 3, 4])
        const keyData = new Uint8Array([9, 8, 7, 6])
        const inserted = await appState.upsertSyncKeys([
            {
                keyId,
                keyData,
                timestamp: 123_456
            }
        ])
        assert.equal(inserted, 1)

        const activeKey = await appState.getActiveSyncKey()
        assert.ok(activeKey)
        assert.deepEqual(Array.from(activeKey.keyId), Array.from(keyId))
        assert.deepEqual(Array.from(activeKey.keyData), Array.from(keyData))

        const collection = WA_APP_STATE_COLLECTIONS.REGULAR_LOW
        const hash = new Uint8Array([5, 6, 7])
        const indexValueMap = new Map<string, Uint8Array>([['aa11', new Uint8Array([4, 2])]])
        await appState.setCollectionStates([
            {
                collection,
                version: 2,
                hash,
                indexValueMap
            }
        ])

        const state = await appState.getCollectionState(collection)
        assert.equal(state.initialized, true)
        assert.equal(state.version, 2)
        assert.deepEqual(Array.from(state.hash), [5, 6, 7])
        assert.deepEqual(Array.from(state.indexValueMap.get('aa11') ?? []), [4, 2])

        const states = await appState.getCollectionStates([
            collection,
            WA_APP_STATE_COLLECTIONS.REGULAR
        ])
        assert.equal(states.length, 2)
        assert.equal(states[0].initialized, true)
        assert.equal(states[1].initialized, false)

        await appState.clear()
    })

    it('retry: requester status and delivered transition', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const sessionId = nextSessionId('retry')
        const retry = store.caches.retry(sessionId)
        await retry.clear()
        const now = Date.now()
        const expiresAtMs = now + 60_000

        await retry.upsertOutboundMessage({
            messageId: 'retry-status-1',
            toJid: 'to@s.whatsapp.net',
            replayMode: 'plaintext',
            replayPayload: new Uint8Array([1, 2, 3]),
            state: 'pending',
            updatedAtMs: now,
            expiresAtMs,
            eligibleRequesterDeviceJids: ['dev1@s.whatsapp.net', 'dev2@s.whatsapp.net'],
            deliveredRequesterDeviceJids: undefined
        })

        const before = await retry.getOutboundRequesterStatus(
            'retry-status-1',
            'dev1@s.whatsapp.net'
        )
        assert.deepEqual(before, { eligible: true, delivered: false })

        await retry.markOutboundRequesterDelivered(
            'retry-status-1',
            'dev1@s.whatsapp.net',
            now + 1,
            expiresAtMs
        )

        const after = await retry.getOutboundRequesterStatus(
            'retry-status-1',
            'dev1@s.whatsapp.net'
        )
        assert.deepEqual(after, { eligible: true, delivered: true })

        const nonEligible = await retry.getOutboundRequesterStatus(
            'retry-status-1',
            'unknown@s.whatsapp.net'
        )
        assert.deepEqual(nonEligible, { eligible: false, delivered: false })

        await retry.clear()
    })

    it('messages: upsertBatch and beforeTimestamp pagination', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const sessionId = nextSessionId('messages-batch')
        const messages = store.stores.messages(sessionId)

        await messages.upsertBatch([
            {
                id: 'b-msg-1',
                threadJid: 'batch-thread@s.whatsapp.net',
                fromMe: true,
                timestampMs: 1_000
            },
            {
                id: 'b-msg-2',
                threadJid: 'batch-thread@s.whatsapp.net',
                fromMe: false,
                timestampMs: 2_000
            },
            {
                id: 'b-msg-3',
                threadJid: 'batch-thread@s.whatsapp.net',
                fromMe: true,
                timestampMs: 3_000
            }
        ])

        const latestTwo = await messages.listByThread('batch-thread@s.whatsapp.net', 2)
        assert.equal(latestTwo.length, 2)
        assert.equal(latestTwo[0].id, 'b-msg-3')
        assert.equal(latestTwo[1].id, 'b-msg-2')

        const beforeThreeThousand = await messages.listByThread(
            'batch-thread@s.whatsapp.net',
            10,
            3_000
        )
        assert.equal(beforeThreeThousand.length, 2)
        assert.equal(beforeThreeThousand[0].id, 'b-msg-2')
        assert.equal(beforeThreeThousand[1].id, 'b-msg-1')

        await messages.clear()
    })

    it('cache stores: chat-metadata round-trips disappearing settings', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const sessionId = nextSessionId('chatmeta')
        const chatMetadata = store.caches.chatMetadata(sessionId)
        const now = Date.now()

        await chatMetadata.upsertChatMetadata({
            chatJid: 'chat-1@lid',
            ephemeralExpiration: 86_400,
            ephemeralSettingTimestamp: 1_751_808_692,
            updatedAtMs: now
        })

        const snapshot = await chatMetadata.getChatMetadata('chat-1@lid', now)
        assert.ok(snapshot)
        assert.equal(snapshot.ephemeralExpiration, 86_400)
        assert.equal(snapshot.ephemeralSettingTimestamp, 1_751_808_692)

        await chatMetadata.upsertChatMetadata({
            chatJid: 'chat-1@lid',
            ephemeralExpiration: 0,
            updatedAtMs: now + 1
        })
        const disabled = await chatMetadata.getChatMetadata('chat-1@lid', now + 1)
        assert.equal(disabled?.ephemeralExpiration, 0)
        assert.equal(disabled?.ephemeralSettingTimestamp, undefined)

        assert.ok((await chatMetadata.deleteChatMetadata('chat-1@lid')) >= 0)
        assert.equal(await chatMetadata.getChatMetadata('chat-1@lid', now), null)
        assert.ok((await chatMetadata.cleanupExpired(now + 60_000)) >= 0)
        await chatMetadata.clear()
    })

    it('cache stores: group-metadata and device-list basic lifecycle', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const sessionId = nextSessionId('caches')
        const groupMetadata = store.caches.groupMetadata(sessionId)
        const deviceList = store.caches.deviceList(sessionId)
        const now = Date.now()

        await groupMetadata.upsertGroupMetadata({
            groupJid: 'group-1@g.us',
            participants: ['a@s.whatsapp.net', 'b@s.whatsapp.net'],
            ephemeral: 7_776_000,
            ephemeralTrigger: 5,
            updatedAtMs: now
        })
        const metadataSnapshot = await groupMetadata.getGroupMetadata('group-1@g.us', now)
        assert.ok(metadataSnapshot)
        assert.deepEqual(metadataSnapshot.participants, ['a@s.whatsapp.net', 'b@s.whatsapp.net'])
        assert.equal(metadataSnapshot.ephemeral, 7_776_000)
        assert.equal(metadataSnapshot.ephemeralTrigger, 5)

        await groupMetadata.upsertGroupMetadata({
            groupJid: 'group-1@g.us',
            participants: ['a@s.whatsapp.net', 'b@s.whatsapp.net'],
            updatedAtMs: now + 1
        })
        const cleared = await groupMetadata.getGroupMetadata('group-1@g.us', now + 1)
        assert.equal(cleared?.ephemeral, undefined)
        assert.equal(cleared?.ephemeralTrigger, undefined)

        assert.equal(await groupMetadata.deleteGroupMetadata('group-1@g.us'), 1)
        assert.equal(await groupMetadata.getGroupMetadata('group-1@g.us', now), null)
        assert.equal(await groupMetadata.cleanupExpired(now + 60_000), 0)

        await deviceList.upsertUserDevicesBatch([
            {
                userJid: 'user-1@s.whatsapp.net',
                deviceJids: ['user-1:1@s.whatsapp.net', 'user-1:2@s.whatsapp.net'],
                updatedAtMs: now
            },
            {
                userJid: 'user-2@s.whatsapp.net',
                deviceJids: ['user-2:1@s.whatsapp.net'],
                updatedAtMs: now
            }
        ])
        const devices = await deviceList.getUserDevicesBatch(
            ['user-2@s.whatsapp.net', 'missing@s.whatsapp.net', 'user-1@s.whatsapp.net'],
            now
        )
        assert.equal(devices.length, 3)
        assert.equal(devices[0]?.userJid, 'user-2@s.whatsapp.net')
        assert.equal(devices[1], null)
        assert.deepEqual(devices[2]?.deviceJids, [
            'user-1:1@s.whatsapp.net',
            'user-1:2@s.whatsapp.net'
        ])
        assert.equal(await deviceList.deleteUserDevices('user-1@s.whatsapp.net'), 1)
        assert.equal(
            (await deviceList.getUserDevicesBatch(['user-1@s.whatsapp.net'], now))[0],
            null
        )
        assert.equal(await deviceList.cleanupExpired(now + 60_000), 0)

        await Promise.all([groupMetadata.clear(), deviceList.clear()])
    })

    it('cache stores: messageSecret basic lifecycle', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const sessionId = nextSessionId('messageSecret')
        const secretStore = store.caches.messageSecret(sessionId)
        const now = Date.now()

        const entryA = { secret: new Uint8Array([1, 2, 3, 4]), senderJid: 'alice@s.whatsapp.net' }
        const entryB = { secret: new Uint8Array([5, 6, 7, 8]), senderJid: 'bob@s.whatsapp.net' }

        await secretStore.set('msg-1', entryA)
        await secretStore.set('msg-2', entryB)
        const got1 = await secretStore.get('msg-1', now)
        assert.ok(
            got1 &&
                got1.secret.length === entryA.secret.length &&
                got1.secret.every((b, i) => b === entryA.secret[i])
        )
        assert.equal(got1.senderJid, entryA.senderJid)
        assert.equal(await secretStore.get('missing', now), null)

        const batch = await secretStore.getBatch(['msg-2', 'missing', 'msg-1'], now)
        assert.equal(batch.length, 3)
        assert.ok(batch[0] && batch[0].secret.every((b, i) => b === entryB.secret[i]))
        assert.equal(batch[0].senderJid, entryB.senderJid)
        assert.equal(batch[1], null)
        assert.ok(batch[2] && batch[2].secret.every((b, i) => b === entryA.secret[i]))
        assert.equal(batch[2].senderJid, entryA.senderJid)

        const entryC = { secret: new Uint8Array([9, 10]), senderJid: 'carol@s.whatsapp.net' }
        await secretStore.setBatch([{ messageId: 'msg-3', entry: entryC }])
        const got3 = await secretStore.get('msg-3', now)
        assert.ok(
            got3 &&
                got3.secret.length === entryC.secret.length &&
                got3.secret.every((b, i) => b === entryC.secret[i])
        )
        assert.equal(got3.senderJid, entryC.senderJid)

        assert.equal(await secretStore.cleanupExpired(now), 0)
        await secretStore.clear()
        assert.equal(await secretStore.get('msg-1', now), null)
    })

    it('signal: prekey generation mark-uploaded and consume', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const sessionId = nextSessionId('signal-prekeys')
        const preKey = store.stores.preKey(sessionId)
        await preKey.clear()

        const generated = await preKey.getOrGenPreKeys(2, (keyId) => ({
            keyId,
            keyPair: {
                pubKey: new Uint8Array(33).fill(keyId % 255),
                privKey: new Uint8Array(32).fill((keyId + 1) % 255)
            },
            uploaded: false
        }))
        assert.equal(generated.length, 2)

        await preKey.markKeyAsUploaded(generated[0].keyId)
        const uploadedRecord = await preKey.getPreKeyById(generated[0].keyId)
        assert.ok(uploadedRecord)
        assert.equal(uploadedRecord.uploaded, true)

        const consumed = await preKey.consumePreKeyById(generated[0].keyId)
        assert.ok(consumed)
        assert.equal(consumed.keyId, generated[0].keyId)
        assert.equal(await preKey.getPreKeyById(generated[0].keyId), null)

        await preKey.clear()
    })

    it('auth: saves and loads optional credential fields', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const sessionId = nextSessionId('auth-optional')
        const auth = store.stores.auth(sessionId)
        await auth.clear()

        const creds = {
            noiseKeyPair: {
                pubKey: new Uint8Array(32).fill(1),
                privKey: new Uint8Array(32).fill(2)
            },
            registrationInfo: {
                registrationId: 54321,
                identityKeyPair: {
                    pubKey: new Uint8Array(33).fill(3),
                    privKey: new Uint8Array(32).fill(4)
                }
            },
            signedPreKey: {
                keyId: 9,
                keyPair: {
                    pubKey: new Uint8Array(33).fill(5),
                    privKey: new Uint8Array(32).fill(6)
                },
                signature: new Uint8Array(64).fill(7),
                uploaded: false
            },
            advSecretKey: new Uint8Array(32).fill(8),
            meJid: 'me@s.whatsapp.net',
            meLid: '12345@lid',
            meDisplayName: 'Zapo User',
            companionEncStatic: new Uint8Array([10, 11, 12]),
            platform: 'android',
            serverStaticKey: new Uint8Array([13, 14, 15]),
            serverStaticPqKey: new Uint8Array(800).fill(18),
            serverHasPreKeys: true,
            routingInfo: new Uint8Array([16, 17]),
            lastSuccessTs: 99_001,
            propsVersion: 7,
            abPropsVersion: 8,
            connectionLocation: 'br',
            accountCreationTs: 88_002,
            advAccountType: proto.ADVEncryptionType.HOSTED
        }

        await auth.save(creds)
        const loaded = await auth.load()
        assert.ok(loaded)
        assert.equal(loaded.meJid, creds.meJid)
        assert.equal(loaded.meLid, creds.meLid)
        assert.equal(loaded.meDisplayName, creds.meDisplayName)
        assert.equal(loaded.platform, creds.platform)
        assert.equal(loaded.serverHasPreKeys, true)
        assert.deepEqual(Array.from(loaded.routingInfo ?? []), [16, 17])
        assert.equal(loaded.propsVersion, 7)
        assert.equal(loaded.abPropsVersion, 8)
        assert.equal(loaded.connectionLocation, 'br')
        assert.equal(loaded.accountCreationTs, 88_002)
        assert.equal(loaded.advAccountType, proto.ADVEncryptionType.HOSTED)
        assert.deepEqual(Array.from(loaded.serverStaticKey ?? []), [13, 14, 15])
        assert.deepEqual(
            Array.from(loaded.serverStaticPqKey ?? []),
            Array.from(creds.serverStaticPqKey)
        )

        await auth.save({ ...creds, serverStaticPqKey: undefined })
        const replaced = await auth.load()
        assert.ok(replaced)
        assert.equal(replaced.serverStaticPqKey, undefined)
        assert.deepEqual(Array.from(replaced.serverStaticKey ?? []), [13, 14, 15])

        await auth.clear()
    })

    it('retry: updateOutboundMessageState and deleteOutboundMessage', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const sessionId = nextSessionId('retry-update')
        const retry = store.caches.retry(sessionId)
        await retry.clear()

        const now = Date.now()
        const expiresAtMs = now + 120_000
        await retry.upsertOutboundMessage({
            messageId: 'retry-update-1',
            toJid: 'to@s.whatsapp.net',
            replayMode: 'plaintext',
            replayPayload: new Uint8Array([31, 32]),
            state: 'pending',
            updatedAtMs: now,
            expiresAtMs
        })

        await retry.updateOutboundMessageState('retry-update-1', 'delivered', now + 5, expiresAtMs)
        const updated = await retry.getOutboundMessage('retry-update-1')
        assert.ok(updated)
        assert.equal(updated.state, 'delivered')
        assert.equal(updated.updatedAtMs, now + 5)

        const deleted = await retry.deleteOutboundMessage('retry-update-1')
        assert.equal(deleted, 1)
        assert.equal(await retry.getOutboundMessage('retry-update-1'), null)

        await retry.clear()
    })

    it('sender-key: upsert batch, lookup and forget by participant', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const sessionId = nextSessionId('sender-key')
        const senderKey = store.stores.senderKey(sessionId)
        await senderKey.clear()

        const senderA = { user: '11111', server: 's.whatsapp.net', device: 1 } as const
        const senderB = { user: '22222', server: 's.whatsapp.net', device: 2 } as const
        const groupId = 'group-1@g.us'
        const now = Date.now()

        await senderKey.upsertSenderKey({
            groupId,
            sender: senderA,
            keyId: 10,
            iteration: 1,
            chainKey: new Uint8Array(32).fill(1),
            signingPublicKey: new Uint8Array(32).fill(2),
            signingPrivateKey: new Uint8Array(32).fill(3)
        })
        await senderKey.upsertSenderKey({
            groupId,
            sender: senderB,
            keyId: 11,
            iteration: 1,
            chainKey: new Uint8Array(32).fill(4),
            signingPublicKey: new Uint8Array(32).fill(5),
            signingPrivateKey: new Uint8Array(32).fill(6)
        })

        await senderKey.upsertSenderKeyDistribution({
            groupId,
            sender: senderA,
            keyId: 10,
            timestampMs: now
        })
        await senderKey.upsertSenderKeyDistributions([
            {
                groupId,
                sender: senderB,
                keyId: 11,
                timestampMs: now + 1
            }
        ])

        const groupList = await senderKey.getGroupSenderKeyList(groupId)
        assert.equal(groupList.skList.length, 2)
        assert.equal(groupList.skDistribList.length, 2)

        const senderAKey = await senderKey.getDeviceSenderKey(groupId, senderA)
        assert.ok(senderAKey)
        assert.equal(senderAKey.keyId, 10)

        const distributions = await senderKey.getDeviceSenderKeyDistributions(groupId, [
            senderA,
            { user: '99999', server: 's.whatsapp.net', device: 9 }
        ])
        assert.equal(distributions.length, 2)
        assert.equal(distributions[0]?.keyId, 10)
        assert.equal(distributions[1], null)

        const forgotten = await senderKey.markForgetSenderKey(groupId, [senderA])
        assert.ok(forgotten >= 1)
        assert.equal(await senderKey.getDeviceSenderKey(groupId, senderA), null)
        assert.ok(await senderKey.getDeviceSenderKey(groupId, senderB))

        await senderKey.clear()
    })

    it('signal: signed prekey and meta snapshot', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const sessionId = nextSessionId('signal-meta')
        const signal = store.stores.signal(sessionId)
        const preKey = store.stores.preKey(sessionId)
        await signal.clear()

        await signal.setSignedPreKey({
            keyId: 21,
            keyPair: {
                pubKey: new Uint8Array(33).fill(9),
                privKey: new Uint8Array(32).fill(10)
            },
            signature: new Uint8Array(64).fill(11),
            uploaded: true
        })
        await signal.setSignedPreKeyRotationTs(123_456)
        await preKey.setServerHasPreKeys(true)

        const byId = await signal.getSignedPreKeyById(21)
        assert.ok(byId)
        assert.equal(byId.keyId, 21)
        assert.equal(byId.uploaded, true)
        assert.equal(await signal.getSignedPreKeyRotationTs(), 123_456)
        assert.equal(await preKey.getServerHasPreKeys(), true)

        const signedPreKey = await signal.getSignedPreKey()
        const signedPreKeyRotationTs = await signal.getSignedPreKeyRotationTs()
        const serverHasPreKeys = await preKey.getServerHasPreKeys()
        assert.equal(serverHasPreKeys, true)
        assert.equal(signedPreKeyRotationTs, 123_456)
        assert.equal(signedPreKey?.keyId, 21)

        await signal.clear()
    })

    it('signal: getPreKeysById preserves order and missing entries', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const sessionId = nextSessionId('signal-prekeys-order')
        const preKey = store.stores.preKey(sessionId)
        await preKey.clear()

        await preKey.putPreKey({
            keyId: 1,
            keyPair: {
                pubKey: new Uint8Array(33).fill(1),
                privKey: new Uint8Array(32).fill(2)
            },
            uploaded: false
        })
        await preKey.putPreKey({
            keyId: 3,
            keyPair: {
                pubKey: new Uint8Array(33).fill(3),
                privKey: new Uint8Array(32).fill(4)
            },
            uploaded: false
        })

        const records = await preKey.getPreKeysById([3, 2, 1, 3])
        assert.equal(records.length, 4)
        assert.equal(records[0]?.keyId, 3)
        assert.equal(records[1], null)
        assert.equal(records[2]?.keyId, 1)
        assert.equal(records[3]?.keyId, 3)

        await preKey.clear()
    })

    it('appstate: exportData returns keys and collections snapshot', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const sessionId = nextSessionId('appstate-export')
        const appState = store.stores.appState(sessionId)
        await appState.clear()

        await appState.upsertSyncKeys([
            {
                keyId: new Uint8Array([1, 1, 1, 1]),
                keyData: new Uint8Array([9, 9, 9, 9]),
                timestamp: 111
            },
            {
                keyId: new Uint8Array([2, 2, 2, 2]),
                keyData: new Uint8Array([8, 8, 8, 8]),
                timestamp: 222
            }
        ])

        await appState.setCollectionStates([
            {
                collection: WA_APP_STATE_COLLECTIONS.REGULAR,
                version: 3,
                hash: new Uint8Array([1, 1, 1]),
                indexValueMap: new Map<string, Uint8Array>([['aa', new Uint8Array([9])]])
            },
            {
                collection: WA_APP_STATE_COLLECTIONS.CRITICAL_BLOCK,
                version: 4,
                hash: new Uint8Array([2, 2, 2]),
                indexValueMap: new Map<string, Uint8Array>([['bb', new Uint8Array([8])]])
            }
        ])

        const exported = await appState.exportData()
        assert.equal(exported.keys.length, 2)
        assert.equal(exported.collections[WA_APP_STATE_COLLECTIONS.REGULAR]?.version, 3)
        assert.deepEqual(
            Array.from(exported.collections[WA_APP_STATE_COLLECTIONS.REGULAR]?.hash ?? []),
            [1, 1, 1]
        )
        assert.deepEqual(
            Array.from(
                exported.collections[WA_APP_STATE_COLLECTIONS.REGULAR]?.indexValueMap.aa ??
                    new Uint8Array()
            ),
            [9]
        )
        assert.equal(exported.collections[WA_APP_STATE_COLLECTIONS.CRITICAL_BLOCK]?.version, 4)

        await appState.clear()
    })

    it('messages: binary payload roundtrip', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const sessionId = nextSessionId('messages-binary')
        const messages = store.stores.messages(sessionId)
        await messages.clear()

        await messages.upsert({
            id: 'bin-msg-1',
            threadJid: 'thread-bin@s.whatsapp.net',
            senderJid: 'alice@s.whatsapp.net',
            participantJid: 'alice:1@s.whatsapp.net',
            fromMe: false,
            timestampMs: 4_321,
            messageBytes: new Uint8Array([4, 5, 6, 7])
        })

        const loaded = await messages.getById('bin-msg-1')
        assert.ok(loaded)
        assert.equal(loaded.senderJid, 'alice@s.whatsapp.net')
        assert.equal(loaded.participantJid, 'alice:1@s.whatsapp.net')
        assert.deepEqual(Array.from(loaded.messageBytes ?? []), [4, 5, 6, 7])

        const listed = await messages.listByThread('thread-bin@s.whatsapp.net')
        assert.equal(listed.length, 1)
        assert.equal(listed[0].id, 'bin-msg-1')

        await messages.clear()
    })

    it('messages: upsert same id can move message across threads', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const sessionId = nextSessionId('messages-move')
        const messages = store.stores.messages(sessionId)
        await messages.clear()

        await messages.upsert({
            id: 'move-msg-1',
            threadJid: 'thread-a@s.whatsapp.net',
            fromMe: true,
            timestampMs: 1_000
        })
        await messages.upsert({
            id: 'move-msg-1',
            threadJid: 'thread-b@s.whatsapp.net',
            fromMe: false,
            timestampMs: 2_000
        })

        const loaded = await messages.getById('move-msg-1')
        assert.ok(loaded)
        assert.equal(loaded.threadJid, 'thread-b@s.whatsapp.net')
        assert.equal(loaded.fromMe, false)
        assert.equal(loaded.timestampMs, 2_000)

        const listA = await messages.listByThread('thread-a@s.whatsapp.net')
        const listB = await messages.listByThread('thread-b@s.whatsapp.net')
        assert.equal(listA.length, 0)
        assert.equal(listB.length, 1)
        assert.equal(listB[0].id, 'move-msg-1')

        await messages.clear()
    })

    it('retry: requester status is null when no eligible requesters', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const sessionId = nextSessionId('retry-no-eligible')
        const retry = store.caches.retry(sessionId)
        await retry.clear()

        const now = Date.now()
        const expiresAtMs = now + 60_000
        await retry.upsertOutboundMessage({
            messageId: 'retry-no-eligible-1',
            toJid: 'to@s.whatsapp.net',
            replayMode: 'plaintext',
            replayPayload: new Uint8Array([1]),
            state: 'pending',
            updatedAtMs: now,
            expiresAtMs
        })

        const status = await retry.getOutboundRequesterStatus(
            'retry-no-eligible-1',
            'dev1@s.whatsapp.net'
        )
        assert.equal(status, null)

        await retry.markOutboundRequesterDelivered(
            'retry-no-eligible-1',
            'dev1@s.whatsapp.net',
            now + 1,
            expiresAtMs
        )
        const afterMark = await retry.getOutboundRequesterStatus(
            'retry-no-eligible-1',
            'dev1@s.whatsapp.net'
        )
        assert.equal(afterMark, null)

        await retry.clear()
    })

    it('signal: remote identities batch roundtrip keeps order and nulls', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const sessionId = nextSessionId('signal-identities')
        const identity = store.stores.identity(sessionId)
        await identity.clear()

        const addressA = { user: '11111', server: 's.whatsapp.net', device: 1 } as const
        const addressB = { user: '22222', server: 's.whatsapp.net', device: 2 } as const
        const missing = { user: '99999', server: 's.whatsapp.net', device: 9 } as const

        await identity.setRemoteIdentities([
            { address: addressA, identityKey: new Uint8Array([1, 2, 3]) },
            { address: addressB, identityKey: new Uint8Array([4, 5, 6]) }
        ])

        const single = await identity.getRemoteIdentity(addressA)
        assert.deepEqual(Array.from(single ?? []), [1, 2, 3])

        const batch = await identity.getRemoteIdentities([addressB, missing, addressA])
        assert.equal(batch.length, 3)
        assert.deepEqual(Array.from(batch[0] ?? []), [4, 5, 6])
        assert.equal(batch[1], null)
        assert.deepEqual(Array.from(batch[2] ?? []), [1, 2, 3])

        await identity.clear()
    })

    it('sender-key: deleteDeviceSenderKey without group clears all groups for sender', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const sessionId = nextSessionId('sender-key-delete-all')
        const senderKey = store.stores.senderKey(sessionId)
        await senderKey.clear()

        const senderA = { user: '11111', server: 's.whatsapp.net', device: 1 } as const
        const senderB = { user: '22222', server: 's.whatsapp.net', device: 1 } as const
        const groupA = 'group-a@g.us'
        const groupB = 'group-b@g.us'
        const now = Date.now()

        await senderKey.upsertSenderKey({
            groupId: groupA,
            sender: senderA,
            keyId: 1,
            iteration: 1,
            chainKey: new Uint8Array(32).fill(1),
            signingPublicKey: new Uint8Array(32).fill(2),
            signingPrivateKey: new Uint8Array(32).fill(3)
        })
        await senderKey.upsertSenderKey({
            groupId: groupB,
            sender: senderA,
            keyId: 2,
            iteration: 1,
            chainKey: new Uint8Array(32).fill(4),
            signingPublicKey: new Uint8Array(32).fill(5),
            signingPrivateKey: new Uint8Array(32).fill(6)
        })
        await senderKey.upsertSenderKey({
            groupId: groupA,
            sender: senderB,
            keyId: 3,
            iteration: 1,
            chainKey: new Uint8Array(32).fill(7),
            signingPublicKey: new Uint8Array(32).fill(8),
            signingPrivateKey: new Uint8Array(32).fill(9)
        })

        await senderKey.upsertSenderKeyDistribution({
            groupId: groupA,
            sender: senderA,
            keyId: 1,
            timestampMs: now
        })
        await senderKey.upsertSenderKeyDistribution({
            groupId: groupB,
            sender: senderA,
            keyId: 2,
            timestampMs: now + 1
        })

        const deleted = await senderKey.deleteDeviceSenderKey(senderA)
        assert.ok(deleted >= 3)
        assert.equal(await senderKey.getDeviceSenderKey(groupA, senderA), null)
        assert.equal(await senderKey.getDeviceSenderKey(groupB, senderA), null)
        assert.ok(await senderKey.getDeviceSenderKey(groupA, senderB))

        await senderKey.clear()
    })

    it('signal: session lifecycle and batch queries', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const sessionId = nextSessionId('signal-sessions')
        const session = store.stores.session(sessionId)
        await session.clear()

        const addressA = makeAddress('11111', 1)
        const addressB = makeAddress('22222', 2)
        const addressC = makeAddress('33333', 3)
        const sessionA = await makeSessionRecord(1)
        const sessionB = await makeSessionRecord(2)

        assert.equal(await session.hasSession(addressA), false)
        await session.setSession(addressA, sessionA)
        await session.setSessionsBatch([{ address: addressB, session: sessionB }])

        const hasBatch = await session.hasSessions([addressA, addressB, addressC])
        assert.deepEqual(hasBatch, [true, true, false])

        const sessionsBatch = await session.getSessionsBatch([addressB, addressC, addressA])
        assert.equal(sessionsBatch[0]?.local.regId, sessionB.local.regId)
        assert.equal(sessionsBatch[1], null)
        assert.equal(sessionsBatch[2]?.local.regId, sessionA.local.regId)

        await session.deleteSession(addressA)
        assert.equal(await session.hasSession(addressA), false)

        await session.clear()
    })

    it('appstate: updating same collection replaces previous index entries', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const sessionId = nextSessionId('appstate-overwrite')
        const appState = store.stores.appState(sessionId)
        await appState.clear()

        const collection = WA_APP_STATE_COLLECTIONS.REGULAR_HIGH
        await appState.setCollectionStates([
            {
                collection,
                version: 1,
                hash: new Uint8Array([1]),
                indexValueMap: new Map<string, Uint8Array>([
                    ['aa', new Uint8Array([1])],
                    ['bb', new Uint8Array([2])]
                ])
            }
        ])
        await appState.setCollectionStates([
            {
                collection,
                version: 2,
                hash: new Uint8Array([2]),
                indexValueMap: new Map<string, Uint8Array>([['cc', new Uint8Array([3])]])
            }
        ])

        const state = await appState.getCollectionState(collection)
        assert.equal(state.version, 2)
        assert.equal(state.indexValueMap.size, 1)
        assert.equal(state.indexValueMap.has('aa'), false)
        assert.deepEqual(Array.from(state.indexValueMap.get('cc') ?? []), [3])

        await appState.clear()
    })

    it('retry: inbound counters are isolated by message and requester', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const sessionId = nextSessionId('retry-inbound-isolation')
        const retry = store.caches.retry(sessionId)
        await retry.clear()

        const now = Date.now()
        const expiresAtMs = now + 60_000
        assert.equal(await retry.incrementInboundCounter('msg-1', 'dev-a', now, expiresAtMs), 1)
        assert.equal(await retry.incrementInboundCounter('msg-1', 'dev-a', now, expiresAtMs), 2)
        assert.equal(await retry.incrementInboundCounter('msg-1', 'dev-b', now, expiresAtMs), 1)
        assert.equal(await retry.incrementInboundCounter('msg-2', 'dev-a', now, expiresAtMs), 1)

        await retry.clear()
    })

    it('sender-key: deleteDeviceSenderKey with group keeps other groups', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const sessionId = nextSessionId('sender-key-delete-group')
        const senderKey = store.stores.senderKey(sessionId)
        await senderKey.clear()

        const sender = { user: '11111', server: 's.whatsapp.net', device: 1 } as const
        await senderKey.upsertSenderKey({
            groupId: 'group-a@g.us',
            sender,
            keyId: 1,
            iteration: 1,
            chainKey: new Uint8Array(32).fill(1),
            signingPublicKey: new Uint8Array(32).fill(2),
            signingPrivateKey: new Uint8Array(32).fill(3)
        })
        await senderKey.upsertSenderKey({
            groupId: 'group-b@g.us',
            sender,
            keyId: 2,
            iteration: 1,
            chainKey: new Uint8Array(32).fill(4),
            signingPublicKey: new Uint8Array(32).fill(5),
            signingPrivateKey: new Uint8Array(32).fill(6)
        })

        const deleted = await senderKey.deleteDeviceSenderKey(sender, 'group-a@g.us')
        assert.ok(deleted >= 1)
        assert.equal(await senderKey.getDeviceSenderKey('group-a@g.us', sender), null)
        assert.ok(await senderKey.getDeviceSenderKey('group-b@g.us', sender))

        await senderKey.clear()
    })

    it('contacts: a null username deletes the stored one', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const contacts = store.stores.contacts(nextSessionId('contacts-username'))
        await contacts.clear()

        await contacts.upsert({
            jid: '1@lid',
            pushName: 'Alice',
            username: 'alice',
            lastUpdatedMs: 1_000
        })
        await contacts.upsert({ jid: '1@lid', lastUpdatedMs: 2_000 })
        assert.equal((await contacts.getByJid('1@lid'))?.username, 'alice')

        await contacts.upsert({ jid: '1@lid', username: null, lastUpdatedMs: 3_000 })
        const cleared = await contacts.getByJid('1@lid')
        assert.ok(cleared)
        assert.equal(cleared.username, undefined)
        assert.equal(cleared.pushName, 'Alice')

        await contacts.upsertBatch([
            { jid: '1@lid', username: 'alice2', lastUpdatedMs: 4_000 },
            { jid: '2@lid', username: null, lastUpdatedMs: 4_000 }
        ])
        assert.equal((await contacts.getByJid('1@lid'))?.username, 'alice2')
        assert.equal((await contacts.getByJid('2@lid'))?.username, undefined)

        await contacts.upsertBatch([{ jid: '1@lid', username: null, lastUpdatedMs: 5_000 }])
        assert.equal((await contacts.getByJid('1@lid'))?.username, undefined)

        await contacts.clear()
    })

    it('contacts: upsertBatch updates records and delete missing returns zero', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const sessionId = nextSessionId('contacts-batch')
        const contacts = store.stores.contacts(sessionId)
        await contacts.clear()

        await contacts.upsertBatch([
            {
                jid: 'a@s.whatsapp.net',
                displayName: 'Alice',
                lastUpdatedMs: 1_000
            },
            {
                jid: 'b@s.whatsapp.net',
                displayName: 'Bob',
                lastUpdatedMs: 1_000
            }
        ])
        await contacts.upsertBatch([
            {
                jid: 'a@s.whatsapp.net',
                phoneNumber: '551100000001',
                lastUpdatedMs: 2_000
            }
        ])

        const alice = await contacts.getByJid('a@s.whatsapp.net')
        assert.ok(alice)
        assert.equal(alice.displayName, 'Alice')
        assert.equal(alice.phoneNumber, '551100000001')
        assert.equal(alice.lastUpdatedMs, 2_000)

        assert.equal(await contacts.deleteByJid('missing@s.whatsapp.net'), 0)
        await contacts.clear()
    })

    it('threads: list respects limit and delete missing returns zero', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const sessionId = nextSessionId('threads-limit')
        const threads = store.stores.threads(sessionId)
        await threads.clear()

        await threads.upsertBatch([
            { jid: 'thread-1@s.whatsapp.net', name: 'Thread 1' },
            { jid: 'thread-2@s.whatsapp.net', name: 'Thread 2' },
            { jid: 'thread-3@s.whatsapp.net', name: 'Thread 3' }
        ])

        const limited = await threads.list(2)
        assert.equal(limited.length, 2)
        assert.equal(await threads.deleteByJid('missing@s.whatsapp.net'), 0)

        await threads.clear()
    })

    it('appstate: getSyncKeyDataBatch preserves duplicates and missing keys', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const sessionId = nextSessionId('appstate-batch-keys')
        const appState = store.stores.appState(sessionId)
        await appState.clear()

        const keyA = new Uint8Array([1, 1, 1, 1])
        const keyB = new Uint8Array([2, 2, 2, 2])
        const dataA = new Uint8Array([9, 9])
        const dataB = new Uint8Array([8, 8])
        await appState.upsertSyncKeys([
            { keyId: keyA, keyData: dataA, timestamp: 10 },
            { keyId: keyB, keyData: dataB, timestamp: 20 }
        ])

        const resolved = await appState.getSyncKeyDataBatch([keyB, new Uint8Array([7]), keyA, keyB])
        assert.equal(resolved.length, 4)
        assert.deepEqual(Array.from(resolved[0] ?? []), [8, 8])
        assert.equal(resolved[1], null)
        assert.deepEqual(Array.from(resolved[2] ?? []), [9, 9])
        assert.deepEqual(Array.from(resolved[3] ?? []), [8, 8])

        await appState.clear()
    })

    it('signal: markKeyAsUploaded rejects out-of-bound key id', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const sessionId = nextSessionId('signal-upload-boundary')
        const preKey = store.stores.preKey(sessionId)
        await preKey.clear()

        await preKey.putPreKey({
            keyId: 1,
            keyPair: {
                pubKey: new Uint8Array(33).fill(1),
                privKey: new Uint8Array(32).fill(2)
            },
            uploaded: false
        })

        await assert.rejects(async () => preKey.markKeyAsUploaded(9_999), /out of boundary/)

        await preKey.clear()
    })

    it('messages: listByThread limit keeps newest ordering', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const sessionId = nextSessionId('messages-limit')
        const messages = store.stores.messages(sessionId)
        await messages.clear()

        await messages.upsertBatch([
            {
                id: 'limit-msg-1',
                threadJid: 'limit-thread@s.whatsapp.net',
                fromMe: true,
                timestampMs: 1_000
            },
            {
                id: 'limit-msg-2',
                threadJid: 'limit-thread@s.whatsapp.net',
                fromMe: true,
                timestampMs: 2_000
            },
            {
                id: 'limit-msg-3',
                threadJid: 'limit-thread@s.whatsapp.net',
                fromMe: true,
                timestampMs: 3_000
            }
        ])

        const limited = await messages.listByThread('limit-thread@s.whatsapp.net', 2)
        assert.equal(limited.length, 2)
        assert.equal(limited[0]?.id, 'limit-msg-3')
        assert.equal(limited[1]?.id, 'limit-msg-2')

        await messages.clear()
    })

    it('contacts: records are isolated by session id', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const sessionA = nextSessionId('contacts-session-a')
        const sessionB = nextSessionId('contacts-session-b')
        const contactsA = store.stores.contacts(sessionA)
        const contactsB = store.stores.contacts(sessionB)
        await Promise.all([contactsA.clear(), contactsB.clear()])

        await contactsA.upsert({
            jid: 'iso@s.whatsapp.net',
            displayName: 'Isolated',
            lastUpdatedMs: 1_000
        })

        assert.ok(await contactsA.getByJid('iso@s.whatsapp.net'))
        assert.equal(await contactsB.getByJid('iso@s.whatsapp.net'), null)

        await Promise.all([contactsA.clear(), contactsB.clear()])
    })

    it('appstate: getCollectionStates keeps requested order', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const sessionId = nextSessionId('appstate-collections-order')
        const appState = store.stores.appState(sessionId)
        await appState.clear()

        await appState.setCollectionStates([
            {
                collection: WA_APP_STATE_COLLECTIONS.REGULAR,
                version: 11,
                hash: new Uint8Array([1, 1]),
                indexValueMap: new Map<string, Uint8Array>([['ra', new Uint8Array([1])]])
            },
            {
                collection: WA_APP_STATE_COLLECTIONS.CRITICAL_UNBLOCK_LOW,
                version: 22,
                hash: new Uint8Array([2, 2]),
                indexValueMap: new Map<string, Uint8Array>([['cb', new Uint8Array([2])]])
            }
        ])

        const states = await appState.getCollectionStates([
            WA_APP_STATE_COLLECTIONS.CRITICAL_UNBLOCK_LOW,
            WA_APP_STATE_COLLECTIONS.REGULAR
        ])
        assert.equal(states.length, 2)
        assert.equal(states[0].version, 22)
        assert.deepEqual(Array.from(states[0].hash), [2, 2])
        assert.equal(states[1].version, 11)
        assert.deepEqual(Array.from(states[1].hash), [1, 1])

        await appState.clear()
    })

    it('signal: getSession returns null for missing and value for existing', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const sessionId = nextSessionId('signal-get-session')
        const session = store.stores.session(sessionId)
        await session.clear()

        const addressA = makeAddress('77777', 1)
        const addressMissing = makeAddress('88888', 2)
        const record = await makeSessionRecord(7)
        await session.setSession(addressA, record)

        const loaded = await session.getSession(addressA)
        assert.ok(loaded)
        assert.equal(loaded.local.regId, record.local.regId)
        assert.equal(await session.getSession(addressMissing), null)

        await session.clear()
    })
})

describe('store-redis storeTtlMs', { timeout: 60_000 }, () => {
    const TTL = 5_000
    let redis: Redis | undefined
    let store: WaRedisStoreResult | undefined

    before(async () => {
        if (!host || !port) return
        redis = new Redis({ host, port: Number(port) })
        store = createRedisStore({
            redis,
            storeTtlMs: {
                messagesMs: TTL,
                preKeyMs: TTL,
                signalMs: TTL,
                appStateMs: TTL
            }
        })
    })

    after(async () => {
        if (store) await store.destroy()
        if (redis) await redis.quit()
    })

    it('data store expires written keys after the configured TTL window', async (t) => {
        if (!store || !redis) return t.skip('ZAPO_TEST_REDIS_* not set')

        const sessionId = nextSessionId('ttl-messages')
        const messages = store.stores.messages(sessionId)
        await messages.clear()

        await messages.upsert({
            id: 'ttl-msg-1',
            threadJid: 'ttl-thread@s.whatsapp.net',
            fromMe: true,
            timestampMs: 1_000,
            messageBytes: new Uint8Array([1, 2, 3])
        })

        const msgPttl = await redis.pttl(`msg:${sessionId}:ttl-msg-1`)
        assert.ok(msgPttl > 0 && msgPttl <= TTL, `msg pttl out of range: ${msgPttl}`)
        const binPttl = await redis.pttl(`msg:${sessionId}:ttl-msg-1:message_bytes`)
        assert.ok(binPttl > 0 && binPttl <= TTL, `bin pttl out of range: ${binPttl}`)
        const idxPttl = await redis.pttl(`msg:idx:${sessionId}:ttl-thread@s.whatsapp.net`)
        assert.ok(idxPttl > 0 && idxPttl <= TTL, `idx pttl out of range: ${idxPttl}`)

        await messages.clear()
    })

    it('crypto store refreshes TTL on read so an active session stays alive', async (t) => {
        if (!store || !redis) return t.skip('ZAPO_TEST_REDIS_* not set')

        const sessionId = nextSessionId('ttl-signal')
        const signal = store.stores.signal(sessionId)
        await signal.clear()

        await signal.setRegistrationInfo({
            registrationId: 7,
            identityKeyPair: {
                pubKey: new Uint8Array(33).fill(1),
                privKey: new Uint8Array(32).fill(2)
            }
        })

        const regKey = `signal:reg:${sessionId}`
        const afterWrite = await redis.pttl(regKey)
        assert.ok(afterWrite > 0 && afterWrite <= TTL, `reg pttl out of range: ${afterWrite}`)

        await new Promise((resolve) => setTimeout(resolve, 400))
        const beforeRead = await redis.pttl(regKey)
        const loaded = await signal.getRegistrationInfo()
        assert.ok(loaded)
        assert.equal(loaded.registrationId, 7)
        const afterRead = await redis.pttl(regKey)
        assert.ok(
            afterRead > beforeRead,
            `read did not refresh TTL: before=${beforeRead} after=${afterRead}`
        )

        await signal.clear()
    })

    it('kyber last-resort reads keep the lookup index alive with the key', async (t) => {
        if (!store || !redis) return t.skip('ZAPO_TEST_REDIS_* not set')

        const sessionId = nextSessionId('ttl-kyber')
        const preKey = store.stores.preKey(sessionId)
        assert.ok(hasPqPreKeyStore(preKey))
        await preKey.putKyberPreKeys([kyberRecord(20, true)])

        const indexKey = `signal:kyberlr:${sessionId}`
        await new Promise((resolve) => setTimeout(resolve, 400))
        const beforeRead = await redis.pttl(indexKey)
        assert.ok(beforeRead > 0 && beforeRead < TTL, `index pttl out of range: ${beforeRead}`)

        assert.equal((await preKey.getKyberPreKeyById(20))?.keyId, 20)
        const afterGet = await redis.pttl(indexKey)
        assert.ok(afterGet > beforeRead, `get did not refresh the index: ${beforeRead} ${afterGet}`)

        await new Promise((resolve) => setTimeout(resolve, 400))
        const beforeConsume = await redis.pttl(indexKey)
        assert.equal((await preKey.consumeKyberPreKeyById(20))?.keyId, 20)
        const afterConsume = await redis.pttl(indexKey)
        assert.ok(
            afterConsume > beforeConsume,
            `consume did not refresh the index: ${beforeConsume} ${afterConsume}`
        )

        await preKey.clear()
    })

    it('kyber latest last-resort lookup skips index entries whose key expired', async (t) => {
        if (!store || !redis) return t.skip('ZAPO_TEST_REDIS_* not set')

        const sessionId = nextSessionId('stale-kyber')
        const preKey = store.stores.preKey(sessionId)
        assert.ok(hasPqPreKeyStore(preKey))
        await preKey.putKyberPreKeys([kyberRecord(5, true), kyberRecord(9, true)])
        await redis.del(`signal:kyberprekey:${sessionId}:9`)

        assert.equal((await preKey.getLatestKyberLastResortKey())?.keyId, 5)

        await preKey.clear()
    })

    it('auth keys never receive a TTL even when storeTtlMs is set', async (t) => {
        if (!store || !redis) return t.skip('ZAPO_TEST_REDIS_* not set')

        const sessionId = nextSessionId('ttl-auth')
        const auth = store.stores.auth(sessionId)
        await auth.clear()

        await auth.save({
            noiseKeyPair: { pubKey: new Uint8Array(32), privKey: new Uint8Array(32) },
            registrationInfo: {
                registrationId: 1,
                identityKeyPair: { pubKey: new Uint8Array(33), privKey: new Uint8Array(32) }
            },
            signedPreKey: {
                keyId: 1,
                keyPair: { pubKey: new Uint8Array(33), privKey: new Uint8Array(32) },
                signature: new Uint8Array(64),
                uploaded: false
            },
            advSecretKey: new Uint8Array(32)
        })

        assert.equal(await redis.pttl(`auth:${sessionId}`), -1)
        assert.equal(await redis.pttl(`auth:${sessionId}:noise_pub_key`), -1)

        await auth.clear()
    })

    it('rejects a non-positive ttlMs at store construction', (t) => {
        if (!store || !redis) return t.skip('ZAPO_TEST_REDIS_* not set')
        const reused = redis
        assert.throws(
            () =>
                createRedisStore({
                    redis: reused,
                    storeTtlMs: { messagesMs: 0 }
                }).stores.messages('x'),
            /ttlMs must be a positive integer/
        )
    })

    it('signal: kyber prekeys, id reservation and migrated flag', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const preKey = store.stores.preKey(`kyber-${Date.now()}`)
        assert.ok(hasPqPreKeyStore(preKey))
        const kyberKey = (keyId: number, lastResort: boolean) => ({
            keyId,
            keyPair: {
                pubKey: new Uint8Array(1568).fill(keyId & 0xff),
                privKey: new Uint8Array(3266).fill(7)
            },
            signature: new Uint8Array(64).fill(3),
            lastResort
        })

        const sameKey = (
            actual: Awaited<ReturnType<typeof preKey.getKyberPreKeyById>>,
            expected: ReturnType<typeof kyberKey>
        ) => {
            assert.ok(actual)
            assert.equal(actual.keyId, expected.keyId)
            assert.equal(actual.lastResort, expected.lastResort)
            for (const field of ['pubKey', 'privKey'] as const) {
                assert.ok(Buffer.from(actual.keyPair[field]).equals(expected.keyPair[field]))
            }
            assert.ok(Buffer.from(actual.signature).equals(expected.signature))
        }

        assert.equal(await preKey.reserveKyberPreKeyIds(201), 1)
        assert.equal(await preKey.reserveKyberPreKeyIds(10), 202)
        assert.equal(await preKey.reserveKyberPreKeyIds(16_777_215 - 212), 212)
        assert.equal(await preKey.reserveKyberPreKeyIds(2), 0)
        assert.equal(await preKey.reserveKyberPreKeyIds(1), 2)

        assert.equal(await preKey.getLatestKyberLastResortKey(), null)
        await preKey.putKyberPreKeys([kyberKey(5, true), kyberKey(9, true), kyberKey(7, false)])
        sameKey(await preKey.getKyberPreKeyById(7), kyberKey(7, false))
        sameKey(await preKey.getKyberPreKeyById(9), kyberKey(9, true))
        assert.equal(await preKey.getKyberPreKeyById(8), null)
        assert.equal((await preKey.getLatestKyberLastResortKey())?.keyId, 9)

        sameKey(await preKey.consumeKyberPreKeyById(7), kyberKey(7, false))
        assert.equal(await preKey.getKyberPreKeyById(7), null)
        sameKey(await preKey.consumeKyberPreKeyById(9), kyberKey(9, true))
        sameKey(await preKey.getKyberPreKeyById(9), kyberKey(9, true))
        assert.equal(await preKey.consumeKyberPreKeyById(404), null)

        await preKey.removeKyberPreKeys([9, 404])
        await preKey.removeKyberPreKeys([])
        assert.equal(await preKey.getKyberPreKeyById(9), null)
        assert.equal((await preKey.getLatestKyberLastResortKey())?.keyId, 5)

        assert.equal(await preKey.getPqMigrated(), false)
        await preKey.setPqMigrated(true)
        assert.equal(await preKey.getPqMigrated(), true)

        await preKey.clear()
        assert.equal(await preKey.getKyberPreKeyById(5), null)
        assert.equal(await preKey.getPqMigrated(), false)
        assert.equal(await preKey.reserveKyberPreKeyIds(1), 1)
    })

    it('signal: a one-time kyber prekey goes to exactly one concurrent consumer', async (t) => {
        if (!store) return t.skip('ZAPO_TEST_REDIS_* not set')

        const preKey = store.stores.preKey(`kyber-race-${Date.now()}`)
        assert.ok(hasPqPreKeyStore(preKey))
        await preKey.putKyberPreKeys([
            kyberRecord(1, false),
            kyberRecord(2, false),
            kyberRecord(3, true)
        ])

        for (const keyId of [1, 2]) {
            const results = await Promise.all(
                Array.from({ length: 24 }, () => preKey.consumeKyberPreKeyById(keyId))
            )
            assert.equal(results.filter((result) => result !== null).length, 1)
            assert.equal(await preKey.getKyberPreKeyById(keyId), null)
        }

        const reusable = await Promise.all(
            Array.from({ length: 8 }, () => preKey.consumeKyberPreKeyById(3))
        )
        assert.equal(reusable.filter((result) => result?.keyId === 3).length, 8)
        assert.equal((await preKey.getKyberPreKeyById(3))?.keyId, 3)

        await preKey.clear()
    })

    const refusedPipelines: ReadonlyArray<{
        label: string
        results: () => PipelineResults
        error: RegExp
    }> = [
        {
            label: 'a failed command',
            results: () => [[new Error('OOM command not allowed when used memory'), null]],
            error: /OOM/
        },
        { label: 'no results', results: () => null, error: /no results/ }
    ]
    const kyberWrites: ReadonlyArray<{
        method: string
        write: (preKey: WaPqPreKeyStore) => Promise<void>
    }> = [
        {
            method: 'putKyberPreKeys',
            write: (preKey) => preKey.putKyberPreKeys([kyberRecord(1, false), kyberRecord(2, true)])
        },
        { method: 'removeKyberPreKeys', write: (preKey) => preKey.removeKyberPreKeys([1, 2]) }
    ]
    for (const { label, results, error } of refusedPipelines) {
        for (const { method, write } of kyberWrites) {
            it(`signal: ${method} rejects when its pipeline reports ${label}`, async (t) => {
                if (!store || !redis) return t.skip('ZAPO_TEST_REDIS_* not set')

                const preKey = store.stores.preKey(`kyber-refused-${Date.now()}`)
                assert.ok(hasPqPreKeyStore(preKey))
                stubPipelineResults(t, redis, results())

                await assert.rejects(write(preKey), error)
            })
        }
    }

    it('signal: kyber prekey writes reject, and store nothing, when Redis refuses the commands', async (t) => {
        if (!store || !redis) return t.skip('ZAPO_TEST_REDIS_* not set')

        const preKey = store.stores.preKey(`kyber-refused-real-${Date.now()}`)
        assert.ok(hasPqPreKeyStore(preKey))
        await preKey.putKyberPreKeys([kyberRecord(1, false)])
        failCommands(t, redis, (name) => {
            if (name === 'hset') {
                return new ReplyError("OOM command not allowed when used memory > 'maxmemory'.")
            }
            if (name === 'del') {
                return new ReplyError("READONLY You can't write against a read only replica.")
            }
            return undefined
        })

        await assert.rejects(preKey.putKyberPreKeys([kyberRecord(2, false)]), /OOM/)
        await assert.rejects(preKey.removeKyberPreKeys([1]), /READONLY/)

        assert.equal(await preKey.getKyberPreKeyById(2), null)
        assert.equal((await preKey.getKyberPreKeyById(1))?.keyId, 1)

        await preKey.clear()
    })
})

type PipelineResults = [Error | null, unknown][] | null

/** Makes every pipeline `client` creates resolve `results` from `exec()`, sending nothing. */
function stubPipelineResults(t: TestContext, client: Redis, results: PipelineResults): void {
    const create = client.pipeline.bind(client)
    t.mock.method(client, 'pipeline', () => {
        const pipeline = create()
        pipeline.exec = async () => results
        return pipeline
    })
}

function makeCredentials(): WaAuthCredentials {
    return {
        noiseKeyPair: { pubKey: new Uint8Array(32).fill(1), privKey: new Uint8Array(32).fill(2) },
        registrationInfo: {
            registrationId: 9,
            identityKeyPair: { pubKey: new Uint8Array(33).fill(3), privKey: new Uint8Array(32) }
        },
        signedPreKey: {
            keyId: 4,
            keyPair: { pubKey: new Uint8Array(33).fill(5), privKey: new Uint8Array(32).fill(6) },
            signature: new Uint8Array(64).fill(7),
            uploaded: false
        },
        advSecretKey: new Uint8Array(32).fill(8),
        signedIdentity: { details: new Uint8Array([1, 2, 3]) },
        companionEncStatic: new Uint8Array(32).fill(9),
        serverStaticKey: new Uint8Array(32).fill(10),
        routingInfo: new Uint8Array([11, 12])
    }
}

async function scanAll(redis: Redis, match: string): Promise<string[]> {
    const keys: string[] = []
    let cursor = '0'
    do {
        const [next, batch] = await redis.scan(cursor, 'MATCH', match, 'COUNT', 1_000)
        cursor = next
        keys.push(...batch)
    } while (cursor !== '0')
    return keys.sort()
}

/** Byte-exact fingerprint (`DUMP`) of each key, so "untouched" is not just "still exists". */
async function dumpKeys(redis: Redis, keys: readonly string[]): Promise<Record<string, string>> {
    const pipeline = redis.pipeline()
    for (const key of keys) pipeline.dumpBuffer(key)
    const results = (await pipeline.exec()) ?? []
    const out: Record<string, string> = {}
    keys.forEach((key, i) => {
        out[key] = (results[i][1] as Buffer | null)?.toString('hex') ?? 'missing'
    })
    return out
}

/**
 * Commands this client sends while `run` executes, counted at `sendCommand`: pipeline and multi
 * commands go through it too, and traffic from other clients of a shared server never shows up.
 */
async function commandsDuring(
    redis: Redis,
    run: () => Promise<unknown>
): Promise<Record<string, number>> {
    const spy = mock.method(redis, 'sendCommand')
    try {
        await run()
    } finally {
        spy.mock.restore()
    }
    const counts: Record<string, number> = {}
    for (const call of spy.mock.calls) {
        const name = (call.arguments[0] as { name: string }).name.toLowerCase()
        counts[name] = (counts[name] ?? 0) + 1
    }
    return counts
}

function ownedBy(prefix: string, key: string, sessionId: string): boolean {
    const rest = key.slice(prefix.length)
    return KEY_FAMILIES.some(
        (family) => rest === `${family}:${sessionId}` || rest.startsWith(`${family}:${sessionId}:`)
    )
}

const ALL_STORE_TTLS = {
    preKeyMs: 600_000,
    sessionMs: 600_000,
    identityMs: 600_000,
    signalMs: 600_000,
    senderKeyMs: 600_000,
    appStateMs: 600_000,
    messagesMs: 600_000,
    threadsMs: 600_000,
    contactsMs: 600_000,
    privacyTokenMs: 600_000
}

// Every key family a session can own; a populated session must hit all of them.
const KEY_FAMILIES = [
    'auth',
    'appstate:key',
    'appstate:key:idx',
    'appstate:col',
    'appstate:idx',
    'appstate:idx:set',
    'contact',
    'contact_pn',
    'msg',
    'msg:idx',
    'msgsecret',
    'participants',
    'chat_metadata',
    'devlist',
    'devlistalt',
    'retry:out',
    'retry:in',
    'signal:reg',
    'signal:spk',
    'signal:meta',
    'signal:pk',
    'signal:pk:ids',
    'signal:pk:avail',
    'signal:kyberprekey',
    'signal:kyberlr',
    'signal:sess',
    'signal:ident',
    'sk',
    'skd',
    'sk:grp',
    'thread',
    'privtoken'
] as const

function senderKeyRecord(groupId: string, user: string, device = 1) {
    return {
        groupId,
        sender: { user, server: 's.whatsapp.net', device },
        keyId: 10,
        iteration: 1,
        chainKey: new Uint8Array(32).fill(1),
        signingPublicKey: new Uint8Array(32).fill(2),
        signingPrivateKey: new Uint8Array(32).fill(3)
    }
}

describe('store-redis clear', { timeout: 120_000 }, () => {
    let redis: Redis | undefined
    let prefixSeed = 0
    let pexpireTime = false

    before(async () => {
        if (!host || !port) return
        redis = new Redis({ host, port: Number(port) })
        // PEXPIRETIME (Redis 7+) reads the absolute deadline of a key; without it that check is skipped.
        pexpireTime = await serverHasCommand(redis, 'pexpiretime', 'zapo-probe-missing-key')
    })

    after(async () => {
        if (redis) await redis.quit()
    })

    function nextPrefix(label: string): string {
        prefixSeed += 1
        return `clr${label}${Date.now()}x${prefixSeed}:`
    }

    async function dropPrefix(prefix: string): Promise<void> {
        const keys = await scanAll(redis as Redis, `${prefix}*`)
        if (keys.length > 0) await (redis as Redis).unlink(...keys)
    }

    async function populateSession(
        bundle: WaRedisStoreResult,
        sessionId: string,
        bulk = 3
    ): Promise<void> {
        const now = Date.now()
        const record = await makeSessionRecord(1)
        const addresses = Array.from({ length: bulk }, (_, i) => makeAddress(`55119${i}`, i % 3))
        const stores = bundle.stores
        const caches = bundle.caches

        await stores.auth(sessionId).save(makeCredentials())

        const signal = stores.signal(sessionId)
        await signal.setRegistrationInfo({
            registrationId: 7,
            identityKeyPair: {
                pubKey: new Uint8Array(33).fill(1),
                privKey: new Uint8Array(32).fill(2)
            }
        })
        await signal.setSignedPreKey({
            keyId: 3,
            keyPair: { pubKey: new Uint8Array(33).fill(4), privKey: new Uint8Array(32).fill(5) },
            signature: new Uint8Array(64).fill(6),
            uploaded: true
        })
        await signal.setSignedPreKeyRotationTs(now)
        const preKey = stores.preKey(sessionId)
        await preKey.getOrGenPreKeys(3, (keyId) => ({
            keyId,
            keyPair: {
                pubKey: new Uint8Array(33).fill(keyId % 255),
                privKey: new Uint8Array(32).fill((keyId + 1) % 255)
            },
            uploaded: false
        }))
        assert.ok(hasPqPreKeyStore(preKey))
        await preKey.putKyberPreKeys([kyberRecord(1, false), kyberRecord(2, true)])

        await stores
            .session(sessionId)
            .setSessionsBatch(addresses.map((address) => ({ address, session: record })))
        await stores.identity(sessionId).setRemoteIdentities(
            addresses.map((address, i) => ({
                address,
                identityKey: new Uint8Array(33).fill(i % 255)
            }))
        )

        const senderKey = stores.senderKey(sessionId)
        const record1 = senderKeyRecord('group-1@g.us', '5511')
        await senderKey.upsertSenderKey(record1)
        await senderKey.upsertSenderKeyDistribution({
            groupId: 'group-1@g.us',
            sender: record1.sender,
            keyId: 10,
            timestampMs: now
        })

        const appState = stores.appState(sessionId)
        await appState.upsertSyncKeys([
            {
                keyId: new Uint8Array([1, 2, 3, 4]),
                keyData: new Uint8Array([9, 8, 7, 6]),
                timestamp: 1
            }
        ])
        await appState.setCollectionStates([
            {
                collection: WA_APP_STATE_COLLECTIONS.REGULAR_LOW,
                version: 2,
                hash: new Uint8Array([5, 6, 7]),
                indexValueMap: new Map([['aa11', new Uint8Array([4, 2])]])
            }
        ])

        await stores.messages(sessionId).upsertBatch(
            Array.from({ length: bulk }, (_, i) => ({
                id: `msg-${i}`,
                threadJid: `chat-${i % 2}@s.whatsapp.net`,
                fromMe: true,
                timestampMs: 1_000 + i,
                messageBytes: new Uint8Array([i % 255])
            }))
        )
        await stores.threads(sessionId).upsert({ jid: 'chat-0@s.whatsapp.net', name: 'Chat' })
        await stores.contacts(sessionId).upsert({
            jid: 'alice@s.whatsapp.net',
            phoneNumber: '5511999999999',
            lastUpdatedMs: 1
        })
        await stores.privacyToken(sessionId).upsert({
            jid: 'alice@s.whatsapp.net',
            tcToken: new Uint8Array([1]),
            nctSalt: new Uint8Array([2]),
            updatedAtMs: 1
        })

        await caches.messageSecret(sessionId).set('secret-1', {
            secret: new Uint8Array([1, 2]),
            senderJid: 'alice@s.whatsapp.net'
        })
        await caches.groupMetadata(sessionId).upsertGroupMetadata({
            groupJid: 'group-1@g.us',
            participants: ['a@s.whatsapp.net'],
            updatedAtMs: now
        })
        await caches.chatMetadata(sessionId).upsertChatMetadata({
            chatJid: 'chat-0@s.whatsapp.net',
            ephemeralExpiration: 60,
            updatedAtMs: now
        })
        await caches.deviceList(sessionId).upsertUserDevicesBatch([
            {
                userJid: 'alice@s.whatsapp.net',
                altUserJid: 'alice@lid',
                deviceJids: ['alice:1@s.whatsapp.net'],
                updatedAtMs: now
            }
        ])
        const retry = caches.retry(sessionId)
        await retry.upsertOutboundMessage({
            messageId: 'retry-1',
            toJid: 'alice@s.whatsapp.net',
            replayMode: 'plaintext',
            replayPayload: new Uint8Array([1]),
            state: 'pending',
            updatedAtMs: now,
            expiresAtMs: now + 600_000,
            eligibleRequesterDeviceJids: ['alice:1@s.whatsapp.net']
        })
        await retry.incrementInboundCounter('retry-1', 'alice:1@s.whatsapp.net', now, now + 600_000)
    }

    /** Same order `WaClient.clearStoredState` uses. */
    async function clearEverything(bundle: WaRedisStoreResult, sessionId: string): Promise<void> {
        const { stores, caches } = bundle
        await stores.auth(sessionId).clear()
        await stores.appState(sessionId).clear()
        await stores.contacts(sessionId).clear()
        await stores.messages(sessionId).clear()
        await caches.messageSecret(sessionId).clear()
        await caches.groupMetadata(sessionId).clear()
        await caches.chatMetadata(sessionId).clear()
        await caches.deviceList(sessionId).clear()
        await caches.retry(sessionId).clear()
        await stores.signal(sessionId).clear()
        await stores.preKey(sessionId).clear()
        await stores.session(sessionId).clear()
        await stores.identity(sessionId).clear()
        await stores.senderKey(sessionId).clear()
        await stores.threads(sessionId).clear()
        await stores.privacyToken(sessionId).clear()
    }

    /**
     * `preKey.clear()` resets `signal:meta` to its defaults instead of deleting it, so
     * after a full clear that one hash is all a session may still own.
     */
    async function assertOnlyDefaultMetaLeft(prefix: string, sessionId: string): Promise<void> {
        const client = redis as Redis
        const left = (await scanAll(client, `${prefix}*`)).filter((key) =>
            ownedBy(prefix, key, sessionId)
        )
        assert.deepEqual(left, [`${prefix}signal:meta:${sessionId}`])
        assert.deepEqual(await client.hgetall(left[0]), {
            server_has_prekeys: '0',
            next_prekey_id: '1',
            next_kyber_prekey_id: '1',
            pq_migrated: '0'
        })
    }

    async function assertIsolation(
        prefix: string,
        options: { readonly ttl?: boolean; readonly bulk?: number; readonly scanCount?: number }
    ): Promise<void> {
        const client = redis as Redis
        const bundle = createRedisStore({
            redis: client,
            keyPrefix: prefix,
            scanCount: options.scanCount,
            storeTtlMs: options.ttl ? ALL_STORE_TTLS : undefined
        })
        try {
            await populateSession(bundle, 'sess-a', options.bulk)
            await populateSession(bundle, 'sess-b', options.bulk)

            const before = await scanAll(client, `${prefix}*`)
            const keysA = before.filter((key) => ownedBy(prefix, key, 'sess-a'))
            const keysB = before.filter((key) => ownedBy(prefix, key, 'sess-b'))
            for (const family of KEY_FAMILIES) {
                assert.ok(
                    keysA.some((key) => key.startsWith(`${prefix}${family}:sess-a`)),
                    `fixture wrote no ${family} key`
                )
            }
            assert.equal(keysA.length, keysB.length)
            assert.equal(keysA.length + keysB.length, before.length)
            const dumpB = await dumpKeys(client, keysB)
            // Absolute deadlines do not drift with the time the checks take, so they must match.
            const deadlinesB = pexpireTime ? await expireTimes(client, keysB) : undefined

            // A renewal then lands on another millisecond and moves the deadline.
            await new Promise((resolve) => setTimeout(resolve, 50))
            await clearEverything(bundle, 'sess-a')

            await assertOnlyDefaultMetaLeft(prefix, 'sess-a')
            assert.deepEqual(
                await scanAll(client, `${prefix}*`),
                [...keysB, `${prefix}signal:meta:sess-a`].sort(),
                'session B key set changed'
            )
            assert.deepEqual(await dumpKeys(client, keysB), dumpB, 'session B values changed')
            if (deadlinesB) {
                const deadlinesAfter = await expireTimes(client, keysB)
                keysB.forEach((key, i) => {
                    assert.equal(deadlinesAfter[i], deadlinesB[i], `${key} expiry changed`)
                })
                if (options.ttl) assert.ok(deadlinesB.filter((at) => at > 0).length > 20)
            }
        } finally {
            await dropPrefix(prefix)
        }
    }

    it('clearing one session removes all of its keys and leaves the other byte-identical', async (t) => {
        if (!redis) return t.skip('ZAPO_TEST_REDIS_* not set')
        await assertIsolation(nextPrefix('iso'), {})
    })

    it('isolates sessions when a keyPrefix namespaces the keys', async (t) => {
        if (!redis) return t.skip('ZAPO_TEST_REDIS_* not set')
        const client = redis
        const prefix = nextPrefix('pfx')
        const prefixed = createRedisStore({ redis: client, keyPrefix: `${prefix}tenant1:` })
        const sibling = createRedisStore({ redis: client, keyPrefix: `${prefix}tenant10:` })
        try {
            await populateSession(prefixed, 'sess-a')
            await populateSession(sibling, 'sess-a')
            const siblingKeys = await scanAll(client, `${prefix}tenant10:*`)
            const siblingDump = await dumpKeys(client, siblingKeys)

            await clearEverything(prefixed, 'sess-a')

            assert.deepEqual(await scanAll(client, `${prefix}tenant1:*`), [
                `${prefix}tenant1:signal:meta:sess-a`
            ])
            assert.deepEqual(await scanAll(client, `${prefix}tenant10:*`), siblingKeys)
            assert.deepEqual(await dumpKeys(client, siblingKeys), siblingDump)
        } finally {
            await dropPrefix(prefix)
        }
    })

    it('clears sessions that span several SCAN pages and several delete lots', async (t) => {
        if (!redis) return t.skip('ZAPO_TEST_REDIS_* not set')
        const client = redis
        for (const bulk of [210, 520]) {
            await assertIsolation(nextPrefix(`bulk${bulk}`), { bulk, scanCount: 50 })
        }

        const prefix = nextPrefix('lots')
        const bundle = createRedisStore({ redis: client, keyPrefix: prefix, scanCount: 25 })
        try {
            const record = await makeSessionRecord(1)
            const entries = Array.from({ length: 1_300 }, (_, i) => ({
                address: makeAddress(`user${i}`, 0),
                session: record
            }))
            await bundle.stores.session('sess-a').setSessionsBatch(entries)
            await bundle.stores.session('sess-b').setSessionsBatch(entries.slice(0, 5))
            assert.equal((await scanAll(client, `${prefix}*sess-a*`)).length, 1_300)

            const delta = await commandsDuring(client, () =>
                bundle.stores.session('sess-a').clear()
            )

            assert.equal(delta.unlink, 3, '1300 keys are 500 + 500 + 300')
            assert.equal(delta.del, undefined)
            assert.ok(delta.scan > 10, `scan was ${delta.scan}`)
            assert.equal((await scanAll(client, `${prefix}*sess-a*`)).length, 0)
            assert.equal((await scanAll(client, `${prefix}*sess-b*`)).length, 5)
        } finally {
            await dropPrefix(prefix)
        }
    })

    it('scanCount sets the SCAN COUNT and is validated', async (t) => {
        if (!redis) return t.skip('ZAPO_TEST_REDIS_* not set')
        const client = redis
        const prefix = nextPrefix('count')
        const fine = createRedisStore({ redis: client, keyPrefix: prefix, scanCount: 20 })
        const coarse = createRedisStore({ redis: client, keyPrefix: prefix })
        try {
            const record = await makeSessionRecord(1)
            await fine.stores.session('sess-a').setSessionsBatch(
                Array.from({ length: 600 }, (_, i) => ({
                    address: makeAddress(`user${i}`, 0),
                    session: record
                }))
            )
            const fineDelta = await commandsDuring(client, () =>
                fine.stores.session('sess-z').clear()
            )
            const coarseDelta = await commandsDuring(client, () =>
                coarse.stores.session('sess-z').clear()
            )
            assert.ok(
                fineDelta.scan > coarseDelta.scan * 5,
                `fine=${fineDelta.scan} coarse=${coarseDelta.scan}`
            )
        } finally {
            await dropPrefix(prefix)
        }
        for (const scanCount of [0, -1, 1.5, Number.NaN]) {
            assert.throws(
                () => createRedisStore({ redis: client, scanCount }).stores.session('x'),
                /scanCount must be a positive integer/
            )
        }
    })

    it('clears a session whose keys expire under storeTtlMs', async (t) => {
        if (!redis) return t.skip('ZAPO_TEST_REDIS_* not set')
        await assertIsolation(nextPrefix('ttl'), { ttl: true })
    })

    it('does not touch another session whose keys embed this session id', async (t) => {
        if (!redis) return t.skip('ZAPO_TEST_REDIS_* not set')
        const client = redis
        const prefix = nextPrefix('fp')
        const bundle = createRedisStore({ redis: client, keyPrefix: prefix })
        const { stores, caches } = bundle
        const now = Date.now()
        try {
            await populateSession(bundle, 'zz1')
            // Keys of session `bb1` that the widened globs of `zz1` also match: the glob
            // alone cannot tell `sk:bb1:zz1:...` from `sk:zz1:...`, the prefix filter can.
            await stores.senderKey('bb1').upsertSenderKey(senderKeyRecord('zz1', '5511', 0))
            await stores.messages('bb1').upsert({ id: 'zz1:1', threadJid: 't', fromMe: true })
            await stores.contacts('bb1').upsert({ jid: 'zz1:c', lastUpdatedMs: 1 })
            await caches
                .deviceList('bb1')
                .upsertUserDevicesBatch([{ userJid: 'zz1:d', deviceJids: ['x'], updatedAtMs: now }])
            await caches.retry('bb1').upsertOutboundMessage({
                messageId: 'zz1:r',
                toJid: 'x',
                replayMode: 'plaintext',
                replayPayload: new Uint8Array([1]),
                state: 'pending',
                updatedAtMs: now,
                expiresAtMs: now + 600_000
            })
            await client.set(`${prefix}appstate:key:bb1:zz1:data`, 'x')

            const foreign = (await scanAll(client, `${prefix}*`)).filter((key) =>
                ownedBy(prefix, key, 'bb1')
            )
            assert.ok(foreign.length >= 6, `foreign keys: ${foreign.length}`)
            const dump = await dumpKeys(client, foreign)

            // `msg*` globs also reach the sibling `msgsecret:` family of the same session.
            await stores.messages('zz1').clear()
            assert.ok(
                (await scanAll(client, `${prefix}msgsecret:zz1:*`)).length > 0,
                'messages.clear() removed message secrets'
            )

            await clearEverything(bundle, 'zz1')

            assert.deepEqual(
                (await scanAll(client, `${prefix}*`)).filter((key) => ownedBy(prefix, key, 'bb1')),
                foreign
            )
            assert.deepEqual(await dumpKeys(client, foreign), dump)
            await assertOnlyDefaultMetaLeft(prefix, 'zz1')
        } finally {
            await dropPrefix(prefix)
        }
    })

    it('removes layouts written before the per-group hash and the prekey hash', async (t) => {
        if (!redis) return t.skip('ZAPO_TEST_REDIS_* not set')
        const client = redis
        const prefix = nextPrefix('legacy')
        const bundle = createRedisStore({ redis: client, keyPrefix: prefix })
        try {
            for (const sessionId of ['sess-a', 'sess-b']) {
                await client.set(
                    `${prefix}skd:${sessionId}:group-1@g.us:5511:s.whatsapp.net:0`,
                    'v'
                )
                await client.set(
                    `${prefix}skd:${sessionId}:group-1@g.us:5512:s.whatsapp.net:3`,
                    'v'
                )
                await client.set(`${prefix}signal:pk:${sessionId}:7:pub`, Buffer.from([1]))
                await client.set(`${prefix}signal:pk:${sessionId}:7:priv`, Buffer.from([2]))
                await client.set(`${prefix}signal:pk:${sessionId}:8:pub`, Buffer.from([3]))
                await client.set(`${prefix}signal:pk:${sessionId}:8:priv`, Buffer.from([4]))
            }
            const keysB = (await scanAll(client, `${prefix}*`)).filter((key) =>
                ownedBy(prefix, key, 'sess-b')
            )
            assert.equal(keysB.length, 6)

            await bundle.stores.senderKey('sess-a').clear()
            await bundle.stores.preKey('sess-a').clear()

            const left = await scanAll(client, `${prefix}*`)
            assert.deepEqual(
                left.filter(
                    (key) => ownedBy(prefix, key, 'sess-a') && !key.includes('signal:meta')
                ),
                []
            )
            assert.deepEqual(
                left.filter((key) => ownedBy(prefix, key, 'sess-b')),
                keysB
            )
        } finally {
            await dropPrefix(prefix)
        }
    })

    it('auth and signal delete a fixed key set without scanning', async (t) => {
        if (!redis) return t.skip('ZAPO_TEST_REDIS_* not set')
        const client = redis
        const prefix = nextPrefix('fixed')
        const bundle = createRedisStore({ redis: client, keyPrefix: prefix })
        const signalKeysOf = async (sessionId: string): Promise<string[]> =>
            (await scanAll(client, `${prefix}signal:*`)).filter(
                (key) =>
                    ownedBy(prefix, key, sessionId) && !/signal:(pk|kyber|sess|ident)/.test(key)
            )
        try {
            await populateSession(bundle, 'sess-a')
            await populateSession(bundle, 'sess-b')
            assert.equal(
                (await scanAll(client, `${prefix}auth:sess-a*`)).length,
                13,
                'the hash plus its 12 binary fields'
            )
            assert.equal((await signalKeysOf('sess-a')).length, 8, 'reg x3, spk x4 and meta')
            const keysB = (await scanAll(client, `${prefix}*`)).filter((key) =>
                ownedBy(prefix, key, 'sess-b')
            )
            const dumpB = await dumpKeys(client, keysB)

            const delta = await commandsDuring(client, async () => {
                await bundle.stores.auth('sess-a').clear()
                await bundle.stores.signal('sess-a').clear()
            })

            assert.equal(delta.scan, undefined)
            assert.equal(delta.unlink, 2)
            assert.deepEqual(await scanAll(client, `${prefix}auth:sess-a*`), [])
            assert.deepEqual(await signalKeysOf('sess-a'), [])
            assert.deepEqual(await dumpKeys(client, keysB), dumpB)
        } finally {
            await dropPrefix(prefix)
        }
    })

    it('stores with several key families clear in a single SCAN pass', async (t) => {
        if (!redis) return t.skip('ZAPO_TEST_REDIS_* not set')
        const client = redis
        const prefix = nextPrefix('onepass')
        const bundle = createRedisStore({ redis: client, keyPrefix: prefix, scanCount: 100 })
        try {
            await populateSession(bundle, 'sess-a', 400)
            const clearers: Record<string, () => Promise<void>> = {
                appState: () => bundle.stores.appState('sess-a').clear(),
                senderKey: () => bundle.stores.senderKey('sess-a').clear(),
                retry: () => bundle.caches.retry('sess-a').clear(),
                deviceList: () => bundle.caches.deviceList('sess-a').clear(),
                contacts: () => bundle.stores.contacts('sess-a').clear(),
                messages: () => bundle.stores.messages('sess-a').clear(),
                preKey: () => bundle.stores.preKey('sess-a').clear()
            }
            // One full SCAN over this keyspace with the same COUNT.
            const reference = (
                await commandsDuring(client, async () => {
                    let cursor = '0'
                    do {
                        const [next] = await client.scan(cursor, 'MATCH', 'none*', 'COUNT', 100)
                        cursor = next
                    } while (cursor !== '0')
                })
            ).scan
            assert.ok(reference > 3, `reference pass was ${reference}`)
            for (const [name, clear] of Object.entries(clearers)) {
                const delta = await commandsDuring(client, clear)
                assert.ok(delta.scan <= reference, `${name} scanned ${delta.scan} > ${reference}`)
            }
        } finally {
            await dropPrefix(prefix)
        }
    })

    it('escapeGlob neutralizes every MATCH metacharacter', () => {
        assert.equal(escapeGlob('a*b?c[d]e\\f'), 'a\\*b\\?c\\[d\\]e\\\\f')
        assert.equal(escapeGlob('plain:id-1'), 'plain:id-1')
    })

    it('rejects a keyPrefix that carries glob characters', (t) => {
        if (!redis) return t.skip('ZAPO_TEST_REDIS_* not set')
        const client = redis
        for (const keyPrefix of ['a*:', 'a?:', '[a]:', 'a\\b:']) {
            assert.throws(
                () => createRedisStore({ redis: client, keyPrefix }).stores.session('x'),
                /keyPrefix must contain only/
            )
        }
    })

    // Ids whose glob reading differs from their literal one, next to the ids that reading hits.
    const GLOB_IDS = ['a*', 'a?', '[ab]', 'a\\b', 'abc', 'a', 'b', 'ab']

    it('clear matches the session id literally, so glob characters never reach other sessions', async (t) => {
        if (!redis) return t.skip('ZAPO_TEST_REDIS_* not set')
        const client = redis
        for (const target of GLOB_IDS) {
            const prefix = nextPrefix('glob')
            const bundle = createRedisStore({ redis: client, keyPrefix: prefix })
            try {
                for (const sessionId of GLOB_IDS) await populateSession(bundle, sessionId)
                const before = await scanAll(client, `${prefix}*`)
                const others = before.filter((key) => !ownedBy(prefix, key, target))
                assert.ok(before.length > others.length, `${target} owns no keys`)
                const dumpOthers = await dumpKeys(client, others)

                await clearEverything(bundle, target)

                await assertOnlyDefaultMetaLeft(prefix, target)
                const after = await scanAll(client, `${prefix}*`)
                assert.deepEqual(
                    after.filter((key) => !ownedBy(prefix, key, target)),
                    others,
                    `clearing ${target} changed other sessions`
                )
                assert.deepEqual(await dumpKeys(client, others), dumpOthers)
            } finally {
                await dropPrefix(prefix)
            }
        }
    })

    it('scanning reads and deletes match the session id literally', async (t) => {
        if (!redis) return t.skip('ZAPO_TEST_REDIS_* not set')
        const client = redis
        const prefix = nextPrefix('globread')
        const bundle = createRedisStore({ redis: client, keyPrefix: prefix })
        const member = { user: '5511', server: 's.whatsapp.net', device: 1 } as const
        try {
            for (const sessionId of GLOB_IDS) {
                await bundle.stores
                    .threads(sessionId)
                    .upsert({ jid: 'chat@s.whatsapp.net', name: sessionId })
                await bundle.stores.appState(sessionId).upsertSyncKeys([
                    {
                        keyId: new TextEncoder().encode(sessionId),
                        keyData: new Uint8Array([1]),
                        timestamp: 1
                    }
                ])
                await bundle.stores.appState(sessionId).setCollectionStates([
                    {
                        collection: WA_APP_STATE_COLLECTIONS.REGULAR,
                        version: 1,
                        hash: new Uint8Array([1]),
                        indexValueMap: new Map()
                    }
                ])
                const senderKey = bundle.stores.senderKey(sessionId)
                await senderKey.upsertSenderKey(senderKeyRecord('group-1@g.us', member.user))
                await senderKey.upsertSenderKeyDistribution({
                    groupId: 'group-1@g.us',
                    sender: member,
                    keyId: 10,
                    timestampMs: 1
                })
            }

            for (const sessionId of GLOB_IDS) {
                const threads = await bundle.stores.threads(sessionId).list()
                assert.deepEqual(
                    threads.map((thread) => thread.name),
                    [sessionId],
                    `threads.list of ${sessionId}`
                )
                const exported = await bundle.stores.appState(sessionId).exportData()
                assert.deepEqual(
                    exported.keys.map((key) => new TextDecoder().decode(key.keyId)),
                    [sessionId],
                    `appState.exportData keys of ${sessionId}`
                )
                assert.deepEqual(Object.keys(exported.collections), [
                    WA_APP_STATE_COLLECTIONS.REGULAR
                ])
            }

            for (const target of GLOB_IDS) {
                const others = (await scanAll(client, `${prefix}*`)).filter(
                    (key) => !ownedBy(prefix, key, target)
                )
                const dumpOthers = await dumpKeys(client, others)

                // No group given: it walks every group index of the session.
                const removed = await bundle.stores.senderKey(target).deleteDeviceSenderKey(member)

                assert.ok(removed >= 2, `deleteDeviceSenderKey of ${target} removed ${removed}`)
                const after = await scanAll(client, `${prefix}*`)
                assert.deepEqual(
                    after.filter((key) => !ownedBy(prefix, key, target)),
                    others,
                    `deleteDeviceSenderKey of ${target} changed other sessions`
                )
                assert.deepEqual(await dumpKeys(client, others), dumpOthers)
                assert.deepEqual(
                    after.filter(
                        (key) =>
                            ownedBy(prefix, key, target) &&
                            /^(sk|skd|sk:grp):/.test(key.slice(prefix.length))
                    ),
                    []
                )
                // The next target starts from a fresh index, so rewrite what this one removed.
                await bundle.stores
                    .senderKey(target)
                    .upsertSenderKey(senderKeyRecord('group-1@g.us', member.user))
                await bundle.stores.senderKey(target).upsertSenderKeyDistribution({
                    groupId: 'group-1@g.us',
                    sender: member,
                    keyId: 10,
                    timestampMs: 1
                })
            }
        } finally {
            await dropPrefix(prefix)
        }
    })
})

describe('store-redis TTL-sliding reads', { timeout: 60_000 }, () => {
    const TTL = 600_000
    const group = 'group-1@g.us'
    let redis: Redis | undefined
    let prefixSeed = 0
    let getexNative = false

    before(async () => {
        if (!host || !port) return
        redis = new Redis({ host, port: Number(port) })
        getexNative = await serverHasCommand(redis, 'getex', 'zapo-probe-missing-key')
    })

    after(async () => {
        if (redis) await redis.quit()
    })

    function open(ttl: boolean, label: string) {
        prefixSeed += 1
        const prefix = `slide${label}${Date.now()}x${prefixSeed}:`
        const bundle = createRedisStore({
            redis: redis as Redis,
            keyPrefix: prefix,
            storeTtlMs: ttl ? { sessionMs: TTL, identityMs: TTL, senderKeyMs: TTL } : undefined
        })
        return { prefix, bundle }
    }

    const sessionKey = (prefix: string, user: string, device = 0): string =>
        `${prefix}signal:sess:s1:${user}:s.whatsapp.net:${device}`
    const identityKey = (prefix: string, user: string, device = 0): string =>
        `${prefix}signal:ident:s1:${user}:s.whatsapp.net:${device}`
    const senderKeyKey = (prefix: string, user: string, device = 1): string =>
        `${prefix}sk:s1:${group}:${user}:s.whatsapp.net:${device}`

    async function cleanup(prefix: string): Promise<void> {
        const keys = await scanAll(redis as Redis, `${prefix}*`)
        if (keys.length > 0) await (redis as Redis).unlink(...keys)
    }

    /** Pretends time passed: far below the renewal floor, far above any stall of the runner. */
    async function nearExpiry(keys: readonly string[]): Promise<void> {
        for (const key of keys) await (redis as Redis).pexpire(key, 30_000)
    }

    async function assertRenewed(keys: readonly string[]): Promise<void> {
        for (const key of keys) {
            const pttl = await (redis as Redis).pttl(key)
            assert.ok(pttl > TTL - 60_000 && pttl <= TTL, `${key} pttl=${pttl}`)
        }
    }

    it('getSession is one GETEX and renews the key', async (t) => {
        if (!redis) return t.skip('ZAPO_TEST_REDIS_* not set')
        if (!getexNative) return t.skip('this Redis has no GETEX')
        const { prefix, bundle } = open(true, 'get')
        try {
            const session = bundle.stores.session('s1')
            const record = await makeSessionRecord(1)
            await session.setSession(makeAddress('111', 0), record)
            await nearExpiry([sessionKey(prefix, '111')])

            let loaded: SignalSessionRecord | null = null
            const delta = await commandsDuring(redis, async () => {
                loaded = await session.getSession(makeAddress('111', 0))
            })

            assert.deepEqual(delta, { getex: 1 })
            assert.equal((loaded as SignalSessionRecord | null)?.local.regId, record.local.regId)
            await assertRenewed([sessionKey(prefix, '111')])
            assert.equal(await session.getSession(makeAddress('404', 0)), null)
            assert.equal(await redis.exists(sessionKey(prefix, '404')), 0)
        } finally {
            await cleanup(prefix)
        }
    })

    it('getSessionsBatch is one pipeline of GETEX with no MGET or PEXPIRE', async (t) => {
        if (!redis) return t.skip('ZAPO_TEST_REDIS_* not set')
        if (!getexNative) return t.skip('this Redis has no GETEX')
        const { prefix, bundle } = open(true, 'batch')
        try {
            const session = bundle.stores.session('s1')
            const [a, b] = [await makeSessionRecord(1), await makeSessionRecord(2)]
            await session.setSessionsBatch([
                { address: makeAddress('111', 0), session: a },
                { address: makeAddress('222', 0), session: b }
            ])
            const keys = [sessionKey(prefix, '111'), sessionKey(prefix, '222')]
            await nearExpiry(keys)

            let loaded: readonly (SignalSessionRecord | null)[] = []
            const delta = await commandsDuring(redis, async () => {
                loaded = await session.getSessionsBatch([
                    makeAddress('222', 0),
                    makeAddress('404', 0),
                    makeAddress('111', 0)
                ])
            })

            assert.deepEqual(delta, { getex: 3 })
            assert.equal(loaded[0]?.local.regId, b.local.regId)
            assert.equal(loaded[1], null)
            assert.equal(loaded[2]?.local.regId, a.local.regId)
            await assertRenewed(keys)
            assert.equal(await redis.exists(sessionKey(prefix, '404')), 0)
        } finally {
            await cleanup(prefix)
        }
    })

    it('hasSession and hasSessions answer with PEXPIRE: renewed on a hit, nothing on a miss', async (t) => {
        if (!redis) return t.skip('ZAPO_TEST_REDIS_* not set')
        const { prefix, bundle } = open(true, 'has')
        try {
            const session = bundle.stores.session('s1')
            const record = await makeSessionRecord(1)
            await session.setSessionsBatch([
                { address: makeAddress('111', 0), session: record },
                { address: makeAddress('222', 0), session: record }
            ])
            const keys = [sessionKey(prefix, '111'), sessionKey(prefix, '222')]
            await nearExpiry(keys)

            let single: boolean[] = []
            const singleDelta = await commandsDuring(redis, async () => {
                single = [
                    await session.hasSession(makeAddress('111', 0)),
                    await session.hasSession(makeAddress('404', 0))
                ]
            })
            assert.deepEqual(single, [true, false])
            assert.deepEqual(singleDelta, { pexpire: 2 })
            await assertRenewed([keys[0]])

            await nearExpiry(keys)
            let batch: readonly boolean[] = []
            const batchDelta = await commandsDuring(redis, async () => {
                batch = await session.hasSessions([
                    makeAddress('222', 0),
                    makeAddress('404', 0),
                    makeAddress('111', 0)
                ])
            })
            assert.deepEqual(batch, [true, false, true])
            assert.deepEqual(batchDelta, { pexpire: 3 })
            await assertRenewed(keys)
            assert.equal(await redis.exists(sessionKey(prefix, '404')), 0)
        } finally {
            await cleanup(prefix)
        }
    })

    it('identity reads use GETEX and renew the key', async (t) => {
        if (!redis) return t.skip('ZAPO_TEST_REDIS_* not set')
        if (!getexNative) return t.skip('this Redis has no GETEX')
        const { prefix, bundle } = open(true, 'ident')
        try {
            const identity = bundle.stores.identity('s1')
            await identity.setRemoteIdentities([
                { address: makeAddress('111', 0), identityKey: new Uint8Array([1]) },
                { address: makeAddress('222', 0), identityKey: new Uint8Array([2]) }
            ])
            const keys = [identityKey(prefix, '111'), identityKey(prefix, '222')]
            await nearExpiry(keys)

            let one: Uint8Array | null = null
            const oneDelta = await commandsDuring(redis, async () => {
                one = await identity.getRemoteIdentity(makeAddress('111', 0))
            })
            assert.deepEqual(oneDelta, { getex: 1 })
            assert.deepEqual(Array.from((one as Uint8Array | null) ?? []), [1])
            await assertRenewed([keys[0]])

            await nearExpiry(keys)
            let many: readonly (Uint8Array | null)[] = []
            const manyDelta = await commandsDuring(redis, async () => {
                many = await identity.getRemoteIdentities([
                    makeAddress('222', 0),
                    makeAddress('404', 0),
                    makeAddress('111', 0)
                ])
            })
            assert.deepEqual(manyDelta, { getex: 3 })
            assert.deepEqual(
                many.map((value) => (value ? Array.from(value) : null)),
                [[2], null, [1]]
            )
            await assertRenewed(keys)
        } finally {
            await cleanup(prefix)
        }
    })

    it('upsertSenderKey stamps the TTL in SET and only PEXPIREs the group index', async (t) => {
        if (!redis) return t.skip('ZAPO_TEST_REDIS_* not set')
        const { prefix, bundle } = open(true, 'upsert')
        try {
            const senderKey = bundle.stores.senderKey('s1')
            const record = senderKeyRecord(group, '111')
            const delta = await commandsDuring(redis, () => senderKey.upsertSenderKey(record))

            assert.deepEqual(delta, { set: 1, sadd: 1, pexpire: 1 })
            await assertRenewed([senderKeyKey(prefix, '111'), `${prefix}sk:grp:s1:${group}`])
            assert.equal((await senderKey.getDeviceSenderKey(group, record.sender))?.keyId, 10)
        } finally {
            await cleanup(prefix)
        }
    })

    it('sender key reads renew the key, and the group list renews every member', async (t) => {
        if (!redis) return t.skip('ZAPO_TEST_REDIS_* not set')
        if (!getexNative) return t.skip('this Redis has no GETEX')
        const { prefix, bundle } = open(true, 'skread')
        try {
            const senderKey = bundle.stores.senderKey('s1')
            const first = senderKeyRecord(group, '111')
            await senderKey.upsertSenderKey(first)
            await senderKey.upsertSenderKey(senderKeyRecord(group, '222'))
            await senderKey.upsertSenderKeyDistribution({
                groupId: group,
                sender: first.sender,
                keyId: 10,
                timestampMs: 1
            })
            const members = [senderKeyKey(prefix, '111'), senderKeyKey(prefix, '222')]
            const shared = [`${prefix}sk:grp:s1:${group}`, `${prefix}skd:s1:${group}`]

            await nearExpiry(members)
            const oneDelta = await commandsDuring(redis, () =>
                senderKey.getDeviceSenderKey(group, first.sender)
            )
            assert.deepEqual(oneDelta, { getex: 1 })
            await assertRenewed([members[0]])

            await nearExpiry([...members, ...shared])
            let list: Awaited<ReturnType<typeof senderKey.getGroupSenderKeyList>> | undefined
            const listDelta = await commandsDuring(redis, async () => {
                list = await senderKey.getGroupSenderKeyList(group)
            })
            assert.equal(list?.skList.length, 2)
            assert.equal(list?.skDistribList.length, 1)
            assert.deepEqual(listDelta, { smembers: 1, hgetall: 1, getex: 2, pexpire: 2 })
            await assertRenewed([...members, ...shared])
        } finally {
            await cleanup(prefix)
        }
    })

    it('without a TTL the reads stay plain and no key gains an expiry', async (t) => {
        if (!redis) return t.skip('ZAPO_TEST_REDIS_* not set')
        const client = redis
        const { prefix, bundle } = open(false, 'plain')
        try {
            const session = bundle.stores.session('s1')
            const identity = bundle.stores.identity('s1')
            const senderKey = bundle.stores.senderKey('s1')
            const record = senderKeyRecord(group, '111')
            const addresses = [makeAddress('111', 0), makeAddress('404', 0)]
            await session.setSession(addresses[0], await makeSessionRecord(1))
            await identity.setRemoteIdentity(addresses[0], new Uint8Array([1]))

            const calls = (run: () => Promise<unknown>) => commandsDuring(client, run)
            assert.deepEqual(await calls(() => session.getSession(addresses[0])), { get: 1 })
            assert.deepEqual(await calls(() => session.getSessionsBatch(addresses)), { mget: 1 })
            assert.deepEqual(await calls(() => session.hasSession(addresses[0])), { exists: 1 })
            assert.deepEqual(await calls(() => session.hasSessions(addresses)), { exists: 2 })
            assert.deepEqual(await calls(() => identity.getRemoteIdentity(addresses[0])), {
                get: 1
            })
            assert.deepEqual(await calls(() => identity.getRemoteIdentities(addresses)), {
                mget: 1
            })
            assert.deepEqual(await calls(() => senderKey.upsertSenderKey(record)), {
                set: 1,
                sadd: 1
            })
            assert.deepEqual(
                await calls(() => senderKey.getDeviceSenderKey(group, record.sender)),
                {
                    get: 1
                }
            )
            assert.deepEqual(await session.hasSessions(addresses), [true, false])

            for (const key of await scanAll(client, `${prefix}*`)) {
                assert.equal(await client.pttl(key), -1, `${key} gained an expiry`)
            }
        } finally {
            await cleanup(prefix)
        }
    })
})

// What servers phrase "unknown command" as: Redis 7 quotes with ', 5 and 6 with backticks, 4 has no args.
const OLD_SERVER_ERRORS: ReadonlyArray<(command: string) => string> = [
    (command) => `ERR unknown command '${command}', with args beginning with: 'k' `,
    (command) =>
        `ERR unknown command \`${command.toUpperCase()}\`, with args beginning with: \`k\`, `,
    (command) => `ERR unknown command '${command.toUpperCase()}'`
]

interface FakeableCommand {
    name: string
    args: unknown[]
    resolve: (value: unknown) => void
    reject: (error: Error) => void
}

/**
 * Answers the commands `fail` picks with an error instead of running them, while everything else
 * runs for real. A harmless PING goes on the wire in their place, so a command inside a pipeline
 * still completes the pipeline. Returns the commands the client tried.
 */
function failCommands(
    t: TestContext,
    client: Redis,
    fail: (name: string, command: FakeableCommand) => Error | undefined
): Record<string, number> {
    const attempts: Record<string, number> = {}
    const send = client.sendCommand.bind(client) as (...args: unknown[]) => unknown
    t.mock.method(client, 'sendCommand', (command: FakeableCommand, ...rest: unknown[]) => {
        const name = command.name.toLowerCase()
        attempts[name] = (attempts[name] ?? 0) + 1
        const error = fail(name, command)
        if (error) {
            const reject = command.reject
            command.name = 'ping'
            command.args = []
            command.resolve = () => reject(error)
            command.reject = () => reject(error)
        }
        return send(command, ...rest)
    })
    return attempts
}

/** The `missing` commands get the error an older server returns. */
function emulateOldServer(
    t: TestContext,
    client: Redis,
    missing: readonly string[],
    message: (command: string) => string
): Record<string, number> {
    return failCommands(t, client, (name) =>
        missing.includes(name) ? new ReplyError(message(name)) : undefined
    )
}

/** Absolute expiry of each key in ms since the epoch: -1 without a TTL, -2 when missing. */
async function expireTimes(client: Redis, keys: readonly string[]): Promise<number[]> {
    const pipeline = client.pipeline()
    for (const key of keys) pipeline.call('pexpiretime', key)
    return ((await pipeline.exec()) ?? []).map(([, at]) => Number(at))
}

/** Whether the server knows `command`: an unknown one answers "unknown command" even to a bogus call. */
async function serverHasCommand(
    client: Redis,
    command: string,
    ...args: string[]
): Promise<boolean> {
    try {
        await client.call(command, ...args)
        return true
    } catch (error) {
        if (isUnknownCommandError(error, command)) return false
        throw error
    }
}

function countsSince(
    attempts: Record<string, number>,
    mark: Record<string, number>
): Record<string, number> {
    const delta: Record<string, number> = {}
    for (const [name, count] of Object.entries(attempts)) {
        if (count - (mark[name] ?? 0) > 0) delta[name] = count - (mark[name] ?? 0)
    }
    return delta
}

describe('store-redis on servers without GETEX or UNLINK', { timeout: 60_000 }, () => {
    const TTL = 600_000
    const clients: Redis[] = []
    let prefixSeed = 0
    let getexNative = false

    before(async () => {
        if (!host || !port) return
        getexNative = await serverHasCommand(newClient(), 'getex', 'zapo-probe-missing-key')
    })

    function newClient(): Redis {
        const client = new Redis({ host, port: Number(port) })
        clients.push(client)
        return client
    }

    function openOn(client: Redis, prefix: string) {
        return createRedisStore({
            redis: client,
            keyPrefix: prefix,
            storeTtlMs: { sessionMs: TTL, identityMs: TTL, senderKeyMs: TTL }
        })
    }

    function nextPrefix(label: string): string {
        prefixSeed += 1
        return `legacy${label}${Date.now()}x${prefixSeed}:`
    }

    const sessionKey = (prefix: string, user: string): string =>
        `${prefix}signal:sess:s1:${user}:s.whatsapp.net:0`

    async function pttlAbove(client: Redis, key: string, floor: number): Promise<void> {
        const pttl = await client.pttl(key)
        assert.ok(pttl > floor && pttl <= TTL, `${key} pttl=${pttl}`)
    }

    async function nearExpiry(client: Redis, keys: readonly string[]): Promise<void> {
        for (const key of keys) await client.pexpire(key, 30_000)
    }

    async function dropPrefix(client: Redis, prefix: string): Promise<void> {
        const keys = await scanAll(client, `${prefix}*`)
        if (keys.length > 0) await client.del(...keys)
    }

    after(async () => {
        for (const client of clients) await client.quit()
    })

    it('recognizes the unknown-command errors of old servers and nothing else', () => {
        for (const message of OLD_SERVER_ERRORS) {
            assert.ok(isUnknownCommandError(new ReplyError(message('getex')), 'getex'))
        }
        assert.equal(
            isUnknownCommandError(new ReplyError("ERR unknown command 'unlink'"), 'getex'),
            false
        )
        assert.equal(
            isUnknownCommandError(new ReplyError('WRONGTYPE Operation against a key'), 'getex'),
            false
        )
        assert.equal(isUnknownCommandError(new Error('connection closed'), 'getex'), false)
        assert.equal(isUnknownCommandError('unknown command getex', 'getex'), false)
    })

    for (const [style, message] of OLD_SERVER_ERRORS.entries()) {
        it(`reads fall back to GET + PEXPIRE after the first unknown GETEX (error style ${style})`, async (t) => {
            if (!host || !port) return t.skip('ZAPO_TEST_REDIS_* not set')
            const client = newClient()
            const prefix = nextPrefix(`read${style}`)
            const bundle = openOn(client, prefix)
            const session = bundle.stores.session('s1')
            const identity = bundle.stores.identity('s1')
            const keys = [sessionKey(prefix, '111'), sessionKey(prefix, '222')]
            try {
                const record = await makeSessionRecord(1)
                await session.setSessionsBatch([
                    { address: makeAddress('111', 0), session: record },
                    { address: makeAddress('222', 0), session: record }
                ])
                await identity.setRemoteIdentity(makeAddress('111', 0), new Uint8Array([7]))
                await nearExpiry(client, keys)
                const attempts = emulateOldServer(t, client, ['getex'], message)

                // The first read meets the error, still returns the value and renews the key.
                let mark = { ...attempts }
                const first = await session.getSession(makeAddress('111', 0))
                assert.equal(first?.local.regId, record.local.regId)
                assert.deepEqual(countsSince(attempts, mark), { getex: 1, get: 1, pexpire: 1 })
                await pttlAbove(client, keys[0], TTL - 60_000)

                // From then on GETEX is not tried again.
                await nearExpiry(client, keys)
                mark = { ...attempts }
                assert.ok(await session.getSession(makeAddress('111', 0)))
                assert.deepEqual(countsSince(attempts, mark), { get: 1, pexpire: 1 })
                await pttlAbove(client, keys[0], TTL - 60_000)

                // Every store on the same connection shares the finding.
                mark = { ...attempts }
                assert.deepEqual(
                    Array.from((await identity.getRemoteIdentity(makeAddress('111', 0))) ?? []),
                    [7]
                )
                assert.deepEqual(countsSince(attempts, mark), { get: 1, pexpire: 1 })

                await nearExpiry(client, keys)
                mark = { ...attempts }
                const batch = await session.getSessionsBatch([
                    makeAddress('222', 0),
                    makeAddress('404', 0),
                    makeAddress('111', 0)
                ])
                assert.deepEqual(
                    batch.map((entry) => entry?.local.regId),
                    [record.local.regId, undefined, record.local.regId]
                )
                assert.deepEqual(countsSince(attempts, mark), { mget: 1, pexpire: 2 })
                await pttlAbove(client, keys[0], TTL - 60_000)
                await pttlAbove(client, keys[1], TTL - 60_000)
                assert.equal(await client.exists(sessionKey(prefix, '404')), 0)
            } finally {
                await dropPrefix(client, prefix)
            }
        })

        it(`a pipelined batch also falls back, on a connection that has not met the error yet (error style ${style})`, async (t) => {
            if (!host || !port) return t.skip('ZAPO_TEST_REDIS_* not set')
            const client = newClient()
            const prefix = nextPrefix(`batch${style}`)
            const session = openOn(client, prefix).stores.session('s1')
            const keys = [sessionKey(prefix, '111'), sessionKey(prefix, '222')]
            try {
                const record = await makeSessionRecord(1)
                await session.setSessionsBatch([
                    { address: makeAddress('111', 0), session: record },
                    { address: makeAddress('222', 0), session: record }
                ])
                await nearExpiry(client, keys)
                const attempts = emulateOldServer(t, client, ['getex'], message)
                const addresses = [
                    makeAddress('111', 0),
                    makeAddress('404', 0),
                    makeAddress('222', 0)
                ]

                let mark = { ...attempts }
                const batch = await session.getSessionsBatch(addresses)
                assert.deepEqual(
                    batch.map((entry) => entry?.local.regId),
                    [record.local.regId, undefined, record.local.regId]
                )
                // The pipeline reported the error once per item, then the legacy path ran.
                assert.deepEqual(countsSince(attempts, mark), { getex: 3, mget: 1, pexpire: 2 })
                await pttlAbove(client, keys[0], TTL - 60_000)
                await pttlAbove(client, keys[1], TTL - 60_000)

                mark = { ...attempts }
                await session.getSessionsBatch(addresses)
                assert.deepEqual(countsSince(attempts, mark), { mget: 1, pexpire: 2 })
            } finally {
                await dropPrefix(client, prefix)
            }
        })

        it(`clear falls back to DEL after the first unknown UNLINK (error style ${style})`, async (t) => {
            if (!host || !port) return t.skip('ZAPO_TEST_REDIS_* not set')
            const client = newClient()
            const prefix = nextPrefix(`clear${style}`)
            const bundle = openOn(client, prefix)
            const record = await makeSessionRecord(1)
            const entries = (count: number) =>
                Array.from({ length: count }, (_, i) => ({
                    address: makeAddress(`user${i}`, 0),
                    session: record
                }))
            try {
                await bundle.stores.session('sess-a').setSessionsBatch(entries(1_300))
                await bundle.stores.session('sess-b').setSessionsBatch(entries(5))
                const attempts = emulateOldServer(t, client, ['unlink'], message)

                let mark = { ...attempts }
                await bundle.stores.session('sess-a').clear()
                const first = countsSince(attempts, mark)
                // 1300 keys are three chunks: all three UNLINKs fail, all three are redone as DEL.
                assert.equal(first.unlink, 3)
                assert.equal(first.del, 3)
                assert.equal((await scanAll(client, `${prefix}*sess-a*`)).length, 0)
                assert.equal((await scanAll(client, `${prefix}*sess-b*`)).length, 5)

                await bundle.stores.session('sess-a').setSessionsBatch(entries(700))
                mark = { ...attempts }
                await bundle.stores.session('sess-a').clear()
                const second = countsSince(attempts, mark)
                assert.equal(second.unlink, undefined, 'UNLINK was tried again')
                assert.equal(second.del, 2)
                assert.equal((await scanAll(client, `${prefix}*sess-a*`)).length, 0)

                // Stores that delete a fixed key set share the finding too.
                await bundle.stores.auth('sess-a').save(makeCredentials())
                mark = { ...attempts }
                await bundle.stores.auth('sess-a').clear()
                assert.deepEqual(countsSince(attempts, mark), { del: 1 })
                assert.equal((await scanAll(client, `${prefix}auth:sess-a*`)).length, 0)
            } finally {
                await dropPrefix(client, prefix)
            }
        })
    }

    // A key of another type (a hash where a string belongs) reads as nil under MGET, so a batch keeps
    // reading it as null. With `oldServer` the string keys get "unknown command" and the hash its
    // real WRONGTYPE, which is what an older server's GETEX pipeline would mix.
    for (const oldServer of [false, true]) {
        it(`a batch with a wrong-typed key reads it as null and renews the others (${oldServer ? 'GETEX unknown for the string keys' : 'real server'})`, async (t) => {
            if (!host || !port) return t.skip('ZAPO_TEST_REDIS_* not set')
            if (!oldServer && !getexNative) return t.skip('this Redis has no GETEX')
            const client = newClient()
            const prefix = nextPrefix(`mixed${oldServer ? 'old' : 'real'}`)
            const session = openOn(client, prefix).stores.session('s1')
            const stringKey = sessionKey(prefix, '111')
            const hashKey = sessionKey(prefix, '222')
            try {
                const record = await makeSessionRecord(1)
                await session.setSession(makeAddress('111', 0), record)
                await client.hset(hashKey, 'field', 'value')
                await nearExpiry(client, [stringKey])
                const attempts = failCommands(t, client, (name, command) =>
                    oldServer && name === 'getex' && String(command.args[0]) !== hashKey
                        ? new ReplyError(OLD_SERVER_ERRORS[0]('getex'))
                        : undefined
                )

                const batch = await session.getSessionsBatch([
                    makeAddress('111', 0),
                    makeAddress('222', 0)
                ])

                assert.deepEqual(
                    batch.map((entry) => entry?.local.regId),
                    [record.local.regId, undefined]
                )
                const used = { ...attempts }
                await pttlAbove(client, stringKey, TTL - 60_000)
                assert.equal(await client.pttl(hashKey), -1, 'the hash was given a TTL')
                assert.deepEqual(used, oldServer ? { getex: 2, mget: 1, pexpire: 1 } : { getex: 2 })
            } finally {
                await dropPrefix(client, prefix)
            }
        })
    }

    it('a batch error that is neither WRONGTYPE nor unknown command is thrown, without falling back', async (t) => {
        if (!host || !port) return t.skip('ZAPO_TEST_REDIS_* not set')
        const client = newClient()
        const prefix = nextPrefix('oom')
        const session = openOn(client, prefix).stores.session('s1')
        const first = sessionKey(prefix, '111')
        try {
            const record = await makeSessionRecord(1)
            await session.setSessionsBatch([
                { address: makeAddress('111', 0), session: record },
                { address: makeAddress('222', 0), session: record }
            ])
            const attempts = failCommands(t, client, (name, command) => {
                if (name !== 'getex') return undefined
                return String(command.args[0]) === first
                    ? new ReplyError(OLD_SERVER_ERRORS[0]('getex'))
                    : new ReplyError("OOM command not allowed when used memory > 'maxmemory'.")
            })

            // The unknown command in one item must not turn the OOM of another into an MGET.
            await assert.rejects(
                session.getSessionsBatch([makeAddress('111', 0), makeAddress('222', 0)]),
                /OOM/
            )
            assert.equal(attempts.mget, undefined, 'fell back to MGET')

            const mark = { ...attempts }
            await session.getSessionsBatch([makeAddress('111', 0)])
            assert.equal(countsSince(attempts, mark).getex, 1, 'GETEX was marked as missing')
        } finally {
            await dropPrefix(client, prefix)
        }
    })

    // The group list never failed on a bad sender key: it skipped the item, and still does.
    for (const oldServer of [false, true]) {
        it(`getGroupSenderKeyList skips a wrong-typed sender key and keeps the others (${oldServer ? 'GETEX unknown' : 'real server'})`, async (t) => {
            if (!host || !port) return t.skip('ZAPO_TEST_REDIS_* not set')
            if (!oldServer && !getexNative) return t.skip('this Redis has no GETEX')
            const client = newClient()
            const prefix = nextPrefix(`group${oldServer ? 'old' : 'real'}`)
            const senderKey = openOn(client, prefix).stores.senderKey('s1')
            const group = 'group-1@g.us'
            const memberKey = (user: string): string =>
                `${prefix}sk:s1:${group}:${user}:s.whatsapp.net:1`
            try {
                await senderKey.upsertSenderKey(senderKeyRecord(group, '111'))
                await senderKey.upsertSenderKey(senderKeyRecord(group, '222'))
                await client.del(memberKey('222'))
                await client.hset(memberKey('222'), 'field', 'value')
                const shared = [`${prefix}sk:grp:s1:${group}`]
                await nearExpiry(client, [memberKey('111'), ...shared])
                const attempts = oldServer
                    ? emulateOldServer(t, client, ['getex'], OLD_SERVER_ERRORS[0])
                    : failCommands(t, client, () => undefined)

                const list = await senderKey.getGroupSenderKeyList(group)

                const used = { ...attempts }
                assert.deepEqual(
                    list.skList.map((record) => record.sender.user),
                    ['111']
                )
                await pttlAbove(client, memberKey('111'), TTL - 60_000)
                await pttlAbove(client, shared[0], TTL - 60_000)
                assert.deepEqual(
                    used,
                    oldServer
                        ? { smembers: 1, hgetall: 1, getex: 2, get: 2, pexpire: 4 }
                        : { smembers: 1, hgetall: 1, getex: 2, pexpire: 2 }
                )
            } finally {
                await dropPrefix(client, prefix)
            }
        })
    }

    it('a clear whose UNLINKs fail for different reasons rejects with the real error', async (t) => {
        if (!host || !port) return t.skip('ZAPO_TEST_REDIS_* not set')
        const client = newClient()
        const prefix = nextPrefix('unlinkmixed')
        const session = openOn(client, prefix).stores.session('sess-a')
        try {
            const record = await makeSessionRecord(1)
            await session.setSessionsBatch(
                Array.from({ length: 1_300 }, (_, i) => ({
                    address: makeAddress(`user${i}`, 0),
                    session: record
                }))
            )
            // UNLINK never answers WRONGTYPE, so the second chunk fails the way a replica would.
            let unlinks = 0
            let allUnknown = false
            const attempts = failCommands(t, client, (name) => {
                if (name !== 'unlink') return undefined
                unlinks += 1
                return allUnknown || unlinks === 1
                    ? new ReplyError(OLD_SERVER_ERRORS[0]('unlink'))
                    : new ReplyError("READONLY You can't write against a read only replica.")
            })

            await assert.rejects(session.clear(), /READONLY/)
            assert.equal(attempts.del, undefined, 'fell back to DEL')
            assert.equal((await scanAll(client, `${prefix}*`)).length, 1_300)

            allUnknown = true
            const mark = { ...attempts }
            await session.clear()
            const delta = countsSince(attempts, mark)
            assert.equal(delta.unlink, 3, 'UNLINK was marked as missing')
            assert.equal(delta.del, 3)
            assert.equal((await scanAll(client, `${prefix}*`)).length, 0)
        } finally {
            await dropPrefix(client, prefix)
        }
    })

    it('rethrows a failed GETEX that is not an unknown command, and keeps using GETEX', async (t) => {
        if (!host || !port) return t.skip('ZAPO_TEST_REDIS_* not set')
        if (!getexNative) return t.skip('this Redis has no GETEX')
        const client = newClient()
        const prefix = nextPrefix('wrongtype')
        const session = openOn(client, prefix).stores.session('s1')
        const key = sessionKey(prefix, '111')
        try {
            await client.hset(key, 'field', 'value')
            await assert.rejects(session.getSession(makeAddress('111', 0)), /WRONGTYPE/)

            await client.del(key)
            await session.setSession(makeAddress('111', 0), await makeSessionRecord(1))
            const delta = await commandsDuring(client, () =>
                session.getSession(makeAddress('111', 0))
            )
            assert.deepEqual(delta, { getex: 1 })
        } finally {
            await dropPrefix(client, prefix)
        }
    })
})
