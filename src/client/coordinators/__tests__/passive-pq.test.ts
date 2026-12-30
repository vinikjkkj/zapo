import assert from 'node:assert/strict'
import test from 'node:test'

import { WaPassiveTasksCoordinator } from '@client/coordinators/WaPassiveTasksCoordinator'
import { toRawPubKey } from '@crypto'
import { isMlKemSupported } from '@crypto/kem/MlKem'
import { createNoopLogger } from '@infra/log/types'
import { createLegacyPreKeyStore } from '@signal/__tests__/_legacy-pre-key-store'
import {
    generatePreKeyPair,
    generateRegistrationInfo,
    generateSignedPreKey
} from '@signal/registration/keygen'
import { createSignalPqPolicy, type SignalPqPolicy } from '@signal/session/pq-scope'
import type { WaPreKeyStore } from '@store/contracts/pre-key.store'
import { WaPreKeyMemoryStore } from '@store/memory/pre-key.store'
import { WaSignalMemoryStore } from '@store/memory/signal.store'
import type { BinaryNode } from '@transport/types'
import { delay } from '@util/async'

const skip = !isMlKemSupported()
const ENABLED: SignalPqPolicy = { isKeyUploadEnabled: () => true, isOneToOneEnabled: () => true }
const DISABLED: SignalPqPolicy = {
    isKeyUploadEnabled: () => false,
    isOneToOneEnabled: () => false
}

const RESULT: BinaryNode = { tag: 'iq', attrs: { type: 'result' } }
const REFUSED: BinaryNode = {
    tag: 'iq',
    attrs: { type: 'error' },
    content: [{ tag: 'error', attrs: { code: '406', text: 'not-acceptable' } }]
}

const SERVER_ERROR: BinaryNode = {
    tag: 'iq',
    attrs: { type: 'error' },
    content: [{ tag: 'error', attrs: { code: '503', text: 'service-unavailable' } }]
}

interface Sent {
    readonly context: string
    readonly node: BinaryNode
}

interface HarnessOptions {
    readonly policy?: SignalPqPolicy
    /** Drives the coordinator with a store that has no post-quantum methods. */
    readonly legacyStore?: boolean
    readonly policyFor?: (store: WaPreKeyStore) => SignalPqPolicy
    readonly serverHasPreKeys?: boolean
    readonly batchSize?: number
    readonly maxKeys?: number
    /** Backoff before a post-quantum retry; the real one when omitted. */
    readonly retryDelayMs?: number
    readonly respond?: (
        sent: Sent,
        index: number
    ) => BinaryNode | Error | Promise<BinaryNode | Error>
    /** Overrides the digest check result; `undefined` keeps it valid. */
    readonly digest?: () =>
        | { valid: false; shouldReupload: boolean; preKeyCount: number }
        | undefined
    /** Makes the signed pre-key rotation due and fails it as given. */
    readonly rotation?: { readonly shouldDigestKey: boolean; readonly errorCode?: number }
    /** Answers whether a transition owes the identity its own upload; unset leaves the hook out. */
    readonly uploadOwed?: () => boolean | Promise<boolean>
}

async function buildHarness(options: HarnessOptions = {}) {
    const signalStore = new WaSignalMemoryStore()
    const preKeyStore = new WaPreKeyMemoryStore()
    const registration = await generateRegistrationInfo()
    await signalStore.setRegistrationInfo(registration)
    await signalStore.setSignedPreKey(
        await generateSignedPreKey(1, registration.identityKeyPair.privKey)
    )
    await preKeyStore.setServerHasPreKeys(options.serverHasPreKeys ?? true)
    if (options.rotation) {
        await signalStore.setSignedPreKeyRotationTs(0)
    }
    const coordinatorStore: WaPreKeyStore = options.legacyStore
        ? createLegacyPreKeyStore()
        : preKeyStore
    await coordinatorStore.setServerHasPreKeys(options.serverHasPreKeys ?? true)

    const sent: Sent[] = []
    const storedWhenSent: number[] = []
    const migratedWhenClassicSent: boolean[] = []
    let settled = false
    let releaseOffline: () => void = () => undefined
    const offlineGate = new Promise<void>((resolve) => {
        releaseOffline = resolve
    })
    const coordinator = new WaPassiveTasksCoordinator({
        logger: createNoopLogger(),
        signalStore,
        preKeyStore: coordinatorStore,
        signalDigestSync: {
            validateLocalKeyBundle: async () =>
                options.digest?.() ?? { valid: true, preKeyCount: 10 }
        } as never,
        signalRotateKey: {
            rotateSignedPreKey: async () => options.rotation
        } as never,
        pqUploadRetryDelayMs:
            options.retryDelayMs === undefined ? undefined : () => options.retryDelayMs!,
        pqPolicy: options.policyFor?.(coordinatorStore) ?? options.policy ?? ENABLED,
        runtime: {
            queryWithContext: async (context: string, node: BinaryNode) => {
                if (context === 'passive.active') {
                    settled = true
                    return RESULT
                }
                const entry = { context, node }
                sent.push(entry)
                if (context === 'prekeys.upload') {
                    migratedWhenClassicSent.push(await preKeyStore.getPqMigrated())
                }
                const pqNode = node.attrs.xmlns === 'encrypt' && context.endsWith('.pq')
                if (pqNode) {
                    storedWhenSent.push(
                        (await preKeyStore.getLatestKyberLastResortKey()) === null ? 0 : 1
                    )
                }
                const reply = (await options.respond?.(entry, sent.length - 1)) ?? RESULT
                if (reply instanceof Error) {
                    throw reply
                }
                return reply
            },
            getCurrentCredentials: () => ({ meJid: '551100000000@s.whatsapp.net' }) as never,
            persistServerHasPreKeys: async () => undefined,
            sendNodeDirect: async () => undefined,
            takeDanglingReceipts: () => [],
            requeueDanglingReceipt: () => undefined,
            shouldQueueDanglingReceipt: () => false,
            syncAbProps: () => undefined,
            waitForAbPropsSync: async () => undefined,
            getAbPropNumber: (name) => {
                if (name === 'pq_batch_upload_size') return options.batchSize ?? 10
                if (name === 'pq_max_keys_on_server') return options.maxKeys ?? 200
                return 0
            },
            waitForOfflineDeliveryEnd: () => offlineGate,
            sendInitialPresence: async () => undefined,
            ...(options.uploadOwed ? { isIdentityUploadOwed: options.uploadOwed } : {})
        }
    })
    return {
        coordinator,
        signalStore,
        preKeyStore,
        coordinatorStore,
        sent,
        storedWhenSent,
        migratedWhenClassicSent,
        isSettled: () => settled,
        releaseOffline,
        pqSent: () => sent.filter((entry) => entry.context.endsWith('.pq'))
    }
}

