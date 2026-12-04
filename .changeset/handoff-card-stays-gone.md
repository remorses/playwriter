---
'playwriter': patch
---

The `handoff` card now goes away when the user clicks Done or close, even when no `waitForHandoff` is running, and it no longer comes back after a navigation. A `waitForHandoff` started after the click returns (Done) or throws (close) right away.
