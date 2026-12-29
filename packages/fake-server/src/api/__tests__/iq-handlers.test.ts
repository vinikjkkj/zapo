import assert from 'node:assert/strict'
import test from 'node:test'

import type { ParsedClientPayload } from '../../protocol/auth/client-payload-validate'
import { FAKE_DEFAULT_PRIVACY_SETTINGS } from '../../protocol/iq/privacy'
import { type WaFakeIqContext, WaFakeIqRouter } from '../../protocol/iq/router'
import type { BinaryNode } from '../../transport/codec'
import type { FakePeer } from '../FakePeer'
import { FakeWaServer } from '../FakeWaServer'
import { type IqHandlerDeps, registerDefaultIqHandlers } from '../iq-handlers'
import type { MutableFakeGroup } from '../ServerRegistries'

const MOBILE_PRIMARY_IDENTITY = {
    username: '5511999999999',
    jid: '5511999999999@s.whatsapp.net'
}
const COMPANION_JID = '5511999999999:3@s.whatsapp.net'
const GROUP_JID = '120363000000000001@g.us'
const HOSTED_JID = '5511999999999:99@hosted'
const HOSTED_LID_JID = '100000000000001:99@hosted.lid'

const MOBILE_LOGIN: ParsedClientPayload = {
    kind: 'login',
    raw: {},
    username: MOBILE_PRIMARY_IDENTITY.username,
    device: 0,
    loginCounter: 0,
    flavor: 'mobile',
    mobile: null
}

const WEB_LOGIN: ParsedClientPayload = {
    kind: 'login',
    raw: {},
    username: MOBILE_PRIMARY_IDENTITY.username,
    device: 3,
    loginCounter: 0,
    flavor: 'web',
    mobile: null
}

/** Minimal sender context; only the payload is read by these handlers. */
function contextFor(clientPayload: ParsedClientPayload): WaFakeIqContext {
    return {
        connection: {
            sendStanza: () => Promise.resolve(),
            clientPayload
        }
    }
}

function buildRemoveIq(attrs: Record<string, string>): BinaryNode {
    return {
        tag: 'iq',
        attrs: { id: 'remove-1', type: 'set', xmlns: 'md', to: 's.whatsapp.net' },
        content: [{ tag: 'remove-companion-device', attrs }]
    }
}

function createRouterWithDefaults(overrides: Partial<IqHandlerDeps> = {}): WaFakeIqRouter {
    const router = new WaFakeIqRouter()
    const deps: IqHandlerDeps = {
        peerRegistry: new Map(),
        groupRegistry: new Map(),
        privacySettings: FAKE_DEFAULT_PRIVACY_SETTINGS,
        blocklistJids: new Set(),
        profilePicturesByJid: new Map(),
        businessProfilesByJid: new Map(),
        abPropsInput: {},
        issuedPrivacyTokens: new Map(),
        latestStatusText: null,
        setLatestStatusText: () => undefined,
        lookupDeviceIdsForUser: () => [],
        notifyGroupOp: () => undefined,
        mutatePrivacySettings: () => undefined,
        mutateBlocklist: () => undefined,
        notifyProfilePictureSet: () => undefined,
        handleProfilePictureSet: () => undefined,
        notifyStatusSet: () => undefined,
        notifyLogout: () => undefined,
        notifyPrivacyTokenIssue: () => undefined,
        notifyDirtyBitsClear: () => undefined,
        notifyPrivacySet: () => undefined,
        notifyBlocklistChange: () => undefined,
        capturePreKeyBundle: () => false,
        countServerPreKeys: () => 0,
        consumeOutboundAppStatePatches: async () => undefined,
        appStateCollectionProviders: new Map(),
        requireMediaHttpsInfo: () => ({ host: '127.0.0.1', port: 1 }),
        mobilePrimary: null,
        linkCompanionDevice: async () => null,
        revokeCompanionDevices: () => [],
        recordKeyIndexList: () => undefined,
        relayLinkCodeStage: async () => null,
        ...overrides
    }
    registerDefaultIqHandlers(router, deps)
    return router
}

