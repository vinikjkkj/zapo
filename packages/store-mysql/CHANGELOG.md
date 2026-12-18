# @zapo-js/store-mysql

## 1.4.0

### Minor Changes

- 3df8835: Persist the ADV account type of a mobile-primary session (`advAccountType` on the credentials).

    The SQL providers add a nullable `adv_account_type` column to `auth_credentials` in a new migration; redis and mongo store it as a new field. Sessions saved before the field existed load it as unset, which reads as `E2EE`.

### Patch Changes

- 3df8835: Serialize the migrations with a server-side lock (`GET_LOCK`), so two processes starting together no longer both run the same `ALTER TABLE` and fail with a duplicate column error.

## 1.3.0

### Minor Changes

- e81eede: Persist post-quantum (ML-KEM-1024) pre-keys: a Kyber pre-key table plus a next-id counter and a migrated flag next to the classic prekey state. The SQL stores add a migration for it. The new pre-key methods are optional in the `zapo-js` contract, so a custom store without them keeps the client on classic Signal. The `zapo-js` peer range moves to `^1.13.0`, the first core release with these store types.
- 6c90fc8: Persist the server's static ML-KEM-512 key (`serverStaticPqKey`) next to `serverStaticKey` in the auth credentials, so a session using post-quantum Noise can resume its handshake. The SQL stores add a nullable `server_static_pq_key` column through a migration, Redis keeps it in a new binary sub-key and Mongo in a new document field. The field is optional, so credentials saved before this change still load.

## 1.2.0

### Minor Changes

- 471ca18: Persist the contact's username handle. `WaStoredContactRecord` gained an
  optional `username` field, and every backend now reads and writes it: SQL
  providers add a `username` column through a new migration (`0020` on sqlite,
  `0021` on postgres and mysql), redis adds a hash field, and mongo adds a
  document field. The handle feeds the username-addressed blocklist and
  privacy-list identifiers.

## 1.1.0

### Minor Changes

- Add the `chatMetadata` cache backend, the domain the core now uses to resolve
  the per-chat disappearing settings on the send path. The store is registered in
  the backend factory and goes through the same lifecycle as its sibling cache
  domains: the MySQL and PostgreSQL cleanup pollers prune it (those backends have
  no server-side TTL), the Mongo lookup filters on `expires_at` instead of
  trusting the asynchronous sweep, the PostgreSQL expiry index is created with the
  table prefix so two stores cannot share one index, `deleteChatMetadata` and
  `cleanupExpired` return the affected row count their contract promises, and
  `chat_metadata_cache` is reachable through the SQLite `tableNames` override map.

    The domain only exists from core 1.7.0, so the `zapo-js` peer range moves to
    `^1.7.0`.

### Patch Changes

- Persist `ephemeralSettingTimestamp` on the thread record, so an outgoing
  ephemeral message can carry the timestamp the peer expects instead of leaving
  the recipient warned that the message will not disappear. SQLite gets migration
  `0017_mailbox_threads_ephemeral_setting_timestamp`; the other backends widen the
  thread row in place.

## 1.0.2

### Patch Changes

- perf(store): write only the index/value delta in setCollectionStates

    Diff against the persisted state and write only the delta (upsert
    changed/new entries, delete removed ones, leave unchanged rows untouched)
    instead of rewriting the entire index_value set on every change.

## 1.0.1

### Patch Changes

- Stop `getOrGenPreKeys` from spinning when generated pre-key ids collide with already-stored ids.

## 1.0.0

### Major Changes

- Align with the `zapo-js` 1.0.0 stable release. Now requires `zapo-js@^1.0.0`.

## 0.3.0

### Minor Changes

- Split `WaSignalStore` into focused providers: `signal`, `preKey`, `session`, `identity`,
  and `messageSecret` stores (breaking for custom backends).
- Fix TEXT fields returned as `Uint8Array` in participants, device-list, and retry stores;
  harden backend with TTL validation, bounds checks, and chunked deletes.

## 0.2.0

### Minor Changes

- feat: add monorepo structure with optional store packages for SQLite, MySQL, PostgreSQL, Redis, and MongoDB
