---
"@vivari/core": patch
---

With two Studio tabs open on one origin, a frame a preview's app opens at a root path, such as the Nuxt DevTools panel, is served by that preview's own tab. The Service Worker's redirect for such a frame carried nothing naming the tab, so the panel could be served by the other tab's kernel. The redirect now looks up the preview document that opened the frame and records the frame against its tab. Two tabs showing the same preview URL still cannot be told apart and keep the previous behaviour.
