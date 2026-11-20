---
'@zapo-js/fake-server': minor
---

Support coexistence (hosted device) enrollment of a mobile primary.

`companionHost.offerHostedPairing()` registers a Cloud API pairing offer that the primary's `pair-device` upload (with its `ref-cert`) completes as `<user>:99@hosted`, recorded with `hosted: true`. `companionHost.setRemovalCoexToken()` makes `remove-companion-device` answer with a `coex_token`. `capturedPreKeyUploadsSnapshot()` lists recent prekey uploads, and a coexistence transition upload exposes its `<op>` as `transition`. A connection stops acking `<message>` stanzas once a prekey upload replaces the account's identity key (IQs keep working), like the real server; only a new login recovers.
