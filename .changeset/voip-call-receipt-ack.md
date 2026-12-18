---
'@zapo-js/voip': patch
---

Receipts for call stanzas that carry no `type` are now acked without one, as WhatsApp Web does. They were acked as `type="retry"`, so the server delivered the same receipts again on every connection, and is reported to close the stream every 50 minutes because of it (#351).
