---
'zapo-js': minor
---

Add `status.sendGroupStatus(groupJid, content, options?)`: post a 24-hour status inside a group as styled text, image, video, or voice note. The send wraps the inner message in `groupStatusMessageV2`, stamps `contextInfo.isGroupStatus`, and carries the `<meta is_group_status="true"/>` stanza node. `options.audience` adds the close-friends or custom-list audience marker (`statusAudienceMetadata`, purple ring with list name/emoji) without ever putting the personal-status `status_setting` attribute on a group stanza, which the server nacks with error 479.