function buildPreKeyUploadIq(): BinaryNode {
    return {
        tag: 'iq',
        attrs: { id: 'upload-1', type: 'set', xmlns: 'encrypt', to: 's.whatsapp.net' },
        content: [
            { tag: 'identity', attrs: {}, content: new Uint8Array(32) },
            { tag: 'registration', attrs: {}, content: Uint8Array.of(0, 0, 0, 1) },
            {
                tag: 'list',
                attrs: {},
                content: [
                    {
                        tag: 'key',
                        attrs: {},
                        content: [
                            { tag: 'id', attrs: {}, content: Uint8Array.of(0, 0, 1) },
                            { tag: 'value', attrs: {}, content: new Uint8Array(32) }
                        ]
                    }
                ]
            },
            {
                tag: 'skey',
                attrs: {},
                content: [
                    { tag: 'id', attrs: {}, content: Uint8Array.of(0, 0, 1) },
                    { tag: 'value', attrs: {}, content: new Uint8Array(32) },
                    { tag: 'signature', attrs: {}, content: new Uint8Array(64) }
                ]
            }
        ]
    }
}

test('a prekey upload the rejection hook refuses is answered with its error and never captured', async () => {
    const captured: unknown[] = []
    const router = createRouterWithDefaults({
        capturePreKeyBundle: (bundle) => {
            captured.push(bundle)
            return false
        },
        preKeyUploadRejection: () => ({ code: 503, text: 'service-unavailable' })
    })

    const response = await router.route(buildPreKeyUploadIq())

    assert.ok(response)
    assert.equal(response.attrs.type, 'error')
    assert.equal(response.attrs.id, 'upload-1')
    const error = (response.content as BinaryNode[])[0]
    assert.equal(error.tag, 'error')
    assert.deepEqual(error.attrs, { code: '503', text: 'service-unavailable' })
    assert.equal(captured.length, 0)
})

test('a prekey upload the rejection hook lets through is captured and answered with a result', async () => {
    const captured: unknown[] = []
    const router = createRouterWithDefaults({
        capturePreKeyBundle: (bundle) => {
            captured.push(bundle)
            return false
        },
        preKeyUploadRejection: () => null
    })

    const response = await router.route(buildPreKeyUploadIq())

    assert.equal(response?.attrs.type, 'result')
    assert.equal(captured.length, 1)
})

test('a prekey upload that replaces the identity marks the connection as rotated', async () => {
    let rotations = 0
    const router = createRouterWithDefaults({ capturePreKeyBundle: () => true })
    const context: WaFakeIqContext = {
        connection: {
            sendStanza: () => Promise.resolve(),
            clientPayload: MOBILE_LOGIN,
            markIdentityRotated: () => {
                rotations += 1
            }
        }
    }

    const response = await router.route(buildPreKeyUploadIq(), context)

    assert.equal(response?.attrs.type, 'result')
    assert.equal(rotations, 1)
})

test('passive set iq is answered with a plain result from s.whatsapp.net', async () => {
    const router = createRouterWithDefaults()
    const inbound: BinaryNode = {
        tag: 'iq',
        attrs: { id: 'passive-1', type: 'set', xmlns: 'passive', to: 's.whatsapp.net' },
        content: [{ tag: 'active', attrs: {} }]
    }

    const response = await router.route(inbound)
    assert.ok(response, 'passive iq must be handled by a default handler')
    assert.equal(response.attrs.type, 'result')
    assert.equal(response.attrs.id, 'passive-1')
    assert.equal(response.attrs.from, 's.whatsapp.net')
})

