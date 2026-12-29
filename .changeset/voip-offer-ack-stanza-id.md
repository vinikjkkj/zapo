---
'@zapo-js/voip': patch
---

An outgoing 1:1 call now takes the relays of its own offer. The server's ack answers our `<call>` by its stanza id, but it was given to the only call still connecting. With a second call connecting or an incoming one ringing the ack was dropped, and after cancelling a call and placing another its late ack went to the new one. The call was left without audio, or was ended by the refusal of the cancelled one.