/** Makes the next classic upload carry one key, so it reaches the wire within milliseconds. */
async function shrinkClassicUpload(store: WaPreKeyMemoryStore) {
    const keys = await store.getOrGenPreKeys(1, generatePreKeyPair)
    store.getOrGenPreKeys = async () => keys
}

async function waitFor(predicate: () => boolean | Promise<boolean>, message: string) {
    const deadline = Date.now() + 15_000
    while (!(await predicate())) {
        if (Date.now() > deadline) {
            throw new Error(message)
        }
        await delay(5)
    }
}

function keyIds(listNode: BinaryNode): number[] {
    return (listNode.content as BinaryNode[]).map((key) => {
        const id = (key.content as BinaryNode[])[0].content as Uint8Array
        return (id[0] << 16) | (id[1] << 8) | id[2]
    })
}

function childOf(node: BinaryNode, tag: string): BinaryNode {
    return (node.content as BinaryNode[]).find((child) => child.tag === tag)!
}

test(
    'the first connect uploads a last-resort key and one batch, then fills the pool',
    { skip },
    async () => {
        const harness = await buildHarness()
        harness.coordinator.startPassiveTasksAfterConnect()
        await waitFor(() => harness.isSettled(), 'passive tasks did not settle')
        await waitFor(
            async () => await harness.preKeyStore.getPqMigrated(),
            'first upload did not finish'
        )

        const [set] = harness.pqSent()
        assert.equal(set.context, 'prekeys.upload.pq')
        const children = set.node.content as BinaryNode[]
        assert.deepEqual(
            children.map((child) => child.tag),
            ['pq_last_resort_key', 'pq_list']
        )
        const lastResortId = keyIds({ tag: 'x', attrs: {}, content: [children[0]] })[0]
        const firstBatch = keyIds(children[1])
        assert.equal(firstBatch.length, 10)
        assert.deepEqual(
            firstBatch,
            Array.from({ length: 10 }, (_unused, index) => firstBatch[0] + index)
        )
        assert.equal(lastResortId, firstBatch[0] + 200)
        // keys are stored before the SET goes out
        assert.equal(harness.storedWhenSent[0], 1)
        assert.equal(await harness.preKeyStore.getPqMigrated(), true)

        // the rest of the pool waits for offline delivery to end
        assert.equal(harness.pqSent().length, 1)
        harness.releaseOffline()
        await waitFor(() => harness.pqSent().length === 20, 'pool was not filled')

        const adds = harness.pqSent().slice(1)
        const addedIds: number[] = []
        for (const add of adds) {
            assert.equal(add.context, 'prekeys.add.pq')
            const content = add.node.content as BinaryNode[]
            assert.deepEqual(
                content.map((child) => child.tag),
                ['op', 'pq_list']
            )
            assert.deepEqual(content[0].attrs, { mode: 'add' })
            addedIds.push(...keyIds(content[1]))
        }
        assert.deepEqual(
            [...firstBatch, ...addedIds],
            Array.from({ length: 200 }, (_unused, index) => firstBatch[0] + index)
        )
        for (const id of [...firstBatch, ...addedIds, lastResortId]) {
            assert.ok(await harness.preKeyStore.getKyberPreKeyById(id), `key ${id} stored`)
        }
        assert.equal((await harness.preKeyStore.getLatestKyberLastResortKey())?.keyId, lastResortId)
    }
)

test('nothing is generated or sent while post-quantum upload is off', { skip }, async () => {
    const harness = await buildHarness({ policy: DISABLED })
    harness.coordinator.startPassiveTasksAfterConnect()
    await waitFor(() => harness.isSettled(), 'passive tasks did not settle')
    await delay(30)

    assert.equal(harness.pqSent().length, 0)
    assert.equal(await harness.preKeyStore.getLatestKyberLastResortKey(), null)
    assert.equal(await harness.preKeyStore.reserveKyberPreKeyIds(1), 1)
})

