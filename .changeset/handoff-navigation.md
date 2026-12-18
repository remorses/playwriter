---
'playwriter': patch
---

Fix `waitForHandoff()` hanging when a sign-in redirect removes the card. A pending wait now returns when the tab loads a new document. Check the destination to confirm the step succeeded.
