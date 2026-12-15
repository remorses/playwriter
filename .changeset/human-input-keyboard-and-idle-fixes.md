---
'playwriter': patch
---

**Humanized input now holds keys and idle drift cancels cleanly**:

- Key dwell targets 35-85 ms before release, with skewed 50-180 ms key-down interval targets and an 8-26 ms flight gap target between keys.
- Mouse paths and click aim use whole CSS pixels.
- Idle drift stops when its Playwright client disconnects, the tab URL changes, or the target crashes. It also stops rearming after cancellation.
- Idle drift tracks the CDP button bitmask, so releasing one button does not restart drift while another button is held.
- A pending viewport request no longer blocks queued input after idle drift is cancelled.
- Scroll-into-view picks its goal once, so the stall check works and does not send extra wheel flicks.
