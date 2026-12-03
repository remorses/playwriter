---
'playwriter': patch
---

`editor.edit()` and `editor.write()` with `dryRun: true` no longer change a stylesheet. Before, the new CSS was applied to the page even on a dry run.
