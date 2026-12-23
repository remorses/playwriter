---
'playwriter': patch
---

**`npm install -g playwriter` no longer prints peer-dependency warnings.** `@hono/node-ws` 1.3.2 requires `@hono/node-server` 2.x, so playwriter now depends on `@hono/node-server` `^2.1.6` and `@hono/node-ws` `^1.3.2`.
