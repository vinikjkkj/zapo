import assert from 'node:assert/strict'
import test from 'node:test'

import { createDeviceFanoutResolver } from '@client/messaging/fanout'
import { createGroupMetadataCache } from '@client/messaging/group-metadata'
import { createAppStateSyncKeyProtocol } from '@client/messaging/key-protocol'
import { buildMediaMessageContent, type WaMediaMessageOptions } from '@client/messaging/messages'
import type { WaGroupEvent, WaGroupEventAction } from '@client/types'
import { createNoopLogger } from '@infra/log/types'
import type { WaSendMessageContent } from '@message/types'
import { proto, type Proto } from '@proto'
import { WaGroupMetadataMemoryStore } from '@store/memory/group-metadata.store'
import type { ServerClock } from '@util/clock'

const localServerClock: ServerClock = {
    nowMs: () => Date.now(),
    nowSeconds: () => Math.floor(Date.now() / 1000)
}

const BUILD_OPTIONS = {
    logger: createNoopLogger(),
    serverClock: localServerClock
} as unknown as WaMediaMessageOptions

function createGroupEvent(input: {
    readonly action: WaGroupEventAction
    readonly groupJid?: string
    readonly contextGroupJid?: string
    readonly authorJid?: string
    readonly participants?: readonly string[]
}): WaGroupEvent {
    return {
        rawNode: {
            tag: 'notification',
            attrs: {}
        },
        rawActionNode: {
            tag: input.action,
            attrs: {}
        },
        action: input.action,
        groupJid: input.groupJid,
        contextGroupJid: input.contextGroupJid,
        authorJid: input.authorJid,
        participants: input.participants?.map((jid) => ({ jid }))
    }
}

function buildSelfAddressResolver() {
    return createDeviceFanoutResolver({
        signalDeviceSync: {} as never,
        getCurrentCredentials: () => null,
        logger: createNoopLogger()
    })
}

test('device fanout resolver addresses own devices by lid in every direct send', () => {
    const resolver = buildSelfAddressResolver()
    const recipients = [
        '551199999999:2@lid',
        '551199999999:2@s.whatsapp.net',
        '1807055946647697@bot'
    ]

    for (const recipient of recipients) {
        assert.equal(
            resolver.resolveSelfDeviceJidForRecipient(
                recipient,
                '551100000000:1@s.whatsapp.net',
                '111100000000:1@lid'
            ),
            '111100000000:1@lid',
            recipient
        )
    }
})

test('device fanout resolver falls back to the phone number without an own lid', () => {
    const resolver = buildSelfAddressResolver()

    assert.equal(
        resolver.resolveSelfDeviceJidForRecipient(
            '1807055946647697@bot',
            '551100000000:1@s.whatsapp.net',
            null
        ),
        '551100000000:1@s.whatsapp.net'
    )
})

test('device fanout resolver keeps one address form when this account is the recipient', () => {
    const resolver = buildSelfAddressResolver()

    assert.equal(
        resolver.resolveSelfDeviceJidForRecipient(
            '551100000000@s.whatsapp.net',
            '551100000000:1@s.whatsapp.net',
            '111100000000:1@lid'
        ),
        '551100000000:1@s.whatsapp.net'
    )
})

test('device fanout resolver keeps hosted devices in direct fanout', async () => {
    const resolver = createDeviceFanoutResolver({
        signalDeviceSync: {
            syncDeviceList: async () => [
                {
                    jid: '6116570308623@lid',
                    deviceJids: ['6116570308623:1@lid', '6116570308623:99@hosted.lid']
                },
                {
                    jid: '551100000000@lid',
                    deviceJids: ['551100000000:1@lid', '551100000000:2@lid']
                }
            ]
        } as never,
        getCurrentCredentials: () =>
            ({
                meJid: '551100000000:1@s.whatsapp.net',
                meLid: '551100000000:1@lid'
            }) as never,
        logger: createNoopLogger()
    })

    const fanout = await resolver.resolveDirectFanoutDeviceJids(
        '6116570308623:1@lid',
        '551100000000:1@lid'
    )
    assert.deepEqual(fanout, [
        '6116570308623:1@lid',
        '6116570308623:99@hosted.lid',
        '551100000000:2@lid'
    ])
})

test('device fanout resolver keeps hosted devices in group fanout', async () => {
    const resolver = createDeviceFanoutResolver({
        signalDeviceSync: {
            syncDeviceList: async () => [
                {
                    jid: '6116570308623@lid',
                    deviceJids: ['6116570308623:1@lid', '6116570308623:99@hosted.lid']
                },
                {
                    jid: '551188888888@s.whatsapp.net',
                    deviceJids: ['551188888888@s.whatsapp.net', '551188888888:99@hosted']
                }
            ]
        } as never,
        getCurrentCredentials: () => ({ meJid: '551100000000:1@s.whatsapp.net' }) as never,
        logger: createNoopLogger()
    })

    const fanout = await resolver.resolveGroupParticipantDeviceJids([
        '6116570308623@lid',
        '551188888888@s.whatsapp.net'
    ])
    assert.deepEqual(fanout, [
        '6116570308623:1@lid',
        '6116570308623:99@hosted.lid',
        '551188888888@s.whatsapp.net',
        '551188888888:99@hosted'
    ])
})

