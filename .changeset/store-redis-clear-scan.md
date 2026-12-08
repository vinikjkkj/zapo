---
'@zapo-js/store-redis': minor
---

Cut the Redis work behind `clear()` and the sliding-TTL reads.

`clear()` now runs one `SCAN` pass per store instead of up to four (app state, sender keys, retry, device list, contacts and messages used one per key family), and none for `auth` and `signal`, whose key sets are fixed. Keys are removed with `UNLINK` in pipelined chunks of 500, so a large set no longer blocks Redis the way `DEL` does. The `SCAN` `COUNT` default moves from 200 to 1000 and is configurable through the new `scanCount` option of `createRedisStore`; a full clear of a 3.76 M-key keyspace drops from about 490 k `SCAN` calls to about 53 k. Keys written by older layouts (`skd:<session>:<group>:<member>` and `signal:pk:<session>:<id>:pub|priv`) are still removed.

With a store TTL configured, a read that slides the expiry is now one command: `GETEX ... PX` replaces `GET` plus `PEXPIRE`, a batch is one pipeline of `GETEX` instead of `MGET` plus a `PEXPIRE` pipeline, and `hasSession` / `hasSessions` answer with `PEXPIRE` (or `EXISTS` without a TTL) instead of fetching the whole session record. `upsertSenderKey` stamps the TTL inside `SET ... PX` and no longer sends a separate `PEXPIRE` for the key.

Requires Redis 6.2 or newer (`GETEX`).
