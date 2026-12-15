---
'playwriter': patch
---

**Patchright sessions now move the real mouse while idle**: after humanized input stops for 3-7s, the relay sends a few small curved `Input.dispatchMouseEvent` moves near the last pointer position. Idle moves stay inside the viewport, share the action queue, cancel immediately when new input arrives, and never run while a mouse button is held. They stop when the tab detaches.

```ts
// After page.click('#go') with --patchright, no further code needed:
// 3-7 seconds later the pointer drifts a few pixels and settles again.
```
