---
"@vivari/core": patch
---

The SDK's types now compile in a program that loads `@types/node` 26, and `for await (const chunk of proc.output)` still compiles on TypeScript 5.x. `OutputStream` is now an intersection, `ReadableStream<string> & { text(); [Symbol.asyncIterator]() }`, instead of an interface extending `ReadableStream`: as an interface, redeclaring the iterator conflicts with Node 26's `ReadableStreamAsyncIterator` (TS2430), and leaving it out drops iteration on TypeScript 5.x without the `DOM.AsyncIterable` lib (TS2504). The type's name and use are unchanged.
