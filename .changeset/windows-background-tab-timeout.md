---
'playwriter': patch
---

Clarify CDP timeout errors on Windows background tabs.

When a fast CDP command times out on Windows, the error now notes that the background tab renderer may be starved of CPU because Chrome runs background tabs at low priority on Windows (instead of only suggesting the tab is frozen or hibernated).

Fixes #153
