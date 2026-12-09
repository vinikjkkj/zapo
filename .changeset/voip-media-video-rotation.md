---
'@zapo-js/voip-media': minor
'@zapo-js/voip': minor
---

Expose the sender's video rotation: `InboundVideoFrame.rotation` (`VideoRotation`: quarter turns to rotate the decoded picture counter-clockwise, as the official client applies it), read from the low two bits of the first data byte of the id3 frame-info RTP extension, under the WA (`0xDEBE`) or RFC 8285 (`0xBEDE`) one-byte profile. It is sticky per stream, so a packet without the element keeps the stream's last rotation, and it is `null` only until the stream has carried one; the official client reads it per frame instead. `WaWebCallVideoReceiver` also hands it to `onFrame` as a third argument, paired with the decoded picture through the chunk timestamp. `@zapo-js/voip` re-exports `VideoRotation` next to `InboundVideoFrame`.