test('an already migrated account is not uploaded again', { skip }, async () => {
    const harness = await buildHarness()
    await harness.preKeyStore.setPqMigrated(true)
    harness.coordinator.startPassiveTasksAfterConnect()
    await waitFor(() => harness.isSettled(), 'passive tasks did not settle')
    await delay(30)

    assert.equal(harness.pqSent().length, 0)
})

test('a refused first upload rolls the stored keys back', { skip }, async () => {
    const harness = await buildHarness({ respond: () => REFUSED })
    harness.coordinator.startPassiveTasksAfterConnect()
    await waitFor(() => harness.pqSent().length === 1, 'no upload was sent')
    await waitFor(
        async () => (await harness.preKeyStore.getLatestKyberLastResortKey()) === null,
        'the keys were not rolled back'
    )

    assert.equal(harness.pqSent().length, 1)
    assert.equal(await harness.preKeyStore.getPqMigrated(), false)
    const [set] = harness.pqSent()
    const ids = [
        ...keyIds(childOf(set.node, 'pq_list')),
        keyIds({ tag: 'x', attrs: {}, content: [childOf(set.node, 'pq_last_resort_key')] })[0]
    ]
    for (const id of ids) {
        assert.equal(await harness.preKeyStore.getKyberPreKeyById(id), null)
    }
})

test(
    'an upload with an unknown outcome keeps the keys and stays unmigrated',
    { skip },
    async () => {
        const harness = await buildHarness({ respond: () => new Error('timeout') })
        harness.coordinator.startPassiveTasksAfterConnect()
        await waitFor(() => harness.pqSent().length === 1, 'no upload was sent')
        await delay(30)

        assert.equal(harness.pqSent().length, 1)
        assert.ok(await harness.preKeyStore.getLatestKyberLastResortKey())
        assert.equal(await harness.preKeyStore.getPqMigrated(), false)
    }
)

test(
    'a full classic upload clears the migrated flag and the keys are redone',
    { skip },
    async () => {
        const harness = await buildHarness({ serverHasPreKeys: false, batchSize: 10, maxKeys: 10 })
        await harness.preKeyStore.setPqMigrated(true)
        harness.coordinator.startPassiveTasksAfterConnect()
        await waitFor(() => harness.isSettled(), 'passive tasks did not settle')
        await waitFor(() => harness.pqSent().length === 1, 'no upload was sent')
        await waitFor(
            async () => await harness.preKeyStore.getPqMigrated(),
            'upload did not finish'
        )

        const contexts = harness.sent.map((entry) => entry.context)
        assert.deepEqual(contexts, ['prekeys.upload', 'prekeys.upload.pq'])
        assert.equal(await harness.preKeyStore.getPqMigrated(), true)
    }
)

test(
    'a full classic upload waits for a post-quantum upload in flight and the keys are redone',
    { skip },
    async () => {
        let releaseSet: () => void = () => undefined
        const setGate = new Promise<void>((resolve) => {
            releaseSet = resolve
        })
        const harness = await buildHarness({
            batchSize: 10,
            maxKeys: 10,
            respond: async (_sent, index) => {
                if (index === 0) await setGate
                return RESULT
            }
        })
        await shrinkClassicUpload(harness.preKeyStore)
        harness.coordinator.startPassiveTasksAfterConnect()
        await waitFor(() => harness.pqSent().length === 1, 'the first SET was not sent')

        const low = harness.coordinator.handlePreKeyLowNotification()
        await delay(50)
        assert.deepEqual(
            harness.sent.map((entry) => entry.context),
            ['prekeys.upload.pq']
        )

        releaseSet()
        await low
        await waitFor(() => harness.pqSent().length === 2, 'the SET was not redone')

        assert.deepEqual(
            harness.sent.map((entry) => entry.context),
            ['prekeys.upload.pq', 'prekeys.upload', 'prekeys.upload.pq']
        )
        assert.equal(await harness.preKeyStore.getPqMigrated(), true)
    }
)

test(
    'the pool fill does not add keys on top of a pool a classic upload wiped',
    { skip },
    async () => {
        let releaseAdd: () => void = () => undefined
        const addGate = new Promise<void>((resolve) => {
            releaseAdd = resolve
        })
        let releaseClassic: () => void = () => undefined
        const classicGate = new Promise<void>((resolve) => {
            releaseClassic = resolve
        })
        let digestBroken = false
        const harness = await buildHarness({
            batchSize: 5,
            maxKeys: 20,
            digest: () =>
                digestBroken ? { valid: false, shouldReupload: true, preKeyCount: 0 } : undefined,
            respond: async (sent) => {
                if (sent.context === 'prekeys.add.pq') await addGate
                if (sent.context === 'prekeys.upload') await classicGate
                return RESULT
            }
        })
        await shrinkClassicUpload(harness.preKeyStore)
        harness.coordinator.startPassiveTasksAfterConnect()
        await waitFor(() => harness.pqSent().length === 1, 'the SET was not sent')
        harness.releaseOffline()
        await waitFor(() => harness.pqSent().length === 2, 'the first batch was not sent')

        digestBroken = true
        const digest = harness.coordinator.handleDigestNotification()
        await delay(50)
        releaseAdd()
        await waitFor(
            () => harness.sent.some((entry) => entry.context === 'prekeys.upload'),
            'the classic upload was not sent'
        )
        await delay(150)
        releaseClassic()
        await digest
        await waitFor(() => harness.pqSent().length === 6, 'the pool was not refilled')
        await delay(100)

        const contexts = harness.sent.map((entry) => entry.context)
        const classicAt = contexts.indexOf('prekeys.upload')
        assert.ok(classicAt > 0)
        assert.deepEqual(contexts.slice(classicAt + 1), [
            'prekeys.upload.pq',
            'prekeys.add.pq',
            'prekeys.add.pq',
            'prekeys.add.pq'
        ])
        assert.equal(await harness.preKeyStore.getPqMigrated(), true)
    }
)

