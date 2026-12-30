---
'zapo-js': minor
---

Add `newsletter.sendStatus()` for publishing newsletter (channel) statuses:
top-level `<status>` stanza builder, text and image/video content with the
`NEWSLETTER_STATUS` attribution, media upload with `media_id`, and
`<ack class="status">` handling that returns `serverId`/`t` or throws on the
no-`server_id` silent drop. `CHANNEL_STATUS_PRODUCER` is now named in
`WaNewsletterCapability` so `fetchAdminCapabilities()` consumers can check it.
