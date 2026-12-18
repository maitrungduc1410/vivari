---
"@vivari/core": patch
---

The SDK's types now compile in a program that loads `@types/node` 26. `OutputStream` no longer redeclares `[Symbol.asyncIterator]()`, whose `AsyncIterableIterator<string>` return type conflicts with Node's `ReadableStreamAsyncIterator` (it also requires `Symbol.asyncDispose`); iteration is inherited from `ReadableStream`, and the Safari fallback is installed through the narrower shape it implements.
