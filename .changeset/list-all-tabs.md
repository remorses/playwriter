---
"playwriter": minor
---

**`listAllTabs()` lists every open Chrome tab**, also tabs the user never enabled Playwriter on, without attaching to them. `tab.page()` attaches only that tab and returns a real Playwright Page, like an icon click. `tab.close()` closes it. Agents can now find a tab the user means, or clean up tabs, without asking for an icon click on each one. Tabs private to other sessions are left out. Not available over Remote control. Needs the new extension; older extensions get an "update the extension" error.

```js
const tabs = await listAllTabs()
await Promise.all(tabs.filter((t) => t.url.includes('youtube.com')).map((t) => t.close()))
state.page = await tabs.find((t) => t.url.includes('linear.app'))?.page()
```

Also exported by the `playwriter` package: `listAllTabs({ context })`.