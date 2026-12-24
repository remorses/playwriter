---
'playwriter': patch
---

**`createEditor` finds every inline script and style on a page.** `list()`, `grep()` and `read()` only saw the last inline script, and missed inline styles on pages that also had one. Each one now has its own `inline://` or `inline-css://` URL, and sources from the previous page are dropped on navigation.
