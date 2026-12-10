---
'@zapo-js/voip': minor
'@zapo-js/voip-media': minor
---

Let consumers ask the peer for a video key frame: `client.voip.requestVideoKeyFrame(callId, ssrc?)` (and `WaCallMediaPlane.requestVideoKeyFrame(ssrc?)`) sends a PLI and a FIR on the inbound video stream `ssrc` (an `InboundVideoFrame.ssrc`), or on every stream the plane still tracks (a bounded set that drops the oldest) when it is left out; in a group call pass the ssrc, or every tracked sender not asked in the last 500 ms is asked for an IDR (a paced or no longer tracked stream is skipped). A consumer that joins a flowing call, or lost frames after the first key frame, recovers without waiting for the peer's periodic one. An external request for a stream waits 500 ms after the last request that left for it, including the plane's automatic ones for a stream with no key frame yet, which keep their own 300 ms pacing. Returns `true` when at least one stream's request left. Returns `false` when no request went out: no inbound video yet or an unknown `ssrc`, the media runs remotely, the stream was asked less than 500 ms ago, or no relay leg took the packet. Throws for an unknown call id, like `sendReaction`.
