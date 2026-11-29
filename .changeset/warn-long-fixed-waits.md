---
'playwriter': minor
---

Faster scraping and cart flows for agents. Execute now prints a `[WARNING]` when `waitForTimeout()` calls in one call add up to more than 3s, with the waits to use instead. The skill teaches waiting for text on unknown pages (`page.waitForFunction`, `getByText(regex).waitFor()`), `Promise.all([page.waitForResponse(...), click()])` around clicks, reading shop data from the site's own JSON (Shopify `/cart.js`, WooCommerce Store API), skipping images and fonts with `page.route`, and running known flows in one call with parallel tabs.
