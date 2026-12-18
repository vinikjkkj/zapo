import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inflateSync } from 'node:zlib'

import type { WaAppStateSyncKey } from '@appstate/types'
import {
    WaMobileCoordinator,
    type WaMobileCoordinatorDeps
} from '@client/coordinators/WaMobileCoordinator'
import type { WaCoexHistorySource, WaCoexHistoryWindow } from '@client/messaging/coex-history'
import type { CoexProductState, CompanionHostEpochState } from '@client/persistence/companion-host'
import type { WaIncomingProtocolMessageEvent } from '@client/types'
import { type SignalKeyPair, X25519 } from '@crypto'
import { createNoopLogger } from '@infra/log/types'
import { type Proto, proto } from '@proto'
import { WA_NODE_TAGS } from '@protocol/nodes'
import { computeAdvIdentityHmac, verifyDeviceIdentityAccountSignature } from '@signal'
import { WaDeviceListMemoryStore } from '@store/memory/device-list.store'
import { type BinaryNode, findNodeChild, getFirstNodeChild, getNodeChildren } from '@transport'
import { bytesToBase64UrlSafe, uint8Equal } from '@util/bytes'

const DEVICE_JID = '5511999999999:12@s.whatsapp.net'

async function makeCompanionQr() {
    const identity = await X25519.generateKeyPair()
    const noise = await X25519.generateKeyPair()
    const advSecret = (await X25519.generateKeyPair()).privKey
    const qr = [
        'REF123',
        bytesToBase64UrlSafe(noise.pubKey),
        bytesToBase64UrlSafe(identity.pubKey),
        bytesToBase64UrlSafe(advSecret),
        'CHROME'
    ].join(',')
    return { qr, identity, noise, advSecret }
}

function pairDeviceResult(deviceJid: string): BinaryNode {
    return {
        tag: 'iq',
        attrs: { type: 'result' },
        content: [
            {
                tag: 'pair-device',
                attrs: {},
                content: [{ tag: 'device', attrs: { jid: deviceJid } }]
            }
        ]
    }
}

function mockDeps(config: {
    readonly meJid: string | undefined
    readonly meLid?: string
    readonly pushName?: string
    readonly primaryIdentity: SignalKeyPair
    readonly result?: BinaryNode
    readonly activeSyncKey?: WaAppStateSyncKey | null
    readonly serverDeviceJids?: readonly string[]
    readonly isMobilePrimary?: boolean
    readonly isBusinessPrimary?: boolean
    readonly now?: () => number
}) {
    const queries: Array<{ context: string; node: BinaryNode }> = []
    const emitted: Array<[string, unknown[]]> = []
    const keyShares: Array<{ deviceJid: string; keys: readonly WaAppStateSyncKey[] }> = []
    const protocolMessages: Array<{ deviceJid: string; protocolMessage: unknown }> = []
    const appStateMutations: Array<Record<string, unknown>> = []
    const deviceSyncCalls: { count: number; readonly argCounts: number[] } = {
        count: 0,
        argCounts: []
    }
    const incomingHandlers: Array<(node: BinaryNode) => Promise<boolean>> = []
    const protocolHandlers: Array<(event: WaIncomingProtocolMessageEvent) => void> = []
    const credentials = config.meJid
        ? {
              meJid: config.meJid,
              meLid: config.meLid,
              pushName: config.pushName,
              registrationInfo: { identityKeyPair: config.primaryIdentity }
          }
        : null
    const deps = {
        logger: createNoopLogger(),
        authClient: {
            getCurrentCredentials: () => credentials,
            persistAdvAccountType: (advAccountType: Proto.ADVEncryptionType) => {
                if (credentials) {
                    Object.assign(credentials, { advAccountType })
                }
                return Promise.resolve()
            }
        },
        messageDispatch: {
            sendAppStateSyncKeyShare: (deviceJid: string, keys: readonly WaAppStateSyncKey[]) => {
                keyShares.push({ deviceJid, keys })
                return Promise.resolve()
            },
            publishProtocolMessageToDevice: (deviceJid: string, protocolMessage: unknown) => {
                protocolMessages.push({ deviceJid, protocolMessage })
                return Promise.resolve({})
            }
        },
        chatCoordinator: {
            set: (input: Record<string, unknown>) => {
                appStateMutations.push(input)
                return Promise.resolve()
            }
        },
        deviceSync: {
            syncDeviceList: (...args: unknown[]) => {
                deviceSyncCalls.count += 1
                deviceSyncCalls.argCounts.push(args.length)
                return Promise.resolve([{ deviceJids: [...(config.serverDeviceJids ?? [])] }])
            }
        },
        appStateStore: {
            getActiveSyncKey: () => Promise.resolve(config.activeSyncKey ?? null)
        },
        stores: { deviceList: new WaDeviceListMemoryStore() },
        queryWithContext: (context: string, node: BinaryNode) => {
            queries.push({ context, node })
            return Promise.resolve(config.result ?? { tag: 'iq', attrs: { type: 'result' } })
        },
        emitEvent: (event: string, ...args: unknown[]) => {
            emitted.push([event, args])
        },
        isMobilePrimary: () => config.isMobilePrimary ?? true,
        isBusinessPrimary: () => config.isBusinessPrimary ?? true,
        now: config.now,
        subscribeProtocolMessage: (handler: (event: WaIncomingProtocolMessageEvent) => void) => {
            protocolHandlers.push(handler)
            return () => undefined
        },
        registerIncomingHandler: (registration: {
            handler: (node: BinaryNode) => Promise<boolean>
        }) => {
            incomingHandlers.push(registration.handler)
            return () => undefined
        }
    } as unknown as WaMobileCoordinatorDeps
    return {
        deps,
        queries,
        emitted,
        keyShares,
        protocolMessages,
        appStateMutations,
        deviceSyncCalls,
        incomingHandlers,
        protocolHandlers
    }
}

test('linkCompanion signs a companion-verifiable pair-device upload and records the device', async () => {
    const primaryIdentity = await X25519.generateKeyPair()
    const { qr, identity, noise, advSecret } = await makeCompanionQr()
    const { deps, queries, emitted } = mockDeps({
        meJid: '5511999999999@s.whatsapp.net',
        primaryIdentity,
        result: pairDeviceResult(DEVICE_JID)
    })
    const saved: CompanionHostEpochState[] = []
    const coordinator = new WaMobileCoordinator({
        ...deps,
        persistence: { load: () => null, save: (state) => void saved.push(state) }
    })

    const linked = await coordinator.linkCompanion(qr)
    assert.equal(linked.deviceJid, DEVICE_JID)
    assert.equal(linked.keyIndex, 1)

    const pairDeviceQuery = queries.find((query) => query.context === 'companion-host.pair-device')
    assert.ok(pairDeviceQuery)
    const iq = pairDeviceQuery.node
    assert.equal(iq.attrs.to, 's.whatsapp.net')
    assert.equal(iq.attrs.type, 'set')
    assert.equal(iq.attrs.xmlns, 'md')

    const pairDevice = getFirstNodeChild(iq)
    assert.ok(pairDevice)
    assert.equal(pairDevice.tag, 'pair-device')
    assert.deepEqual(
        getNodeChildren(pairDevice).map((child) => child.tag),
        ['ref', 'pub-key', 'device-identity', 'key-index-list', 'client-props']
    )

    const pubKey = findNodeChild(pairDevice, 'pub-key')?.content
    assert.ok(pubKey instanceof Uint8Array)
    assert.equal(uint8Equal(pubKey, noise.pubKey), true)

    const deviceIdentity = findNodeChild(pairDevice, 'device-identity')?.content
    assert.ok(deviceIdentity instanceof Uint8Array)
    const wrapped = proto.ADVSignedDeviceIdentityHMAC.decode(deviceIdentity)
    assert.equal(
        uint8Equal(computeAdvIdentityHmac(advSecret, wrapped.details!), wrapped.hmac!),
        true
    )
    const signed = proto.ADVSignedDeviceIdentity.decode(wrapped.details!)
    assert.equal(
        await verifyDeviceIdentityAccountSignature(
            signed.details!,
            signed.accountSignature!,
            identity.pubKey,
            signed.accountSignatureKey!
        ),
        true
    )

    const linkedEvent = emitted.find(([event]) => event === 'companion_host_linked')
    assert.ok(linkedEvent)
    assert.deepEqual(linkedEvent[1][0], { deviceJid: DEVICE_JID, keyIndex: 1 })

    const lastSave = saved.at(-1)
    assert.ok(lastSave)
    assert.equal(lastSave.currentKeyIndex, 1)
    assert.equal(lastSave.companions.length, 1)
    assert.equal(lastSave.companions[0].deviceJid, DEVICE_JID)
})

