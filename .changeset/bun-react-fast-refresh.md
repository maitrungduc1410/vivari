---
"@vivari/core": minor
---

Bun HTML routes with `development.hmr` now hot-swap React components with their state through React Fast Refresh, with no `import.meta.hot.accept()` needed. A module whose exports are all components takes its own update, a changed hook signature remounts the component, and a module that gains a non-component export reloads the page.
