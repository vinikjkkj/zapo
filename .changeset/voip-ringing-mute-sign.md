---
'@zapo-js/voip': patch
---

On a 1:1 video call we place, the `<mute_v2>` the answering device sends a couple of ms before its `<accept>` now counts as the sign that it can take our video. It was dropped for arriving while the call still rang, so our video waited out the 2 s timeout on every such call.
