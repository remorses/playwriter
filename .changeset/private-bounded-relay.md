---
'playwriter': patch
---

Keep scripts, typed text and page content out of default relay logs. Set `PLAYWRITER_LOG=full` at relay startup only for sensitive debugging, or `PLAYWRITER_LOG=off` to disable logs. Limit CDP logs to 32 KiB per entry and 10 MiB per file by default.

Fixes #167
