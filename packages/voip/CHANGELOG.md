# @zapo-js/voip

## 1.5.1

### Patch Changes

- 15218f9: Receipts for call stanzas that carry no `type` are now acked without one, as WhatsApp Web does. They were acked as `type="retry"`, so the server delivered the same receipts again on every connection, and is reported to close the stream every 50 minutes because of it (#351).
- 1df4c52: A call that ends while it is still being accepted no longer leaves its relay connections open. Closing the media during the first relay dial made the pending update dial again, and nothing closed those connections until the process exited. The call also no longer sends its `<accept>` after it ended, and a group call torn down while connecting no longer starts its heartbeat.
- 030330d: On a 1:1 video call we place, the `<mute_v2>` the answering device sends a couple of ms before its `<accept>` now counts as the sign that it can take our video. It was dropped for arriving while the call still rang, so our video waited out the 2 s timeout on every such call.
- Updated dependencies [1df4c52]
- Updated dependencies [030330d]
    - @zapo-js/voip-media@0.4.1

## 1.5.0

### Minor Changes

- e312fb1: Expose the sender's video rotation: `InboundVideoFrame.rotation` (`VideoRotation`: quarter turns to rotate the decoded picture counter-clockwise, as the official client applies it), read from the low two bits of the first data byte of the id3 frame-info RTP extension, under the WA (`0xDEBE`) or RFC 8285 (`0xBEDE`) one-byte profile. It is sticky per stream, so a packet without the element keeps the stream's last rotation, and it is `null` only until the stream has carried one; the official client reads it per frame instead. `WaWebCallVideoReceiver` also hands it to `onFrame` as a third argument, paired with the decoded picture through the chunk timestamp. `@zapo-js/voip` re-exports `VideoRotation` next to `InboundVideoFrame`.
- 5c7402c: Let consumers ask the peer for a video key frame: `client.voip.requestVideoKeyFrame(callId, ssrc?)` (and `WaCallMediaPlane.requestVideoKeyFrame(ssrc?)`) sends a PLI and a FIR on the inbound video stream `ssrc` (an `InboundVideoFrame.ssrc`), or on every stream the plane still tracks (a bounded set that drops the oldest) when it is left out; in a group call pass the ssrc, or every tracked sender not asked in the last 500 ms is asked for an IDR (a paced or no longer tracked stream is skipped). A consumer that joins a flowing call, or lost frames after the first key frame, recovers without waiting for the peer's periodic one. An external request for a stream waits 500 ms after the last request that left for it, including the plane's automatic ones for a stream with no key frame yet, which keep their own 300 ms pacing. Returns `true` when at least one stream's request left. Returns `false` when no request went out: no inbound video yet or an unknown `ssrc`, the media runs remotely, the stream was asked less than 500 ms ago, or no relay leg took the packet. Throws for an unknown call id, like `sendReaction`.

### Patch Changes

- Updated dependencies [e312fb1]
- Updated dependencies [5c7402c]
    - @zapo-js/voip-media@0.4.0

## 1.4.0

### Minor Changes

- 1ebadd9: Place, answer, follow and leave group calls.

    `startCall({ groupJid, participants })` places a group call, addressed to the call itself, and `leaveCall(callId)` steps out of one. On a group call `endCall` does the same, as no member can end one for everybody: both send one terminate to the call itself, with its duration once it connected, and the call ends when its last member leaves. A group call we place connects when the server's roster lists another participant connected. An incoming group call carries `call.groupJid`, `call.joinable` and `call.groupComposition`, and every change of who is on it arrives on `voip_call_participants_changed`. A participant's terminate takes only that participant off an established group call; a terminate on a call we are still joining, and one for a group call not yet offered, keeps the call, and the terminates that arrive for a call after it ended here are dropped.

    The call key arrives over `enc_rekey`, answered with a receipt and held when it beats its offer; when the server makes this side the rekey master, it mints the key and sends it to every connected device. The media plan carries one key per remote device, declares our streams by layer, and follows the relay the server moves the call to, or re-credits: over raw UDP when it carries no ICE credential, the ordinary way when it does. A remote media host that cannot carry a group call is reported on `voip_call_error`.

    An offer the server refuses with an error ack no longer leaves the call ringing, on 1:1 calls too: it ends with the new `EndCallReason.SetupFailed`, and the peer, or the call itself on a group call, is sent a `setup_failed` terminate.

- 1ebadd9: Mute, raise hand, reactions, video and screen share on group calls, each attributed to the participant's device.

    `voip_call_peer_mute`, `voip_call_peer_video_state`, `voip_call_screen_share`, `voip_call_reaction`, `voip_call_inbound_video` and `voip_call_inbound_video_rtp` carry the sending device in `participantJid`, and the manager-level events take it as a trailing argument, so existing listeners keep working. New events: `voip_call_mute_requested` (a participant asked this side to mute; nothing is applied), `voip_call_participant_media` (a participant's media started or stopped arriving), `voip_call_video_upgraded` (a participant turned the call into a video call) and, with the new `participantAudio` option, `voip_call_participant_audio`. New methods: `requestParticipantMute`, `setVideoEnabled`, `setVideoSubscriptions` and `joinCall`, and `requestVideoUpgrade` on a group call asks the server to turn the whole call into a video call. `groupSenderId`, `WA_MUTE_REQUEST_STATE`, `WA_VIDEO_QUALITY` and the `CallVideoSubscription` type are exported.

    A screen share start or stop now carries `screen_share_id`, counted per call from 1, as the official clients send it. A group callee now preaccepts and declines to the call itself, the decline with `count='0'`, so the others list it as invited instead of still ringing. A 1:1 call that grows into a group call by inviting this side is answered as a group call, although its offer names no group. `group_call_ended` ends a group call in any state; the server ending our unanswered ring ends the call here with `EndCallReason.Timeout` and sends nothing, and a re-ring of a call declined or rung out here arrives as a new incoming call.

    `joinCall(callId)` joins a group call in progress that this side declined, let ring out or left: one accept to the call itself, with the relay and the rekey coming in the server's answer, whose ack is matched to the call by the address it comes from. `joinable` no longer marks a call as a group call, since WhatsApp Web offers its 1:1 calls joinable too: such a call keeps the 1:1 rules and is never remembered for a join.

- 1ebadd9: Stay on group calls the way the official clients do, and leave them cleanly when the server takes this side off.

    A group call now sends the call a heartbeat while this side is on it, every 10 s by default (`heartbeat_interval_s`), and reports to the server a member none of whose media has reached this side for about 20 seconds (`peer_state`, invisible), as every member does. When the server takes this side off a call for the same reason (`user_invisible`), the call ends here at once with the new `EndCallReason.Invisible` instead of staying active with no media, nothing is sent, and the call can be joined again with `joinCall`.

- caeace8: Read every applied `<voip_settings>` key in one place, and stop copying inbound audio nobody listens to.

    `WaVoipSettings` exposes each key the call applies as a typed field, read once when the settings are parsed: besides `disableRtcpRemb`, `rtcpIntervalMs`, `audioFrameMs` and `audioMaxFramesPerPacket`, now `videoStateTxnRecvEnforce`, `heartbeatIntervalMs`, `appDataStream`, `appDataStreamVersion`, `sframe` and `sframeRx`. `getFlag`, `getNumber` and `getText` are unchanged.

    `RelayData.hbhKey` is removed: the relay forwards the end-to-end SRTP unchanged, so the hop-by-hop key was parsed and never used.

    `InboundVideoFrame` and `InboundVideoRtpPacket` are now the `@zapo-js/voip-media` types, which also carry the optional `senderId` of the stream.

    Decoded call audio is copied for `voip_call_inbound_audio` only while the client has a listener for it, including one added after the call started. On a group call, the SSRCs and SRTP keys of every participant are derived once per call key instead of on every roster change. Call ids come from a cryptographically secure random source, in the same 32-character upper-case hex form. The group-call participant type is `WaCallGroupParticipant`.

### Patch Changes

- Updated dependencies [1ebadd9]
- Updated dependencies [caeace8]
    - @zapo-js/voip-media@0.3.0

## 1.3.0

### Minor Changes

- 04073f8: Add the `mlowCompanionModel` and `mlowRed` options, follow the peer's `maxfpp` when packing audio, and stop announcing MLow RED (capability bit 36) in video offers.

### Patch Changes

- 04073f8: Name in our `<relaylatency>` only the relays that answered our media.

    Every relay we dial was named, including one our network never reaches. A peer that measured that relay as its fastest elected it and none of its media reached us. A relay is now named once it first answers a leg, each once per call, so a relay that never answers is never named. A remote media host older than this release reports no answers, so once its media is up every relay we dial is named, as before. The callee dials only on accept, so it still names nothing while it rings.

- Updated dependencies [04073f8]
- Updated dependencies [04073f8]
- Updated dependencies [04073f8]
- Updated dependencies [04073f8]
- Updated dependencies [961bdaf]
    - @zapo-js/voip-media@0.2.0

## 1.2.1

### Patch Changes

- Require `@zapo-js/voip-media` 0.1.2, whose H.264 key frames a phone answering our video call can render.

## 1.2.0

### Minor Changes

- 7914861: Add in-call raise hand: `client.voip.setHandRaised(callId, raised)` announces the local state over the `<user_action>` signalling stanza, incoming announcements land in `CallInfo.raisedHands` and fire `voip_call_hand_raise`. Both directions are idempotent, so a repeated state changes nothing.

    Incoming hands are read in both of the shapes that travel. A peer chooses between a `<user_action action='raise_hand'>` envelope and an older top-level `<raise_hand>` by a gate this side cannot see, and the two are separate message types, so the second one used to fall through the router and vanish. It is now routed, parsed and acked under its own type, and reaches the same state and the same event as the first.

- 7914861: Read the peer's screen-share state. The `screen_share` and `screen` payloads of a
  `<call>` stanza were acked and dropped, so a peer starting or stopping a share was
  invisible. Both are now parsed into `call.peerScreenShare` and emitted as
  `voip_call_screen_share`, with `WA_SCREEN_SHARE_STATE` and `WA_SCREEN_SHARE_VERSION`
  for the values that travel. Nothing is answered: the state is an announcement, and
  the picture arrives as ordinary H.264 on the sender's video stream, which the
  receive path already handles.

    `InboundVideoFrame` gained an `ssrc` field, the stream a frame was assembled from, so
    frames of two senders no longer interleave unmarked on `voip_call_inbound_video`. It
    does **not** tell a peer's camera from its screen: a share derives the same SSRCs the
    camera does, and `CallInfo.peerScreenShare` is the only thing that says the peer is
    sharing.

- 7914861: Announce and observe the microphone state on a call.

    `setMute` now sends the peer a `<mute_v2>` carrying the new state on top of
    stopping capture, so the other side can render a mic-off indicator. It stays
    `void` at every layer: the stanza leaves fire-and-forget and a failed send is
    only logged, since the microphone is off either way. A redundant toggle, a call
    that is not active and an unknown call id all send nothing. The same state is
    also announced once just after the call goes active, which is what gives the
    peer something to show on a call that is never muted.

    An inbound `<mute_v2>` is no longer answered with a fixed unmuted state. It is
    parsed instead: the announced state lands on `call.stateData.peerAudioMuted`
    and on the new `voip_call_peer_mute` event, once per change. A stanza that
    carries `request-state` (one participant asking another to mute, a group-call
    mechanism) and one sent by another device of the same account are both logged
    and ignored.

- 7914861: Receive and send emoji reactions during a call.

    A reaction is not a call stanza: it rides the call's own media socket as an RTP
    packet on the app-data stream, protected with the same per-jid end-to-end key as
    the audio, so it needs no second transport. Inbound reactions surface as
    `voip_call_reaction` and `client.voip.sendReaction(callId, glyph)` sends one.

    The RTP payload type of that stream is not negotiated - each side registers its
    own and the offer carries none - so this one is chosen rather than matched, and a
    reaction leaves on the first call without waiting to see an inbound packet. The
    type a peer stamps on its own stream is recorded as information only, because
    inbound app data is recognized by its SSRC.

- 7914861: Add outgoing screen share: `client.voip.setScreenShare(callId, sharing)` announces the share on a `<screen_share>` request, keeps the local state on `CallInfo.stateData.screenSharing`, and refuses a group call or a call that carries no video, which WhatsApp's own clients refuse to share in. That request is the whole of what goes out - four attributes wide, no geometry and no second state node.

    The share travels on the video stream the call already has, on the same SSRCs and the same payload type, so what changes is only what the peer is told the picture is: the screen replaces the camera for as long as the share lasts, which is the mechanism of the announced version (`WA_SCREEN_SHARE_SEND_VERSION`, `V2`). No media path and no relay registration changes when a share starts, and whatever is fed to `feedLiveVideo` during one is what the peer renders as the screen.

    A screen share has no SSRC space of its own: its streams derive from the same call id, device jid, stream index and slot as the camera's, so a screen stream and the camera stream of the same index are the same number. The stream layers of the wire descriptor (`8` and `9`) are not stream indices and are now documented and tested as such - deriving from them yields an SSRC the peer resolves to nothing and drops without reporting.

- 7914861: Turn an audio call into a video call, from this side.

    `client.voip.requestVideoUpgrade(callId)` negotiates the upgrade as the
    handshake it is: the request leaves as `UpgradeRequestV2`, the 1:1 code, no
    video RTP leaves before the peer has accepted, and the wait is bounded by the
    same five-second guard timer the peer runs. It resolves with the outcome, and
    the ways of not getting video stay apart from one another: `rejected` is a
    person declining, `rejected_by_timeout` is nobody answering, `error` is the
    peer failing to upgrade, and `timeout` is silence, which says nothing about
    whether the request was ever seen. `acceptVideoUpgrade`, `rejectVideoUpgrade`
    and `cancelVideoUpgrade` cover the other three moves.

    Accepting opens the local video sender on a call negotiated as audio: the RTP
    session and the video stream SSRCs the relay has to know about, neither of
    which an audio call has. It then announces that camera to the peer, which is
    its own `<video>` and not part of the accept - without it the peer is told the
    upgrade was accepted and never told the video went live.

    The `state` of a `<video>` is now named rather than raw. `WA_VIDEO_STATE` is
    exported and its values are the wire numbers themselves - the wire carries the
    ordinal of that enum with no translation on either side, which the peer's own
    serializer and the current WhatsApp Web build independently agree on. The
    earlier reading that `6` meant "video enabled" was wrong: it is `Stopped`, and
    the capture that appeared to show an inverted enum was two messages from two
    different senders. `parseVideoStateNode` also reads `enc` and `enc_supported`
    now, so the peer's encoder codec and its decode capability no longer get
    collapsed into the single `dec` field.

- 87dd5b0: End incoming calls settled on another device of the account cleanly. A `<terminate>` with `accepted_elsewhere` or `rejected_elsewhere` now ends the call with the new `EndCallReason.AcceptedElsewhere` or `EndCallReason.RejectedElsewhere` instead of `UserEnded`, and an `<accept>` on a call this device is receiving (another device answering) ends it as `AcceptedElsewhere` without sending anything, instead of running the outgoing-call accept flow and ringing until the call times out.
- 999bd43: Carry call media on `@zapo-js/voip-media`, and let it run outside this process.

    The media of a call - the relays, SRTP, RTP/RTCP, the codec and the jitter
    buffer - now lives in `@zapo-js/voip-media`, a new package with no dependency on
    `zapo-js` or Node that runs in a browser as well. `@zapo-js/voip` keeps the
    signaling and derives the media plan from it: the relays, the SSRCs, the SRTP
    keys and the server's settings. Local calls behave as before.

    `voipPlugin({ media: { mode: 'remote' } })` carries no media here at all. Every
    change to a call's plan leaves as the new `voip_call_media` event, for a host
    elsewhere - typically the browser of whoever answers - to apply with
    `WaCallMediaReceiver`, and that host's events come back through
    `client.voip.media.handleEvent`. `client.voip.media.snapshot(callId)` hands a
    late host the whole plan. The server then needs neither `@roamhq/wrtc` nor
    `libmlow-wasm-fork`, which are now optional peers, and `@roamhq/wrtc` is loaded only
    when a call first dials a relay.

    The codec now comes from `libmlow-wasm-fork` (`^0.2.0`) instead of
    `libmlow-wasm`: the same API and encoder controls, with a browser build that
    carries no Node-only import, so a browser bundler takes it as it is. Install
    `libmlow-wasm-fork` where you installed `libmlow-wasm`.

- Add a raw UDP relay transport behind the `useRawUdpTransport` option, off by default.

    With it on, each relay leg talks to its relay over a plain connected UDP socket - no ICE, DTLS or SCTP - and dials the port the relay advertises; SRTP and the jitter pipeline are unchanged. A raw leg whose relay stops forwarding media for ten seconds ends itself. With the option off nothing changes.

    A call that loses its last relay leg, with none left open or still dialling, now ends with the new `EndCallReason.RelayLost` and tells the peer, instead of staying alive with no media path. The accept's `<video>` also advertises the decoder codec (`dec`), which the peer reads to pick the codec it encodes for us.

- Send the receiver bandwidth estimate where WhatsApp reads it, and allocate IPv6 relay legs.

    Inbound video arrived at about 28 kbps and under one frame per second, with no key frame, because the peer never heard our bandwidth estimate: WhatsApp reads it from an RTP header extension (id 13) inside the video stream, not from REMB over RTCP. That extension now goes out once per frame, and REMB over RTCP follows the server's `disable_rtcp_remb`, read from the `<voip_settings>` node that was never parsed before, along with `rtcp_interval_ms`. IPv6 relay legs now allocate instead of failing with 452, since `XOR-RELAYED-ADDRESS` is encoded for IPv6.

    Media fixes ride along: the Reed-Solomon FEC stream no longer reaches the H.264 depacketizer, three depacketizer defects that dropped or merged frames are fixed, H.264 is packetized per RFC 6184, and inbound SRTCP is unprotected behind a per-SSRC replay window instead of dropped. The `<accept>` no longer carries a spurious `<enc>` that made the server discard it, and the SSRC derivation is back on the formula the wire agrees with.

### Patch Changes

- fa528f1: Key 1:1 calls on the device that is really on the call, and end incoming calls on every terminate the caller sends.

    A caller now takes the answering device from the `<accept>` (its `<relay><participant>`, or the sender) instead of the first companion listed for the peer, so audio and video reach it when the peer answers on a device other than that one. On an incoming call, a terminate from the caller always ends it, even after this device accepted and lost the race to another device of the account: as `AcceptedElsewhere` or `RejectedElsewhere` when it carries that reason, and as `UserEnded` otherwise, `device_switch` included. A terminate that lands while the offer is still being decrypted keeps the call from ringing at all. An `<accept>` from another account no longer ends an incoming call, and a call that ends before it was announced emits no `call_state` or `call_ended`.

- 808f920: Fix silent or one-way audio on incoming calls: accepting now subscribes to and keys SRTP for the device the offer came from instead of a companion device of the peer, and `relaylatency` is answered only for relays this client holds, with its own latency, instead of echoing the peer's back.
- 999bd43: Stamp call audio and video on one media clock, and keep the audio clocks at real time.

    WhatsApp Web paces the video it plays against the audio by subtracting the two
    RTP timestamps, and it holds that difference in microseconds in a signed 32-bit
    integer. Our audio counted from a random point of the 32-bit space and our video
    from near zero, so the difference overflowed it, and in about half the calls the
    receiver read the video as ahead of the audio and held it for good: the picture
    froze, with no log and no key-frame request. Both streams are now stamped on one
    clock per call, started near zero and anchored on the instant the media was
    captured.

    The audio engine's capture and playout clocks moved one chunk per `setInterval`
    tick, and timers fire late and coarse, so both ran at 70-90% of real time: less
    audio left than the call lasted, and inbound audio piled up in the jitter buffer
    until it dropped seconds of it. Each clock now moves every chunk the elapsed time
    owes, up to four per tick, and a longer stall is forgiven rather than replayed.

- 999bd43: Keep a playout pull that throws from taking the process down, and time the video hold on a monotonic clock.

    The audio engine's playback timer pulled each block from the media without a
    guard, so a pull that threw escaped the timer callback as an uncaught exception
    and ended the process. It now costs that block alone, as a failing sink already
    did. The hold on our video until the peer can receive it now measures the time
    held on `performance.now()`, so a wall-clock change mid-call no longer skews the
    time it logs.

- fa528f1: Pick the relay port from the session type by default.

    Measured: a companion session opens its relay legs only on the port the offer advertises, never on 3480, and a primary (mobile) session only on 3480. `useOriginalRelayPort` now defaults to `true` for a companion and `false` for a primary, resolved for each call; passing the option still overrides it.

- fa528f1: Stop answering `<relaylatency>`.

    Every report received was answered with one of ours, so two clients that both answer looped for the whole call, sending several reports a second. A received report is now only read, and our own report names each relay once per call.

- 999bd43: Hold our video until the peer can receive it.

    WhatsApp Web sets up the stream for our video some time after the accept, and a
    first packet that reaches it before that stream exists leaves our video at its
    key frames alone for the rest of the call. Our frames now wait for the peer. On
    an upgrade the peer asked for, they are held until it turns its own camera on
    (`WA_VIDEO_STATE.Enabled`) and 300 ms more, or three seconds at most; an upgrade
    this side asked for is not held. On a call that is video from the start, ours or
    the peer's, they are held from the accept until the peer's first `<mute_v2>` and
    150 ms more, or two seconds at most. `feedLiveVideo` returns `0` while held, and
    the stream opens on the first key frame fed after.

- Updated dependencies [808f920]
- Updated dependencies [fa528f1]
- Updated dependencies [fa528f1]
- Updated dependencies [fa528f1]
    - @zapo-js/voip-media@0.1.1

## 1.1.0

### Minor Changes

- cfd4b9d: Dial relays on the web client port. `connectRelays` pinned every relay
  connection to 3478, which WhatsApp Web names `FAUX_WEB_CLIENT_RELAY_PORT` and
  never dials: a relay reached there completes the handshake and accepts the
  uplink, but never forwards the peer's stream back, so the call is silently one
  way. The port is now `TRUE_WEB_CLIENT_RELAY_PORT` (3480), the value the package
  already carried as the fallback in `configureRelays`.

    New `useOriginalRelayPort` plugin option, default `false`, dials the port each
    endpoint advertises instead. WhatsApp Web gates the same choice behind
    `shouldUseOriginalRelayPort`; without it a relay is only ever reachable on one
    fixed port, however the `<te2>` block addresses it.

- b1aab5d: Add bidirectional WhatsApp video calls with H.264 RTP packetization, inbound frame assembly, RTCP feedback, and public video media events.

### Patch Changes

- a90a53e: Surface the caller phone JID (`caller_pn`) from incoming call offers on the emitted
  call state, so a caller identified by a LID can be matched to their phone number.
  Media derivation is unchanged: the peer SSRC and the SRTP keys stay on the LID device
  JID, which is what the peer derives from.
- f51d2d9: Increase the live audio buffer headroom to absorb upstream jitter without dropping recent speech.

## 1.0.0

### Major Changes

- Initial release: WhatsApp VOIP (calling) plugin for `zapo-js`. Registers on
  `WaClient` via `voipPlugin()` and exposes the calling API at `client.voip`.
- MLow voice codec through `libmlow-wasm` (WASM, no native build step or bundled
  binaries).
- Full media stack: `<call>` signaling, RTP/SRTP, STUN, WebRTC/SCTP relay
  transport, and audio engine.
- Pre-recorded outbound audio (`loadAudio`) and live 16 kHz mono PCM
  (`feedLiveAudio`).
- Multi-call support with per-call `CallMediaSession` instances and
  `maxConcurrentCalls` (default `1`). Extra incoming offers wait with
  `canAccept: false` until a slot frees.
- Incoming `<call>`, call-class `<ack>`, and call `<receipt>` handlers are
  registered automatically (prepend, no double-ack).
- Requires `zapo-js@^1.0.0` and `libmlow-wasm`. Optional peers: `@roamhq/wrtc`
  (SCTP relay for real calls), `fluent-ffmpeg` (file decode for `loadAudio`).
