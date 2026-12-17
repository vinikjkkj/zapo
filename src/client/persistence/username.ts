import type { WaMexNotificationEvent } from '@client/types'
import { isLidJid, toUserJid } from '@protocol/jid'
import { normalizeUsername } from '@protocol/username'
import type { WaContactStore, WaContactUpsert } from '@store/contracts/contact.store'

export interface WaContactUsernameUpdate {
    readonly jid: string
    /** `null` deletes the stored handle. */
    readonly username: string | null
}

interface WaApplyContactUsernamesOptions {
    readonly contactStore: WaContactStore
    readonly persistContact: (record: WaContactUpsert) => void
}

/**
 * Writes username changes to the stored contacts the way WhatsApp Web's
 * `setUsernamesJob` does. A delete only clears the handle when the contact's
 * phone number is known: for a LID without one, WhatsApp Web keeps the handle
 * (soft delete) because it is then the only way to tell the contact apart.
 */
export async function applyContactUsernames(
    options: WaApplyContactUsernamesOptions,
    updates: readonly WaContactUsernameUpdate[]
): Promise<void> {
    const nowMs = Date.now()
    for (const update of updates) {
        if (update.username !== null && isLidJid(update.jid)) {
            options.persistContact({
                jid: update.jid,
                username: update.username,
                lastUpdatedMs: nowMs
            })
            continue
        }
        // Contacts are LID-canonical, so a phone-number jid writes to the row
        // it resolves to.
        const stored = await options.contactStore.getByJid(update.jid)
        if (update.username !== null) {
            options.persistContact({
                jid: stored?.jid ?? update.jid,
                username: update.username,
                lastUpdatedMs: nowMs
            })
            continue
        }
        if (!stored?.username) continue
        if (isLidJid(stored.jid) && !stored.phoneNumber) continue
        options.persistContact({ jid: stored.jid, username: null, lastUpdatedMs: nowMs })
    }
}

/**
 * The contact username changes a MEX notification carries, routed by operation
 * name like WhatsApp Web's `WAWebUsernameMexNotificationHandlers`. A notification
 * for an id that is not a LID is dropped, as WhatsApp Web's
 * `createUserLidOrThrow` rejects it. The own account's sync only applies when it
 * names this account's LID and carries a handle: without `username_info`
 * WhatsApp Web refetches instead of deleting, and the event cannot tell the two
 * apart.
 */
export function collectMexUsernameUpdates(
    event: WaMexNotificationEvent,
    ownLidJid: string | null
): readonly WaContactUsernameUpdate[] {
    switch (event.kind) {
        case 'username_set': {
            const jid = toUserJid(event.lidJid)
            return isLidJid(jid) ? [{ jid, username: normalizeUsername(event.username) }] : []
        }
        case 'username_delete': {
            const jid = toUserJid(event.lidJid)
            return isLidJid(jid) ? [{ jid, username: null }] : []
        }
        case 'own_username_sync': {
            if (event.username === null || !ownLidJid) return []
            const jid = toUserJid(event.ownLidJid)
            if (jid !== toUserJid(ownLidJid)) return []
            return [{ jid, username: normalizeUsername(event.username) }]
        }
        default:
            return []
    }
}
