---
"playwriter": minor
---

**Close idle SDK tabs automatically**: `connectViaExtension` takes `sessionName` and `idleTimeoutMs`. CLIs that run one process per command reuse one relay session and its tab between runs, `close()` only disconnects, and the relay closes the session's tabs once no process was connected for `idleTimeoutMs`.

```ts
await using connection = await connectViaExtension({
  tabGroup: 'shop',
  sessionName: 'shop',
  idleTimeoutMs: 60_000, // tab closes 60s after the last run
})
```

Tabs of such a session are visible only to its connections. Relays older than this version ignore the options and `close()` closes the tabs at once.