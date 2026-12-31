---
'@xmorse/playwright-core': patch
'playwriter': patch
---

Fix exposed bindings failing with "Assertion error" when several Playwriter clients share a tab. A client that did not expose the binding now ignores the call before it checks the calling context, so it no longer rejects the page call before the owner answers.
