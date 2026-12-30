import type { Logger } from 'zapo-js'

import type { WaSqliteConnection } from './connection'
import type { WaSqliteTableName } from './types'

const UNIQUE_CONSTRAINT_ID_RE = /UNIQUE constraint failed: [A-Za-z_][A-Za-z0-9_]*\.id/

export type WaSqliteMigrationDomain =
    | 'auth'
    | 'signal'
    | 'senderKey'
    | 'appState'
    | 'retry'
    | 'participants'
    | 'deviceList'
    | 'mailbox'
    | 'privacyToken'
    | 'messageSecret'
    | 'chatMetadata'

interface WaSqliteMigration {
    readonly id: string
    readonly domain: WaSqliteMigrationDomain
    readonly up: (db: WaSqliteConnection) => void
}

const SQLITE_MIGRATIONS: readonly WaSqliteMigration[] = [
    {
        id: '0001_auth_credentials_schema',
        domain: 'auth',
        up: (db) => {
            db.exec(`
                CREATE TABLE IF NOT EXISTS auth_credentials (
                    session_id TEXT PRIMARY KEY,
                    noise_pub_key BLOB NOT NULL,
                    noise_priv_key BLOB NOT NULL,
                    registration_id INTEGER NOT NULL,
                    identity_pub_key BLOB NOT NULL,
                    identity_priv_key BLOB NOT NULL,
                    signed_prekey_id INTEGER NOT NULL,
                    signed_prekey_pub_key BLOB NOT NULL,
                    signed_prekey_priv_key BLOB NOT NULL,
                    signed_prekey_signature BLOB NOT NULL,
                    adv_secret_key BLOB NOT NULL,
                    signed_identity BLOB,
                    me_jid TEXT,
                    me_lid TEXT,
                    me_display_name TEXT,
                    companion_enc_static BLOB,
                    platform TEXT,
                    server_static_key BLOB,
                    server_has_prekeys INTEGER,
                    routing_info BLOB,
                    last_success_ts INTEGER,
                    props_version INTEGER,
                    ab_props_version INTEGER,
                    connection_location TEXT,
                    account_creation_ts INTEGER
                );
            `)
        }
    },
    {
        id: '0001_signal_schema',
        domain: 'signal',
        up: (db) => {
            db.exec(`
                CREATE TABLE IF NOT EXISTS signal_meta (
                    session_id TEXT PRIMARY KEY,
                    server_has_prekeys INTEGER NOT NULL DEFAULT 0,
                    next_prekey_id INTEGER NOT NULL DEFAULT 1
                );

                CREATE TABLE IF NOT EXISTS signal_registration (
                    session_id TEXT PRIMARY KEY,
                    registration_id INTEGER NOT NULL,
                    identity_pub_key BLOB NOT NULL,
                    identity_priv_key BLOB NOT NULL
                );

                CREATE TABLE IF NOT EXISTS signal_signed_prekey (
                    session_id TEXT PRIMARY KEY,
                    key_id INTEGER NOT NULL,
                    pub_key BLOB NOT NULL,
                    priv_key BLOB NOT NULL,
                    signature BLOB NOT NULL,
                    uploaded INTEGER NOT NULL DEFAULT 0
                );

                CREATE TABLE IF NOT EXISTS signal_prekey (
                    session_id TEXT NOT NULL,
                    key_id INTEGER NOT NULL,
                    pub_key BLOB NOT NULL,
                    priv_key BLOB NOT NULL,
                    uploaded INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY (session_id, key_id)
                );

                CREATE TABLE IF NOT EXISTS signal_session (
                    session_id TEXT NOT NULL,
                    user TEXT NOT NULL,
                    server TEXT NOT NULL,
                    device INTEGER NOT NULL,
                    record BLOB NOT NULL,
                    PRIMARY KEY (session_id, user, server, device)
                );

                CREATE TABLE IF NOT EXISTS signal_identity (
                    session_id TEXT NOT NULL,
                    user TEXT NOT NULL,
                    server TEXT NOT NULL,
                    device INTEGER NOT NULL,
                    identity_key BLOB NOT NULL,
                    PRIMARY KEY (session_id, user, server, device)
                );
            `)
        }
    },
    {
        id: '0001_sender_key_schema',
        domain: 'senderKey',
        up: (db) => {
            db.exec(`
                CREATE TABLE IF NOT EXISTS sender_keys (
                    session_id TEXT NOT NULL,
                    group_id TEXT NOT NULL,
                    sender_user TEXT NOT NULL,
                    sender_server TEXT NOT NULL,
                    sender_device INTEGER NOT NULL,
                    record BLOB NOT NULL,
                    PRIMARY KEY (session_id, group_id, sender_user, sender_server, sender_device)
                );

                CREATE TABLE IF NOT EXISTS sender_key_distribution (
                    session_id TEXT NOT NULL,
                    group_id TEXT NOT NULL,
                    sender_user TEXT NOT NULL,
                    sender_server TEXT NOT NULL,
                    sender_device INTEGER NOT NULL,
                    key_id INTEGER NOT NULL,
                    timestamp_ms INTEGER NOT NULL,
                    PRIMARY KEY (session_id, group_id, sender_user, sender_server, sender_device)
                );
            `)
        }
    },
    {
        id: '0001_appstate_schema',
        domain: 'appState',
        up: (db) => {
            db.exec(`
                CREATE TABLE IF NOT EXISTS appstate_sync_keys (
                    session_id TEXT NOT NULL,
                    key_id BLOB NOT NULL,
                    key_data BLOB NOT NULL,
                    timestamp INTEGER NOT NULL,
                    fingerprint BLOB,
                    key_epoch INTEGER,
                    PRIMARY KEY (session_id, key_id)
                );

                CREATE TABLE IF NOT EXISTS appstate_collection_versions (
                    session_id TEXT NOT NULL,
                    collection TEXT NOT NULL,
                    version INTEGER NOT NULL,
                    hash BLOB NOT NULL,
                    PRIMARY KEY (session_id, collection)
                );

                CREATE TABLE IF NOT EXISTS appstate_collection_index_values (
                    session_id TEXT NOT NULL,
                    collection TEXT NOT NULL,
                    index_mac_hex TEXT NOT NULL,
                    value_mac BLOB NOT NULL,
                    PRIMARY KEY (session_id, collection, index_mac_hex)
                );
            `)
        }
    },
    {
        id: '0003_retry_message_schema',
        domain: 'retry',
        up: (db) => {
            db.exec(`
                CREATE TABLE IF NOT EXISTS retry_outbound_messages (
                    session_id TEXT NOT NULL,
                    message_id TEXT NOT NULL,
                    to_jid TEXT NOT NULL,
                    participant_jid TEXT,
                    recipient_jid TEXT,
                    message_type TEXT NOT NULL,
                    replay_mode TEXT NOT NULL,
                    replay_payload BLOB NOT NULL,
                    requesters_json TEXT,
                    state TEXT NOT NULL,
                    created_at_ms INTEGER NOT NULL,
                    updated_at_ms INTEGER NOT NULL,
                    expires_at_ms INTEGER NOT NULL,
                    PRIMARY KEY (session_id, message_id)
                );

                CREATE INDEX IF NOT EXISTS retry_outbound_messages_by_expiry
                    ON retry_outbound_messages (session_id, expires_at_ms);
                CREATE INDEX IF NOT EXISTS retry_outbound_messages_by_state
                    ON retry_outbound_messages (session_id, state);

                CREATE TABLE IF NOT EXISTS retry_inbound_counters (
                    session_id TEXT NOT NULL,
                    message_id TEXT NOT NULL,
                    requester_jid TEXT NOT NULL,
                    retry_count INTEGER NOT NULL,
                    updated_at_ms INTEGER NOT NULL,
                    expires_at_ms INTEGER NOT NULL,
                    PRIMARY KEY (session_id, message_id, requester_jid)
                );

                CREATE INDEX IF NOT EXISTS retry_inbound_counters_by_expiry
                    ON retry_inbound_counters (session_id, expires_at_ms);
            `)
        }
    },
    {
        id: '0004_mailbox_schema',
        domain: 'mailbox',
        up: (db) => {
            db.exec(`
                CREATE TABLE IF NOT EXISTS mailbox_messages (
                    session_id TEXT NOT NULL,
                    message_id TEXT NOT NULL,
                    thread_jid TEXT NOT NULL,
                    sender_jid TEXT,
                    participant_jid TEXT,
                    from_me INTEGER NOT NULL,
                    timestamp_ms INTEGER,
                    enc_type TEXT,
                    plaintext BLOB,
                    message_bytes BLOB,
                    PRIMARY KEY (session_id, message_id)
                );

                CREATE INDEX IF NOT EXISTS mailbox_messages_by_thread_timestamp
                    ON mailbox_messages (session_id, thread_jid, timestamp_ms DESC);

                CREATE TABLE IF NOT EXISTS mailbox_threads (
                    session_id TEXT NOT NULL,
                    jid TEXT NOT NULL,
                    name TEXT,
                    unread_count INTEGER,
                    archived INTEGER,
                    pinned INTEGER,
                    mute_end_ms INTEGER,
                    marked_as_unread INTEGER,
                    ephemeral_expiration INTEGER,
                    PRIMARY KEY (session_id, jid)
                );

                CREATE TABLE IF NOT EXISTS mailbox_contacts (
                    session_id TEXT NOT NULL,
                    jid TEXT NOT NULL,
                    display_name TEXT,
                    push_name TEXT,
                    lid TEXT,
                    phone_number TEXT,
                    last_updated_ms INTEGER NOT NULL,
                    PRIMARY KEY (session_id, jid)
                );
            `)
        }
    },
    {
        id: '0005_participants_cache_schema',
        domain: 'participants',
        up: (db) => {
            db.exec(`
                CREATE TABLE IF NOT EXISTS group_participants_cache (
                    session_id TEXT NOT NULL,
                    group_jid TEXT NOT NULL,
                    participants_json TEXT NOT NULL,
                    updated_at_ms INTEGER NOT NULL,
                    expires_at_ms INTEGER NOT NULL,
                    PRIMARY KEY (session_id, group_jid)
                );

                CREATE INDEX IF NOT EXISTS group_participants_cache_by_expiry
                    ON group_participants_cache (session_id, expires_at_ms);
            `)
        }
    },
    {
        id: '0006_device_list_cache_schema',
        domain: 'deviceList',
        up: (db) => {
            db.exec(`
                CREATE TABLE IF NOT EXISTS device_list_cache (
                    session_id TEXT NOT NULL,
                    user_jid TEXT NOT NULL,
                    device_jids_json TEXT NOT NULL,
                    updated_at_ms INTEGER NOT NULL,
                    expires_at_ms INTEGER NOT NULL,
                    PRIMARY KEY (session_id, user_jid)
                );

                CREATE INDEX IF NOT EXISTS device_list_cache_by_expiry
                    ON device_list_cache (session_id, expires_at_ms);
            `)
        }
    },
    {
        id: '0007_signal_signed_prekey_rotation_ts',
        domain: 'signal',
        up: (db) => {
            db.exec(`
                ALTER TABLE signal_meta
                ADD COLUMN signed_prekey_rotation_ts INTEGER;
            `)
        }
    },
    {
        id: '0008_privacy_token_schema',
        domain: 'privacyToken',
        up: (db) => {
            db.exec(`
                CREATE TABLE IF NOT EXISTS privacy_tokens (
                    session_id TEXT NOT NULL,
                    jid TEXT NOT NULL,
                    tc_token BLOB,
                    tc_token_timestamp INTEGER,
                    tc_token_sender_timestamp INTEGER,
                    nct_salt BLOB,
                    updated_at_ms INTEGER NOT NULL,
                    PRIMARY KEY (session_id, jid)
                );
            `)
        }
    },
    {
        id: '0010_message_secrets_cache_schema',
        domain: 'messageSecret',
        up: (db) => {
            db.exec(`
                CREATE TABLE IF NOT EXISTS message_secrets_cache (
                    session_id TEXT NOT NULL,
                    message_id TEXT NOT NULL,
                    secret BLOB NOT NULL,
                    sender_jid TEXT NOT NULL DEFAULT '',
                    expires_at_ms INTEGER NOT NULL,
                    PRIMARY KEY (session_id, message_id)
                );

                CREATE INDEX IF NOT EXISTS message_secrets_cache_by_expiry
                    ON message_secrets_cache (session_id, expires_at_ms);
            `)
        }
    },
    {
        id: '0011_auth_credentials_mobile_transport',
        domain: 'auth',
        up: (db) => {
            db.exec(`
                ALTER TABLE auth_credentials ADD COLUMN device_info TEXT;
                ALTER TABLE auth_credentials ADD COLUMN push_name TEXT;
                ALTER TABLE auth_credentials ADD COLUMN year_class INTEGER;
                ALTER TABLE auth_credentials ADD COLUMN mem_class INTEGER;
            `)
        }
    },
    {
        id: '0012_group_participants_cache_ephemeral',
        domain: 'participants',
        up: (db) => {
            db.exec(`
                ALTER TABLE group_participants_cache ADD COLUMN ephemeral INTEGER;
            `)
        }
    },
    {
        id: '0013_device_list_cache_alt_user_jid',
        domain: 'deviceList',
        up: (db) => {
            db.exec(`
                ALTER TABLE device_list_cache ADD COLUMN alt_user_jid TEXT;

                CREATE INDEX IF NOT EXISTS device_list_cache_by_alt_user_jid
                    ON device_list_cache (session_id, alt_user_jid);
            `)
        }
    },
    {
        id: '0014_mailbox_contacts_phone_number_index',
        domain: 'mailbox',
        up: (db) => {
            db.exec(`
                CREATE INDEX IF NOT EXISTS mailbox_contacts_by_phone_number
                    ON mailbox_contacts (session_id, phone_number)
                    WHERE phone_number IS NOT NULL;
            `)
        }
    },
    {
        id: '0015_mailbox_messages_drop_dead_columns',
        domain: 'mailbox',
        up: (db) => {
            // enc_type and plaintext were write-only - nothing in the runtime
            // ever read them back. Drop to reclaim space and stop persisting
            // sensitive plaintext bytes that have no consumer.
            db.exec(`
                ALTER TABLE mailbox_messages DROP COLUMN enc_type;
                ALTER TABLE mailbox_messages DROP COLUMN plaintext;
            `)
        }
    },
    {
        id: '0016_retry_drop_dead_columns',
        domain: 'retry',
        up: (db) => {
            // participant_jid, recipient_jid, message_type and created_at_ms on
            // outbound were write-only: replay reconstructs the destination
            // from requesterJid and reads type out of the encoded replay
            // payload. updated_at_ms on inbound was equally write-only and
            // never even tracked in the in-memory provider.
            db.exec(`
                ALTER TABLE retry_outbound_messages DROP COLUMN participant_jid;
                ALTER TABLE retry_outbound_messages DROP COLUMN recipient_jid;
                ALTER TABLE retry_outbound_messages DROP COLUMN message_type;
                ALTER TABLE retry_outbound_messages DROP COLUMN created_at_ms;
                ALTER TABLE retry_inbound_counters DROP COLUMN updated_at_ms;
            `)
        }
    },
    {
        id: '0017_mailbox_threads_ephemeral_setting_timestamp',
        domain: 'mailbox',
        up: (db) => {
            db.exec(`
                ALTER TABLE mailbox_threads ADD COLUMN ephemeral_setting_timestamp INTEGER;
            `)
        }
    },
    {
        id: '0018_group_participants_cache_ephemeral_trigger',
        domain: 'participants',
        up: (db) => {
            db.exec(`
                ALTER TABLE group_participants_cache ADD COLUMN ephemeral_trigger INTEGER;
            `)
        }
    },
    {
        id: '0019_chat_metadata_cache_schema',
        domain: 'chatMetadata',
        up: (db) => {
            db.exec(`
                CREATE TABLE IF NOT EXISTS chat_metadata_cache (
                    session_id TEXT NOT NULL,
                    chat_jid TEXT NOT NULL,
                    ephemeral_expiration INTEGER,
                    ephemeral_setting_timestamp INTEGER,
                    updated_at_ms INTEGER NOT NULL,
                    expires_at_ms INTEGER NOT NULL,
                    PRIMARY KEY (session_id, chat_jid)
                );

                CREATE INDEX IF NOT EXISTS chat_metadata_cache_by_expiry
                    ON chat_metadata_cache (session_id, expires_at_ms);
            `)
        }
    },
    {
        id: '0020_mailbox_contacts_username',
        domain: 'mailbox',
        up: (db) => {
            db.exec(`
                ALTER TABLE mailbox_contacts ADD COLUMN username TEXT;
            `)
        }
    },
    {
        id: '0021_signal_kyber_prekey_schema',
        domain: 'signal',
        up: (db) => {
            db.exec(`
                CREATE TABLE IF NOT EXISTS signal_kyber_prekey (
                    session_id TEXT NOT NULL,
                    key_id INTEGER NOT NULL,
                    pub_key BLOB NOT NULL,
                    priv_key BLOB NOT NULL,
                    signature BLOB NOT NULL,
                    last_resort INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY (session_id, key_id)
                );

                ALTER TABLE signal_meta
                    ADD COLUMN next_kyber_prekey_id INTEGER NOT NULL DEFAULT 1;

                ALTER TABLE signal_meta
                    ADD COLUMN pq_migrated INTEGER NOT NULL DEFAULT 0;
            `)
        }
    },
    {
        id: '0022_auth_credentials_server_static_pq_key',
        domain: 'auth',
        up: (db) => {
            db.exec(`
                ALTER TABLE auth_credentials ADD COLUMN server_static_pq_key BLOB;
            `)
        }
    },
    {
        id: '0023_auth_credentials_adv_account_type',
        domain: 'auth',
        up: (db) => {
            if (hasColumn(db, 'auth_credentials', 'adv_account_type')) {
                return
            }
            db.exec(`
                ALTER TABLE auth_credentials ADD COLUMN adv_account_type INTEGER;
            `)
        }
    },
    {
        id: '0024_appstate_assignments',
        domain: 'appState',
        up: (db) => {
            if (hasColumn(db, 'appstate_collection_versions', 'assignment_data')) {
                return
            }
            db.exec('ALTER TABLE appstate_collection_versions ADD COLUMN assignment_data TEXT;')
        }
    }
]

