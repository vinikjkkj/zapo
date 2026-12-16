---
'zapo-js': patch
---

`getContextInfo` now skips the sender-key distribution that rides along with a group message, so the quote, mentions and forward flag of that message are no longer read as `null`.
