import type { WaAuthCredentials } from '@auth/types'
import { isGroupJid } from '@protocol/jid'
import { WA_PRESENCE_TYPES } from '@protocol/presence'
import {
    buildChatstateNode,
    type BuildChatstateNodeInput
} from '@transport/node/builders/chatstate'
import {
    buildPresenceNode,
    buildPresenceSubscribeNode,
    type BuildPresenceSubscribeNodeInput
} from '@transport/node/builders/presence'
import type { BinaryNode } from '@transport/types'

/**
 * Coordinates own presence broadcasts and peer presence subscriptions.
 * Accessed via {@link WaClient.presence}.
 */
export interface WaPresenceCoordinator {
    /**
     * Broadcasts the current account's `available`/`unavailable` presence.
     * Omitting `type` sends a bare `<presence>`, which the server treats as `available`.
     */
    readonly send: (type?: 'available' | 'unavailable') => Promise<void>
    /** Sends a chatstate hint (typing/recording/paused/...) into a specific chat. */
    readonly sendChatstate: (
        jid: string,
        options: Omit<BuildChatstateNodeInput, 'jid'>
    ) => Promise<void>
    /**
     * Subscribes to presence updates (online/offline + chatstate) for a chat.
     * The subscription is per-jid and lives only for the current connection;
     * after a reconnect the caller must re-subscribe to keep receiving events.
     */
    readonly subscribe: (
        jid: string,
        options?: Omit<BuildPresenceSubscribeNodeInput, 'jid'>
    ) => Promise<void>
}

/** Own-presence operations the client runtime needs, hidden from the public type. */
export interface WaOwnPresenceCoordinator extends WaPresenceCoordinator {
    /** Announces the presence a new connection starts with, per `markOnlineOnConnect`. */
    readonly sendInitial: () => Promise<void>
    /** Re-broadcasts a changed pushName without changing the announced availability. */
    readonly sendPushNameUpdate: () => Promise<void>
}

interface WaPresenceCoordinatorOptions {
    readonly markOnlineOnConnect: boolean
    readonly sendNode: (node: BinaryNode) => Promise<void>
    readonly getCurrentCredentials: () => WaAuthCredentials | null
    /**
     * Resolves the receiver-mode `<tctoken>` node for a contact, echoed back
     * on a user presence subscription to unlock the target's presence
     * visibility. Returns `null` when no valid token is held.
     */
    readonly resolvePrivacyTokenNode: (jid: string) => Promise<BinaryNode | null>
}

/** Builds a {@link WaPresenceCoordinator} from its node-send dependency. */
export function createPresenceCoordinator(
    options: WaPresenceCoordinatorOptions
): WaOwnPresenceCoordinator {
    const { markOnlineOnConnect, sendNode, getCurrentCredentials, resolvePrivacyTokenNode } =
        options
    let isAvailable = markOnlineOnConnect

    const send = async (type?: 'available' | 'unavailable'): Promise<void> => {
        // Recorded before the await so a concurrent pushName update cannot re-announce stale state
        isAvailable = type !== WA_PRESENCE_TYPES.UNAVAILABLE
        const name = getCurrentCredentials()?.meDisplayName ?? undefined
        try {
            await sendNode(buildPresenceNode({ type, name }))
        } catch (error) {
            // Never re-announce as available after a send that did not go out
            isAvailable = false
            throw error
        }
    }

    return {
        send,
        sendInitial: () => send(markOnlineOnConnect ? undefined : WA_PRESENCE_TYPES.UNAVAILABLE),
        sendPushNameUpdate: () =>
            send(isAvailable ? WA_PRESENCE_TYPES.AVAILABLE : WA_PRESENCE_TYPES.UNAVAILABLE),
        sendChatstate: async (jid, opts) => {
            await sendNode(buildChatstateNode({ jid, ...opts }))
        },
        subscribe: async (jid, opts) => {
            const privacyTokenNode = isGroupJid(jid) ? null : await resolvePrivacyTokenNode(jid)
            await sendNode(
                buildPresenceSubscribeNode({
                    jid,
                    ...opts,
                    ...(privacyTokenNode ? { privacyTokenNode } : {})
                })
            )
        }
    }
}