interface SqliteMigrationRow extends Record<string, unknown> {
    readonly id: unknown
}

function isMigrationAlreadyAppliedRace(error: unknown): boolean {
    if (!(error instanceof Error)) {
        return false
    }
    return UNIQUE_CONSTRAINT_ID_RE.test(error.message)
}

function ensureMigrationTable(db: WaSqliteConnection): void {
    db.exec(`
        CREATE TABLE IF NOT EXISTS wa_migrations (
            id TEXT PRIMARY KEY,
            applied_at INTEGER NOT NULL
        );
    `)
}

function hasMigration(db: WaSqliteConnection, id: string): boolean {
    const row = db.get<SqliteMigrationRow>(
        `SELECT id
         FROM wa_migrations
         WHERE id = ?`,
        [id]
    )
    return !!row
}

/** The table name is inlined, not bound, so the connection's `tableNames` rewrite reaches it. */
function hasColumn(db: WaSqliteConnection, table: WaSqliteTableName, column: string): boolean {
    return !!db.get(`SELECT name FROM pragma_table_info('${table}') WHERE name = ?`, [column])
}

function hasDomain(
    domainSet: ReadonlySet<WaSqliteMigrationDomain>,
    migration: WaSqliteMigration
): boolean {
    return domainSet.has(migration.domain)
}