test('linkCompanion auto-provisions the companion with an INITIAL_BOOTSTRAP history sync', async () => {
    const primaryIdentity = await X25519.generateKeyPair()
    const { qr } = await makeCompanionQr()
    const { deps, protocolMessages } = mockDeps({
        meJid: '5511999999999@s.whatsapp.net',
        primaryIdentity,
        result: pairDeviceResult(DEVICE_JID)
    })
    const coordinator = new WaMobileCoordinator({
        ...deps,
        persistence: { load: () => null, save: () => undefined }
    })

    await coordinator.linkCompanion(qr)
    await new Promise((resolve) => setTimeout(resolve, 150))

    const historyMsg = protocolMessages.find(
        (entry) =>
            (entry.protocolMessage as Proto.Message.IProtocolMessage).type ===
            proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION
    )
    assert.ok(historyMsg, 'a history-sync notification is pushed on link')
    assert.equal(historyMsg.deviceJid, DEVICE_JID)
    const inline = (historyMsg.protocolMessage as Proto.Message.IProtocolMessage)
        .historySyncNotification?.initialHistBootstrapInlinePayload
    assert.ok(inline instanceof Uint8Array)
    const historySync = proto.HistorySync.decode(inflateSync(inline))
    assert.equal(historySync.syncType, proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP)
})

test('linkCompanion seeds the primary setting_pushName into critical_block app-state', async () => {
    const primaryIdentity = await X25519.generateKeyPair()
    const { qr } = await makeCompanionQr()
    const { deps, appStateMutations } = mockDeps({
        meJid: '5511999999999@s.whatsapp.net',
        pushName: 'Alice',
        primaryIdentity,
        result: pairDeviceResult(DEVICE_JID)
    })
    const coordinator = new WaMobileCoordinator({
        ...deps,
        persistence: { load: () => null, save: () => undefined }
    })

    await coordinator.linkCompanion(qr)

    const pushNameMutation = appStateMutations.find((m) => m.schema === 'SettingPushName')
    assert.ok(pushNameMutation, 'a SettingPushName app-state mutation is seeded on link')
    assert.equal(pushNameMutation.name, 'Alice')
})

test('linkCompanion falls back to the meJid user for setting_pushName when no push name', async () => {
    const primaryIdentity = await X25519.generateKeyPair()
    const { qr } = await makeCompanionQr()
    const { deps, appStateMutations } = mockDeps({
        meJid: '5511999999999@s.whatsapp.net',
        primaryIdentity,
        result: pairDeviceResult(DEVICE_JID)
    })
    const coordinator = new WaMobileCoordinator({
        ...deps,
        persistence: { load: () => null, save: () => undefined }
    })

    await coordinator.linkCompanion(qr)

    const pushNameMutation = appStateMutations.find((m) => m.schema === 'SettingPushName')
    assert.ok(pushNameMutation)
    assert.equal(pushNameMutation.name, '5511999999999')
})

test('linkCompanion declares LID chat-db migration in <client-props> for a LID-native account', async () => {
    const primaryIdentity = await X25519.generateKeyPair()
    const { qr } = await makeCompanionQr()
    const { deps, queries } = mockDeps({
        meJid: '5511999999999@s.whatsapp.net',
        meLid: '226951105134689@lid',
        primaryIdentity,
        result: pairDeviceResult(DEVICE_JID)
    })
    const coordinator = new WaMobileCoordinator({
        ...deps,
        persistence: { load: () => null, save: () => undefined }
    })

    await coordinator.linkCompanion(qr)

    const pairDeviceQuery = queries.find((query) => query.context === 'companion-host.pair-device')
    assert.ok(pairDeviceQuery)
    const pairDevice = getFirstNodeChild(pairDeviceQuery.node)
    assert.ok(pairDevice)
    const clientPropsNode = findNodeChild(pairDevice, 'client-props')
    assert.ok(clientPropsNode?.content instanceof Uint8Array)
    const clientProps = proto.ClientPairingProps.decode(clientPropsNode.content)
    assert.equal(clientProps.isChatDbLidMigrated, true)
    assert.equal(clientProps.isSyncdPureLidSession, true)
    assert.equal(clientProps.isSyncdSnapshotRecoveryEnabled, false)
})

test('linkCompanion rejects and emits an error without a registered primary session', async () => {
    const primaryIdentity = await X25519.generateKeyPair()
    const { qr } = await makeCompanionQr()
    const { deps, emitted } = mockDeps({ meJid: undefined, primaryIdentity })
    const coordinator = new WaMobileCoordinator(deps)

    await assert.rejects(() => coordinator.linkCompanion(qr), /registered primary session/)
    assert.ok(emitted.find(([event]) => event === 'companion_host_error'))
})

test('shareAppStateSyncKeys pushes the primary active key to the companion', async () => {
    const primaryIdentity = await X25519.generateKeyPair()
    const activeSyncKey: WaAppStateSyncKey = {
        keyId: new Uint8Array([1, 2, 3]),
        keyData: new Uint8Array(32),
        timestamp: 1
    }
    const { deps, keyShares } = mockDeps({
        meJid: '5511999999999@s.whatsapp.net',
        primaryIdentity,
        activeSyncKey
    })
    const coordinator = new WaMobileCoordinator(deps)

    await coordinator.shareAppStateSyncKeys(DEVICE_JID)
    assert.equal(keyShares.length, 1)
    assert.equal(keyShares[0].deviceJid, DEVICE_JID)
    assert.deepEqual(keyShares[0].keys, [activeSyncKey])
})

test('shareAppStateSyncKeys throws when the primary has no active app-state key', async () => {
    const primaryIdentity = await X25519.generateKeyPair()
    const { deps, keyShares } = mockDeps({
        meJid: '5511999999999@s.whatsapp.net',
        primaryIdentity,
        activeSyncKey: null
    })
    const coordinator = new WaMobileCoordinator(deps)

    await assert.rejects(
        () => coordinator.shareAppStateSyncKeys(DEVICE_JID),
        /no active app-state sync key/
    )
    assert.equal(keyShares.length, 0)
})

