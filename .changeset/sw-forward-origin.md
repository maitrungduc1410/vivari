---
"@vivari/core": patch
---

A preview's POST reaches the guest server with the `Origin` a browser would send it. The browser adds `Origin` to a fetch after the Service Worker, so the guest got none, and a form navigation's carried the page's origin, not the guest's (`127.0.0.1:<port>`): servers that check it refused every form and action from their own page, as `@nuxthub/functions` did ("Cross-site requests to server functions are forbidden"). A request from the preview's own pages now carries the guest's own origin; one from another site keeps that site's.
