---
'zapo-js': patch
---

Keep receiving messages when a store call never finishes. Eight such calls used to take every stanza slot, and all later messages waited until the process restarted. When no slot has moved for 10 seconds, the slots are now given back.
