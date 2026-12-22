---
'playwriter': patch
---

**`getCleanHTML` keeps line breaks and empty table cells.** Text around a `<br>` was joined into one word, and a row with an empty cell showed its later values under the wrong column.
