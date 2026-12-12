---
'zapo-js': minor
---

Expose newsletter plaintext media transfer: `newsletter.uploadMedia` uploads standalone channel media and returns the reusable descriptor (url, directPath, handle, fileSha256, fileLength), `newsletter.downloadMedia` streams channel media back, and `downloadMediaMessage` now falls back to the plaintext path (SHA-256 verified) when a message carries no media key. Adds the pure `resolvePlaintextMediaPayload` resolver next to `resolveMediaPayload`.