const OWN_ME = {
    meJid: '551100000000:1@s.whatsapp.net',
    meLid: '551100000000:1@lid'
}

function createHostedPrimaryResolver(hostedPrimary: boolean) {
    return createDeviceFanoutResolver({
        signalDeviceSync: {
            syncDeviceList: async (users: readonly string[]) =>
                users.map((jid) =>
                    jid === '551100000000@lid'
                        ? {
                              jid,
                              deviceJids: [
                                  '551100000000:1@lid',
                                  '551100000000:2@lid',
                                  '551100000000:99@hosted.lid'
                              ]
                          }
                        : {
                              jid,
                              deviceJids: [
                                  `${jid.split('@')[0]}:1@lid`,
                                  `${jid.split('@')[0]}:99@hosted.lid`
                              ]
                          }
                )
        } as never,
        getCurrentCredentials: () => OWN_ME as never,
        logger: createNoopLogger(),
        isHostedPrimary: () => hostedPrimary
    })
}

test('hosted primary keeps its own hosted device in a 1:1 fanout', async () => {
    const fanout = await createHostedPrimaryResolver(true).resolveDirectFanoutDeviceJids(
        '6116570308623@lid',
        '551100000000:1@lid'
    )
    assert.deepEqual(fanout, [
        '6116570308623:1@lid',
        '6116570308623:99@hosted.lid',
        '551100000000:2@lid',
        '551100000000:99@hosted.lid'
    ])
})

test('hosted primary drops only its own hosted device from a live-location fanout', async () => {
    const fanout = await createHostedPrimaryResolver(true).resolveDirectFanoutDeviceJids(
        '6116570308623@lid',
        '551100000000:1@lid',
        { liveLocation: true }
    )
    assert.deepEqual(fanout, [
        '6116570308623:1@lid',
        '6116570308623:99@hosted.lid',
        '551100000000:2@lid'
    ])
})

test('a live location sent to the own account still leaves the own hosted device out', async () => {
    const fanout = await createHostedPrimaryResolver(true).resolveDirectFanoutDeviceJids(
        '551100000000@lid',
        '551100000000:1@lid',
        { liveLocation: true }
    )
    assert.ok(!fanout.includes('551100000000:99@hosted.lid'))
    assert.ok(fanout.includes('551100000000:2@lid'))
})

test('a session that is not a hosted primary keeps own hosted device even for live location', async () => {
    const fanout = await createHostedPrimaryResolver(false).resolveDirectFanoutDeviceJids(
        '6116570308623@lid',
        '551100000000:1@lid',
        { liveLocation: true }
    )
    assert.ok(fanout.includes('551100000000:99@hosted.lid'))
})

test('hosted primary keeps its own hosted device out of group, list and status fanout', async () => {
    const fanout = await createHostedPrimaryResolver(true).resolveGroupParticipantDeviceJids([
        '6116570308623@lid',
        '551100000000@lid'
    ])
    assert.deepEqual(fanout, [
        '6116570308623:1@lid',
        '6116570308623:99@hosted.lid',
        '551100000000:2@lid'
    ])
})

test('a pn-addressed group also loses the own hosted device of a hosted primary', async () => {
    const resolver = createDeviceFanoutResolver({
        signalDeviceSync: {
            syncDeviceList: async () => [
                {
                    jid: '551100000000@s.whatsapp.net',
                    deviceJids: [
                        '551100000000:1@s.whatsapp.net',
                        '551100000000:3@s.whatsapp.net',
                        '551100000000:99@hosted'
                    ]
                }
            ]
        } as never,
        getCurrentCredentials: () => OWN_ME as never,
        logger: createNoopLogger(),
        isHostedPrimary: () => true
    })
    assert.deepEqual(
        await resolver.resolveGroupParticipantDeviceJids(['551100000000@s.whatsapp.net']),
        ['551100000000:3@s.whatsapp.net']
    )
})

test('a session that is not a hosted primary keeps own hosted device in group fanout', async () => {
    const fanout = await createHostedPrimaryResolver(false).resolveGroupParticipantDeviceJids([
        '551100000000@lid'
    ])
    assert.deepEqual(fanout, ['551100000000:2@lid', '551100000000:99@hosted.lid'])
})

test('group metadata cache mutates membership from events', async () => {
    const groupMetadataStore = new WaGroupMetadataMemoryStore(60_000)
    try {
        const cache = createGroupMetadataCache({
            groupMetadataStore,
            queryGroupMetadata: async () => ({ participants: [] }),
            logger: createNoopLogger()
        })

        await cache.mutateFromGroupEvent(
            createGroupEvent({
                action: 'create',
                groupJid: '120@g.us',
                participants: ['551100000000@s.whatsapp.net', '551199999999:3@s.whatsapp.net']
            })
        )
        await cache.mutateFromGroupEvent(
            createGroupEvent({
                action: 'add',
                groupJid: '120@g.us',
                participants: ['552200000000@s.whatsapp.net']
            })
        )
        await cache.mutateFromGroupEvent(
            createGroupEvent({
                action: 'remove',
                groupJid: '120@g.us',
                participants: ['551199999999@s.whatsapp.net']
            })
        )

        const cached = await groupMetadataStore.getGroupMetadata('120@g.us')
        assert.deepEqual(cached?.participants, [
            '551100000000@s.whatsapp.net',
            '552200000000@s.whatsapp.net'
        ])
    } finally {
        await groupMetadataStore.destroy()
    }
})

