import assert from 'node:assert/strict'
import test from 'node:test'

import type {
    WaAppStateMutationCoordinator,
    WaSetStatusPrivacyInput
} from '@client/coordinators/WaAppStateMutationCoordinator'
import { createStatusCoordinator } from '@client/coordinators/WaStatusCoordinator'
import type {
    WaMessageBuildResult,
    WaMessagePublishResult,
    WaSendMessageContent
} from '@message/types'
import { proto, type Proto } from '@proto'

interface FakeAppStateMutations {
    readonly setStatusPrivacyCalls: WaSetStatusPrivacyInput[]
    readonly setUserStatusMuteCalls: { jid: string; muted: boolean }[]
}

function createFakeAppStateMutations(): WaAppStateMutationCoordinator & FakeAppStateMutations {
    const setStatusPrivacyCalls: WaSetStatusPrivacyInput[] = []
    const setUserStatusMuteCalls: { jid: string; muted: boolean }[] = []
    const fake = {
        setStatusPrivacyCalls,
        setUserStatusMuteCalls,
        setStatusPrivacy: async (input: WaSetStatusPrivacyInput) => {
            setStatusPrivacyCalls.push(input)
        },
        setUserStatusMute: async (jid: string, muted: boolean) => {
            setUserStatusMuteCalls.push({ jid, muted })
        }
    }
    return fake as unknown as WaAppStateMutationCoordinator & FakeAppStateMutations
}

function fakePublishResult(id: string): WaMessagePublishResult {
    return {
        id,
        ack: { error: undefined, code: 200, phash: undefined, addressingMode: undefined }
    } as unknown as WaMessagePublishResult
}

test('status coordinator setPrivacy delegates to app state mutations', async () => {
    const appStateMutations = createFakeAppStateMutations()
    const coordinator = createStatusCoordinator({
        appStateMutations,
        buildMessageContent: async () => ({ message: {} }),
        publishStatusMessage: async () => fakePublishResult('unused'),
        sendMessage: async () => fakePublishResult('unused')
    })

    await coordinator.setPrivacy({ mode: 'CONTACTS' })
    assert.deepEqual(appStateMutations.setStatusPrivacyCalls, [{ mode: 'CONTACTS' }])
})

test('status coordinator setUserMuted delegates to app state mutations', async () => {
    const appStateMutations = createFakeAppStateMutations()
    const coordinator = createStatusCoordinator({
        appStateMutations,
        buildMessageContent: async () => ({ message: {} }),
        publishStatusMessage: async () => fakePublishResult('unused'),
        sendMessage: async () => fakePublishResult('unused')
    })

    await coordinator.setUserMuted('5511000000000@s.whatsapp.net', true)
    assert.deepEqual(appStateMutations.setUserStatusMuteCalls, [
        { jid: '5511000000000@s.whatsapp.net', muted: true }
    ])
})

test('status coordinator send converts conversation to extendedTextMessage', async () => {
    const publishes: Array<{
        message: Proto.IMessage
        recipients: readonly string[]
        statusSetting?: string
    }> = []
    const coordinator = createStatusCoordinator({
        appStateMutations: createFakeAppStateMutations(),
        buildMessageContent: async (content) => {
            assert.equal(content, 'hi status')
            return { message: { conversation: 'hi status' } }
        },
        publishStatusMessage: async (input) => {
            publishes.push({
                message: input.message,
                recipients: input.recipients,
                statusSetting: input.statusSetting
            })
            return fakePublishResult('status-1')
        },
        sendMessage: async () => fakePublishResult('unused')
    })

    const result = await coordinator.send({
        content: 'hi status',
        recipients: ['5511000000000@lid'],
        statusSetting: 'denylist'
    })
    assert.equal(result.id, 'status-1')
    assert.equal(publishes.length, 1)
    assert.equal(publishes[0].statusSetting, 'denylist')
    assert.deepEqual(publishes[0].recipients, ['5511000000000@lid'])
    assert.equal(publishes[0].message.extendedTextMessage?.text, 'hi status')
    assert.equal(publishes[0].message.conversation, null)
})

