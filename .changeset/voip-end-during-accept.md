---
'@zapo-js/voip': patch
'@zapo-js/voip-media': patch
---

A call that ends while it is still being accepted no longer leaves its relay connections open. Closing the media during the first relay dial made the pending update dial again, and nothing closed those connections until the process exited. The call also no longer sends its `<accept>` after it ended, and a group call torn down while connecting no longer starts its heartbeat.
