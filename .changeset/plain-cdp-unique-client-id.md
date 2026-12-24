---
'playwriter': patch
---

**Several Playwright clients can use the plain CDP URL at once.** A second `connectOverCDP('http://127.0.0.1:19988')` was closed with `4004 Duplicate Playwright clientId`, because clients without an id all shared the id `default`. The relay now gives each of them its own id.
