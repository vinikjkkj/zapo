---
'@zapo-js/voip-media': patch
---

Open the relay data channel with `maxRetransmits: 0`, as WhatsApp Web does, and drop our video whole while its backlog is past 15000 bytes (`vid_rc.sctp_buffer_high_threshold_bytes`), reopening on the next key frame. A congested link no longer queues audio behind video or breaks every frame until the next key frame. `getStats()` reports `videoFramesShed`.
