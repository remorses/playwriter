---
"playwriter": minor
---

**Tabs that close themselves**: `context.newPage({ idleTimeoutMs })` opens a tab the relay closes once its session was idle that long, so agents stop leaving hundreds of tabs open. A CLI or MCP session is idle while no execute runs, an SDK session while no process is connected. `handoff` on the page keeps it open for the user. The skill now uses it for tabs only the agent needs.

```js
state.page = await context.newPage({ idleTimeoutMs: 10 * 60_000 })
```