test('group metadata cache add stores only the canonical (lid) participant form', async () => {
    const groupMetadataStore = new WaGroupMetadataMemoryStore(60_000)
    try {
        const cache = createGroupMetadataCache({
            groupMetadataStore,
            queryGroupMetadata: async () => ({ participants: [] }),
            logger: createNoopLogger()
        })

        await cache.mutateFromGroupEvent(
            createGroupEvent({
                action: 'create',
                groupJid: '120@g.us',
                participants: ['108869518913624@lid']
            })
        )

        await cache.mutateFromGroupEvent({
            rawNode: { tag: 'notification', attrs: {} },
            rawActionNode: { tag: 'add', attrs: {} },
            action: 'add',
            groupJid: '120@g.us',
            participants: [
                {
                    jid: '75935072161893@lid',
                    phoneJid: '554796129545@s.whatsapp.net'
                }
            ]
        })

        const cached = await groupMetadataStore.getGroupMetadata('120@g.us')
        assert.deepEqual(cached?.participants, ['108869518913624@lid', '75935072161893@lid'])
    } finally {
        await groupMetadataStore.destroy()
    }
})

test('group metadata cache resolve awaits an in-flight membership mutation', async () => {
    const groupMetadataStore = new WaGroupMetadataMemoryStore(60_000)
    try {
        const cache = createGroupMetadataCache({
            groupMetadataStore,
            queryGroupMetadata: async () => ({ participants: [] }),
            logger: createNoopLogger()
        })

        await cache.mutateFromGroupEvent(
            createGroupEvent({
                action: 'create',
                groupJid: '120@g.us',
                participants: ['551100000000@s.whatsapp.net']
            })
        )

        const joinMutation = cache.mutateFromGroupEvent(
            createGroupEvent({
                action: 'add',
                groupJid: '120@g.us',
                participants: ['552200000000@s.whatsapp.net']
            })
        )
        const resolved = await cache.resolveParticipantUsers('120@g.us')
        await joinMutation

        assert.deepEqual(resolved, ['551100000000@s.whatsapp.net', '552200000000@s.whatsapp.net'])
    } finally {
        await groupMetadataStore.destroy()
    }
})

test('group metadata cache stores and updates ephemeral from events', async () => {
    const groupMetadataStore = new WaGroupMetadataMemoryStore(60_000)
    try {
        const cache = createGroupMetadataCache({
            groupMetadataStore,
            queryGroupMetadata: async () => ({
                participants: ['551100000000@s.whatsapp.net'],
                ephemeral: 86_400
            }),
            logger: createNoopLogger()
        })

        const initial = await cache.resolveParticipantUsers('120@g.us')
        assert.deepEqual(initial, ['551100000000@s.whatsapp.net'])
        assert.equal(await cache.getEphemeral('120@g.us'), 86_400)

        await cache.mutateFromGroupEvent({
            rawNode: { tag: 'notification', attrs: {} },
            rawActionNode: { tag: 'ephemeral', attrs: {} },
            action: 'ephemeral',
            groupJid: '120@g.us',
            expirationSeconds: 7_776_000
        })

        assert.equal(await cache.getEphemeral('120@g.us'), 7_776_000)

        await cache.mutateFromGroupEvent({
            rawNode: { tag: 'notification', attrs: {} },
            rawActionNode: { tag: 'ephemeral', attrs: {} },
            action: 'ephemeral',
            groupJid: '120@g.us',
            expirationSeconds: 0
        })

        assert.equal(await cache.getEphemeral('120@g.us'), 0)
    } finally {
        await groupMetadataStore.destroy()
    }
})

test('group metadata cache ignores ephemeral events for uncached groups', async () => {
    const groupMetadataStore = new WaGroupMetadataMemoryStore(60_000)
    try {
        const cache = createGroupMetadataCache({
            groupMetadataStore,
            queryGroupMetadata: async () => ({ participants: [] }),
            logger: createNoopLogger()
        })

        await cache.mutateFromGroupEvent({
            rawNode: { tag: 'notification', attrs: {} },
            rawActionNode: { tag: 'ephemeral', attrs: {} },
            action: 'ephemeral',
            groupJid: '120@g.us',
            expirationSeconds: 86_400
        })

        assert.equal(await cache.getEphemeral('120@g.us'), null)
        assert.equal(await groupMetadataStore.getGroupMetadata('120@g.us'), null)
    } finally {
        await groupMetadataStore.destroy()
    }
})

test('group metadata cache resolveEphemeral refreshes on cold cache', async () => {
    const groupMetadataStore = new WaGroupMetadataMemoryStore(60_000)
    let queryCalls = 0
    try {
        const cache = createGroupMetadataCache({
            groupMetadataStore,
            queryGroupMetadata: async () => {
                queryCalls += 1
                return {
                    participants: ['551100000000@s.whatsapp.net'],
                    ephemeral: 86_400
                }
            },
            logger: createNoopLogger()
        })

        assert.equal(await cache.getEphemeral('120@g.us'), null)
        assert.equal(queryCalls, 0)

        assert.equal(await cache.resolveEphemeral('120@g.us'), 86_400)
        assert.equal(queryCalls, 1)

        assert.equal(await cache.resolveEphemeral('120@g.us'), 86_400)
        assert.equal(queryCalls, 1)
    } finally {
        await groupMetadataStore.destroy()
    }
})