test('revokeCompanion removes the device, drops it from the epoch, and republishes', async () => {
    const primaryIdentity = await X25519.generateKeyPair()
    const { deps, queries } = mockDeps({
        meJid: '5511999999999@s.whatsapp.net',
        primaryIdentity,
        result: { tag: 'iq', attrs: { type: 'result' } }
    })
    const saved: CompanionHostEpochState[] = []
    const seeded: CompanionHostEpochState = {
        rawId: 123,
        currentKeyIndex: 1,
        companions: [
            {
                deviceJid: DEVICE_JID,
                keyIndex: 1,
                companionIdentityPublicKey: new Uint8Array([1, 2, 3]),
                addedAtSeconds: 1
            }
        ]
    }
    const coordinator = new WaMobileCoordinator({
        ...deps,
        persistence: { load: () => seeded, save: (state) => void saved.push(state) }
    })

    await coordinator.revokeCompanion(DEVICE_JID)

    const removeQuery = queries.find((query) => query.context === 'companion-host.remove-device')
    assert.ok(removeQuery)
    const removeNode = getFirstNodeChild(removeQuery.node)
    assert.equal(removeNode?.tag, 'remove-companion-device')
    assert.equal(removeNode?.attrs.jid, DEVICE_JID)
    assert.ok(queries.find((query) => query.context === 'companion-host.key-index-list'))
    assert.deepEqual(await coordinator.listCompanions(), [])
    assert.equal(saved.at(-1)?.companions.length, 0)
})

test('revokeCompanion throws for an untracked companion', async () => {
    const primaryIdentity = await X25519.generateKeyPair()
    const { deps } = mockDeps({ meJid: '5511999999999@s.whatsapp.net', primaryIdentity })
    const coordinator = new WaMobileCoordinator({
        ...deps,
        persistence: {
            load: () => ({ rawId: 1, currentKeyIndex: 0, companions: [] }),
            save: () => undefined
        }
    })

    await assert.rejects(
        () => coordinator.revokeCompanion('639079515517:9@s.whatsapp.net'),
        /not tracked/
    )
})

test('revokeAllCompanions removes every device with all="true" and clears the epoch', async () => {
    const primaryIdentity = await X25519.generateKeyPair()
    const { deps, queries, emitted } = mockDeps({
        meJid: '5511999999999@s.whatsapp.net',
        primaryIdentity,
        result: { tag: 'iq', attrs: { type: 'result' } }
    })
    const seeded: CompanionHostEpochState = {
        rawId: 123,
        currentKeyIndex: 2,
        companions: [
            {
                deviceJid: '5511999999999:8@s.whatsapp.net',
                keyIndex: 1,
                companionIdentityPublicKey: new Uint8Array([1]),
                addedAtSeconds: 1
            },
            {
                deviceJid: '5511999999999:9@s.whatsapp.net',
                keyIndex: 2,
                companionIdentityPublicKey: new Uint8Array([2]),
                addedAtSeconds: 2
            }
        ]
    }
    const coordinator = new WaMobileCoordinator({
        ...deps,
        persistence: { load: () => seeded, save: () => undefined }
    })

    await coordinator.revokeAllCompanions()

    const removeQuery = queries.find(
        (query) => query.context === 'companion-host.remove-all-devices'
    )
    assert.ok(removeQuery)
    const removeNode = getFirstNodeChild(removeQuery.node)
    assert.equal(removeNode?.tag, 'remove-companion-device')
    assert.equal(removeNode?.attrs.all, 'true')
    assert.equal(removeNode?.attrs.jid, undefined)
    assert.equal(removeNode?.attrs.reason, 'user_initiated')
    assert.ok(queries.find((query) => query.context === 'companion-host.key-index-list'))
    assert.deepEqual(await coordinator.listCompanions(), [])

    const revoked = emitted.filter(([event]) => event === 'companion_host_revoked')
    assert.equal(revoked.length, 2)
})

test('reconcileCompanions drops companions the server no longer lists', async () => {
    const primaryIdentity = await X25519.generateKeyPair()
    const KEEP = '5511999999999:9@s.whatsapp.net'
    const GONE = '5511999999999:8@s.whatsapp.net'
    const { deps, emitted } = mockDeps({
        meJid: '5511999999999@s.whatsapp.net',
        primaryIdentity,
        serverDeviceJids: ['5511999999999@s.whatsapp.net', KEEP]
    })
    const saved: CompanionHostEpochState[] = []
    const seeded: CompanionHostEpochState = {
        rawId: 1,
        currentKeyIndex: 9,
        companions: [
            {
                deviceJid: GONE,
                keyIndex: 8,
                companionIdentityPublicKey: new Uint8Array([1]),
                addedAtSeconds: 1
            },
            {
                deviceJid: KEEP,
                keyIndex: 9,
                companionIdentityPublicKey: new Uint8Array([2]),
                addedAtSeconds: 2
            }
        ]
    }
    const coordinator = new WaMobileCoordinator({
        ...deps,
        persistence: { load: () => seeded, save: (state) => void saved.push(state) }
    })

    const removed = await coordinator.reconcileCompanions()
    assert.deepEqual(removed, [GONE])
    assert.deepEqual(
        (await coordinator.listCompanions()).map((companion) => companion.deviceJid),
        [KEEP]
    )
    assert.equal(saved.at(-1)?.companions.length, 1)
    const revoked = emitted.filter(([event]) => event === 'companion_host_revoked')
    assert.equal(revoked.length, 1)
    assert.deepEqual(revoked[0][1][0], { deviceJid: GONE })
})

test('reconcileCompanions skips the server query when the tracked set is empty', async () => {
    const primaryIdentity = await X25519.generateKeyPair()
    const { deps, deviceSyncCalls } = mockDeps({
        meJid: '5511999999999@s.whatsapp.net',
        primaryIdentity,
        serverDeviceJids: ['5511999999999@s.whatsapp.net']
    })
    const coordinator = new WaMobileCoordinator({
        ...deps,
        persistence: {
            load: () => ({ rawId: 1, currentKeyIndex: 0, companions: [] }),
            save: () => undefined
        }
    })
    assert.deepEqual(await coordinator.reconcileCompanions(), [])
    assert.equal(deviceSyncCalls.count, 0)
})

test('reconcileCompanions reads the cached device list for a primary that does not host coex', async () => {
    const primaryIdentity = await X25519.generateKeyPair()
    const { deps, deviceSyncCalls } = mockDeps({
        meJid: '5511999999999@s.whatsapp.net',
        primaryIdentity,
        serverDeviceJids: ['5511999999999@s.whatsapp.net', '5511999999999:9@s.whatsapp.net']
    })
    const coordinator = new WaMobileCoordinator({
        ...deps,
        persistence: {
            load: () => ({
                rawId: 1,
                currentKeyIndex: 9,
                companions: [
                    {
                        deviceJid: '5511999999999:9@s.whatsapp.net',
                        keyIndex: 9,
                        companionIdentityPublicKey: new Uint8Array([2]),
                        addedAtSeconds: 2
                    }
                ]
            }),
            save: () => undefined
        }
    })

    assert.deepEqual(await coordinator.reconcileCompanions(), [])

    assert.equal(deviceSyncCalls.count, 1)
    assert.deepEqual(deviceSyncCalls.argCounts, [1], 'the lookup is the plain, cacheable one')
})

