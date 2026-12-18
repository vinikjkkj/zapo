---
'@zapo-js/voip-media': patch
---

`WaWebCallVideoSender` skips frames before encoding them while the relay link holds more than 15000 bytes unsent (`vid_rc.sctp_buffer_high_threshold_bytes`), so audio no longer queues for seconds behind video on a congested link. `WaCallMediaPlane.sendBacklog()` reports those bytes to a host that encodes its own video; it stays 0 on `@roamhq/wrtc`, which does not report them.
