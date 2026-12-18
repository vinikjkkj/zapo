---
'@zapo-js/store-mysql': patch
---

Serialize the migrations with a server-side lock (`GET_LOCK`), so two processes starting together no longer both run the same `ALTER TABLE` and fail with a duplicate column error.
