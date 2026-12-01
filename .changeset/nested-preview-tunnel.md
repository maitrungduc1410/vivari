---
"@vivari/core": patch
---

A frame inside a preview, such as the Nuxt DevTools panel, can use the WebSocket and SSE tunnel. Its shim posted connection frames to the preview's window, which does not talk to the kernel, and the kernel's frames came back only to the preview itself, so the panel's RPC socket never opened and the panel stayed on "Loading...". Each preview's shim now passes a child frame's outbound frames up to its own host, and sends what comes back for that connection to the frame that opened it, including a frame in a shadow root. Only a same-origin frame is relayed: a cross-origin frame the app embeds does not get the tunnel.
