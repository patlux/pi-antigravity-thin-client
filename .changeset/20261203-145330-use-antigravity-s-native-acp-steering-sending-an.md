---
type: changed
bump: patch
---

Use Antigravity's native ACP steering (sending another session/prompt without session/cancel) when pressing Enter during a running turn, removing the deferred-message toast and yielding quiet background-waiting turns cleanly so steering matches standard Pi while keeping background tasks and subagents running.