test('status coordinator send passes a pre-built proto unchanged', async () => {
    let captured: Proto.IMessage | undefined
    const coordinator = createStatusCoordinator({
        appStateMutations: createFakeAppStateMutations(),
        buildMessageContent: async (content) => ({ message: content as Proto.IMessage }),
        publishStatusMessage: async (input) => {
            captured = input.message
            return fakePublishResult('status-2')
        },
        sendMessage: async () => fakePublishResult('unused')
    })

    const proto1: Proto.IMessage = {
        extendedTextMessage: { text: 'already wrapped' }
    }
    await coordinator.send({ content: proto1, recipients: ['5511000000000@lid'] })
    assert.equal(captured?.extendedTextMessage?.text, 'already wrapped')
})

test('status coordinator revokeStatus emits a REVOKE protocolMessage for status@broadcast', async () => {
    let captured: Proto.IMessage | undefined
    const coordinator = createStatusCoordinator({
        appStateMutations: createFakeAppStateMutations(),
        buildMessageContent: async () => ({ message: {} }),
        publishStatusMessage: async (input) => {
            captured = input.message
            return fakePublishResult('revoke-1')
        },
        sendMessage: async () => fakePublishResult('unused')
    })

    await coordinator.revokeStatus({
        messageId: 'MSG_ID',
        recipients: ['5511000000000@lid']
    })
    assert.ok(captured?.protocolMessage)
    assert.equal(captured.protocolMessage?.type, proto.Message.ProtocolMessage.Type.REVOKE)
    assert.equal(captured.protocolMessage?.key?.id, 'MSG_ID')
    assert.equal(captured.protocolMessage?.key?.fromMe, true)
    assert.equal(captured.protocolMessage?.key?.remoteJid, 'status@broadcast')
})

interface GroupStatusSendCall {
    readonly to: string
    readonly content: Proto.IMessage
    readonly customNodes?: readonly { tag: string; attrs: Record<string, string> }[]
    readonly disableGroupEphemeralAutoInject?: boolean
}

function createGroupStatusCoordinator(
    buildMessageContent: (content: WaSendMessageContent) => Promise<WaMessageBuildResult>
): {
    coordinator: ReturnType<typeof createStatusCoordinator>
    sends: GroupStatusSendCall[]
} {
    const sends: GroupStatusSendCall[] = []
    const coordinator = createStatusCoordinator({
        appStateMutations: createFakeAppStateMutations(),
        buildMessageContent,
        publishStatusMessage: async () => fakePublishResult('unused'),
        sendMessage: async (to, content, options) => {
            sends.push({
                to,
                content: content as Proto.IMessage,
                customNodes: options?.customNodes,
                disableGroupEphemeralAutoInject: options?.disableGroupEphemeralAutoInject
            })
            return fakePublishResult('group-status-1')
        }
    })
    return { coordinator, sends }
}

test('sendGroupStatus wraps styled text with isGroupStatus and the meta stanza node', async () => {
    const { coordinator, sends } = createGroupStatusCoordinator(async () => {
        throw new Error('text content must not go through buildMessageContent')
    })

    const result = await coordinator.sendGroupStatus('120363000000000000@g.us', {
        type: 'text',
        text: 'hello group',
        backgroundArgb: 0xff128c7e,
        textArgb: 0xffffffff,
        font: proto.Message.ExtendedTextMessage.FontType.SYSTEM_BOLD
    })

    assert.equal(result.id, 'group-status-1')
    assert.equal(sends.length, 1)
    assert.equal(sends[0].to, '120363000000000000@g.us')
    const inner = sends[0].content.groupStatusMessageV2?.message
    assert.equal(inner?.extendedTextMessage?.text, 'hello group')
    assert.equal(inner?.extendedTextMessage?.backgroundArgb, 0xff128c7e)
    assert.equal(inner?.extendedTextMessage?.textArgb, 0xffffffff)
    assert.equal(
        inner?.extendedTextMessage?.font,
        proto.Message.ExtendedTextMessage.FontType.SYSTEM_BOLD
    )
    assert.equal(inner?.extendedTextMessage?.contextInfo?.isGroupStatus, true)
    assert.equal(inner?.extendedTextMessage?.contextInfo?.statusAudienceMetadata, undefined)
    assert.deepEqual(sends[0].customNodes, [{ tag: 'meta', attrs: { is_group_status: 'true' } }])
    assert.equal(sends[0].disableGroupEphemeralAutoInject, true)
})

