---
'playwriter': patch
---

**Warn when one execute call loads a site in many tabs**: when a script loads the same remote site in more than 2 tabs (for example a `Promise.all` over `context.newPage()` on Amazon), the output shows a `[WARNING]`. It tells the agent to reuse one tab and load pages one at a time, because sites with bot detection flag bursts of tabs and can block the user's account. Localhost and private network hosts are skipped.