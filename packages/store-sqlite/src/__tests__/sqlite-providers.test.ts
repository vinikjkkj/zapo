import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { proto } from 'zapo-js/proto'

import { WaAuthSqliteStore } from '../auth.store'
import { openSqliteConnection } from '../connection'
import { createSqliteStore } from '../createSqliteStore'
import { WaMessageSqliteStore } from '../message.store'
import { WaPrivacyTokenSqliteStore } from '../privacy-token.store'
import { WaThreadSqliteStore } from '../thread.store'

import { TEST_SQLITE_DRIVER } from './_helpers'

interface Destroyable {
    destroy: () => Promise<void>
}

function createCredentials() {
    return {
        noiseKeyPair: {
            pubKey: new Uint8Array(32).fill(1),
            privKey: new Uint8Array(32).fill(2)
        },
        registrationInfo: {
            registrationId: 123,
            identityKeyPair: {
                pubKey: new Uint8Array(32).fill(3),
                privKey: new Uint8Array(32).fill(4)
            }
        },
        signedPreKey: {
            keyId: 7,
            keyPair: {
                pubKey: new Uint8Array(32).fill(5),
                privKey: new Uint8Array(32).fill(6)
            },
            signature: new Uint8Array(64).fill(7),
            uploaded: false
        },
        advSecretKey: new Uint8Array(32).fill(8),
        meJid: '5511@s.whatsapp.net',
        meDisplayName: 'Test',
        serverHasPreKeys: true,
        routingInfo: new Uint8Array([9, 10])
    }
}

test('sqlite auth store saves, loads and clears credentials', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zapo-sqlite-auth-'))
    const store = new WaAuthSqliteStore({
        path: join(dir, 'state.sqlite'),
        sessionId: 'a',
        driver: TEST_SQLITE_DRIVER
    })

    try {
        const credentials = createCredentials()
        await store.save(credentials)

        const loaded = await store.load()
        assert.ok(loaded)
        assert.equal(loaded.meJid, credentials.meJid)
        assert.equal(
            loaded.registrationInfo.registrationId,
            credentials.registrationInfo.registrationId
        )
        assert.deepEqual(loaded.routingInfo, credentials.routingInfo)

        await store.clear()
        assert.equal(await store.load(), null)
    } finally {
        await store.destroy()
        await rm(dir, { recursive: true, force: true })
    }
})

test('sqlite auth store round-trips the server static PQ key and replaces it on save', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zapo-sqlite-auth-pq-'))
    const store = new WaAuthSqliteStore({
        path: join(dir, 'state.sqlite'),
        sessionId: 'a',
        driver: TEST_SQLITE_DRIVER
    })

    try {
        const credentials = {
            ...createCredentials(),
            serverStaticKey: new Uint8Array(32).fill(21),
            serverStaticPqKey: new Uint8Array(800).fill(22)
        }
        await store.save(credentials)

        const loaded = await store.load()
        assert.deepEqual(loaded?.serverStaticKey, credentials.serverStaticKey)
        assert.deepEqual(loaded?.serverStaticPqKey, credentials.serverStaticPqKey)

        await store.save({ ...credentials, serverStaticPqKey: undefined })
        assert.equal((await store.load())?.serverStaticPqKey, undefined)
    } finally {
        await store.destroy()
        await rm(dir, { recursive: true, force: true })
    }
})

test('sqlite auth store persists the adv account type and reads an unset one as undefined', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zapo-sqlite-auth-adv-'))
    const store = new WaAuthSqliteStore({
        path: join(dir, 'state.sqlite'),
        sessionId: 'a',
        driver: TEST_SQLITE_DRIVER
    })

    try {
        await store.save(createCredentials())
        assert.equal((await store.load())?.advAccountType, undefined)

        await store.save({ ...createCredentials(), advAccountType: proto.ADVEncryptionType.HOSTED })
        assert.equal((await store.load())?.advAccountType, proto.ADVEncryptionType.HOSTED)

        await store.save({ ...createCredentials(), advAccountType: proto.ADVEncryptionType.E2EE })
        assert.equal((await store.load())?.advAccountType, proto.ADVEncryptionType.E2EE)

        await store.save(createCredentials())
        assert.equal((await store.load())?.advAccountType, undefined)
    } finally {
        await store.destroy()
        await rm(dir, { recursive: true, force: true })
    }
})

