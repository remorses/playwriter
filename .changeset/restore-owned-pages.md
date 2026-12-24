---
'playwriter': patch
---

Restore top-level page references in `state` when the extension reconnects to a running relay. Playwriter matches Chrome target IDs within the session, even when several tabs have the same URL. Restarting the relay still ends its sessions.
