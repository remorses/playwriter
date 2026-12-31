# Playwriter passkeys: page override with keys on disk (human)

- User, 2026-12-31: picked "A: page override", "Plain 0600 JSON", "Any site in enabled tabs" from the options. Earlier, 2026-12-14, the user rejected in-memory virtual authenticators: "what if i could lose the keys".
- `passkeys.enable({ page })` replaces `navigator.credentials.create/get` in that tab through a Playwright binding and init script. Node signs with P-256 keys in `~/.playwriter/passkeys.json` (0600).
- (agent) A new key is fsynced to disk before the site gets the public key. Keys are deleted only by `playwriter passkey delete`, never by a new registration for the same account. Every read-modify-write holds `passkeys.json.lock`, so the relay and the CLI never drop each other's keys.
- (agent) The origin comes from the Playwright frame, never from the page payload, and must equal `self.origin` read in an isolated world (sandboxed documents are opaque). rpId is checked with the public suffix list (`tldts`).
- (agent) Sign counter is always 0 and BE/BS flags are set, like synced passkeys. Attestation is `none` with a zero AAGUID. npm and webauthn.io (even with "Direct") accept it.
- (agent) Conditional (autofill) `get()` is answered after the first click or key press in the page, like picking a passkey from autofill, so a page load never signs in. passkey.org's "Sign in with passkey" button only uses a conditional request. `get()` with no stored key for the site and conditional `create()` (automatic upgrade) go to Chrome's native code. Cross-origin iframe `create()` is refused.
- Why: Chrome's WebAuthn rejects `create()` in background tabs ("page does not have focus"). The override never calls it, needs no extension change and selects Playwriter only in tabs the agent enabled.
- Lost: `chrome.webAuthenticationProxy` (takes every prompt of the profile, `create()` still needs a visible tab), CDP virtual authenticator (`create()` needs a visible tab), macOS credential provider app (steals focus). Sites can detect the override, and sites that require attestation reject it.
- Open: choosing an account when a site has several Playwriter passkeys and no allow list (the newest signs). Related origins (`/.well-known/webauthn`) are not supported.
- Lives in: `playwriter/src/passkeys.ts`, `playwriter/src/executor.ts` (`passkeys` global), `playwriter/src/cli.ts` (`passkey` commands).