export async function ensureSqliteMigrations(
    db: WaSqliteConnection,
    domains: readonly WaSqliteMigrationDomain[],
    logger?: Logger
): Promise<void> {
    ensureMigrationTable(db)
    const domainSet = new Set(domains)
    if (domainSet.size === 0) {
        return
    }

    for (const migration of SQLITE_MIGRATIONS) {
        if (!hasDomain(domainSet, migration)) {
            continue
        }
        if (hasMigration(db, migration.id)) {
            continue
        }
        const startedAt = Date.now()
        try {
            await db.runInTransaction(() => {
                if (hasMigration(db, migration.id)) {
                    return
                }
                db.run(
                    `INSERT INTO wa_migrations (id, applied_at)
                     VALUES (?, ?)`,
                    [migration.id, Date.now()]
                )
                migration.up(db)
            })
            logger?.info('sqlite migration applied', {
                id: migration.id,
                migrationDomain: migration.domain,
                durationMs: Date.now() - startedAt
            })
        } catch (error) {
            if (isMigrationAlreadyAppliedRace(error)) {
                logger?.debug('sqlite migration skipped due to concurrent apply race', {
                    id: migration.id,
                    migrationDomain: migration.domain
                })
                continue
            }
            logger?.error('sqlite migration failed', {
                id: migration.id,
                migrationDomain: migration.domain,
                durationMs: Date.now() - startedAt,
                message: error instanceof Error ? error.message : String(error)
            })
            throw error
        }
    }
}
