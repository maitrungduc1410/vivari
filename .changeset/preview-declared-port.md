---
"@vivari/core": patch
---

A project's preview opens on the port its template declares rather than on the first port its dev server binds. Nuxt 4.7 listens on an ephemeral port before `:3000` and its Nitro worker later serves SSR alone on that number, so the preview showed a page that rendered and never hydrated: no HMR, and buttons did nothing. Other ports wait for the declared one, with a fallback after 15 s for a server that moved off it. Multi-preview templates are unchanged.
