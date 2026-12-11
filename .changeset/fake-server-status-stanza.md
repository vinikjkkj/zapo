---
'@zapo-js/fake-server': minor
---

Add `buildStatus` to build a top-level `<status>` push stanza, and a `SendMessageOptions.asStatus` option that delivers a peer's message (pairwise or group) as `<status>` instead of `<message>`. `FakePeer.replaySentMessage` replays a message with its original stanza kind, `from`, `participant` and `type`.
