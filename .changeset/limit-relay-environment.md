---
'playwriter': patch
---

The background relay no longer keeps the whole environment of the command that first started it. It gets only what it, headless Chrome and ffmpeg need: `PLAYWRITER_*`, `DO_NOT_TRACK`, `PATH`, home and temporary folders, locale, display, proxy, certificate and runtime variables. API keys and tokens of that command, `PLAYWRITER_API_KEY` included, no longer reach the relay or the code other clients run in it.

Code passed to `playwriter -e` or the MCP `execute` tool can no longer read other variables from `process.env`. Let your shell put the value in the code, or start the relay yourself with `playwriter serve --host 127.0.0.1`, which keeps the full environment. SDK scripts are not affected.
