---
'playwriter': patch
---

Fix tabs with `idleTimeoutMs` that stayed open. They now also close when the extension reconnects or is disconnected at the timeout, and when the process is killed while it opens the tab. A popup you opened yourself is no longer closed after the extension reconnects.