test(
    'a new SET supersedes the pool fill of the one before and fills its own pool',
    { skip },
    async () => {
        let releaseAdd: () => void = () => undefined
        const addGate = new Promise<void>((resolve) => {
            releaseAdd = resolve
        })
        const harness = await buildHarness({
            batchSize: 5,
            maxKeys: 20,
            respond: async (sent) => {
                if (sent.context === 'prekeys.add.pq') await addGate
                return RESULT
            }
        })
        await shrinkClassicUpload(harness.preKeyStore)
        harness.coordinator.startPassiveTasksAfterConnect()
        await waitFor(() => harness.pqSent().length === 1, 'the first SET was not sent')
        harness.releaseOffline()
        await waitFor(() => harness.pqSent().length === 2, 'the first batch was not sent')

        // the classic upload and the second SET both queue behind the batch in flight
        const low = harness.coordinator.handlePreKeyLowNotification()
        await delay(50)
        const digest = harness.coordinator.handleDigestNotification()
        await delay(50)
        releaseAdd()
        await Promise.all([low, digest])
        await waitFor(() => harness.pqSent().length === 6, 'the second pool was not filled')
        await delay(100)

        assert.deepEqual(
            harness.sent.map((entry) => entry.context),
            [
                'prekeys.upload.pq',
                'prekeys.add.pq',
                'prekeys.upload',
                'prekeys.upload.pq',
                'prekeys.add.pq',
                'prekeys.add.pq',
                'prekeys.add.pq'
            ]
        )
        const [secondSet, ...adds] = harness.sent.slice(3).map((entry) => entry.node)
        const poolIds = [secondSet, ...adds].flatMap((node) => keyIds(childOf(node, 'pq_list')))
        assert.deepEqual(
            poolIds,
            Array.from({ length: 20 }, (_unused, index) => poolIds[0] + index)
        )
        assert.equal(await harness.preKeyStore.getPqMigrated(), true)
    }
)

test('a low-pool notification does not wait for the pool fill', { skip }, async () => {
    const harness = await buildHarness({ batchSize: 5, maxKeys: 20 })
    harness.coordinator.startPassiveTasksAfterConnect()
    await waitFor(
        async () => await harness.preKeyStore.getPqMigrated(),
        'first upload did not finish'
    )

    const low = harness.coordinator.handlePqPreKeyLowNotification()
    await waitFor(() => harness.pqSent().length === 2, 'the batch waited for the pool fill')
    await low

    harness.releaseOffline()
    await waitFor(() => harness.pqSent().length === 5, 'the pool was not filled')
    await delay(50)
    assert.equal(harness.pqSent().length, 5)
})

test(
    'a low-pool notification queued behind a SET does not drop its pool fill',
    { skip },
    async () => {
        let releaseSet: () => void = () => undefined
        const setGate = new Promise<void>((resolve) => {
            releaseSet = resolve
        })
        const harness = await buildHarness({
            batchSize: 5,
            maxKeys: 20,
            respond: async (sent) => {
                if (sent.context === 'prekeys.upload.pq') await setGate
                return RESULT
            }
        })
        harness.coordinator.startPassiveTasksAfterConnect()
        await waitFor(() => harness.pqSent().length === 1, 'the SET was not sent')

        const low = harness.coordinator.handlePqPreKeyLowNotification()
        await delay(20)
        releaseSet()
        await low
        harness.releaseOffline()
        await waitFor(() => harness.pqSent().length === 5, 'the pool was not filled')
        await delay(50)

        assert.equal(harness.pqSent().length, 5)
        const poolIds = new Set(
            harness.pqSent().flatMap((entry) => keyIds(childOf(entry.node, 'pq_list')))
        )
        const [first] = [...poolIds]
        for (let index = 0; index < 20; index += 1) {
            assert.ok(poolIds.has(first + index), `key ${first + index} was uploaded`)
        }
    }
)

test('a digest recovery upload is followed by a post-quantum upload', { skip }, async () => {
    const harness = await buildHarness({
        batchSize: 10,
        maxKeys: 10,
        digest: () => ({ valid: false, shouldReupload: true, preKeyCount: 0 })
    })
    await shrinkClassicUpload(harness.preKeyStore)
    await harness.preKeyStore.setPqMigrated(true)

    await harness.coordinator.handleDigestNotification()

    assert.deepEqual(
        harness.sent.map((entry) => entry.context),
        ['prekeys.upload', 'prekeys.upload.pq']
    )
    assert.deepEqual(harness.migratedWhenClassicSent, [false])
    assert.equal(await harness.preKeyStore.getPqMigrated(), true)
})

