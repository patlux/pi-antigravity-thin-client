---
type: fixed
bump: patch
---

Warn at session start and in /agy status when antigravity.json is not valid JSON, instead of silently using the defaults (for example sandbox off). /agy agent-mode no longer overwrites such a file and its other settings; it changes the mode for the session and says that it was not saved.
