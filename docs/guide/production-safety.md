# Production safety

A connection tagged `prod` is read-only, asks you to prove you are the owner of the computer before it opens, and closes after 15 minutes without use. These rules are enforced in the app's backend, not only in the UI.

![A production connection, read-only](/screenshots/connection-prod.png)

## What changes for a production connection

| Rule | Detail |
|---|---|
| Owner check before connecting | Touch ID on macOS, Windows Hello on Windows, your password through polkit on Linux. A passed check is reused for 5 minutes when opening production connections. Where no check is available, production connections are refused. |
| Read-only | Each engine enforces it with its own mechanism, such as read-only transactions on PostgreSQL, a read-only file open on SQLite, and a command allowlist on Redis. Editing, import and other writes are disabled. |
| Idle close | The backend closes a production session after 15 minutes without use, together with its live views. |
| No history on disk | Queries run on production are kept in memory only and never written to the history file. |

## Unlock writes for a session

When you have to change production data, click **Unlock writes** in the read-only badge. Vaaradhi asks for the owner check again, every time; an earlier check is never reused for this. Writes stay allowed on that session for 15 minutes, with a countdown in the badge, and then the session is read-only again.

## Confirmation for destructive statements

On any connection that can write, production or not, these statements are refused until you confirm them in a dialog:

- SQL: `DROP`, `TRUNCATE`, `ALTER`, `GRANT`, `REVOKE`, and `UPDATE` or `DELETE` without a `WHERE` clause (also when they follow a `WITH`).
- Redis: `FLUSHALL`, `FLUSHDB`, `SHUTDOWN`, `CONFIG`, `REPLICAOF` / `SLAVEOF`, `SWAPDB`, `DEBUG`, `SCRIPT`, `FUNCTION`, `CLUSTER`, `FAILOVER`, `MIGRATE`, `ACL` and `MODULE`.

The check reads the statement's structure, so `select 'DROP TABLE x'` or a commented-out `DROP` does not trigger it.

For why production works this way, see the decision record [Production is read-only](../decisions/0003-production-read-only).