test('group metadata cache create event preserves cached ephemeral', async () => {
    const groupMetadataStore = new WaGroupMetadataMemoryStore(60_000)
    try {
        const cache = createGroupMetadataCache({
            groupMetadataStore,
            queryGroupMetadata: async () => ({
                participants: ['551100000000@s.whatsapp.net'],
                ephemeral: 86_400
            }),
            logger: createNoopLogger()
        })

        await cache.resolveParticipantUsers('120@g.us')
        assert.equal(await cache.getEphemeral('120@g.us'), 86_400)

        await cache.mutateFromGroupEvent({
            rawNode: { tag: 'notification', attrs: {} },
            rawActionNode: { tag: 'create', attrs: {} },
            action: 'create',
            groupJid: '120@g.us',
            participants: [{ jid: '552200000000@s.whatsapp.net' }]
        })

        const after = await groupMetadataStore.getGroupMetadata('120@g.us')
        assert.equal(after?.ephemeral, 86_400)
        assert.deepEqual(after?.participants, ['552200000000@s.whatsapp.net'])
    } finally {
        await groupMetadataStore.destroy()
    }
})

test('app-state sync key protocol requests keys from peer devices and dedupes key ids', async () => {
    const published: { readonly to: string; readonly protocolType?: number | null }[] = []

    const protocol = createAppStateSyncKeyProtocol({
        publishProtocolMessageToDevice: async (deviceJid, protocolMessage) => {
            published.push({
                to: deviceJid,
                protocolType: protocolMessage.type
            })
            return {
                id: 'msg-id',
                attempts: 1,
                ackNode: {
                    tag: 'ack',
                    attrs: {}
                },
                ack: {
                    refreshLid: false
                }
            }
        },
        fanoutResolver: {
            resolveOwnPeerDeviceJids: async () => [
                '551100000000:2@s.whatsapp.net',
                '551100000000:3@s.whatsapp.net'
            ]
        } as never,
        getCurrentCredentials: () => ({ meJid: '551100000000:1@s.whatsapp.net' }) as never,
        logger: createNoopLogger()
    })

    const peerDevices = await protocol.requestKeys([
        new Uint8Array([1, 2, 3]),
        new Uint8Array([1, 2, 3]),
        new Uint8Array([])
    ])

    assert.deepEqual(peerDevices, [
        '551100000000:2@s.whatsapp.net',
        '551100000000:3@s.whatsapp.net'
    ])
    assert.equal(published.length, 2)
    assert.ok(
        published.every(
            (entry) =>
                entry.protocolType === proto.Message.ProtocolMessage.Type.APP_STATE_SYNC_KEY_REQUEST
        )
    )
})

test('buildMediaMessageContent builds reaction message with key and emoji', async () => {
    const groupJid = '120363000000000000@g.us'
    const built = await buildMediaMessageContent(
        BUILD_OPTIONS,
        {
            type: 'reaction',
            emoji: '🔥',
            target: {
                remoteJid: groupJid,
                id: 'STANZA1',
                fromMe: false,
                participant: '551199999999@s.whatsapp.net'
            },
            senderTimestampMs: 1_700_000_000_000
        },
        { to: groupJid }
    )

    assert.deepEqual(built.message.reactionMessage?.key, {
        remoteJid: groupJid,
        fromMe: false,
        id: 'STANZA1',
        participant: '551199999999@s.whatsapp.net'
    })
    assert.equal(built.message.reactionMessage?.text, '🔥')
    assert.equal(built.message.reactionMessage?.senderTimestampMs, 1_700_000_000_000)

    const revoke = await buildMediaMessageContent(
        BUILD_OPTIONS,
        {
            type: 'reaction',
            emoji: '',
            target: { remoteJid: '551122222222@s.whatsapp.net', id: 'STANZA1', fromMe: true }
        },
        { to: '551122222222@s.whatsapp.net' }
    )
    assert.equal(revoke.message.reactionMessage?.text, '')
    assert.equal(revoke.message.reactionMessage?.key?.participant, undefined)
    assert.equal(revoke.message.reactionMessage?.key?.fromMe, true)

    await assert.rejects(
        () =>
            buildMediaMessageContent(BUILD_OPTIONS, {
                type: 'reaction',
                emoji: '🔥',
                target: { remoteJid: '551122222222@s.whatsapp.net', id: 'STANZA1', fromMe: true }
            }),
        /requires to in build context/
    )
})

