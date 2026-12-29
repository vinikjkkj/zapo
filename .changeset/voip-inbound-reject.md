---
'@zapo-js/voip': patch
---

End a 1:1 call when the callee declines it. An inbound `<reject>` was acked and dropped, so an outgoing call kept ringing on every device until this side hung up.