test('a digest that validates sends nothing', { skip }, async () => {
    const harness = await buildHarness()
    await harness.preKeyStore.setPqMigrated(true)

    await harness.coordinator.handleDigestNotification()
    await delay(30)

    assert.equal(harness.sent.length, 0)
    assert.equal(await harness.preKeyStore.getPqMigrated(), true)
})

test(
    'a digest recovery upload with post-quantum upload off sends no post-quantum keys',
    { skip },
    async () => {
        const harness = await buildHarness({
            policy: DISABLED,
            digest: () => ({ valid: false, shouldReupload: true, preKeyCount: 0 })
        })
        await shrinkClassicUpload(harness.preKeyStore)
        await harness.preKeyStore.setPqMigrated(true)

        await harness.coordinator.handleDigestNotification()
        await delay(30)

        assert.deepEqual(
            harness.sent.map((entry) => entry.context),
            ['prekeys.upload']
        )
        assert.equal(await harness.preKeyStore.getLatestKyberLastResortKey(), null)
    }
)

test(
    'a failed signed pre-key rotation that re-uploads the pre-keys is followed by a post-quantum upload',
    { skip },
    async () => {
        let digestCalls = 0
        const harness = await buildHarness({
            batchSize: 10,
            maxKeys: 10,
            rotation: { shouldDigestKey: true, errorCode: 409 },
            digest: () =>
                ++digestCalls === 1
                    ? undefined
                    : { valid: false, shouldReupload: true, preKeyCount: 0 }
        })
        await shrinkClassicUpload(harness.preKeyStore)
        await harness.preKeyStore.setPqMigrated(true)

        harness.coordinator.startPassiveTasksAfterConnect()
        await waitFor(() => harness.isSettled(), 'passive tasks did not settle')
        await waitFor(() => harness.pqSent().length === 1, 'no post-quantum SET followed')
        await waitFor(
            async () => await harness.preKeyStore.getPqMigrated(),
            'upload did not finish'
        )

        assert.equal(digestCalls, 2)
        assert.deepEqual(
            harness.sent.map((entry) => entry.context),
            ['prekeys.upload', 'prekeys.upload.pq']
        )
        assert.deepEqual(harness.migratedWhenClassicSent, [false])
    }
)

test(
    'a failed signed pre-key rotation that re-uploads the pre-keys sends no post-quantum keys with the upload off',
    { skip },
    async () => {
        let digestCalls = 0
        const harness = await buildHarness({
            policy: DISABLED,
            rotation: { shouldDigestKey: true, errorCode: 409 },
            digest: () =>
                ++digestCalls === 1
                    ? undefined
                    : { valid: false, shouldReupload: true, preKeyCount: 0 }
        })
        await shrinkClassicUpload(harness.preKeyStore)
        await harness.preKeyStore.setPqMigrated(true)

        harness.coordinator.startPassiveTasksAfterConnect()
        await waitFor(() => harness.isSettled(), 'passive tasks did not settle')
        await delay(30)

        assert.equal(digestCalls, 2)
        assert.deepEqual(
            harness.sent.map((entry) => entry.context),
            ['prekeys.upload']
        )
        assert.equal(await harness.preKeyStore.getLatestKyberLastResortKey(), null)
    }
)

test(
    'holding the post-quantum work stops new uploads and the pool fill until released',
    { skip },
    async () => {
        const harness = await buildHarness({ batchSize: 5, maxKeys: 20 })
        harness.coordinator.startPassiveTasksAfterConnect()
        await waitFor(
            async () => await harness.preKeyStore.getPqMigrated(),
            'first upload did not finish'
        )
        const sentBeforeHold = harness.pqSent().length

        const release = await harness.coordinator.holdPrekeyWork()
        await harness.coordinator.handlePqPreKeyLowNotification()
        harness.releaseOffline()
        await delay(50)

        assert.equal(harness.pqSent().length, sentBeforeHold, 'nothing goes out while held')

        release()
        release()
        await delay(50)
        assert.equal(harness.pqSent().length, sentBeforeHold, 'the fill that began before is gone')

        await harness.coordinator.handlePqPreKeyLowNotification()
        assert.equal(harness.pqSent().length, sentBeforeHold + 1, 'new work runs again')
    }
)

test('holding the post-quantum work waits for the upload already running', { skip }, async () => {
    let answer!: () => void
    const answered = new Promise<void>((resolve) => {
        answer = resolve
    })
    const harness = await buildHarness({
        respond: async () => {
            await answered
            return RESULT
        }
    })
    harness.coordinator.startPassiveTasksAfterConnect()
    await waitFor(() => harness.pqSent().length === 1, 'no upload was sent')

    let held = false
    const holding = harness.coordinator.holdPrekeyWork().then((release) => {
        held = true
        return release
    })
    await delay(30)
    assert.equal(held, false, 'the upload in flight is not cut short')

    answer()
    const release = await holding
    assert.equal(await harness.preKeyStore.getPqMigrated(), true)
    release()
})

test('a low-pool notification adds one batch of keys', { skip }, async () => {
    const harness = await buildHarness({ batchSize: 4 })
    await harness.preKeyStore.setPqMigrated(true)

    await harness.coordinator.handlePqPreKeyLowNotification()

    assert.equal(harness.sent.length, 1)
    assert.equal(harness.sent[0].context, 'prekeys.add.pq')
    const content = harness.sent[0].node.content as BinaryNode[]
    assert.deepEqual(content[0], { tag: 'op', attrs: { mode: 'add' } })
    const ids = keyIds(content[1])
    assert.equal(ids.length, 4)
    for (const id of ids) {
        assert.ok(await harness.preKeyStore.getKyberPreKeyById(id))
    }
})

