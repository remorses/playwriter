---
'playwriter': patch
---

Docs: `connectViaExtension()` and the skill now say to pass `patchright: true` when a script drives a production website where you are logged in with your own account.

```ts
await using connection = await connectViaExtension({ tabGroup: 'shop', patchright: true })
```
