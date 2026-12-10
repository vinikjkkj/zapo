---
'@zapo-js/voip': minor
'@zapo-js/voip-media': minor
---

Let consumers ask the peer for a video key frame: `client.voip.requestVideoKeyFrame(callId, ssrc?)` (and `WaCallMediaPlane.requestVideoKeyFrame(ssrc?)`) sends a PLI and a FIR on the inbound video stream `ssrc` (an `InboundVideoFrame.ssrc`), or on every stream the plane still tracks (a bounded set that drops the oldest) when it is left out; in a group call pass the ssrc, or every sender is asked for an IDR. A consumer that joins a flowing call, or lost frames after the first key frame, recovers without waiting for the peer's periodic one. A stream takes one request per 500 ms counted from the last one that left, automatic requests for a stream with no key frame yet included. Returns `true` when at least one stream's request left. Returns `false` when no request went out: no inbound video yet or an unknown `ssrc`, the media runs remotely, the stream was asked less than 500 ms ago, or no relay leg took the packet. Throws for an unknown call id, like `sendReaction`.
