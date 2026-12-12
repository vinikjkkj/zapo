---
'zapo-js': minor
---

Add `message.sendLivePhoto(to, { image, video })`: sends a live photo (motion photo) to 1:1 chats, groups, and newsletters/channels. The still image posts first with the caption, then the motion video bound to it via a `MOTION_PHOTO` message association and `motionPhotoPresentationOffsetMs` (default 0). The newsletter path uploads the motion video through the plaintext channel media path and references the upload handle as the `media_id` stanza attribute.