test('sqlite auth store migrates a row saved before server_static_pq_key existed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zapo-sqlite-auth-legacy-'))
    const connection = await openSqliteConnection({
        path: join(dir, 'state.sqlite'),
        sessionId: 'legacy',
        driver: TEST_SQLITE_DRIVER
    })

    try {
        await new WaAuthSqliteStore({ connection, sessionId: 'legacy' }).load()
        connection.exec('ALTER TABLE auth_credentials DROP COLUMN server_static_pq_key')
        connection.run('DELETE FROM wa_migrations WHERE id = ?', [
            '0022_auth_credentials_server_static_pq_key'
        ])
        const credentials = createCredentials()
        const serverStaticKey = new Uint8Array(32).fill(21)
        connection.run(
            `INSERT INTO auth_credentials (
                session_id, noise_pub_key, noise_priv_key, registration_id,
                identity_pub_key, identity_priv_key, signed_prekey_id, signed_prekey_pub_key,
                signed_prekey_priv_key, signed_prekey_signature, adv_secret_key, me_jid,
                server_static_key
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                'legacy',
                credentials.noiseKeyPair.pubKey,
                credentials.noiseKeyPair.privKey,
                credentials.registrationInfo.registrationId,
                credentials.registrationInfo.identityKeyPair.pubKey,
                credentials.registrationInfo.identityKeyPair.privKey,
                credentials.signedPreKey.keyId,
                credentials.signedPreKey.keyPair.pubKey,
                credentials.signedPreKey.keyPair.privKey,
                credentials.signedPreKey.signature,
                credentials.advSecretKey,
                credentials.meJid,
                serverStaticKey
            ]
        )

        const upgraded = new WaAuthSqliteStore({ connection, sessionId: 'legacy' })
        const loaded = await upgraded.load()
        assert.ok(loaded)
        assert.equal(loaded.meJid, credentials.meJid)
        assert.deepEqual(loaded.serverStaticKey, serverStaticKey)
        assert.equal(loaded.serverStaticPqKey, undefined)

        const serverStaticPqKey = new Uint8Array(800).fill(22)
        await upgraded.save({ ...loaded, serverStaticPqKey })
        assert.deepEqual((await upgraded.load())?.serverStaticPqKey, serverStaticPqKey)
    } finally {
        connection.close()
        await rm(dir, { recursive: true, force: true })
    }
})

test('sqlite auth store migrates a database saved before adv_account_type existed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zapo-sqlite-auth-adv-migrate-'))
    const path = join(dir, 'state.sqlite')

    try {
        const first = new WaAuthSqliteStore({ path, sessionId: 'a', driver: TEST_SQLITE_DRIVER })
        try {
            await first.save(createCredentials())
        } finally {
            await first.destroy()
        }

        const raw = await openSqliteConnection({ path, sessionId: 'a', driver: TEST_SQLITE_DRIVER })
        try {
            raw.exec('ALTER TABLE auth_credentials DROP COLUMN adv_account_type')
            raw.run('DELETE FROM wa_migrations WHERE id = ?', [
                '0023_auth_credentials_adv_account_type'
            ])
        } finally {
            raw.close()
        }

        const second = new WaAuthSqliteStore({ path, sessionId: 'a', driver: TEST_SQLITE_DRIVER })
        try {
            const loaded = await second.load()
            assert.equal(loaded?.meJid, createCredentials().meJid)
            assert.equal(loaded?.advAccountType, undefined)

            await second.save({
                ...createCredentials(),
                advAccountType: proto.ADVEncryptionType.HOSTED
            })
            assert.equal((await second.load())?.advAccountType, proto.ADVEncryptionType.HOSTED)
        } finally {
            await second.destroy()
        }
    } finally {
        await rm(dir, { recursive: true, force: true })
    }
})

test('sqlite auth store migration passes when adv_account_type was added by an earlier numbering', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zapo-sqlite-auth-adv-renumbered-'))
    const path = join(dir, 'state.sqlite')

    try {
        const first = new WaAuthSqliteStore({ path, sessionId: 'a', driver: TEST_SQLITE_DRIVER })
        try {
            await first.save({
                ...createCredentials(),
                advAccountType: proto.ADVEncryptionType.HOSTED
            })
        } finally {
            await first.destroy()
        }

        const raw = await openSqliteConnection({ path, sessionId: 'a', driver: TEST_SQLITE_DRIVER })
        try {
            raw.exec('ALTER TABLE auth_credentials DROP COLUMN server_static_pq_key')
            raw.run('DELETE FROM wa_migrations WHERE id IN (?, ?)', [
                '0022_auth_credentials_server_static_pq_key',
                '0023_auth_credentials_adv_account_type'
            ])
            raw.run('INSERT INTO wa_migrations (id, applied_at) VALUES (?, ?)', [
                '0022_auth_credentials_adv_account_type',
                1
            ])
        } finally {
            raw.close()
        }

        const second = new WaAuthSqliteStore({ path, sessionId: 'a', driver: TEST_SQLITE_DRIVER })
        try {
            const loaded = await second.load()
            assert.equal(loaded?.advAccountType, proto.ADVEncryptionType.HOSTED)

            const serverStaticPqKey = new Uint8Array(800).fill(23)
            await second.save({ ...createCredentials(), serverStaticPqKey })
            assert.deepEqual((await second.load())?.serverStaticPqKey, serverStaticPqKey)
        } finally {
            await second.destroy()
        }

        const check = await openSqliteConnection({
            path,
            sessionId: 'a',
            driver: TEST_SQLITE_DRIVER
        })
        try {
            const applied = check.all<{ id: string }>(
                "SELECT id FROM wa_migrations WHERE id LIKE '%adv_account_type'"
            )
            assert.deepEqual(applied.map((row) => row.id).sort(), [
                '0022_auth_credentials_adv_account_type',
                '0023_auth_credentials_adv_account_type'
            ])
        } finally {
            check.close()
        }
    } finally {
        await rm(dir, { recursive: true, force: true })
    }
})

test('sqlite auth store migration finds an existing adv_account_type column under a custom table name', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zapo-sqlite-auth-adv-custom-'))
    const options = {
        path: join(dir, 'state.sqlite'),
        sessionId: 'a',
        driver: TEST_SQLITE_DRIVER,
        tableNames: {
            wa_migrations: 'custom_wa_migrations',
            auth_credentials: 'custom_auth_credentials'
        }
    } as const

    try {
        const first = new WaAuthSqliteStore(options)
        try {
            await first.save({
                ...createCredentials(),
                advAccountType: proto.ADVEncryptionType.HOSTED
            })
        } finally {
            await first.destroy()
        }

        const raw = await openSqliteConnection(options)
        try {
            raw.run('DELETE FROM wa_migrations WHERE id = ?', [
                '0023_auth_credentials_adv_account_type'
            ])
        } finally {
            raw.close()
        }

        const second = new WaAuthSqliteStore(options)
        try {
            assert.equal((await second.load())?.advAccountType, proto.ADVEncryptionType.HOSTED)
        } finally {
            await second.destroy()
        }
    } finally {
        await rm(dir, { recursive: true, force: true })
    }
})

test('sqlite auth store adds adv_account_type to a new custom table beside a migrated default one', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zapo-sqlite-auth-adv-beside-'))
    const path = join(dir, 'state.sqlite')

    try {
        const defaults = new WaAuthSqliteStore({ path, sessionId: 'a', driver: TEST_SQLITE_DRIVER })
        try {
            await defaults.save(createCredentials())
        } finally {
            await defaults.destroy()
        }

        const custom = new WaAuthSqliteStore({
            path,
            sessionId: 'a',
            driver: TEST_SQLITE_DRIVER,
            tableNames: {
                wa_migrations: 'custom_wa_migrations',
                auth_credentials: 'custom_auth_credentials'
            }
        })
        try {
            await custom.save({
                ...createCredentials(),
                advAccountType: proto.ADVEncryptionType.HOSTED
            })
            assert.equal((await custom.load())?.advAccountType, proto.ADVEncryptionType.HOSTED)
        } finally {
            await custom.destroy()
        }
    } finally {
        await rm(dir, { recursive: true, force: true })
    }
})

test('sqlite message/thread stores are session-scoped and preserve coalesced fields', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zapo-sqlite-mailbox-'))
    const sqlitePath = join(dir, 'state.sqlite')
    const storeA = new WaMessageSqliteStore({
        path: sqlitePath,
        sessionId: 'session-a',
        driver: TEST_SQLITE_DRIVER
    })
    const storeB = new WaMessageSqliteStore({
        path: sqlitePath,
        sessionId: 'session-b',
        driver: TEST_SQLITE_DRIVER
    })
    const threadStore = new WaThreadSqliteStore({
        path: sqlitePath,
        sessionId: 'session-a',
        driver: TEST_SQLITE_DRIVER
    })

    try {
        await storeA.upsert({ id: 'm1', threadJid: 't1', fromMe: true, timestampMs: 100 })
        await storeB.upsert({ id: 'm1', threadJid: 't1', fromMe: false, timestampMs: 50 })

        const messageA = await storeA.getById('m1')
        const messageB = await storeB.getById('m1')

        assert.ok(messageA)
        assert.ok(messageB)
        assert.equal(messageA.fromMe, true)
        assert.equal(messageB.fromMe, false)

        await threadStore.upsert({ jid: 't1', name: 'Thread name', unreadCount: 1 })
        await threadStore.upsert({ jid: 't1', unreadCount: 5 })
        const thread = await threadStore.getByJid('t1')
        assert.ok(thread)
        assert.equal(thread.name, 'Thread name')
        assert.equal(thread.unreadCount, 5)
    } finally {
        await Promise.all([
            (storeA as unknown as Destroyable).destroy(),
            (storeB as unknown as Destroyable).destroy(),
            (threadStore as unknown as Destroyable).destroy()
        ])
        await rm(dir, { recursive: true, force: true })
    }
})

test('sqlite privacy token store is session-scoped and preserves coalesced fields', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zapo-sqlite-privacy-token-'))
    const sqlitePath = join(dir, 'state.sqlite')
    const storeA = new WaPrivacyTokenSqliteStore({
        path: sqlitePath,
        sessionId: 'session-a',
        driver: TEST_SQLITE_DRIVER
    })
    const storeB = new WaPrivacyTokenSqliteStore({
        path: sqlitePath,
        sessionId: 'session-b',
        driver: TEST_SQLITE_DRIVER
    })

    try {
        await storeA.upsert({
            jid: '5511@s.whatsapp.net',
            tcToken: new Uint8Array([1, 2, 3]),
            tcTokenTimestamp: 100,
            updatedAtMs: 1000
        })
        await storeA.upsert({
            jid: '5511@s.whatsapp.net',
            tcTokenSenderTimestamp: 200,
            updatedAtMs: 2000
        })
        await storeB.upsert({
            jid: '5511@s.whatsapp.net',
            nctSalt: new Uint8Array([9, 9]),
            updatedAtMs: 3000
        })

        const sessionARecord = await storeA.getByJid('5511@s.whatsapp.net')
        assert.ok(sessionARecord)
        assert.deepEqual(sessionARecord?.tcToken, new Uint8Array([1, 2, 3]))
        assert.equal(sessionARecord?.tcTokenTimestamp, 100)
        assert.equal(sessionARecord?.tcTokenSenderTimestamp, 200)
        assert.equal(sessionARecord?.nctSalt, undefined)

        const sessionBRecord = await storeB.getByJid('5511@s.whatsapp.net')
        assert.ok(sessionBRecord)
        assert.deepEqual(sessionBRecord?.nctSalt, new Uint8Array([9, 9]))
        assert.equal(sessionBRecord?.tcToken, undefined)

        await storeA.upsertBatch([
            {
                jid: 'a@s.whatsapp.net',
                tcToken: new Uint8Array([4]),
                updatedAtMs: 4000
            },
            {
                jid: 'b@s.whatsapp.net',
                nctSalt: new Uint8Array([5]),
                updatedAtMs: 4001
            }
        ])

        assert.ok(await storeA.getByJid('a@s.whatsapp.net'))
        assert.ok(await storeA.getByJid('b@s.whatsapp.net'))
        assert.equal(await storeA.deleteByJid('a@s.whatsapp.net'), 1)
        assert.equal(await storeA.deleteByJid('a@s.whatsapp.net'), 0)

        await storeA.clear()
        assert.equal(await storeA.getByJid('5511@s.whatsapp.net'), null)
        assert.ok(await storeB.getByJid('5511@s.whatsapp.net'))
    } finally {
        await Promise.all([storeA.destroy(), storeB.destroy()])
        await rm(dir, { recursive: true, force: true })
    }
})

test('sqlite connection rejects unsupported pragma names', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zapo-sqlite-pragma-'))
    try {
        await assert.rejects(
            () =>
                openSqliteConnection({
                    path: join(dir, 'state.sqlite'),
                    sessionId: 'x',
                    driver: TEST_SQLITE_DRIVER,
                    pragmas: {
                        not_allowed: 'x'
                    }
                }),
            /unsupported sqlite pragma/
        )
    } finally {
        await rm(dir, { recursive: true, force: true })
    }
})

test('sqlite auth store supports custom table names', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zapo-sqlite-custom-tables-'))
    const options = {
        path: join(dir, 'state.sqlite'),
        sessionId: 'a',
        driver: TEST_SQLITE_DRIVER,
        tableNames: {
            wa_migrations: 'custom_wa_migrations',
            auth_credentials: 'custom_auth_credentials'
        }
    } as const
    const store = new WaAuthSqliteStore(options)

    try {
        const credentials = createCredentials()
        await store.save(credentials)
        assert.equal((await store.load())?.meJid, credentials.meJid)

        const db = await openSqliteConnection(options)
        try {
            const customAuthTable = db.get<{ readonly name: string }>(
                `SELECT name
                 FROM sqlite_master
                 WHERE type = 'table' AND name = ?`,
                ['custom_auth_credentials']
            )
            const defaultAuthTable = db.get<{ readonly name: string }>(
                `SELECT name
                 FROM sqlite_master
                 WHERE type = 'table' AND name = ?`,
                ['auth_credentials']
            )
            const customMigrationsTable = db.get<{ readonly name: string }>(
                `SELECT name
                 FROM sqlite_master
                 WHERE type = 'table' AND name = ?`,
                ['custom_wa_migrations']
            )

            assert.equal(customAuthTable?.name, 'custom_auth_credentials')
            assert.equal(defaultAuthTable, null)
            assert.equal(customMigrationsTable?.name, 'custom_wa_migrations')
        } finally {
            db.close()
        }
    } finally {
        await store.destroy()
        await rm(dir, { recursive: true, force: true })
    }
})

test('sqlite connection rejects invalid custom table names', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zapo-sqlite-invalid-custom-tables-'))
    try {
        await assert.rejects(
            () =>
                openSqliteConnection({
                    path: join(dir, 'state.sqlite'),
                    sessionId: 'x',
                    driver: TEST_SQLITE_DRIVER,
                    tableNames: {
                        auth_credentials: 'auth-credentials'
                    }
                }),
            /must match/
        )

        await assert.rejects(
            () =>
                openSqliteConnection({
                    path: join(dir, 'state.sqlite'),
                    sessionId: 'x',
                    driver: TEST_SQLITE_DRIVER,
                    tableNames: {
                        wa_migrations: 'shared_table',
                        auth_credentials: 'shared_table'
                    }
                }),
            /duplicate target/
        )

        await assert.rejects(
            () =>
                openSqliteConnection({
                    path: join(dir, 'state.sqlite'),
                    sessionId: 'x',
                    driver: TEST_SQLITE_DRIVER,
                    tableNames: {
                        unknown_table_name: 'anything'
                    } as never
                }),
            /unsupported sqlite tableNames key/
        )
    } finally {
        await rm(dir, { recursive: true, force: true })
    }
})

test('sqlite store reuses externally-owned connection and does not close it on destroy', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zapo-sqlite-shared-conn-'))
    const connection = await openSqliteConnection({
        path: join(dir, 'state.sqlite'),
        sessionId: 'shared',
        driver: TEST_SQLITE_DRIVER
    })

    try {
        const store = new WaAuthSqliteStore({ connection, sessionId: 'shared' })
        const credentials = createCredentials()
        await store.save(credentials)
        await store.destroy()

        const row = connection.get<{ readonly me_jid: string }>(
            'SELECT me_jid FROM auth_credentials WHERE session_id = ?',
            ['shared']
        )
        assert.equal(row?.me_jid, credentials.meJid)

        const reopened = new WaAuthSqliteStore({ connection, sessionId: 'shared' })
        const loaded = await reopened.load()
        assert.ok(loaded)
        assert.equal(loaded.meJid, credentials.meJid)
        await reopened.destroy()
    } finally {
        connection.close()
        await rm(dir, { recursive: true, force: true })
    }
})

test('sqlite store rejects invalid path/connection combinations', async () => {
    await assert.rejects(async () => {
        const store = new WaAuthSqliteStore({ sessionId: 'x' })
        await store.load()
    }, /requires either "path" or "connection"/)

    const dir = await mkdtemp(join(tmpdir(), 'zapo-sqlite-conflict-'))
    const connection = await openSqliteConnection({
        path: join(dir, 'state.sqlite'),
        sessionId: 'x',
        driver: TEST_SQLITE_DRIVER
    })
    try {
        await assert.rejects(async () => {
            const store = new WaAuthSqliteStore({
                sessionId: 'x',
                path: join(dir, 'state.sqlite'),
                connection
            })
            await store.load()
        }, /accepts only one of "path" or "connection"/)
    } finally {
        connection.close()
        await rm(dir, { recursive: true, force: true })
    }
})

test('createSqliteStore accepts an externally-owned connection', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zapo-sqlite-create-conn-'))
    const connection = await openSqliteConnection({
        path: join(dir, 'state.sqlite'),
        sessionId: 'shared',
        driver: TEST_SQLITE_DRIVER
    })

    try {
        const bundle = createSqliteStore({ connection })
        const authStore = bundle.stores.auth('session-a')
        const credentials = createCredentials()
        await authStore.save(credentials)
        await authStore.destroy()

        const row = connection.get<{ readonly me_jid: string }>(
            'SELECT me_jid FROM auth_credentials WHERE session_id = ?',
            ['session-a']
        )
        assert.equal(row?.me_jid, credentials.meJid)
    } finally {
        connection.close()
        await rm(dir, { recursive: true, force: true })
    }
})

test('createSqliteStore rejects missing or duplicated connection source', async () => {
    assert.throws(
        () => createSqliteStore({}),
        /createSqliteStore requires exactly one of "path" or "connection"/
    )

    const dir = await mkdtemp(join(tmpdir(), 'zapo-sqlite-create-conflict-'))
    const connection = await openSqliteConnection({
        path: join(dir, 'state.sqlite'),
        sessionId: 'shared',
        driver: TEST_SQLITE_DRIVER
    })
    try {
        assert.throws(
            () => createSqliteStore({ path: join(dir, 'state.sqlite'), connection }),
            /createSqliteStore requires exactly one of "path" or "connection"/
        )
    } finally {
        connection.close()
        await rm(dir, { recursive: true, force: true })
    }
})

test('sqlite connection keeps pending open references alive until handle acquisition', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zapo-sqlite-open-race-'))
    const options = {
        path: join(dir, 'state.sqlite'),
        sessionId: 'race',
        driver: TEST_SQLITE_DRIVER
    } as const
    const first = await openSqliteConnection(options)

    try {
        const secondPromise = openSqliteConnection(options)
        first.close()
        const second = await secondPromise
        try {
            const row = second.get<{ readonly value: number }>('SELECT 1 AS value')
            assert.equal(row?.value, 1)
        } finally {
            second.close()
        }
    } finally {
        first.close()
        await rm(dir, { recursive: true, force: true })
    }
})
