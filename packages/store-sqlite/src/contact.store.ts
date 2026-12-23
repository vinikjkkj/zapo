import { isUserJid } from 'zapo-js'
import type {
    WaContactStore as Contract,
    WaContactUpsert,
    WaStoredContactRecord
} from 'zapo-js/store'
import { asNumber, asOptionalString, asString } from 'zapo-js/util'

import { BaseSqliteStore } from './BaseSqliteStore'
import type { WaSqliteConnection } from './connection'
import type { WaSqliteStorageOptions } from './types'

interface ContactRow extends Record<string, unknown> {
    readonly jid: unknown
    readonly display_name: unknown
    readonly push_name: unknown
    readonly lid: unknown
    readonly phone_number: unknown
    readonly username: unknown
    readonly last_updated_ms: unknown
}

/**
 * A `null` username is written as `''`, which the upsert turns into SQL `NULL`.
 * A new row keeps the `''` and reads back as no username.
 */
function encodeUsername(username: string | null | undefined): string | null {
    return username === null ? '' : (username ?? null)
}

function decodeContactRow(row: ContactRow): WaStoredContactRecord {
    return {
        jid: asString(row.jid, 'mailbox_contacts.jid'),
        displayName: asOptionalString(row.display_name, 'mailbox_contacts.display_name'),
        pushName: asOptionalString(row.push_name, 'mailbox_contacts.push_name'),
        lid: asOptionalString(row.lid, 'mailbox_contacts.lid'),
        phoneNumber: asOptionalString(row.phone_number, 'mailbox_contacts.phone_number'),
        username: asOptionalString(row.username, 'mailbox_contacts.username') || undefined,
        lastUpdatedMs: asNumber(row.last_updated_ms, 'mailbox_contacts.last_updated_ms')
    }
}

export class WaContactSqliteStore extends BaseSqliteStore implements Contract {
    public constructor(options: WaSqliteStorageOptions) {
        super(options, ['mailbox'])
    }

    public async upsert(record: WaContactUpsert): Promise<void> {
        const db = await this.getConnection()
        this.upsertContactRow(db, record)
    }

    public async upsertBatch(records: readonly WaContactUpsert[]): Promise<void> {
        if (records.length === 0) {
            return
        }
        await this.withTransaction((db) => {
            for (const record of records) {
                this.upsertContactRow(db, record)
            }
        })
    }

    public async getByJid(jid: string): Promise<WaStoredContactRecord | null> {
        const db = await this.getConnection()
        const row = db.get<ContactRow>(
            `SELECT jid, display_name, push_name, lid, phone_number, username, last_updated_ms
             FROM mailbox_contacts
             WHERE session_id = ? AND jid = ?`,
            [this.options.sessionId, jid]
        )
        if (row) return decodeContactRow(row)
        if (isUserJid(jid)) {
            return this.getByPhoneNumber(jid)
        }
        return null
    }

    public async getByPhoneNumber(pn: string): Promise<WaStoredContactRecord | null> {
        const db = await this.getConnection()
        const row = db.get<ContactRow>(
            `SELECT jid, display_name, push_name, lid, phone_number, username, last_updated_ms
             FROM mailbox_contacts
             WHERE session_id = ? AND phone_number = ?
             LIMIT 1`,
            [this.options.sessionId, pn]
        )
        return row ? decodeContactRow(row) : null
    }

    public async deleteByJid(jid: string): Promise<number> {
        const db = await this.getConnection()
        db.run(
            `DELETE FROM mailbox_contacts
             WHERE session_id = ? AND jid = ?`,
            [this.options.sessionId, jid]
        )
        const row = db.get<Record<string, unknown>>('SELECT changes() AS total', [])
        return row ? Number(row.total) : 0
    }

    public async clear(): Promise<void> {
        const db = await this.getConnection()
        db.run('DELETE FROM mailbox_contacts WHERE session_id = ?', [this.options.sessionId])
    }

    private upsertContactRow(db: WaSqliteConnection, record: WaContactUpsert): void {
        db.run(
            `INSERT INTO mailbox_contacts (
                session_id,
                jid,
                display_name,
                push_name,
                lid,
                phone_number,
                username,
                last_updated_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(session_id, jid) DO UPDATE SET
                display_name=COALESCE(excluded.display_name, mailbox_contacts.display_name),
                push_name=COALESCE(excluded.push_name, mailbox_contacts.push_name),
                lid=COALESCE(excluded.lid, mailbox_contacts.lid),
                phone_number=COALESCE(excluded.phone_number, mailbox_contacts.phone_number),
                username=NULLIF(COALESCE(excluded.username, mailbox_contacts.username), ''),
                last_updated_ms=excluded.last_updated_ms`,
            [
                this.options.sessionId,
                record.jid,
                record.displayName ?? null,
                record.pushName ?? null,
                record.lid ?? null,
                record.phoneNumber ?? null,
                encodeUsername(record.username),
                record.lastUpdatedMs
            ]
        )
    }
}
