---
type: fixed
bump: patch
---

Forward PI_SESSION_ID, PI_SESSION_FILE (when persistent), and PI_PROVIDER into agy acp's environment so Antigravity's shell tool sees the active Pi session, strip inherited parent PI_* session variables, and replace the pooled agy acp process when Pi switches sessions (/new, /resume, /fork, or /agy sessions).
