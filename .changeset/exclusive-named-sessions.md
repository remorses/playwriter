---
'playwriter': minor
---

Add `exclusive` to `connectViaExtension()`. Processes that share a tab through `sessionName` now can take turns on it instead of driving it at the same time:

```ts
await using connection = await connectViaExtension({
  sessionName: 'shop',
  idleTimeoutMs: 60_000,
  exclusive: true,
  signal: AbortSignal.timeout(5 * 60_000), // optional: stop waiting
})
```

A waiting process logs who has the tab and for how long. The turn passes on when the process closes the connection, exits or crashes.
