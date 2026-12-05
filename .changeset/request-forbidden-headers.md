---
"@vivari/core": patch
---

A `Request` a process builds keeps every header it is given, as Node's does, including the ones a browser's `Request` drops because the Fetch spec forbids a page to set them (`Cookie`, `Host`, `Origin`, `Referer`, `Content-Length`, …). A server that turns its request into a web `Request` read no `Cookie` on it: Nuxt's `useSession()`, which nuxt-auth-utils' `setUserSession()` uses, started a new session on every request, so a login lasted one response and every page after it answered 401.
