import type { WriteBehindPersistence } from '@client/persistence/WriteBehindPersistence'
import type { WaIncomingMessageEvent } from '@client/types'
import type { Logger } from '@infra/log/types'
import { needsSecretPersistence } from '@message/encode/content'
import { proto } from '@proto'
import { isLidJid, isUserJid, toUserJid } from '@protocol/jid'
import type { WaMessageSecretStore } from '@store/contracts/message-secret.store'
import { toError } from '@util/primitives'

interface WaPersistIncomingMailboxOptions {
    readonly logger: Logger
    readonly writeBehind: WriteBehindPersistence
    readonly messageSecretStore: WaMessageSecretStore
    /**
     * When `true`, persist the secret of every incoming message, not only the
     * poll / event / bot prompts that `needsSecretPersistence` flags. Wired
     * from the client-level `addons.persistAllSecrets` option.
     */
    readonly persistAllSecrets?: boolean
    readonly event: WaIncomingMessageEvent
}

function pairLidPn(a: string | undefined, b: string | undefined): readonly [string, string] | null {
    if (!a || !b) return null
    if (isLidJid(a) && isUserJid(b)) return [a, b]
    if (isLidJid(b) && isUserJid(a)) return [b, a]
    return null
}

/**
 * Returns the LID-canonical contact record for a primary jid and (optionally)
 * its alternate addressing. When both forms are known, the row carries
 * `jid=<lid>, phoneNumber=<pn>` so lookups by either form converge on a
 * single row via the contact store's PN-fallback path. When only one form is
 * known, the row falls back to that jid as canonical.
 */
function canonicalContact(
    primary: string,
    alt: string | undefined,
    nowMs: number
): { readonly jid: string; readonly phoneNumber?: string; readonly lastUpdatedMs: number } {
    const pair = pairLidPn(primary, alt)
    if (pair) {
        const [lid, pn] = pair
        return { jid: lid, phoneNumber: pn, lastUpdatedMs: nowMs }
    }
    return { jid: primary, lastUpdatedMs: nowMs }
}

function persistContacts(
    writeBehind: WriteBehindPersistence,
    event: WaIncomingMessageEvent,
    nowMs: number
): void {
    const rawParticipant = event.rawNode.attrs.participant
    const participantJid = rawParticipant ? toUserJid(rawParticipant) : undefined
    const senderPrimary = event.key.participant ?? rawParticipant ?? event.key.remoteJid
    if (!senderPrimary && !participantJid) {
        return
    }

    const written = new Set<string>()
    if (senderPrimary) {
        // For 1:1 chats the sender is the same person as remoteJid, so its
        // cross-ref pair info lives in remoteJidAlt rather than participantAlt.
        let alt = event.key.participantAlt
        if (!alt && !event.key.isGroup && senderPrimary === event.key.remoteJid) {
            alt = event.key.remoteJidAlt
        }
        const record = canonicalContact(senderPrimary, alt, nowMs)
        writeBehind.persistContact(record)
        written.add(record.jid)
        if (record.phoneNumber) {
            written.add(record.phoneNumber)
        }
    }
    if (participantJid && !written.has(participantJid)) {
        writeBehind.persistContact({ jid: participantJid, lastUpdatedMs: nowMs })
    }
}

/**
 * Author of an incoming message. In a 1:1 chat `key.remoteJid` is always the
 * other side of the chat, so for a message our own account sent from another
 * device the author is the stanza's `from`, not `remoteJid`.
 */
function resolveIncomingSenderJid(event: WaIncomingMessageEvent): string {
    const { key, rawNode } = event
    const explicit = key.participant ?? rawNode.attrs.participant
    if (explicit) return explicit
    if (key.fromMe && !key.isGroup && !key.isBroadcast && rawNode.attrs.from) {
        return toUserJid(rawNode.attrs.from)
    }
    return key.remoteJid
}

export function persistIncomingMailboxEntities(options: WaPersistIncomingMailboxOptions): void {
    const { logger, writeBehind, messageSecretStore, persistAllSecrets, event } = options
    const stanzaId = event.key.id
    const chatJid = event.key.remoteJid
    if (!stanzaId || !chatJid) {
        return
    }

    const nowMs = Date.now()
    try {
        const messageBytes = event.message
            ? proto.Message.encode(event.message).finish()
            : undefined
        writeBehind.persistMessage({
            id: stanzaId,
            threadJid: chatJid,
            senderJid: resolveIncomingSenderJid(event),
            participantJid: event.rawNode.attrs.participant,
            fromMe: event.key.fromMe,
            timestampMs:
                event.timestampSeconds === undefined ? undefined : event.timestampSeconds * 1_000,
            messageBytes
        })
        persistContacts(writeBehind, event, nowMs)
        const rawSecret = event.message?.messageContextInfo?.messageSecret
        if (
            rawSecret &&
            rawSecret.length > 0 &&
            event.message &&
            (persistAllSecrets || needsSecretPersistence(event.message))
        ) {
            const rawSender = resolveIncomingSenderJid(event)
            const senderJid = rawSender ? toUserJid(rawSender) : ''
            void messageSecretStore
                .set(stanzaId, { secret: rawSecret, senderJid })
                .catch((error) => {
                    logger.warn('failed to persist message secret', {
                        id: stanzaId,
                        message: toError(error).message
                    })
                })
        }
    } catch (error) {
        logger.warn('failed to persist incoming mailbox entities', {
            id: stanzaId,
            from: chatJid,
            message: toError(error).message
        })
    }
}