test('reconcileCompanions never queries the server without a companion store', async () => {
    const primaryIdentity = await X25519.generateKeyPair()
    const { deps, deviceSyncCalls } = mockDeps({
        meJid: '5511999999999@s.whatsapp.net',
        primaryIdentity
    })
    const coordinator = new WaMobileCoordinator({ ...deps })
    assert.deepEqual(await coordinator.reconcileCompanions(), [])
    assert.equal(deviceSyncCalls.count, 0)
})

test('account_sync prunes companions from the notification payload (LID devices, PN epoch)', async () => {
    const primaryIdentity = await X25519.generateKeyPair()
    const KEEP = '639094882867:10@s.whatsapp.net'
    const { deps, emitted, incomingHandlers, deviceSyncCalls } = mockDeps({
        meJid: '639094882867@s.whatsapp.net',
        meLid: '226951105134689@lid',
        primaryIdentity
    })
    const seeded: CompanionHostEpochState = {
        rawId: 1,
        currentKeyIndex: 10,
        companions: [
            {
                deviceJid: KEEP,
                keyIndex: 10,
                companionIdentityPublicKey: new Uint8Array([1]),
                addedAtSeconds: 1
            }
        ]
    }
    const coordinator = new WaMobileCoordinator({
        ...deps,
        persistence: { load: () => seeded, save: () => undefined }
    })

    const node: BinaryNode = {
        tag: 'notification',
        attrs: { type: 'account_sync' },
        content: [
            {
                tag: 'devices',
                attrs: {},
                content: [{ tag: 'device', attrs: { jid: '226951105134689@lid' } }]
            }
        ]
    }
    await incomingHandlers[0](node)
    await new Promise((resolve) => setTimeout(resolve, 0))

    assert.deepEqual(await coordinator.listCompanions(), [])
    assert.equal(deviceSyncCalls.count, 0)
    const revoked = emitted.filter(([event]) => event === 'companion_host_revoked')
    assert.equal(revoked.length, 1)
    assert.deepEqual(revoked[0][1][0], { deviceJid: KEEP })
})

test('mobile operations are gated to mobile-primary sessions', async () => {
    const primaryIdentity = await X25519.generateKeyPair()
    const { deps, deviceSyncCalls } = mockDeps({
        meJid: '5511999999999@s.whatsapp.net',
        primaryIdentity,
        isMobilePrimary: false
    })
    const coordinator = new WaMobileCoordinator({
        ...deps,
        persistence: {
            load: () => ({
                rawId: 1,
                currentKeyIndex: 1,
                companions: [
                    {
                        deviceJid: '5511999999999:1@s.whatsapp.net',
                        keyIndex: 1,
                        companionIdentityPublicKey: new Uint8Array([1]),
                        addedAtSeconds: 1
                    }
                ]
            }),
            save: () => undefined
        }
    })

    await assert.rejects(() => coordinator.linkCompanionByCode('12345678'), /mobile-primary/)
    await assert.rejects(() => coordinator.revokeAllCompanions(), /mobile-primary/)
    assert.deepEqual(await coordinator.reconcileCompanions(), [])
    assert.equal(deviceSyncCalls.count, 0)
})

test('linkCompanionByCode rejects when no companion is pending', async () => {
    const primaryIdentity = await X25519.generateKeyPair()
    const { deps, emitted } = mockDeps({
        meJid: '5511999999999@s.whatsapp.net',
        primaryIdentity
    })
    const coordinator = new WaMobileCoordinator({
        ...deps,
        persistence: { load: () => null, save: () => undefined }
    })

    await assert.rejects(() => coordinator.linkCompanionByCode('12345678'), /no pending companion/)
    assert.ok(emitted.some(([event]) => event === 'companion_host_error'))
})

test('linkCompanionByCode rejects cleanly when primary_hello fails', async () => {
    const primaryIdentity = await X25519.generateKeyPair()
    const { deps, emitted, incomingHandlers } = mockDeps({
        meJid: '5511999999999@s.whatsapp.net',
        primaryIdentity
    })
    const coordinator = new WaMobileCoordinator({
        ...deps,
        persistence: { load: () => null, save: () => undefined },
        queryWithContext: (context: string) =>
            context === 'companion-host.primary-hello'
                ? Promise.reject(new Error('primary-hello boom'))
                : Promise.resolve({ tag: 'iq', attrs: { type: 'result' } })
    })

    const authKey = (await X25519.generateKeyPair()).pubKey
    const helloNode: BinaryNode = {
        tag: 'notification',
        attrs: {},
        content: [
            {
                tag: WA_NODE_TAGS.LINK_CODE_COMPANION_REG,
                attrs: { stage: 'companion_hello' },
                content: [
                    { tag: WA_NODE_TAGS.LINK_CODE_PAIRING_REF, attrs: {}, content: 'REFCODE' },
                    {
                        tag: WA_NODE_TAGS.LINK_CODE_PAIRING_WRAPPED_COMPANION_EPHEMERAL_PUB,
                        attrs: {},
                        content: new Uint8Array(80)
                    },
                    {
                        tag: WA_NODE_TAGS.COMPANION_SERVER_AUTH_KEY_PUB,
                        attrs: {},
                        content: authKey
                    }
                ]
            }
        ]
    }
    await incomingHandlers[0](helloNode)

    await assert.rejects(() => coordinator.linkCompanionByCode('12345678'), /primary-hello boom/)
    assert.ok(emitted.some(([event]) => event === 'companion_host_error'))

    const finishNode: BinaryNode = {
        tag: 'notification',
        attrs: {},
        content: [
            {
                tag: WA_NODE_TAGS.LINK_CODE_COMPANION_REG,
                attrs: { stage: 'companion_finish' },
                content: [
                    { tag: WA_NODE_TAGS.LINK_CODE_PAIRING_REF, attrs: {}, content: 'REFCODE' },
                    {
                        tag: WA_NODE_TAGS.LINK_CODE_PAIRING_WRAPPED_KEY_BUNDLE,
                        attrs: {},
                        content: new Uint8Array(64)
                    },
                    {
                        tag: WA_NODE_TAGS.COMPANION_IDENTITY_PUBLIC,
                        attrs: {},
                        content: new Uint8Array(32)
                    }
                ]
            }
        ]
    }
    await assert.doesNotReject(() => incomingHandlers[0](finishNode))
})

test('revoking the last companion drops its key index from the republished list', async () => {
    const primaryIdentity = await X25519.generateKeyPair()
    const REVOKED = '5511999999999:2@s.whatsapp.net'
    const { deps, queries, incomingHandlers } = mockDeps({
        meJid: '5511999999999@s.whatsapp.net',
        primaryIdentity,
        result: { tag: 'iq', attrs: { type: 'result' } }
    })
    const coordinator = new WaMobileCoordinator({
        ...deps,
        persistence: {
            load: () => ({
                rawId: 1,
                currentKeyIndex: 2,
                companions: [
                    {
                        deviceJid: REVOKED,
                        keyIndex: 2,
                        companionIdentityPublicKey: new Uint8Array([1]),
                        addedAtSeconds: 1
                    }
                ]
            }),
            save: () => undefined
        }
    })

    await incomingHandlers[0]({
        tag: 'notification',
        attrs: { type: 'account_sync' },
        content: [
            {
                tag: 'devices',
                attrs: {},
                content: [{ tag: 'device', attrs: { jid: REVOKED, 'key-index': '2' } }]
            }
        ]
    })

    await coordinator.revokeCompanion(REVOKED)

    const publish = queries.find((query) => query.context === 'companion-host.key-index-list')
    assert.ok(publish)
    const content = findNodeChild(publish.node, 'key-index-list')?.content
    assert.ok(content instanceof Uint8Array)
    const signed = proto.ADVSignedKeyIndexList.decode(content)
    assert.ok(signed.details)
    const details = proto.ADVKeyIndexList.decode(signed.details)
    assert.deepEqual([...details.validIndexes], [0])
    assert.equal(details.currentIndex, 0)
})