test('buildMediaMessageContent builds revoke protocolMessage', async () => {
    const chatJid = '551122222222@s.whatsapp.net'
    const own = await buildMediaMessageContent(
        BUILD_OPTIONS,
        { type: 'revoke', target: { remoteJid: chatJid, id: 'STANZA2', fromMe: true } },
        { to: chatJid }
    )
    assert.equal(own.message.protocolMessage?.type, proto.Message.ProtocolMessage.Type.REVOKE)
    assert.deepEqual(own.message.protocolMessage?.key, {
        remoteJid: chatJid,
        fromMe: true,
        id: 'STANZA2'
    })

    const adminRevoke = await buildMediaMessageContent(
        BUILD_OPTIONS,
        {
            type: 'revoke',
            target: {
                remoteJid: '120363000000000000@g.us',
                id: 'STANZA3',
                fromMe: false,
                participant: '551199999999@s.whatsapp.net'
            }
        },
        { to: '120363000000000000@g.us' }
    )
    assert.deepEqual(adminRevoke.message.protocolMessage?.key, {
        remoteJid: '120363000000000000@g.us',
        fromMe: false,
        id: 'STANZA3',
        participant: '551199999999@s.whatsapp.net'
    })

    await assert.rejects(
        () =>
            buildMediaMessageContent(BUILD_OPTIONS, {
                type: 'revoke',
                target: { remoteJid: '551122222222@s.whatsapp.net', id: 'X', fromMe: true }
            }),
        /requires to in build context/
    )
})

test('buildMediaMessageContent builds an unschedule protocolMessage targeting the original id', async () => {
    const chatJid = '551122222222@s.whatsapp.net'
    const direct = await buildMediaMessageContent(
        BUILD_OPTIONS,
        {
            type: 'unschedule',
            target: {
                remoteJid: chatJid,
                id: 'SCHEDULED1',
                fromMe: true,
                participant: '551199999999@s.whatsapp.net'
            },
            revealKeyId: 'rk-1'
        },
        { to: chatJid }
    )
    assert.equal(
        direct.message.protocolMessage?.type,
        proto.Message.ProtocolMessage.Type.MESSAGE_UNSCHEDULE
    )
    assert.deepEqual(direct.message.protocolMessage?.key, {
        remoteJid: chatJid,
        fromMe: true,
        id: 'SCHEDULED1'
    })

    const groupJid = '120363000000000000@g.us'
    const group = await buildMediaMessageContent(
        BUILD_OPTIONS,
        {
            type: 'unschedule',
            target: {
                remoteJid: groupJid,
                id: 'SCHEDULED2',
                fromMe: true,
                participant: '551199999999@s.whatsapp.net'
            },
            revealKeyId: 'rk-2'
        },
        { to: groupJid }
    )
    assert.deepEqual(group.message.protocolMessage?.key, {
        remoteJid: groupJid,
        fromMe: true,
        id: 'SCHEDULED2',
        participant: '551199999999@s.whatsapp.net'
    })
})

test('buildMediaMessageContent requires a reveal key id to unschedule', async () => {
    const chatJid = '551122222222@s.whatsapp.net'
    await assert.rejects(
        () =>
            buildMediaMessageContent(
                BUILD_OPTIONS,
                {
                    type: 'unschedule',
                    target: { remoteJid: chatJid, id: 'SCHEDULED1', fromMe: true },
                    revealKeyId: ''
                },
                { to: chatJid }
            ),
        /requires revealKeyId/
    )
})

test('buildMediaMessageContent builds pin/unpin with PinInChatMessage Type enum', async () => {
    const chatJid = '551122222222@s.whatsapp.net'
    const pin = await buildMediaMessageContent(
        BUILD_OPTIONS,
        {
            type: 'pin',
            target: { remoteJid: chatJid, id: 'S1', fromMe: true },
            senderTimestampMs: 1_700_000_000_000
        },
        { to: chatJid }
    )
    assert.equal(
        pin.message.pinInChatMessage?.type,
        proto.Message.PinInChatMessage.Type.PIN_FOR_ALL
    )
    assert.equal(pin.message.pinInChatMessage?.senderTimestampMs, 1_700_000_000_000)
    assert.equal(pin.message.pinInChatMessage?.key?.id, 'S1')

    const unpin = await buildMediaMessageContent(
        BUILD_OPTIONS,
        { type: 'unpin', target: { remoteJid: chatJid, id: 'S1', fromMe: true } },
        { to: chatJid }
    )
    assert.equal(
        unpin.message.pinInChatMessage?.type,
        proto.Message.PinInChatMessage.Type.UNPIN_FOR_ALL
    )
})

test('buildMediaMessageContent builds keep/unkeep with KeepType enum', async () => {
    const chatJid = '551122222222@s.whatsapp.net'
    const keep = await buildMediaMessageContent(
        BUILD_OPTIONS,
        { type: 'keep', target: { remoteJid: chatJid, id: 'S3', fromMe: true } },
        { to: chatJid }
    )
    assert.equal(keep.message.keepInChatMessage?.keepType, proto.KeepType.KEEP_FOR_ALL)
    const unkeep = await buildMediaMessageContent(
        BUILD_OPTIONS,
        { type: 'unkeep', target: { remoteJid: chatJid, id: 'S3', fromMe: true } },
        { to: chatJid }
    )
    assert.equal(unkeep.message.keepInChatMessage?.keepType, proto.KeepType.UNDO_KEEP_FOR_ALL)
})

