---
'zapo-js': patch
---

Fix post-quantum prekey handling: validate the SHA-256 digest that covers the Kyber keys, retry an upload that got a server error or no reply with the same keys, and reject a prekey message whose base key is not canonical.
