---
"@vivari/core": patch
---

A preview page that navigates a frame, or itself, to a root path stays in the preview: the Service Worker redirects that navigation to the same path under the preview its referrer names, as it already routes a root-path subresource. Nuxt DevTools opens its panel as a frame at `/__nuxt_devtools__/client/`, which used to go to the network and load the embedding page inside the preview, which for an app that embeds Vivari booted a second copy of it. A navigation with no readable preview referrer is left to the browser as before. The redirect is a 307, so a form `POST` to a root path keeps its method and body.
