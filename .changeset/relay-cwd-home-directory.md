---
'playwriter': patch
---

**Relay no longer hangs after its start folder is deleted**: the CLI and MCP now start the relay in the home directory instead of the caller's folder. Before, a relay started from a git worktree that was later deleted could hang on a relative `screenshot({ path })`, and then every new session timed out. `screenshotWithAccessibilityLabels` now saves its png in the session's `./tmp` folder instead of the relay's. Sessions without a usable cwd get fs access to temp folders only, as their warning already said.

Fixes #156
