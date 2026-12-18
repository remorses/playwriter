---
'playwriter': minor
---

**Patchright sessions use Playwright 1.66.1.** `@playwriter/patchright-core` now follows upstream Patchright 1.66.1.

The isolated world is now an evaluate option, like upstream Patchright. The old `true` fourth argument throws:

```ts
await page.evaluate(() => document.title, undefined, { isolatedContext: true })
```

Every evaluate API still runs in the main world by default, now also `$eval`, `waitForFunction` and element handle `$eval`/`$$eval`.