test(
    'a low-pool notification does nothing before the first upload or with the policy off',
    { skip },
    async () => {
        const unmigrated = await buildHarness()
        await unmigrated.coordinator.handlePqPreKeyLowNotification()
        assert.equal(unmigrated.sent.length, 0)

        const off = await buildHarness({ policy: DISABLED })
        await off.preKeyStore.setPqMigrated(true)
        await off.coordinator.handlePqPreKeyLowNotification()
        assert.equal(off.sent.length, 0)
    }
)

test('a refused replenish batch is removed from the store', { skip }, async () => {
    const harness = await buildHarness({ batchSize: 3, respond: () => REFUSED })
    await harness.preKeyStore.setPqMigrated(true)

    await harness.coordinator.handlePqPreKeyLowNotification()

    const ids = keyIds(childOf(harness.sent[0].node, 'pq_list'))
    for (const id of ids) {
        assert.equal(await harness.preKeyStore.getKyberPreKeyById(id), null)
    }
})

test('a refused add stops the pool fill and drops only that batch', { skip }, async () => {
    const harness = await buildHarness({
        batchSize: 5,
        maxKeys: 20,
        respond: (_sent, index) => (index === 2 ? REFUSED : RESULT)
    })
    harness.coordinator.startPassiveTasksAfterConnect()
    await waitFor(
        async () => await harness.preKeyStore.getPqMigrated(),
        'first upload did not finish'
    )
    harness.releaseOffline()
    await waitFor(() => harness.pqSent().length === 3, 'adds did not run')
    await delay(50)

    // SET (5 keys) + ADD (5 keys) accepted, the third request refused and no fourth
    assert.equal(harness.pqSent().length, 3)
    const refusedIds = keyIds(childOf(harness.pqSent()[2].node, 'pq_list'))
    for (const id of refusedIds) {
        assert.equal(await harness.preKeyStore.getKyberPreKeyById(id), null)
    }
    const acceptedIds = keyIds(childOf(harness.pqSent()[1].node, 'pq_list'))
    for (const id of acceptedIds) {
        assert.ok(await harness.preKeyStore.getKyberPreKeyById(id))
    }
})

test('a store without post-quantum methods still completes the classic upload', async () => {
    const harness = await buildHarness({ legacyStore: true, serverHasPreKeys: false })
    harness.coordinator.startPassiveTasksAfterConnect()
    await waitFor(() => harness.isSettled(), 'passive tasks did not settle')
    await delay(30)

    assert.deepEqual(
        harness.sent.map((entry) => entry.context),
        ['prekeys.upload']
    )
    assert.equal(await harness.coordinatorStore.getServerHasPreKeys(), true)
})

test(
    'with every gate open a store without the methods gets no post-quantum upload',
    { skip },
    async () => {
        const harness = await buildHarness({
            legacyStore: true,
            serverHasPreKeys: false,
            policyFor: (store) => createSignalPqPolicy(() => true, store)
        })
        harness.coordinator.startPassiveTasksAfterConnect()
        await waitFor(() => harness.isSettled(), 'passive tasks did not settle')
        await delay(30)

        assert.deepEqual(
            harness.sent.map((entry) => entry.context),
            ['prekeys.upload']
        )
        assert.equal(await harness.coordinatorStore.getServerHasPreKeys(), true)
    }
)

test('a low-pool notification of either kind is harmless on a store without the methods', async () => {
    const harness = await buildHarness({ legacyStore: true, serverHasPreKeys: false })

    await harness.coordinator.handlePqPreKeyLowNotification()
    assert.equal(harness.sent.length, 0)

    await harness.coordinator.handlePreKeyLowNotification()
    assert.deepEqual(
        harness.sent.map((entry) => entry.context),
        ['prekeys.upload']
    )
})

for (const [name, failure] of [
    ['a server error', SERVER_ERROR],
    ['a timeout', new Error('timeout')]
] as const) {
    test(`a first upload is sent again with the same keys after ${name}`, { skip }, async () => {
        const harness = await buildHarness({
            batchSize: 5,
            maxKeys: 5,
            retryDelayMs: 5,
            respond: (_sent, index) => (index < 2 ? failure : RESULT)
        })
        harness.coordinator.startPassiveTasksAfterConnect()
        await waitFor(async () => await harness.preKeyStore.getPqMigrated(), 'never accepted')
        await delay(30)

        const sets = harness.pqSent()
        assert.equal(sets.length, 3)
        assert.deepEqual(sets[1].node.content, sets[0].node.content)
        assert.deepEqual(sets[2].node.content, sets[0].node.content)
        for (const id of keyIds(childOf(sets[0].node, 'pq_list'))) {
            assert.ok(await harness.preKeyStore.getKyberPreKeyById(id))
        }
    })

    test(`an add is sent again with the same keys after ${name}`, { skip }, async () => {
        const harness = await buildHarness({
            batchSize: 5,
            maxKeys: 15,
            retryDelayMs: 5,
            respond: (_sent, index) => (index === 1 ? failure : RESULT)
        })
        harness.releaseOffline()
        harness.coordinator.startPassiveTasksAfterConnect()
        await waitFor(() => harness.pqSent().length === 4, 'the pool was not filled')
        await delay(30)

        const [, firstAdd, retriedAdd, lastAdd] = harness.pqSent()
        assert.equal(harness.pqSent().length, 4)
        assert.deepEqual(retriedAdd.node.content, firstAdd.node.content)
        assert.notDeepEqual(lastAdd.node.content, firstAdd.node.content)
    })
}