test('encrypt <count> get iq returns the remaining dispenser prekey count', async () => {
    const router = createRouterWithDefaults({ countServerPreKeys: () => 812 })
    const inbound: BinaryNode = {
        tag: 'iq',
        attrs: { id: 'count-1', type: 'get', xmlns: 'encrypt', to: 's.whatsapp.net' },
        content: [{ tag: 'count', attrs: {} }]
    }

    const response = await router.route(inbound)
    assert.ok(response, 'count iq must be handled by a default handler')
    assert.equal(response.attrs.type, 'result')
    assert.equal(response.attrs.id, 'count-1')
    const children = Array.isArray(response.content) ? response.content : []
    assert.equal(children.length, 1)
    assert.equal(children[0].tag, 'count')
    assert.equal(children[0].attrs.value, '812')
})

test('a high-priority responder returning null falls through to the default handler', async () => {
    const router = createRouterWithDefaults()
    const observed: string[] = []
    router.register(
        {
            label: 'ping-observer',
            matcher: { xmlns: 'w:p' },
            respond: (iq) => {
                observed.push(iq.attrs.id ?? '')
                return null
            }
        },
        { priority: 'high' }
    )
    const inbound: BinaryNode = {
        tag: 'iq',
        attrs: { id: 'ping-1', type: 'get', xmlns: 'w:p', to: 's.whatsapp.net' }
    }

    const response = await router.route(inbound)
    assert.deepEqual(observed, ['ping-1'])
    assert.ok(response, 'default ping handler must still answer after the fallthrough')
    assert.equal(response.attrs.type, 'result')
})

test('a responder returning null with no other match leaves the iq unhandled', async () => {
    const router = new WaFakeIqRouter()
    const unhandled: BinaryNode[] = []
    router.setEvents({ onUnhandled: (iq) => unhandled.push(iq) })
    router.register({ matcher: { xmlns: 'w:p' }, respond: () => null })
    const inbound: BinaryNode = {
        tag: 'iq',
        attrs: { id: 'ping-2', type: 'get', xmlns: 'w:p' }
    }

    const response = await router.route(inbound)
    assert.equal(response, null)
    assert.equal(unhandled.length, 1)
})

test('defaultIqHandlers: false starts the server with an empty router', async () => {
    const bare = new FakeWaServer({ defaultIqHandlers: false })
    const withDefaults = new FakeWaServer()
    const ping: BinaryNode = {
        tag: 'iq',
        attrs: { id: 'ping-3', type: 'get', xmlns: 'w:p', to: 's.whatsapp.net' }
    }

    assert.equal(await bare.routeIqForTest(ping), null)
    const answered = await withDefaults.routeIqForTest(ping)
    assert.equal(answered?.attrs.type, 'result')

    // registerIqHandler is the only routing surface left on a bare server.
    bare.registerIqHandler({ xmlns: 'w:p' }, (iq) => ({
        tag: 'iq',
        attrs: { id: iq.attrs.id ?? '', type: 'result' }
    }))
    const custom = await bare.routeIqForTest(ping)
    assert.equal(custom?.attrs.type, 'result')
})

test('encrypt <count> does not shadow the <digest> 404 handler', async () => {
    const router = createRouterWithDefaults()
    const inbound: BinaryNode = {
        tag: 'iq',
        attrs: { id: 'digest-1', type: 'get', xmlns: 'encrypt', to: 's.whatsapp.net' },
        content: [{ tag: 'digest', attrs: {} }]
    }

    const response = await router.route(inbound)
    assert.ok(response)
    assert.equal(response.attrs.type, 'error')
})

test('a primary revoking an untracked device is not logged out', async () => {
    let logouts = 0
    const revoked: Array<readonly string[] | null> = []
    const router = createRouterWithDefaults({
        mobilePrimary: MOBILE_PRIMARY_IDENTITY,
        notifyLogout: () => {
            logouts += 1
        },
        // Nothing is tracked, so the revoke removes nothing.
        revokeCompanionDevices: (jids) => {
            revoked.push(jids)
            return []
        }
    })

    const response = await router.route(
        buildRemoveIq({ jid: COMPANION_JID, reason: 'user_initiated' }),
        contextFor(MOBILE_LOGIN)
    )

    assert.equal(response?.attrs.type, 'result')
    assert.equal(logouts, 0, 'a phone never ends its own session with this stanza')
    assert.deepEqual(revoked, [[COMPANION_JID]])
})

