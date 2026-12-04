---
'playwriter': minor
---

`handoff` drops the `manual` option and `waitForHandoff` drops `until`. Every card has a Done button: `waitForHandoff` returns when the user presses it and throws when they close the card. It no longer polls the page.
