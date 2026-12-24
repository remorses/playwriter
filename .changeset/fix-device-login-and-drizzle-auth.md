---
'playwriter': patch
---

Fix `playwriter cloud login` device polling backoff and cloud auth handling.

- Add 5 seconds to all subsequent polling intervals when the server returns `slow_down` (RFC 8628), stop polling past expiration, and report transport failures cleanly.
- Restrict cloud device authorization to the `playwriter-cli` client, preserve safe `callbackURL` redirects on `/login`, and validate sessions authoritatively on `/login` and `/device`.
- Upgrade the cloud auth and D1 database stack to Drizzle ORM/Kit `1.0.0-rc.6` and Better Auth `1.7.32` with `@better-auth/drizzle-adapter/relations-v2`.
