# Processes take turns on a named session with `exclusive` (human asked)

- User, 2026-12-22: "implement exclusive support ... so that a tab can be shared between processes and they will wait. let's also log something when this waiting happens so that it's easy to debug what's happening"
- (agent) `connectViaExtension({ sessionName, idleTimeoutMs, exclusive, signal })`. The SDK opens `POST /cli/session/exclusive` before `session/new` and keeps it open until `close()`. The open request is the turn, so an exit, crash or kill passes it on with no lease or timeout.
- (agent) The relay keeps one FIFO queue per browser and name, and streams `{ ahead, holder, heldMs }` lines on each queue change and every 30s. The repeat keeps a long wait visible in the logs and keeps `fetch` under its 300s body timeout.
- (agent) No default wait limit: a holder may be slow for a good reason, and the log names it. `signal` covers scripts that want a limit, and stops mattering once connected so it cannot drop a held turn.
- Rejected: counting CDP clients as holders (needs a reservation timeout between `session/new` and the connect), holding the CDP WebSocket open while waiting (Playwright's connect timeout fires, and nothing can be logged), a fixed port or lock file per script (each script repeats it).
- Lost: a process that connects to the same name without `exclusive` does not wait. A relay restart drops the queue together with the sessions.
- Lives in: `playwriter/src/cdp-relay.ts` (`exclusiveQueues`), `playwriter/src/relay-client.ts` (`waitForExclusiveTurn`).
