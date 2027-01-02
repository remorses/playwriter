---
'playwriter': patch
---

**The MCP starts when its remote relay (`PLAYWRITER_HOST`) is down.** Before, it exited at startup, and MCP clients do not restart it, so the session had no Playwriter tools even after the machine running Chrome came back. Tools now report that the relay cannot be reached while it is down and work as soon as it answers.