test('buildMediaMessageContent builds poll creation V3 for single-select and V1 for multi', async () => {
    const single = await buildMediaMessageContent(
        BUILD_OPTIONS,
        {
            type: 'poll',
            name: 'Sim ou nao?',
            options: ['sim', 'nao'],
            selectableCount: 1
        },
        { to: '551122222222@s.whatsapp.net' }
    )
    assert.equal(single.message.pollCreationMessageV3?.name, 'Sim ou nao?')
    assert.equal(single.message.pollCreationMessageV3?.selectableOptionsCount, 1)
    assert.equal(single.message.pollCreationMessage, undefined)
    assert.equal(single.message.pollCreationMessageV6, undefined)
    assert.deepEqual(single.message.pollCreationMessageV3?.options, [
        { optionName: 'sim' },
        { optionName: 'nao' }
    ])

    const multi = await buildMediaMessageContent(
        BUILD_OPTIONS,
        {
            type: 'poll',
            name: 'Qual cor?',
            options: ['azul', { name: 'verde' }, 'vermelho'],
            selectableCount: 2
        },
        { to: '551122222222@s.whatsapp.net' }
    )
    assert.equal(multi.message.pollCreationMessage?.name, 'Qual cor?')
    assert.equal(multi.message.pollCreationMessage?.selectableOptionsCount, 2)
    assert.equal(multi.message.pollCreationMessageV3, undefined)
    assert.equal(multi.message.pollCreationMessageV6, undefined)
    assert.deepEqual(multi.message.pollCreationMessage?.options, [
        { optionName: 'azul' },
        { optionName: 'verde' },
        { optionName: 'vermelho' }
    ])

    const defaultSelectable = await buildMediaMessageContent(
        BUILD_OPTIONS,
        {
            type: 'poll',
            name: 'default',
            options: ['a', 'b']
        },
        { to: '551122222222@s.whatsapp.net' }
    )
    assert.equal(defaultSelectable.message.pollCreationMessageV3?.selectableOptionsCount, 1)
    assert.equal(defaultSelectable.message.pollCreationMessage, undefined)

    await assert.rejects(
        () =>
            buildMediaMessageContent(
                BUILD_OPTIONS,
                { type: 'poll', name: 'X', options: [] },
                { to: '551122222222@s.whatsapp.net' }
            ),
        /at least one option/
    )
})

test('buildMediaMessageContent routes poll flags to V6 and drops false flags', async () => {
    const addOption = await buildMediaMessageContent(
        BUILD_OPTIONS,
        {
            type: 'poll',
            name: 'Sugestoes?',
            options: ['a', 'b'],
            allowAddOption: true
        },
        { to: '551122222222@s.whatsapp.net' }
    )
    assert.equal(addOption.message.pollCreationMessageV6?.name, 'Sugestoes?')
    assert.equal(addOption.message.pollCreationMessageV6?.selectableOptionsCount, 1)
    assert.equal(addOption.message.pollCreationMessageV6?.allowAddOption, true)
    assert.equal(addOption.message.pollCreationMessageV6?.hideParticipantName, undefined)
    assert.equal(addOption.message.pollCreationMessageV3, undefined)

    const hidden = await buildMediaMessageContent(
        BUILD_OPTIONS,
        {
            type: 'poll',
            name: 'Anonima',
            options: ['a', 'b', 'c'],
            selectableCount: 2,
            hideParticipantName: true
        },
        { to: '551122222222@s.whatsapp.net' }
    )
    assert.equal(hidden.message.pollCreationMessageV6?.selectableOptionsCount, 2)
    assert.equal(hidden.message.pollCreationMessageV6?.hideParticipantName, true)
    assert.equal(hidden.message.pollCreationMessage, undefined)

    const explicitFalse = await buildMediaMessageContent(
        BUILD_OPTIONS,
        {
            type: 'poll',
            name: 'Simples',
            options: ['a', 'b'],
            allowAddOption: false,
            hideParticipantName: false
        },
        { to: '551122222222@s.whatsapp.net' }
    )
    assert.equal(explicitFalse.message.pollCreationMessageV6, undefined)
    assert.equal(explicitFalse.message.pollCreationMessageV3?.allowAddOption, undefined)
    assert.equal(explicitFalse.message.pollCreationMessageV3?.hideParticipantName, undefined)
})

test('buildMediaMessageContent builds event with optional location and fields', async () => {
    const built = await buildMediaMessageContent(
        BUILD_OPTIONS,
        {
            type: 'event',
            name: 'Reunião',
            description: 'Daily',
            startTime: 1_700_000_000,
            endTime: 1_700_003_600,
            joinLink: 'https://meet.example/abc',
            extraGuestsAllowed: true,
            location: {
                latitude: -23.55,
                longitude: -46.63,
                name: 'SP'
            }
        },
        { to: '120363000000000000@g.us' }
    )
    assert.equal(built.message.eventMessage?.name, 'Reunião')
    assert.equal(built.message.eventMessage?.startTime, 1_700_000_000)
    assert.equal(built.message.eventMessage?.endTime, 1_700_003_600)
    assert.equal(built.message.eventMessage?.joinLink, 'https://meet.example/abc')
    assert.equal(built.message.eventMessage?.extraGuestsAllowed, true)
    assert.equal(built.message.eventMessage?.location?.degreesLatitude, -23.55)
    assert.equal(built.message.eventMessage?.location?.degreesLongitude, -46.63)
    assert.equal(built.message.eventMessage?.location?.name, 'SP')
})

