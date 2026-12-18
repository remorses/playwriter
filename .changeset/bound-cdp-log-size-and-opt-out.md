---
"playwriter": patch
---

Bound per-entry CDP log serialization size (`PLAYWRITER_CDP_LOG_MAX_ENTRY_BYTES`, default 32 KiB) and total file size (`PLAYWRITER_CDP_LOG_MAX_BYTES`, default 10 MiB) to prevent multi-megabyte `Accessibility.getFullAXTree` / `DOM` responses from bloating `cdp.jsonl`, filter `NOISY_LOG_EVENTS` consistently for `to-playwright` entries, and add `PLAYWRITER_CDP_LOG=0` to disable CDP logging.