const ME_JID = '5511999999999@s.whatsapp.net'
const HOSTED_JID = '5511999999999:99@hosted'
const COEX_NOW = 1_800_000_000_000
const DAY = 86_400_000
const FULL_HISTORY_CODES =
    proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult
        .FullHistorySyncOnDemandResponseCode

async function waitFor(predicate: () => boolean, timeoutMs = 20_000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
        if (Date.now() > deadline) {
            throw new Error('waitFor timed out')
        }
        await new Promise((resolve) => setTimeout(resolve, 5))
    }
}

function protocolTypeOf(entry: { readonly protocolMessage: unknown }) {
    return (entry.protocolMessage as Proto.Message.IProtocolMessage).type
}

function coexRequestEvent(
    overrides: {
        readonly id?: string
        readonly fromMe?: boolean
        readonly senderDevice?: number
        readonly metadata?: Proto.Message.IFullHistorySyncOnDemandRequestMetadata | null
        readonly omitBody?: boolean
        readonly fullSyncDaysLimit?: number
    } = {}
): WaIncomingProtocolMessageEvent {
    const metadata =
        overrides.metadata === undefined
            ? { requestId: 'REQ-1', businessProduct: 'business_platform' }
            : overrides.metadata
    return {
        rawNode: { tag: 'message', attrs: {} },
        key: {
            remoteJid: ME_JID,
            id: overrides.id ?? 'STANZA-1',
            fromMe: overrides.fromMe ?? true,
            isGroup: false,
            isBroadcast: false,
            isNewsletter: false,
            senderDevice: overrides.senderDevice ?? 99
        },
        protocolMessage: {
            type: proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_MESSAGE,
            peerDataOperationRequestMessage: {
                peerDataOperationRequestType:
                    proto.Message.PeerDataOperationRequestType.FULL_HISTORY_SYNC_ON_DEMAND,
                ...(overrides.omitBody
                    ? {}
                    : {
                          fullHistorySyncOnDemandRequest: {
                              ...(metadata ? { requestMetadata: metadata } : {}),
                              ...(overrides.fullSyncDaysLimit !== undefined
                                  ? {
                                        historySyncConfig: {
                                            fullSyncDaysLimit: overrides.fullSyncDaysLimit
                                        }
                                    }
                                  : {})
                          }
                      })
            }
        }
    }
}

async function coexSetup(
    config: {
        readonly business?: boolean
        readonly hosted?: boolean
        readonly products?: readonly CoexProductState[]
        readonly source?: WaCoexHistorySource
        /** Devices the server lists for the account when no hosted record is tracked. */
        readonly serverDeviceJids?: readonly string[]
    } = {}
) {
    const primaryIdentity = await X25519.generateKeyPair()
    const mock = mockDeps({
        meJid: ME_JID,
        serverDeviceJids: config.serverDeviceJids,
        primaryIdentity,
        isBusinessPrimary: config.business ?? true,
        now: () => COEX_NOW
    })
    const seeded: CompanionHostEpochState = {
        rawId: 1,
        currentKeyIndex: 5,
        companions:
            config.hosted === false
                ? []
                : [
                      {
                          deviceJid: HOSTED_JID,
                          keyIndex: 5,
                          companionIdentityPublicKey: new Uint8Array([1]),
                          addedAtSeconds: 1
                      }
                  ],
        coexProducts: config.products ?? [
            {
                entrypoint: 1,
                productId: 'default',
                onboardingTs: COEX_NOW - 2 * DAY,
                chatHistorySharedTs: COEX_NOW - DAY
            }
        ]
    }
    const coordinator = new WaMobileCoordinator({
        ...mock.deps,
        persistence: { load: () => seeded, save: () => undefined },
        coexHistorySource: config.source
    })
    const request = async (event: WaIncomingProtocolMessageEvent) => {
        mock.protocolHandlers[0](event)
        await new Promise((resolve) => setTimeout(resolve, 20))
    }
    const responses = () =>
        mock.protocolMessages.filter(
            (entry) =>
                protocolTypeOf(entry) ===
                proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE
        )
    const chunks = () =>
        mock.protocolMessages.filter(
            (entry) =>
                protocolTypeOf(entry) ===
                proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION
        )
    return { coordinator, request, responses, chunks, ...mock }
}

function responseCodeOf(entry: { readonly protocolMessage: unknown }) {
    return (entry.protocolMessage as Proto.Message.IProtocolMessage)
        .peerDataOperationRequestResponseMessage?.peerDataOperationResult?.[0]
        ?.fullHistorySyncOnDemandRequestResponse?.responseCode
}

function webMessage(id: string, timestampMs: number, message: Proto.IMessage) {
    return {
        message: {
            key: { id, fromMe: false, remoteJid: '5511888888888@s.whatsapp.net' },
            messageTimestamp: Math.floor(timestampMs / 1_000),
            message
        }
    }
}

test('linking a hosted companion without consent sends NO_HISTORY instead of the bootstrap', async () => {
    const primaryIdentity = await X25519.generateKeyPair()
    const { qr } = await makeCompanionQr()
    const activeSyncKey: WaAppStateSyncKey = {
        keyId: new Uint8Array([1, 2, 3]),
        keyData: new Uint8Array(32),
        timestamp: 1
    }
    const { deps, protocolMessages, keyShares } = mockDeps({
        meJid: ME_JID,
        primaryIdentity,
        result: pairDeviceResult(HOSTED_JID),
        activeSyncKey
    })
    const coordinator = new WaMobileCoordinator({
        ...deps,
        persistence: { load: () => null, save: () => undefined }
    })

    await coordinator.linkCompanion(qr)
    await waitFor(() => keyShares.length === 1)

    const history = protocolMessages.filter(
        (entry) =>
            protocolTypeOf(entry) === proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION
    )
    assert.equal(history.length, 1)
    assert.equal(history[0].deviceJid, HOSTED_JID)
    const notification = (history[0].protocolMessage as Proto.Message.IProtocolMessage)
        .historySyncNotification
    assert.equal(notification?.syncType, proto.Message.HistorySyncType.NO_HISTORY)
    assert.equal(notification?.initialHistBootstrapInlinePayload, undefined)
    assert.equal(keyShares[0].deviceJid, HOSTED_JID)
})