test('buildMediaMessageContent encrypts poll-vote with addon-crypto and hashes option names', async () => {
    const messageSecret = new Uint8Array(32).fill(7)
    const built = await buildMediaMessageContent(
        BUILD_OPTIONS,
        {
            type: 'poll-vote',
            poll: {
                id: 'POLL_PARENT',
                fromMe: false,
                authorJid: '551100000000@s.whatsapp.net',
                participant: '551100000000@s.whatsapp.net',
                messageSecret
            },
            selectedOptionNames: ['azul', 'verde'],
            senderTimestampMs: 1_700_000_000_000
        },
        {
            to: '551122222222@s.whatsapp.net',
            outgoingStanzaId: 'OUT_VOTE',
            meJid: '551199999999@s.whatsapp.net'
        }
    )

    const vote = built.message.pollUpdateMessage
    assert.ok(vote)
    assert.equal(vote?.senderTimestampMs, 1_700_000_000_000)
    assert.equal(vote?.pollCreationMessageKey?.remoteJid, '551122222222@s.whatsapp.net')
    assert.equal(vote?.pollCreationMessageKey?.id, 'POLL_PARENT')
    assert.equal(vote?.pollCreationMessageKey?.fromMe, false)
    assert.equal(vote?.pollCreationMessageKey?.participant, '551100000000@s.whatsapp.net')
    assert.ok(vote?.vote?.encPayload instanceof Uint8Array)
    assert.ok(vote?.vote?.encIv instanceof Uint8Array)
    assert.equal(vote?.vote?.encIv?.byteLength, 12)

    await assert.rejects(
        () =>
            buildMediaMessageContent(
                BUILD_OPTIONS,
                {
                    type: 'poll-vote',
                    poll: {
                        id: 'P',
                        fromMe: false,
                        authorJid: 'a',
                        messageSecret
                    },
                    selectedOptionNames: ['x']
                },
                { to: 'x', outgoingStanzaId: 'OUT' }
            ),
        /requires meJid/
    )
})

test('buildMediaMessageContent encrypts event-response with addon-crypto and chosen enum', async () => {
    const messageSecret = new Uint8Array(32).fill(9)
    const built = await buildMediaMessageContent(
        BUILD_OPTIONS,
        {
            type: 'event-response',
            event: {
                id: 'EVENT_PARENT',
                fromMe: false,
                authorJid: '551100000000@s.whatsapp.net',
                participant: '551100000000@s.whatsapp.net',
                messageSecret
            },
            response: 'going',
            extraGuestCount: 2,
            timestampMs: 1_700_000_000_000
        },
        {
            to: '120363000000000000@g.us',
            outgoingStanzaId: 'OUT_RESP',
            meJid: '551199999999@s.whatsapp.net'
        }
    )

    const resp = built.message.encEventResponseMessage
    assert.ok(resp)
    assert.equal(resp?.eventCreationMessageKey?.remoteJid, '120363000000000000@g.us')
    assert.equal(resp?.eventCreationMessageKey?.id, 'EVENT_PARENT')
    assert.ok(resp?.encPayload instanceof Uint8Array)
    assert.ok(resp?.encIv instanceof Uint8Array)
    assert.equal(resp?.encIv?.byteLength, 12)
})

test('buildMediaMessageContent applies server-clock skew when caller omits timestamps', async () => {
    const fixedMs = 1_700_000_000_000
    const fixedSeconds = Math.floor(fixedMs / 1000)
    const skewedClock = {
        logger: createNoopLogger(),
        serverClock: {
            nowMs: () => fixedMs,
            nowSeconds: () => fixedSeconds
        }
    } as unknown as WaMediaMessageOptions

    const chatJid = '551122222222@s.whatsapp.net'

    const reaction = await buildMediaMessageContent(
        skewedClock,
        {
            type: 'reaction',
            emoji: '🔥',
            target: { remoteJid: chatJid, id: 'STANZA_R', fromMe: true }
        },
        { to: chatJid }
    )
    assert.equal(reaction.message.reactionMessage?.senderTimestampMs, fixedMs)

    const pin = await buildMediaMessageContent(
        skewedClock,
        { type: 'pin', target: { remoteJid: chatJid, id: 'STANZA_P', fromMe: true } },
        { to: chatJid }
    )
    assert.equal(pin.message.pinInChatMessage?.senderTimestampMs, fixedMs)

    const keep = await buildMediaMessageContent(
        skewedClock,
        { type: 'keep', target: { remoteJid: chatJid, id: 'STANZA_K', fromMe: true } },
        { to: chatJid }
    )
    assert.equal(keep.message.keepInChatMessage?.timestampMs, fixedMs)
})

const ASSOCIATION_CHAT = '551122222222@s.whatsapp.net'

const USER_MESSAGE_CONTEXT_INFO: Proto.IMessageContextInfo = {
    messageAssociation: {
        associationType: proto.MessageAssociation.AssociationType.MEDIA_ALBUM,
        parentMessageKey: { remoteJid: ASSOCIATION_CHAT, fromMe: true, id: 'PARENT' }
    }
}

