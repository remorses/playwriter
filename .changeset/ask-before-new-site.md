---
'playwriter': minor
---

**Ask before agents use a new site.** Check this item in the Playwriter icon menu. Chrome then asks you before an agent opens a site, uses a tab that moved to a new site, or lists all tabs. You can allow until the tab closes, allow until Chrome closes, or deny. Closing the window blocks the action. The question opens only for an agent action: a tab that moved to a new site with no agent action is released without a question. While this mode is on, whole-profile cookie commands, `Storage` commands and Ghost Browser APIs are not available. Use "Forget site answers" in the same menu to ask again.

This is not a sandbox. A link in an allowed page loads the new site before Chrome asks. On an allowed site, agent code runs with your logins and can use other sites that the page embeds.
