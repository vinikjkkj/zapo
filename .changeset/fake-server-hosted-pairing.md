---
'@zapo-js/fake-server': minor
---

Support coexistence (hosted device) enrollment of a mobile primary.

`companionHost.offerHostedPairing()` registers a Cloud API pairing offer that the primary's `pair-device` upload (with its `ref-cert`) completes as `<user>:99@hosted`, recorded with `hosted: true`. `companionHost.setRemovalCoexToken()` makes the primary's next `remove-companion-device` answer carry a `coex_token`, once. `capturedPreKeyUploadsSnapshot()` lists recent prekey uploads, and a coexistence transition upload exposes its `<op>` as `transition`. A connection stops acking `<message>` stanzas once a prekey upload replaces the account's identity key (IQs keep working), like the real server; only a new login recovers.

`removeHostedDeviceByProvider(pipeline)` plays the provider ending the coexistence from its side: it drops the hosted device, pushes the `account_sync` that carries the `coex_token` from the hosted device, and arms the teardown, so a prekey upload that replaces the identity is refused with `503` unless it is an `e2ee_transition` carrying that token (`companionHost.requireCoexTokenForTeardown()` arms it by hand). `pushAccountSyncDevices()` takes `from` and `coexToken`, and `pushHostedNotification(pipeline, children)` pushes a `<notification type="hosted">`.
