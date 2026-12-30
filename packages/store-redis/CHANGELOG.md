# @zapo-js/store-redis

## 1.5.0

### Minor Changes

- 3df8835: Persist the ADV account type of a mobile-primary session (`advAccountType` on the credentials).

    The SQL providers add a nullable `adv_account_type` column to `auth_credentials` in a new migration; redis and mongo store it as a new field. Sessions saved before the field existed load it as unset, which reads as `E2EE`.

## 1.4.0

### Minor Changes

- e81eede: Persist post-quantum (ML-KEM-1024) pre-keys: a Kyber pre-key table plus a next-id counter and a migrated flag next to the classic prekey state. The SQL stores add a migration for it. The new pre-key methods are optional in the `zapo-js` contract, so a custom store without them keeps the client on classic Signal. The `zapo-js` peer range moves to `^1.13.0`, the first core release with these store types.
- 18d734b: Cut the Redis work behind `clear()` and the sliding-TTL reads.

    `clear()` now runs one `SCAN` pass per store instead of up to four (app state, sender keys, retry, device list, contacts and messages used one per key family), and none for `auth` and `signal`, whose key sets are fixed. Keys are removed with `UNLINK` in pipelined chunks of 500, so a large set no longer blocks Redis the way `DEL` does. The `SCAN` `COUNT` default moves from 200 to 1000 and is configurable through the new `scanCount` option of `createRedisStore`; a full clear of a 3.76 M-key keyspace drops from about 490 k `SCAN` calls to about 53 k. Keys written by older layouts (`skd:<session>:<group>:<member>` and `signal:pk:<session>:<id>:pub|priv`) are still removed.

    With a store TTL configured, a session, identity or sender-key read that slides the expiry is now one command: `GETEX ... PX` replaces `GET` plus `PEXPIRE`, a batch is one pipeline of `GETEX` instead of `MGET` plus a `PEXPIRE` pipeline, and `hasSession` / `hasSessions` answer with `PEXPIRE` (or `EXISTS` without a TTL) instead of fetching the whole session record. `upsertSenderKey` stamps the TTL inside `SET ... PX` and no longer sends a separate `PEXPIRE` for the key.

    No new Redis version floor: the package already needs Redis 4.0 (multi-field `HSET`), and `clear()` needs `SCAN` (2.8). `GETEX` and `UNLINK` are optional. A server or proxy without `GETEX` (Redis before 6.2) answers `unknown command`, and the store then falls back to the previous `GET` + `PEXPIRE` and `MGET` + `PEXPIRE` reads and retries the read that failed; `UNLINK` falls back to `DEL` the same way. The fallback is detected once per ioredis connection and shared by every store built on it. Other errors are handled as before: they are thrown, except that a `WRONGTYPE` slot in a batch read still reads as `null`, as it did with `MGET`, and `getGroupSenderKeyList` still skips a member it cannot read.

- 6c90fc8: Persist the server's static ML-KEM-512 key (`serverStaticPqKey`) next to `serverStaticKey` in the auth credentials, so a session using post-quantum Noise can resume its handshake. The SQL stores add a nullable `server_static_pq_key` column through a migration, Redis keeps it in a new binary sub-key and Mongo in a new document field. The field is optional, so credentials saved before this change still load.

### Patch Changes

- 18d734b: Escape the glob characters of the session id and the key prefix in every `SCAN` pattern. A session id such as `cliente*`, `a?` or `user[1]` used to be read as a pattern, so `clear()` could delete keys of other sessions (and miss its own), and `threads.list()`, `appState.exportData()` and `senderKey.deleteDeviceSenderKey()` could read or change them. Ids are now matched literally. A `:` in the id is still ambiguous in the key layout; use ids without it.

## 1.3.0

### Minor Changes

- 471ca18: Persist the contact's username handle. `WaStoredContactRecord` gained an
  optional `username` field, and every backend now reads and writes it: SQL
  providers add a `username` column through a new migration (`0020` on sqlite,
  `0021` on postgres and mysql), redis adds a hash field, and mongo adds a
  document field. The handle feeds the username-addressed blocklist and
  privacy-list identifiers.

## 1.2.0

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

## 1.1.0

### Minor Changes

- Add an optional `storeTtlMs` option for a per-domain key TTL, so cached keys expire automatically.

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
- Harden backend with TTL validation, bounds checks, and chunked deletes.

## 0.2.0

### Minor Changes

- feat: add monorepo structure with optional store packages for SQLite, MySQL, PostgreSQL, Redis, and MongoDB