test('linking a hosted companion with consent defers history and still shares the app-state key', async () => {
    const primaryIdentity = await X25519.generateKeyPair()
    const { qr } = await makeCompanionQr()
    const activeSyncKey: WaAppStateSyncKey = {
        keyId: new Uint8Array([1, 2, 3]),
        keyData: new Uint8Array(32),
        timestamp: 1
    }
    const { deps, protocolMessages, keyShares } = mockDeps({
        meJid: ME_JID,
        primaryIdentity,
        result: pairDeviceResult(HOSTED_JID),
        activeSyncKey
    })
    const coordinator = new WaMobileCoordinator({
        ...deps,
        persistence: { load: () => null, save: () => undefined }
    })
    await coordinator.grantCoexHistoryConsent(1)

    await coordinator.linkCompanion(qr)
    await waitFor(() => keyShares.length === 1)
    await new Promise((resolve) => setTimeout(resolve, 30))

    assert.equal(keyShares[0].deviceJid, HOSTED_JID)
    assert.equal(
        protocolMessages.some(
            (entry) =>
                protocolTypeOf(entry) ===
                proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION
        ),
        false
    )
})

test('a hosted companion whose consent was withdrawn is treated as having none at pairing', async () => {
    const primaryIdentity = await X25519.generateKeyPair()
    const { qr } = await makeCompanionQr()
    const { deps, protocolMessages } = mockDeps({
        meJid: ME_JID,
        primaryIdentity,
        result: pairDeviceResult(HOSTED_JID)
    })
    const coordinator = new WaMobileCoordinator({
        ...deps,
        persistence: { load: () => null, save: () => undefined }
    })
    await coordinator.grantCoexHistoryConsent(1)
    await coordinator.declineCoexHistoryConsent(1)

    await coordinator.linkCompanion(qr)
    await waitFor(() => protocolMessages.length >= 1)

    const notification = (protocolMessages[0].protocolMessage as Proto.Message.IProtocolMessage)
        .historySyncNotification
    assert.equal(notification?.syncType, proto.Message.HistorySyncType.NO_HISTORY)
})

test('coex history consent is recorded, listed, persisted and survives epoch rewrites', async () => {
    const primaryIdentity = await X25519.generateKeyPair()
    const { qr } = await makeCompanionQr()
    const { deps } = mockDeps({
        meJid: ME_JID,
        primaryIdentity,
        result: pairDeviceResult(DEVICE_JID),
        now: () => 1_000
    })
    const saved: CompanionHostEpochState[] = []
    const coordinator = new WaMobileCoordinator({
        ...deps,
        persistence: { load: () => null, save: (state) => void saved.push(state) }
    })

    const granted = await coordinator.grantCoexHistoryConsent(1)
    assert.deepEqual(granted, {
        entrypoint: 1,
        productId: 'default',
        onboardingTs: 1_000,
        chatHistorySharedTs: 1_000
    })
    assert.deepEqual(saved.at(-1)?.coexProducts, [granted])

    await coordinator.linkCompanion(qr)
    assert.deepEqual(saved.at(-1)?.coexProducts, [granted], 'linking keeps the consent')

    const declined = await coordinator.declineCoexHistoryConsent(1)
    assert.deepEqual(declined, { ...granted, chatHistorySharedTs: 0 })
    assert.deepEqual(await coordinator.listCoexProducts(), [declined])

    const reloaded = new WaMobileCoordinator({
        ...deps,
        persistence: { load: () => saved.at(-1) ?? null, save: () => undefined }
    })
    assert.deepEqual(await reloaded.listCoexProducts(), [declined])
})

test('coex consent rejects an invalid entrypoint', async () => {
    const primaryIdentity = await X25519.generateKeyPair()
    const { deps } = mockDeps({ meJid: ME_JID, primaryIdentity })
    const coordinator = new WaMobileCoordinator({
        ...deps,
        persistence: { load: () => null, save: () => undefined }
    })

    await assert.rejects(
        () => coordinator.grantCoexHistoryConsent(0 as unknown as 1),
        /invalid coex entrypoint/
    )
})

test('a consented hosted device gets a REQUEST_SUCCESS reply and the in-window 1:1 history', async () => {
    const consentTs = COEX_NOW - DAY
    const seen: WaCoexHistoryWindow[] = []
    const source: WaCoexHistorySource = (window) => {
        seen.push(window)
        return [
            {
                id: '5511888888888@s.whatsapp.net',
                messages: [
                    webMessage('IN-2', consentTs - 1_000, { conversation: 'two' }),
                    webMessage('IN-1', consentTs - 2_000, { conversation: 'one' }),
                    webMessage('TOO-OLD', consentTs - 181 * DAY, { conversation: 'old' }),
                    webMessage('AFTER', consentTs + 5_000, { conversation: 'after consent' }),
                    webMessage('EPHEMERAL', consentTs - 3_000, {
                        extendedTextMessage: { text: 'e', contextInfo: { expiration: 60 } }
                    }),
                    webMessage('VIEW-ONCE', consentTs - 4_000, {
                        imageMessage: { viewOnce: true }
                    })
                ]
            },
            {
                id: '120363000000000000@g.us',
                messages: [webMessage('GROUP', consentTs - 1_000, { conversation: 'group' })]
            }
        ]
    }
    const setup = await coexSetup({ source })

    await setup.request(coexRequestEvent())
    await waitFor(() => setup.chunks().length === 1)

    assert.deepEqual(seen, [{ fromMs: consentTs - 180 * DAY, toMs: consentTs }])
    assert.equal(setup.responses().length, 1)
    const response = (setup.responses()[0].protocolMessage as Proto.Message.IProtocolMessage)
        .peerDataOperationRequestResponseMessage
    assert.equal(
        response?.peerDataOperationRequestType,
        proto.Message.PeerDataOperationRequestType.FULL_HISTORY_SYNC_ON_DEMAND
    )
    assert.equal(response?.stanzaId, 'STANZA-1')
    assert.equal(
        response?.peerDataOperationResult?.[0]?.fullHistorySyncOnDemandRequestResponse
            ?.requestMetadata?.requestId,
        'REQ-1'
    )
    assert.equal(responseCodeOf(setup.responses()[0]), FULL_HISTORY_CODES.REQUEST_SUCCESS)
    assert.equal(setup.responses()[0].deviceJid, HOSTED_JID)

    const chunk = setup.chunks()[0]
    assert.equal(chunk.deviceJid, HOSTED_JID)
    const notification = (chunk.protocolMessage as Proto.Message.IProtocolMessage)
        .historySyncNotification
    assert.equal(notification?.syncType, proto.Message.HistorySyncType.FULL)
    assert.equal(notification?.peerDataRequestSessionId, 'STANZA-1')
    assert.equal(notification?.fullHistorySyncOnDemandRequestMetadata?.requestId, 'REQ-1')
    assert.equal(
        notification?.fullHistorySyncOnDemandRequestMetadata?.businessProduct,
        'business_platform'
    )
    const inline = notification?.initialHistBootstrapInlinePayload
    assert.ok(inline instanceof Uint8Array)
    const historySync = proto.HistorySync.decode(inflateSync(inline))
    assert.equal(historySync.syncType, proto.HistorySync.HistorySyncType.FULL)
    assert.equal(historySync.progress, 100)
    assert.equal(historySync.conversations.length, 1)
    assert.equal(historySync.conversations[0].id, '5511888888888@s.whatsapp.net')
    assert.deepEqual(
        historySync.conversations[0].messages?.map((entry) => entry.message?.key?.id),
        ['IN-1', 'IN-2']
    )
    const emitted = setup.emitted.find(([event]) => event === 'coex_history_requested')
    assert.ok(emitted)
    assert.equal((emitted[1][0] as { responseCode: number }).responseCode, 0)
})