const TYPED_MESSAGE_CASES: ReadonlyArray<{
    readonly name: string
    readonly content: WaSendMessageContent
    readonly field: keyof Proto.IMessage
    readonly ownKeys: readonly string[]
}> = [
    {
        name: 'text',
        content: { type: 'text', text: 'hi' },
        field: 'extendedTextMessage',
        ownKeys: ['extendedTextMessage']
    },
    {
        name: 'reaction',
        content: {
            type: 'reaction',
            emoji: 'x',
            target: { remoteJid: ASSOCIATION_CHAT, id: 'S1', fromMe: true }
        },
        field: 'reactionMessage',
        ownKeys: ['reactionMessage']
    },
    {
        name: 'revoke',
        content: {
            type: 'revoke',
            target: { remoteJid: ASSOCIATION_CHAT, id: 'S1', fromMe: true }
        },
        field: 'protocolMessage',
        ownKeys: ['protocolMessage']
    },
    {
        name: 'unschedule',
        content: {
            type: 'unschedule',
            target: { remoteJid: ASSOCIATION_CHAT, id: 'S1', fromMe: true },
            revealKeyId: 'rk-1'
        },
        field: 'protocolMessage',
        ownKeys: ['protocolMessage']
    },
    {
        name: 'pin',
        content: {
            type: 'pin',
            target: { remoteJid: ASSOCIATION_CHAT, id: 'S1', fromMe: true }
        },
        field: 'pinInChatMessage',
        ownKeys: ['pinInChatMessage', 'messageContextInfo']
    },
    {
        name: 'keep',
        content: {
            type: 'keep',
            target: { remoteJid: ASSOCIATION_CHAT, id: 'S1', fromMe: true }
        },
        field: 'keepInChatMessage',
        ownKeys: ['keepInChatMessage']
    },
    {
        name: 'poll',
        content: { type: 'poll', name: 'p', options: ['a', 'b'], selectableCount: 2 },
        field: 'pollCreationMessage',
        ownKeys: ['pollCreationMessage']
    },
    {
        name: 'poll-vote',
        content: {
            type: 'poll-vote',
            poll: {
                id: 'POLL',
                fromMe: false,
                authorJid: '551100000000@s.whatsapp.net',
                messageSecret: new Uint8Array(32).fill(7)
            },
            selectedOptionNames: ['a']
        },
        field: 'pollUpdateMessage',
        ownKeys: ['pollUpdateMessage']
    },
    {
        name: 'event',
        content: { type: 'event', name: 'e', startTime: 1_700_000_000 },
        field: 'eventMessage',
        ownKeys: ['eventMessage']
    },
    {
        name: 'event-response',
        content: {
            type: 'event-response',
            event: {
                id: 'EVENT',
                fromMe: false,
                authorJid: '551100000000@s.whatsapp.net',
                messageSecret: new Uint8Array(32).fill(9)
            },
            response: 'going'
        },
        field: 'encEventResponseMessage',
        ownKeys: ['encEventResponseMessage']
    }
]

const TYPED_MESSAGE_BUILD_CONTEXT = {
    to: ASSOCIATION_CHAT,
    outgoingStanzaId: 'OUT',
    meJid: '551199999999@s.whatsapp.net'
}

for (const { name, content, field, ownKeys } of TYPED_MESSAGE_CASES) {
    test(`buildMediaMessageContent sends the user messageContextInfo next to a ${name} message`, async () => {
        const plain = await buildMediaMessageContent(
            BUILD_OPTIONS,
            content,
            TYPED_MESSAGE_BUILD_CONTEXT
        )
        const withInfo = await buildMediaMessageContent(
            BUILD_OPTIONS,
            { ...(content as object), messageContextInfo: USER_MESSAGE_CONTEXT_INFO },
            TYPED_MESSAGE_BUILD_CONTEXT
        )

        assert.deepEqual(Object.keys(plain.message), ownKeys)
        assert.deepEqual(
            withInfo.message.messageContextInfo?.messageAssociation,
            USER_MESSAGE_CONTEXT_INFO.messageAssociation
        )
        assert.deepEqual(
            Object.keys(withInfo.message[field] as object).sort(),
            Object.keys(plain.message[field] as object).sort()
        )
        assert.equal('messageContextInfo' in (withInfo.message[field] as object), false)
    })
}

test('buildMediaMessageContent lets the builder messageContextInfo win field by field', async () => {
    const built = await buildMediaMessageContent(
        BUILD_OPTIONS,
        {
            type: 'pin',
            target: { remoteJid: ASSOCIATION_CHAT, id: 'S1', fromMe: true },
            messageContextInfo: { ...USER_MESSAGE_CONTEXT_INFO, messageAddOnDurationInSecs: 5 }
        },
        { to: ASSOCIATION_CHAT }
    )

    assert.equal(built.message.messageContextInfo?.messageAddOnDurationInSecs, 86_400)
    assert.deepEqual(
        built.message.messageContextInfo?.messageAssociation,
        USER_MESSAGE_CONTEXT_INFO.messageAssociation
    )
})

test('buildMediaMessageContent leaves a raw proto message and its messageContextInfo untouched', async () => {
    const raw: Proto.IMessage = {
        conversation: 'hi',
        messageContextInfo: USER_MESSAGE_CONTEXT_INFO
    }

    const built = await buildMediaMessageContent(BUILD_OPTIONS, raw)

    assert.equal(built.message, raw)
})
