---
'@zapo-js/store-sqlite': patch
'@zapo-js/store-postgres': patch
'@zapo-js/store-mysql': patch
'@zapo-js/store-redis': patch
'@zapo-js/store-mongo': patch
---

A contact write with `username: null` now deletes the stored username. Leaving `username` out still keeps the stored value, as before.
