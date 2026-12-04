---
"@vivari/core": patch
---

A preview's redirect to its own root stays in the preview. A guest answering `302 Location: /todos` (h3's `sendRedirect`), or with its own absolute URL (`http://localhost:3000/todos`), meant its own root, which in a mode A preview is under `/preview/<port>/`; followed as is, the frame left the preview and loaded the embedding page inside itself. The Service Worker now puts the prefix on such a `Location`, as it already tells the guest through `x-forwarded-prefix`. A `Location` that already has the prefix, a relative one, another site's and another port's are left as they are.
