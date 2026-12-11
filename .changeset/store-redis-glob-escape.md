---
'@zapo-js/store-redis': patch
---

Escape the glob characters of the session id and the key prefix in every `SCAN` pattern. A session id such as `cliente*`, `a?` or `user[1]` used to be read as a pattern, so `clear()` could delete keys of other sessions (and miss its own), and `threads.list()`, `appState.exportData()` and `senderKey.deleteDeviceSenderKey()` could read or change them. Ids are now matched literally. A `:` in the id is still ambiguous in the key layout; use ids without it.
