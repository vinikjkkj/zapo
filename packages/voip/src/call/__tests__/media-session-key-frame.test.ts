import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createNoopLogger } from 'zapo-js'

import { CallMediaType, type WaVoipDeps } from '../../types.js'
import { CallInfo } from '../call-state.js'
import { WaCallMediaSession } from '../WaCallMediaSession.js'

import { createSessionDelegate, type RecordingMediaLink, recordMediaLink } from './_helpers.js'

const ID = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
const PEER_JID = '50062877036657:76@lid'
const SELF_JID = '184478207058035:1@lid'

function createSession(): { session: WaCallMediaSession; link: RecordingMediaLink } {
    const { link, createMediaLink } = recordMediaLink()
    const session = new WaCallMediaSession({
        deps: {
            authClient: { getCurrentCredentials: () => ({ meJid: SELF_JID, meLid: SELF_JID }) },
            lowLevelCoordinator: { sendNode: async () => {} }
        } as unknown as WaVoipDeps,
        logger: createNoopLogger(),
        info: CallInfo.newOutgoing(ID, PEER_JID, SELF_JID, CallMediaType.Video),
        createMediaLink,
        delegate: createSessionDelegate()
    })
    return { session, link }
}

test('a key frame request reaches the media link with its ssrc, or without one', () => {
    const { session, link } = createSession()

    assert.equal(session.requestVideoKeyFrame(), true)
    assert.equal(session.requestVideoKeyFrame(0x44444444), true)
    assert.equal(session.requestVideoKeyFrame(0), true, 'an ssrc of zero is still a stream')

    assert.deepEqual(link.keyFrameRequests, [undefined, 0x44444444, 0])
})

test('a key frame request answers what the media link says', () => {
    const { session, link } = createSession()

    link.keyFrameSent = false
    assert.equal(session.requestVideoKeyFrame(), false)
    assert.equal(session.requestVideoKeyFrame(0x44444444), false)

    link.keyFrameSent = true
    assert.equal(session.requestVideoKeyFrame(0x44444444), true)
})