test('a refusal after a server error still rolls the keys back', { skip }, async () => {
    const harness = await buildHarness({
        retryDelayMs: 5,
        respond: (_sent, index) => (index === 0 ? SERVER_ERROR : REFUSED)
    })
    harness.coordinator.startPassiveTasksAfterConnect()
    await waitFor(() => harness.pqSent().length === 2, 'the upload was not retried')
    await waitFor(
        async () => (await harness.preKeyStore.getLatestKyberLastResortKey()) === null,
        'the keys were not rolled back'
    )
    await delay(30)
    assert.equal(harness.pqSent().length, 2)
})

test('a refusal after a timeout keeps keys the server may hold', { skip }, async () => {
    const harness = await buildHarness({
        retryDelayMs: 5,
        respond: (_sent, index) => (index === 0 ? new Error('timeout') : REFUSED)
    })
    harness.coordinator.startPassiveTasksAfterConnect()
    await waitFor(() => harness.pqSent().length === 2, 'the upload was not retried')
    await delay(50)

    assert.equal(harness.pqSent().length, 2)
    assert.ok(await harness.preKeyStore.getLatestKyberLastResortKey())
    assert.equal(await harness.preKeyStore.getPqMigrated(), false)
})

test(
    'a disconnect cancels the retry and the next connect sends the same keys',
    { skip },
    async () => {
        const harness = await buildHarness({
            batchSize: 5,
            maxKeys: 5,
            retryDelayMs: 50,
            respond: (_sent, index) => (index === 0 ? new Error('timeout') : RESULT)
        })
        harness.coordinator.startPassiveTasksAfterConnect()
        await waitFor(() => harness.pqSent().length === 1, 'no upload was sent')
        await waitFor(() => harness.isSettled(), 'passive tasks did not settle')
        await delay(10)
        harness.coordinator.resetInFlightState()
        await delay(100)
        assert.equal(harness.pqSent().length, 1)

        harness.coordinator.startPassiveTasksAfterConnect()
        await waitFor(async () => await harness.preKeyStore.getPqMigrated(), 'never accepted')
        const [first, second] = harness.pqSent()
        assert.deepEqual(second.node.content, first.node.content)
    }
)

test('a resend during the backoff does not start a second retry chain', { skip }, async () => {
    const harness = await buildHarness({ retryDelayMs: 150, respond: () => SERVER_ERROR })
    harness.coordinator.startPassiveTasksAfterConnect()
    await waitFor(() => harness.pqSent().length === 1, 'no upload was sent')
    await waitFor(() => harness.isSettled(), 'passive tasks did not settle')
    await delay(75)
    harness.coordinator.startPassiveTasksAfterConnect()
    await waitFor(() => harness.pqSent().length === 2, 'the reconnect did not resend')
    // the first timer is due now, the second one is not
    await delay(110)
    assert.equal(harness.pqSent().length, 2)
    harness.coordinator.resetInFlightState()
})

test('a low-pool notification does not wait for the backoff', { skip }, async () => {
    const harness = await buildHarness({
        batchSize: 3,
        retryDelayMs: 50,
        respond: (_sent, index) => (index === 0 ? SERVER_ERROR : RESULT)
    })
    await harness.preKeyStore.setPqMigrated(true)

    await harness.coordinator.handlePqPreKeyLowNotification()
    assert.equal(harness.sent.length, 1)
    // a second notification joins the retry instead of adding another batch
    await harness.coordinator.handlePqPreKeyLowNotification()
    assert.equal(harness.sent.length, 1)

    await waitFor(() => harness.sent.length === 2, 'the batch was not retried')
    assert.deepEqual(harness.sent[1].node.content, harness.sent[0].node.content)
    await delay(20)
    await harness.coordinator.handlePqPreKeyLowNotification()
    assert.equal(harness.sent.length, 3)
    assert.notDeepEqual(harness.sent[2].node.content, harness.sent[0].node.content)
})

test('a retry queued behind a classic upload is dropped by a disconnect', { skip }, async () => {
    let releaseClassic = (): void => undefined
    const classicGate = new Promise<void>((resolve) => (releaseClassic = resolve))
    const harness = await buildHarness({
        retryDelayMs: 20,
        respond: async ({ context }) => {
            if (context !== 'prekeys.upload') return SERVER_ERROR
            await classicGate
            return RESULT
        }
    })
    await shrinkClassicUpload(harness.preKeyStore)
    harness.coordinator.startPassiveTasksAfterConnect()
    await waitFor(() => harness.pqSent().length === 1, 'no upload was sent')
    const lowPool = harness.coordinator.handlePreKeyLowNotification()
    await waitFor(() => harness.migratedWhenClassicSent.length === 1, 'no classic upload')
    await delay(50)

    harness.coordinator.resetInFlightState()
    releaseClassic()
    await lowPool
    await delay(50)

    assert.equal(harness.pqSent().length, 1)
})

