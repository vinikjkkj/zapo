---
'@zapo-js/store-redis': minor
---

Cut the Redis work behind `clear()` and the sliding-TTL reads.

`clear()` now runs one `SCAN` pass per store instead of up to four (app state, sender keys, retry, device list, contacts and messages used one per key family), and none for `auth` and `signal`, whose key sets are fixed. Keys are removed with `UNLINK` in pipelined chunks of 500, so a large set no longer blocks Redis the way `DEL` does. The `SCAN` `COUNT` default moves from 200 to 1000 and is configurable through the new `scanCount` option of `createRedisStore`; a full clear of a 3.76 M-key keyspace drops from about 490 k `SCAN` calls to about 53 k. Keys written by older layouts (`skd:<session>:<group>:<member>` and `signal:pk:<session>:<id>:pub|priv`) are still removed.

With a store TTL configured, a session, identity or sender-key read that slides the expiry is now one command: `GETEX ... PX` replaces `GET` plus `PEXPIRE`, a batch is one pipeline of `GETEX` instead of `MGET` plus a `PEXPIRE` pipeline, and `hasSession` / `hasSessions` answer with `PEXPIRE` (or `EXISTS` without a TTL) instead of fetching the whole session record. `upsertSenderKey` stamps the TTL inside `SET ... PX` and no longer sends a separate `PEXPIRE` for the key.

No new Redis version floor: the package already needs Redis 4.0 (multi-field `HSET`), and `clear()` needs `SCAN` (2.8). `GETEX` and `UNLINK` are optional. A server or proxy without `GETEX` (Redis before 6.2) answers `unknown command`, and the store then falls back to the previous `GET` + `PEXPIRE` and `MGET` + `PEXPIRE` reads and retries the read that failed; `UNLINK` falls back to `DEL` the same way. The fallback is detected once per ioredis connection and shared by every store built on it. Other errors are handled as before: they are thrown, except that a `WRONGTYPE` slot in a batch read still reads as `null`, as it did with `MGET`, and `getGroupSenderKeyList` still skips a member it cannot read.
