---
"playwriter": patch
---

**Idle sessions close only the tabs the library opened**: with `idleTimeoutMs`, the relay now closes the tabs a run opened (`newPage()`, and popups opened while a run was connected). Tabs the user opens from them between runs, for example with a `target=_blank` link or Cmd+click, stay open. Drag a tab out of the group to keep it.