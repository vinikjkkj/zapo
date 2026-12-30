---
'@zapo-js/voip': minor
---

voip: add a `createPeerConnection` option to `WaVoipCoordinatorOptions`, threaded to the local media link so a host can shape each WebRTC relay leg's `RTCPeerConnection`. Defaults to the Node host's own factory, so existing callers are unaffected.
