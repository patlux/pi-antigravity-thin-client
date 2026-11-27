---
type: fixed
bump: patch
---

Continue conversations after idle release or a Pi restart under Bun by reading cleanly closed WAL SQLite conversation databases with mode=ro&immutable=1 when no -wal file exists, instead of failing with SQLITE_CANTOPEN and refusing to replay.
