---
'@zapo-js/store-mongo': minor
'@zapo-js/store-mysql': minor
'@zapo-js/store-postgres': minor
'@zapo-js/store-redis': minor
'@zapo-js/store-sqlite': minor
---

Persist the ADV account type of a mobile-primary session (`advAccountType` on the credentials).

The SQL providers add a nullable `adv_account_type` column to `auth_credentials` in a new migration; redis and mongo store it as a new field. Sessions saved before the field existed load it as unset, which reads as `E2EE`.