test('sendGroupStatus stamps custom-list audience metadata on media content', async () => {
    const { coordinator, sends } = createGroupStatusCoordinator(async (content) => {
        assert.equal((content as { type: string }).type, 'image')
        return {
            message: {
                imageMessage: {
                    url: 'https://mmg.whatsapp.net/i/abc',
                    directPath: '/i/abc',
                    caption: 'hi'
                }
            }
        }
    })

    await coordinator.sendGroupStatus(
        '120363000000000000@g.us',
        { type: 'image', media: new Uint8Array([1]), mimetype: 'image/jpeg', caption: 'hi' },
        { audience: { type: 'custom-list', name: 'Family', emoji: '🏠' } }
    )

    const inner = sends[0].content.groupStatusMessageV2?.message
    const contextInfo = inner?.imageMessage?.contextInfo
    assert.equal(contextInfo?.isGroupStatus, true)
    assert.deepEqual(contextInfo?.statusAudienceMetadata, {
        audienceType: proto.ContextInfo.StatusAudienceMetadata.AudienceType.CUSTOM_LIST,
        listName: 'Family',
        listEmoji: '🏠'
    })
    assert.deepEqual(sends[0].customNodes, [{ tag: 'meta', attrs: { is_group_status: 'true' } }])
})

test('sendGroupStatus stamps close-friends audience on a voice note', async () => {
    const { coordinator, sends } = createGroupStatusCoordinator(async () => ({
        message: { audioMessage: { directPath: '/a/abc', ptt: true, seconds: 3 } }
    }))

    await coordinator.sendGroupStatus(
        '120363000000000000@g.us',
        { type: 'audio', media: new Uint8Array([1]), mimetype: 'audio/ogg', ptt: true },
        { audience: { type: 'close-friends' } }
    )

    const inner = sends[0].content.groupStatusMessageV2?.message
    assert.equal(inner?.audioMessage?.ptt, true)
    assert.deepEqual(inner?.audioMessage?.contextInfo?.statusAudienceMetadata, {
        audienceType: proto.ContextInfo.StatusAudienceMetadata.AudienceType.CLOSE_FRIENDS
    })
})

test('sendGroupStatus never puts status_setting on the group stanza', async () => {
    const { coordinator, sends } = createGroupStatusCoordinator(async () => ({
        message: { videoMessage: { directPath: '/v/abc' } }
    }))

    await coordinator.sendGroupStatus(
        '120363000000000000@g.us',
        { type: 'video', media: new Uint8Array([1]), mimetype: 'video/mp4' },
        {
            audience: { type: 'custom-list', name: 'Family', emoji: '🏠' },
            options: { customNodes: [{ tag: 'meta', attrs: { origin: 'group_status' } }] }
        }
    )

    for (const node of sends[0].customNodes ?? []) {
        assert.equal(node.attrs.status_setting, undefined)
    }
    assert.equal(sends[0].customNodes?.[0].attrs.is_group_status, 'true')
    assert.equal(sends[0].customNodes?.[1].attrs.origin, 'group_status')
})

test('sendGroupStatus rejects non-group jids and incomplete custom lists', async () => {
    const { coordinator, sends } = createGroupStatusCoordinator(async () => ({
        message: {}
    }))

    await assert.rejects(
        () =>
            coordinator.sendGroupStatus('5511000000000@s.whatsapp.net', {
                type: 'text',
                text: 'x'
            }),
        /requires a group jid/
    )
    await assert.rejects(
        () =>
            coordinator.sendGroupStatus(
                '120363000000000000@g.us',
                { type: 'text', text: 'x' },
                { audience: { type: 'custom-list', name: '', emoji: '🏠' } }
            ),
        /requires a name and an emoji/
    )
    await assert.rejects(
        () =>
            coordinator.sendGroupStatus(
                '120363000000000000@g.us',
                { type: 'text', text: 'x' },
                { audience: { type: 'custom-list', name: '   ', emoji: '🏠' } }
            ),
        /requires a name and an emoji/
    )
    assert.equal(sends.length, 0)
})
