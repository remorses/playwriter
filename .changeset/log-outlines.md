---
'playwriter': minor
---

**Relay logs no longer contain your scripts, typed text or page content.** `relay-server.log` and `cdp.jsonl` now keep CDP method names, ids, sizes, error codes and stack frames. Error messages are left out too, because they can quote what a script typed.

Set `PLAYWRITER_LOG` before the relay starts to change this:

- `PLAYWRITER_LOG=full` keeps the contents, for a debugging run
- `PLAYWRITER_LOG=off` writes no log files

Files from earlier versions can still hold secrets. `playwriter logfile` prints their paths.

Fixes #167
