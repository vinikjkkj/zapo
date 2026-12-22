---
'zapo-js': patch
---

Direct sends now address the account's own devices by LID, as WhatsApp Web does. A chat whose recipient is not a LID (a bot such as Meta AI, or a phone number with no known LID) used the phone number form, the server answers 400 to a key bundle request in that form, and every own device without a session dropped out of the send, taking the recipient with it when the recipient had no session either.
