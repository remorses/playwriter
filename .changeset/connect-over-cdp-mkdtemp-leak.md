---
'@xmorse/playwright-core': patch
---

**`connectOverCDP` closes the WebSocket when the artifacts folder cannot be created**: a failed or timed out `mkdtemp` in `connectOverCDP` left the WebSocket client open, so each retry leaked one more client.

Fixes #156