test('a companion unlinking itself is logged out even when the session hosts it', async () => {
    let logouts = 0
    const router = createRouterWithDefaults({
        mobilePrimary: MOBILE_PRIMARY_IDENTITY,
        notifyLogout: () => {
            logouts += 1
        },
        revokeCompanionDevices: () => [COMPANION_JID]
    })

    const response = await router.route(
        buildRemoveIq({ jid: COMPANION_JID, reason: 'user_initiated' }),
        contextFor(WEB_LOGIN)
    )

    assert.equal(response?.attrs.type, 'result')
    assert.equal(logouts, 1, 'the companion side still ends the session')
})

test('a remove-companion-device with no sender context falls back to logout', async () => {
    let logouts = 0
    const router = createRouterWithDefaults({
        mobilePrimary: MOBILE_PRIMARY_IDENTITY,
        notifyLogout: () => {
            logouts += 1
        }
    })

    await router.route(buildRemoveIq({ jid: COMPANION_JID, reason: 'user_initiated' }))

    assert.equal(logouts, 1)
})

test('revoke-all from a primary spares the hosted set when asked to', async () => {
    const revoked: Array<readonly string[] | null> = []
    const router = createRouterWithDefaults({
        mobilePrimary: MOBILE_PRIMARY_IDENTITY,
        revokeCompanionDevices: (jids) => {
            revoked.push(jids)
            return []
        }
    })

    await router.route(
        buildRemoveIq({ all: 'true', reason: 'user_initiated', exclude_hosted_companion: 'true' }),
        contextFor(MOBILE_LOGIN)
    )
    assert.deepEqual(revoked, [], 'the hosted set is exactly what this session tracks')

    await router.route(
        buildRemoveIq({ all: 'true', reason: 'user_initiated' }),
        contextFor(MOBILE_LOGIN)
    )
    assert.deepEqual(revoked, [null], 'without the flag every companion goes')
})

test('the primary gets the removal coex token on one answer only', async () => {
    let token: string | null = 'removal-token'
    const router = createRouterWithDefaults({
        mobilePrimary: MOBILE_PRIMARY_IDENTITY,
        takeRemovalCoexToken: () => {
            const taken = token
            token = null
            return taken
        }
    })
    const removal = () =>
        router.route(
            buildRemoveIq({ all: 'true', reason: 'user_initiated' }),
            contextFor(MOBILE_LOGIN)
        )

    const first = await removal()
    const second = await removal()

    assert.deepEqual(first?.content, [{ tag: 'coex_token', attrs: {}, content: 'removal-token' }])
    assert.equal(second?.content, undefined)
})

function buildGroupChangeIq(
    action: 'add' | 'remove',
    participantJids: readonly string[]
): BinaryNode {
    return {
        tag: 'iq',
        attrs: { id: 'group-1', type: 'set', xmlns: 'w:g2', to: GROUP_JID },
        content: [
            {
                tag: action,
                attrs: {},
                content: participantJids.map((jid) => ({ tag: 'participant', attrs: { jid } }))
            }
        ]
    }
}

test('a group member added by an alias of its jid is removed by that alias too', async () => {
    const peer = { jid: HOSTED_LID_JID, aliases: [HOSTED_JID] } as unknown as FakePeer
    const groupRegistry = new Map<string, MutableFakeGroup>([
        [
            GROUP_JID,
            {
                groupJid: GROUP_JID,
                subject: 'group',
                description: undefined,
                creator: HOSTED_LID_JID,
                creationSeconds: 1,
                participants: []
            }
        ]
    ])
    const router = createRouterWithDefaults({
        peerRegistry: new Map([
            [HOSTED_LID_JID, peer],
            [HOSTED_JID, peer]
        ]),
        groupRegistry
    })

    await router.route(buildGroupChangeIq('add', [HOSTED_JID]))
    assert.deepEqual(groupRegistry.get(GROUP_JID)?.participants, [peer])

    await router.route(buildGroupChangeIq('remove', [HOSTED_JID]))
    assert.deepEqual(groupRegistry.get(GROUP_JID)?.participants, [])
})

