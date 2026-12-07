---
'playwriter': patch
---

`editor.edit()` and `editor.write()` now throw on a JavaScript syntax error, also with `dryRun: true`. Before, they returned `{ success: true }`, the page kept the old code, and `editor.read()` showed the broken code as if it was applied. If the edited script throws while it runs, the error is now reported too.