test('the hosted device fullSyncDaysLimit shortens the history window below 180 days', async () => {
    const consentTs = COEX_NOW - DAY
    const seen: WaCoexHistoryWindow[] = []
    const setup = await coexSetup({
        source: (window) => {
            seen.push(window)
            return []
        }
    })

    await setup.request(coexRequestEvent({ fullSyncDaysLimit: 30 }))
    await waitFor(() => setup.chunks().length === 1)

    assert.deepEqual(seen, [{ fromMs: consentTs - 30 * DAY, toMs: consentTs }])
})

test('a request with no eligible history still sends one empty chunk so the sync ends', async () => {
    const setup = await coexSetup({ source: () => [] })

    await setup.request(coexRequestEvent())
    await waitFor(() => setup.chunks().length === 1)

    const inline = (setup.chunks()[0].protocolMessage as Proto.Message.IProtocolMessage)
        .historySyncNotification?.initialHistBootstrapInlinePayload
    assert.ok(inline instanceof Uint8Array)
    const historySync = proto.HistorySync.decode(inflateSync(inline))
    assert.equal(historySync.conversations.length, 0)
    assert.equal(historySync.progress, 100)
})

test('full history requests get the documented error codes and no history', async () => {
    const pastConsent = (ageMs: number): readonly CoexProductState[] => [
        {
            entrypoint: 1,
            productId: 'default',
            onboardingTs: 1,
            chatHistorySharedTs: COEX_NOW - ageMs
        }
    ]
    const cases: ReadonlyArray<{
        readonly name: string
        readonly code: number
        readonly config: Parameters<typeof coexSetup>[0]
        readonly event?: WaIncomingProtocolMessageEvent
    }> = [
        {
            name: 'non business primary',
            code: FULL_HISTORY_CODES.ERROR_REQUEST_ON_NON_SMB_PRIMARY,
            config: { business: false }
        },
        {
            name: 'unknown product',
            code: FULL_HISTORY_CODES.ERROR_MULTI_PROVIDER_NOT_CONFIGURED,
            config: {},
            event: coexRequestEvent({
                metadata: { requestId: 'REQ-1', businessProduct: 'mystery' }
            })
        },
        {
            name: 'missing product',
            code: FULL_HISTORY_CODES.ERROR_MULTI_PROVIDER_NOT_CONFIGURED,
            config: {},
            event: coexRequestEvent({ metadata: { requestId: 'REQ-1' } })
        },
        {
            name: 'no consent recorded',
            code: FULL_HISTORY_CODES.DECLINED_SHARING_HISTORY,
            config: { products: [] }
        },
        {
            name: 'consent declined',
            code: FULL_HISTORY_CODES.DECLINED_SHARING_HISTORY,
            config: { products: pastConsent(COEX_NOW) }
        },
        {
            name: 'consent for another product only',
            code: FULL_HISTORY_CODES.DECLINED_SHARING_HISTORY,
            config: {
                products: [
                    {
                        entrypoint: 9,
                        productId: 'default',
                        onboardingTs: 1,
                        chatHistorySharedTs: COEX_NOW - DAY
                    }
                ]
            }
        },
        {
            name: 'request older than 20 days',
            code: FULL_HISTORY_CODES.REQUEST_TIME_EXPIRED,
            config: { products: pastConsent(21 * DAY) }
        },
        {
            name: 'consent in the future',
            code: FULL_HISTORY_CODES.GENERIC_ERROR,
            config: { products: pastConsent(-DAY) }
        }
    ]
    for (const entry of cases) {
        const setup = await coexSetup({ ...entry.config, source: () => [] })
        await setup.request(entry.event ?? coexRequestEvent())
        await waitFor(() => setup.responses().length === 1)
        assert.equal(responseCodeOf(setup.responses()[0]), entry.code, entry.name)
        assert.equal(setup.chunks().length, 0, `${entry.name}: no history is sent`)
    }
})

test('full history requests are dropped without a reply when malformed or not from an own device', async () => {
    const drops: ReadonlyArray<readonly [string, WaIncomingProtocolMessageEvent]> = [
        ['no request body', coexRequestEvent({ omitBody: true })],
        ['no request metadata', coexRequestEvent({ metadata: null })],
        ['no request id', coexRequestEvent({ metadata: { businessProduct: 'business_platform' } })],
        ['empty request id', coexRequestEvent({ metadata: { requestId: '' } })],
        ['not from an own device', coexRequestEvent({ fromMe: false })],
        ['from an own device that is not the hosted one', coexRequestEvent({ senderDevice: 3 })],
        ['from the primary phone itself', coexRequestEvent({ senderDevice: 0 })]
    ]
    for (const [name, event] of drops) {
        const setup = await coexSetup({ source: () => [] })
        await setup.request(event)
        assert.equal(setup.protocolMessages.length, 0, name)
    }
})

test('a request id already being served is answered but its history is not sent twice', async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
        release = resolve
    })
    let reads = 0
    const setup = await coexSetup({
        source: async function* () {
            reads += 1
            await gate
            yield* []
        }
    })

    await setup.request(coexRequestEvent({ id: 'STANZA-1' }))
    await setup.request(coexRequestEvent({ id: 'STANZA-2' }))
    release()
    await waitFor(() => setup.chunks().length >= 1)
    await new Promise((resolve) => setTimeout(resolve, 30))

    assert.equal(setup.responses().length, 2)
    assert.deepEqual(setup.responses().map(responseCodeOf), [0, 0])
    assert.equal(reads, 1)
    assert.equal(setup.chunks().length, 1)
})

test('a chunk too large to ride inline is uploaded and the notification carries the blob', async () => {
    const consentTs = COEX_NOW - DAY
    const uploads: Uint8Array[] = []
    const primaryIdentity = await X25519.generateKeyPair()
    const mock = mockDeps({
        meJid: ME_JID,
        primaryIdentity,
        serverDeviceJids: [ME_JID, HOSTED_JID],
        now: () => COEX_NOW
    })
    const coordinator = new WaMobileCoordinator({
        ...mock.deps,
        persistence: {
            load: () => ({
                rawId: 1,
                currentKeyIndex: 5,
                companions: [],
                coexProducts: [
                    {
                        entrypoint: 1,
                        productId: 'default',
                        onboardingTs: 1,
                        chatHistorySharedTs: consentTs
                    }
                ]
            }),
            save: () => undefined
        },
        coexHistorySource: () => [
            {
                id: '5511888888888@s.whatsapp.net',
                messages: [
                    webMessage('BIG', consentTs - 1_000, { conversation: randomText(400_000) })
                ]
            }
        ],
        uploadCoexHistoryBlob: (deflated) => {
            uploads.push(deflated)
            return Promise.resolve({
                directPath: '/v/t62.7117-24/blob',
                mediaKey: new Uint8Array([7]),
                fileSha256: new Uint8Array([8]),
                fileEncSha256: new Uint8Array([9]),
                fileLength: deflated.byteLength
            })
        }
    })
    assert.ok(coordinator)

    mock.protocolHandlers[0](coexRequestEvent())
    await waitFor(() => mock.protocolMessages.length >= 2)

    const chunk = mock.protocolMessages.find(
        (entry) =>
            protocolTypeOf(entry) === proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION
    )
    const notification = (chunk?.protocolMessage as Proto.Message.IProtocolMessage | undefined)
        ?.historySyncNotification
    assert.equal(uploads.length, 1)
    assert.equal(notification?.directPath, '/v/t62.7117-24/blob')
    assert.equal(notification?.fileLength, uploads[0].byteLength)
    assert.equal(notification?.initialHistBootstrapInlinePayload, undefined)
})