const FOREIGN_MOBILE_LOGIN: ParsedClientPayload = {
    kind: 'login',
    raw: {},
    username: '5511888888888',
    device: 0,
    loginCounter: 0,
    flavor: 'mobile',
    mobile: null
}

function buildPairDeviceIq(): BinaryNode {
    return {
        tag: 'iq',
        attrs: { id: 'pair-1', type: 'set', xmlns: 'md', to: 's.whatsapp.net' },
        content: [
            {
                tag: 'pair-device',
                attrs: {},
                content: [
                    { tag: 'ref', attrs: {}, content: 'ref-abc' },
                    { tag: 'pub-key', attrs: {}, content: new Uint8Array(32) },
                    { tag: 'device-identity', attrs: {}, content: new Uint8Array([1]) },
                    { tag: 'key-index-list', attrs: { ts: '1' }, content: new Uint8Array([2]) }
                ]
            }
        ]
    }
}

test('only the account phone may upload a pair-device', async () => {
    let links = 0
    const deps: Partial<IqHandlerDeps> = {
        mobilePrimary: MOBILE_PRIMARY_IDENTITY,
        linkCompanionDevice: async () => {
            links += 1
            return { deviceJid: COMPANION_JID, companionPropsBytes: null }
        }
    }

    const fromForeignPhone = await createRouterWithDefaults(deps).route(
        buildPairDeviceIq(),
        contextFor(FOREIGN_MOBILE_LOGIN)
    )
    assert.equal(fromForeignPhone?.attrs.type, 'error')
    assert.equal(links, 0, 'another number cannot link into this account')

    const fromCompanion = await createRouterWithDefaults(deps).route(
        buildPairDeviceIq(),
        contextFor(WEB_LOGIN)
    )
    assert.equal(fromCompanion?.attrs.type, 'error')

    const fromOwner = await createRouterWithDefaults(deps).route(
        buildPairDeviceIq(),
        contextFor(MOBILE_LOGIN)
    )
    assert.equal(fromOwner?.attrs.type, 'result')
    assert.equal(links, 1)
})

test('only the account phone may publish a key-index list', async () => {
    let published = 0
    const deps: Partial<IqHandlerDeps> = {
        mobilePrimary: MOBILE_PRIMARY_IDENTITY,
        recordKeyIndexList: () => {
            published += 1
        }
    }
    const iq: BinaryNode = {
        tag: 'iq',
        attrs: { id: 'kil-1', type: 'set', xmlns: 'md', to: 's.whatsapp.net' },
        content: [{ tag: 'key-index-list', attrs: { ts: '5' }, content: new Uint8Array([1]) }]
    }

    const foreign = await createRouterWithDefaults(deps).route(iq, contextFor(FOREIGN_MOBILE_LOGIN))
    assert.equal(foreign?.attrs.type, 'error')
    assert.equal(published, 0)

    const owner = await createRouterWithDefaults(deps).route(iq, contextFor(MOBILE_LOGIN))
    assert.equal(owner?.attrs.type, 'result')
    assert.equal(published, 1)
})

test('a foreign phone cannot revoke a device of the account that owns the session', async () => {
    let logouts = 0
    const revoked: Array<readonly string[] | null> = []
    const router = createRouterWithDefaults({
        mobilePrimary: MOBILE_PRIMARY_IDENTITY,
        notifyLogout: () => {
            logouts += 1
        },
        revokeCompanionDevices: (jids) => {
            revoked.push(jids)
            return []
        }
    })

    await router.route(
        buildRemoveIq({ jid: COMPANION_JID, reason: 'user_initiated' }),
        contextFor(FOREIGN_MOBILE_LOGIN)
    )

    assert.deepEqual(revoked, [], 'it may only unlink itself')
    assert.equal(logouts, 1, 'and its own session ends')
})
