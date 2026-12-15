---
'@xmorse/playwright-core': minor
---

**`context.newPage({ idleTimeoutMs })`**: Chromium sends `idleTimeoutMs` with `Target.createTarget`, so the Playwriter relay can close the tab once its session was idle that long. Plain Chrome ignores the extra field.