function randomText(length: number): string {
    let text = ''
    while (text.length < length) {
        text += Math.random().toString(36).slice(2)
    }
    return text.slice(0, length)
}

function hostedNotification(child: BinaryNode): BinaryNode {
    return {
        tag: 'notification',
        attrs: { type: 'hosted', id: 'N1', from: 's.whatsapp.net' },
        content: [child]
    }
}

test('hosted notifications emit typed events and update the consent state', async () => {
    const primaryIdentity = await X25519.generateKeyPair()
    const { deps, emitted, incomingHandlers } = mockDeps({
        meJid: ME_JID,
        primaryIdentity,
        now: () => COEX_NOW
    })
    const coordinator = new WaMobileCoordinator({
        ...deps,
        persistence: { load: () => null, save: () => undefined }
    })
    await coordinator.grantCoexHistoryConsent(1)
    await coordinator.grantCoexHistoryConsent(3)

    const completed = await incomingHandlers[0](
        hostedNotification({
            tag: 'onboarding_status',
            attrs: { status: 'completed', product_surface: 'bb_pro' }
        })
    )
    assert.equal(completed, false, 'the generic handler still acks')
    assert.deepEqual(
        (await coordinator.listCoexProducts()).map((product) => [
            product.entrypoint,
            product.chatHistorySharedTs > 0
        ]),
        [
            [1, true],
            [3, true],
            [9, false]
        ]
    )
    const bbPro = (await coordinator.listCoexProducts()).find((product) => product.entrypoint === 9)
    assert.equal(bbPro?.onboardingTs, COEX_NOW)

    await incomingHandlers[0](
        hostedNotification({ tag: 'offboarding', attrs: { product_surface: 'ai_from_meta' } })
    )
    assert.deepEqual(
        (await coordinator.listCoexProducts()).map((product) => product.entrypoint),
        [1, 9]
    )

    const events = emitted
        .filter(([event]) => event === 'hosted_notification')
        .map(([, args]) => args[0] as { kind: string; productSurface: string })
    assert.deepEqual(
        events.map((event) => [event.kind, event.productSurface]),
        [
            ['onboarding_status', 'bb_pro'],
            ['offboarding', 'ai_from_meta']
        ]
    )
})

test('a hosted onboarding_status for business_platform is reported but starts no consent state', async () => {
    const primaryIdentity = await X25519.generateKeyPair()
    const { deps, emitted, incomingHandlers } = mockDeps({ meJid: ME_JID, primaryIdentity })
    const coordinator = new WaMobileCoordinator({
        ...deps,
        persistence: { load: () => null, save: () => undefined }
    })

    await incomingHandlers[0](
        hostedNotification({
            tag: 'onboarding_status',
            attrs: { status: 'completed', product_surface: 'business_platform' }
        })
    )

    assert.deepEqual(await coordinator.listCoexProducts(), [])
    assert.equal(emitted.filter(([event]) => event === 'hosted_notification').length, 1)
})

test('a hosted sync child is emitted and an onboarding_status carries the provider id', async () => {
    const primaryIdentity = await X25519.generateKeyPair()
    const { deps, emitted, incomingHandlers } = mockDeps({ meJid: ME_JID, primaryIdentity })
    const coordinator = new WaMobileCoordinator({
        ...deps,
        persistence: { load: () => null, save: () => undefined }
    })

    assert.equal(await incomingHandlers[0](hostedNotification({ tag: 'sync', attrs: {} })), false)
    await incomingHandlers[0](
        hostedNotification({
            tag: 'onboarding_status',
            attrs: { status: 'completed', product_surface: 'business_platform' },
            content: [
                {
                    tag: 'provider_info',
                    attrs: {},
                    content: [{ tag: 'id', attrs: {}, content: new Uint8Array([57, 56]) }]
                }
            ]
        })
    )

    const events = emitted
        .filter(([event]) => event === 'hosted_notification')
        .map(([, args]) => args[0] as { kind: string; providerId?: string })
    assert.deepEqual(
        events.map((event) => [event.kind, event.providerId]),
        [
            ['sync', undefined],
            ['onboarding_status', '98']
        ]
    )
    assert.deepEqual(await coordinator.listCoexProducts(), [])
    assert.equal(
        emitted.some(([event]) => event === 'debug_unhandled_stanza'),
        false
    )
})

test('a malformed hosted child is reported as unhandled and never touches state', async () => {
    const primaryIdentity = await X25519.generateKeyPair()
    const { deps, emitted, incomingHandlers } = mockDeps({ meJid: ME_JID, primaryIdentity })
    const coordinator = new WaMobileCoordinator({
        ...deps,
        persistence: { load: () => null, save: () => undefined }
    })

    await incomingHandlers[0](
        hostedNotification({ tag: 'onboarding', attrs: { product_surface: 'bb_pro' } })
    )

    assert.equal(emitted.filter(([event]) => event === 'hosted_notification').length, 0)
    const unhandled = emitted.find(([event]) => event === 'debug_unhandled_stanza')
    assert.equal(
        (unhandled?.[1][0] as { reason: string }).reason,
        'notification.hosted.onboarding.parse_failed'
    )
    assert.deepEqual(await coordinator.listCoexProducts(), [])
})

test('a request from another own device is ignored: no reply and no history for the hosted device', async () => {
    const setup = await coexSetup({
        source: () => [
            {
                id: '5511888888888@s.whatsapp.net',
                messages: [webMessage('IN-1', COEX_NOW - 2 * DAY, { conversation: 'one' })]
            }
        ]
    })

    await setup.request(coexRequestEvent({ senderDevice: 3 }))
    await new Promise((resolve) => setTimeout(resolve, 30))

    assert.deepEqual(setup.responses(), [])
    assert.deepEqual(setup.chunks(), [])
    assert.equal(
        setup.emitted.some(([event]) => event === 'coex_history_requested'),
        false
    )
})

test('a hosted device request is answered and served when no hosted record is tracked but the server lists the device', async () => {
    const setup = await coexSetup({
        hosted: false,
        source: () => [],
        serverDeviceJids: [ME_JID, HOSTED_JID]
    })

    await setup.request(coexRequestEvent())
    await waitFor(() => setup.chunks().length === 1)

    assert.equal(responseCodeOf(setup.responses()[0]), FULL_HISTORY_CODES.REQUEST_SUCCESS)
    assert.equal(setup.responses()[0].deviceJid, '5511999999999:99@s.whatsapp.net')
})

test('a request from a hosted device nobody tracks or lists any more is refused as not connected', async () => {
    const setup = await coexSetup({
        hosted: false,
        source: () => [],
        serverDeviceJids: [ME_JID]
    })

    await setup.request(coexRequestEvent())

    assert.equal(setup.responses().length, 1)
    assert.equal(
        responseCodeOf(setup.responses()[0]),
        FULL_HISTORY_CODES.ERROR_HOSTED_DEVICE_NOT_CONNECTED
    )
    assert.deepEqual(setup.chunks(), [])
})
