---
type: fixed
bump: patch
---

Preserve the context-filtered transcript count and digest when persisting turn anchors so extensions that strip internal custom messages via pi.on('context') (such as remote-pi) do not trigger false replay refusals on subsequent turns.
