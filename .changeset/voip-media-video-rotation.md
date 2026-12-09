---
'@zapo-js/voip-media': minor
'@zapo-js/voip': minor
---

Expose the sender's video rotation: `InboundVideoFrame.rotation` (`VideoRotation`, quarter turns 0..3, counter-clockwise as observed from iPhone senders; the raw value, not a display transform), read from the low two bits of the id3 frame-info RTP extension. It is sticky per stream, so a packet without the element keeps the stream's last rotation, and it is `null` only until the stream has carried one. `WaWebCallVideoReceiver` also hands it to `onFrame` as a third argument, paired with the decoded picture through the chunk timestamp. `@zapo-js/voip` re-exports `VideoRotation` next to `InboundVideoFrame`.