test('a batch being retried for an old pool does not block the new one', { skip }, async () => {
    const harness = await buildHarness({
        batchSize: 3,
        maxKeys: 3,
        retryDelayMs: 60_000,
        respond: (_sent, index) => (index === 0 ? SERVER_ERROR : RESULT)
    })
    await shrinkClassicUpload(harness.preKeyStore)
    await harness.preKeyStore.setPqMigrated(true)
    await harness.coordinator.handlePqPreKeyLowNotification()
    assert.equal(harness.pqSent().length, 1)

    await harness.coordinator.handlePreKeyLowNotification()
    await harness.coordinator.handlePqPreKeyLowNotification()

    assert.deepEqual(
        harness.sent.map((entry) => entry.context),
        ['prekeys.add.pq', 'prekeys.upload', 'prekeys.upload.pq', 'prekeys.add.pq']
    )
    harness.coordinator.resetInFlightState()
})

test('a batch is not sent again while a hold is on', { skip }, async () => {
    const harness = await buildHarness({
        batchSize: 3,
        retryDelayMs: 30,
        respond: () => SERVER_ERROR
    })
    await harness.preKeyStore.setPqMigrated(true)
    await harness.coordinator.handlePqPreKeyLowNotification()
    const release = await harness.coordinator.holdPrekeyWork()
    await delay(80)
    release()
    await delay(80)

    assert.equal(harness.pqSent().length, 1)
})

test('a first upload is not sent again while a hold is on', { skip }, async () => {
    const harness = await buildHarness({ retryDelayMs: 30, respond: () => SERVER_ERROR })
    harness.coordinator.startPassiveTasksAfterConnect()
    await waitFor(() => harness.pqSent().length === 1, 'no upload was sent')
    const release = await harness.coordinator.holdPrekeyWork()
    await delay(80)

    assert.equal(harness.pqSent().length, 1)
    release()
})

test('a classic upload asked for during a hold waits for the release and reads the keys again', async () => {
    const harness = await buildHarness({ serverHasPreKeys: false, policy: DISABLED })
    const release = await harness.coordinator.holdPrekeyWork()

    const upload = harness.coordinator.handlePreKeyLowNotification()
    await delay(30)
    assert.equal(harness.sent.length, 0, 'nothing goes out while held')

    const registration = await generateRegistrationInfo()
    const signedPreKey = await generateSignedPreKey(1, registration.identityKeyPair.privKey)
    await harness.signalStore.setRegistrationInfo(registration)
    await harness.signalStore.setSignedPreKey(signedPreKey)
    release()
    await upload

    assert.deepEqual(
        harness.sent.map((entry) => entry.context),
        ['prekeys.upload']
    )
    const identity = childOf(harness.sent[0].node, 'identity').content as Uint8Array
    assert.deepEqual([...identity], [...toRawPubKey(registration.identityKeyPair.pubKey)])
})

test('a hold that begins while the record is being read still holds the classic work back', async () => {
    const answers: Array<(owed: boolean) => void> = []
    const digests: number[] = []
    const harness = await buildHarness({
        serverHasPreKeys: false,
        policy: DISABLED,
        digest: () => {
            digests.push(harness.sent.length)
            return { valid: false, shouldReupload: false, preKeyCount: 1 }
        },
        uploadOwed: () =>
            new Promise<boolean>((resolve) => {
                answers.push(resolve)
            })
    })
    const upload = harness.coordinator.handlePreKeyLowNotification()
    const digest = harness.coordinator.handleDigestNotification()
    const release = await harness.coordinator.holdPrekeyWork()
    answers.splice(0).forEach((answer) => answer(false))
    await delay(30)
    assert.equal(harness.sent.length, 0, 'no upload while held')
    assert.equal(digests.length, 0, 'no digest check while held')

    release()
    await waitFor(() => answers.length === 2, 'the work did not start over')
    answers.splice(0).forEach((answer) => answer(false))
    await Promise.all([upload, digest])
    assert.equal(harness.sent[0]?.context, 'prekeys.upload')
    assert.equal(digests.length, 1)
})

test('no prekey work goes out while a transition owes the identity its upload', async () => {
    let owed = true
    const harness = await buildHarness({
        serverHasPreKeys: false,
        digest: () => ({ valid: false, shouldReupload: true, preKeyCount: 0 }),
        uploadOwed: () => Promise.resolve(owed)
    })
    harness.coordinator.startPassiveTasksAfterConnect()
    await waitFor(() => harness.isSettled(), 'passive tasks did not settle')
    await harness.coordinator.handlePreKeyLowNotification()
    await harness.coordinator.handlePqPreKeyLowNotification()
    await harness.coordinator.handleDigestNotification()

    assert.equal(harness.sent.length, 0, 'the server would refuse an ordinary upload')

    owed = false
    await harness.coordinator.handlePreKeyLowNotification()
    assert.equal(harness.sent[0]?.context, 'prekeys.upload')
})

test('a synchronous false from the owed hook leaves the upload path as it is', async () => {
    const harness = await buildHarness({
        legacyStore: true,
        serverHasPreKeys: false,
        uploadOwed: () => false
    })
    harness.coordinator.startPassiveTasksAfterConnect()
    await waitFor(() => harness.isSettled(), 'passive tasks did not settle')
    await delay(30)

    assert.deepEqual(
        harness.sent.map((entry) => entry.context),
        ['prekeys.upload']
    )
})
