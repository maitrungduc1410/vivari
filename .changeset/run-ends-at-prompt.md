---
"@vivari/core": patch
---

The kernel reports when a terminal's shell goes back to its prompt (`Kernel#onAwaiting`, forwarded to the page as `term-awaiting`). The studio uses it to stop showing "Installing dependencies" when a Run command finishes without starting a server, such as the Bun test template.
