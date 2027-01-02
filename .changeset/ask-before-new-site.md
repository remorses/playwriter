---
'playwriter': minor
---

**Ask before agents use a new site.** Check this item in the Playwriter icon menu. Chrome then asks you before an agent opens a site, uses a tab that moved to a new site, or lists all tabs. You can allow until Chrome closes, allow until the tab closes, or deny. An answer covers one site and its `www.` name, so `google.com` does not allow `mail.google.com`. Closing the window blocks the action. The question opens only for an agent action: a tab that moved to a new site with no agent action is released without a question. An icon click, or a drag into the Playwriter tab group, allows the site of that tab. While this mode is on, `context.cookies()` returns only the cookies of allowed sites, and commands that clear the whole profile, `Storage` commands and Ghost Browser APIs are not available. Use "Forget site answers" in the same menu to ask again.

This is not a sandbox. A link in an allowed page loads the new site before Chrome asks. On an allowed site, agent code runs with your logins and can use other sites that the page embeds.
