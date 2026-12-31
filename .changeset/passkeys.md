---
'playwriter': minor
---

Add Playwriter passkeys: agents can register and use passkeys with no dialog, Touch ID or focus change, also in background tabs. Keys are saved on disk before the site gets them.

```js
await passkeys.enable({ page: state.page })
await state.page.getByRole('button', { name: 'Add passkey' }).click()
```

Manage the keys with `playwriter passkey list`, `delete`, `export` and `import`. In an enabled tab, sign-in falls back to Chrome's own passkeys when Playwriter has no key for the site.
