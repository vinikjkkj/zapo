---
'@zapo-js/store-sqlite': minor
'@zapo-js/store-postgres': minor
'@zapo-js/store-mysql': minor
'@zapo-js/store-redis': minor
'@zapo-js/store-mongo': minor
---

Persist the server's static ML-KEM-512 key (`serverStaticPqKey`) next to `serverStaticKey` in the auth credentials, so a mobile-primary session can resume a post-quantum Noise handshake. The SQL stores add a nullable `server_static_pq_key` column through a migration, Redis keeps it in a new binary sub-key and Mongo in a new document field. The field is optional, so credentials saved before this change still load.
