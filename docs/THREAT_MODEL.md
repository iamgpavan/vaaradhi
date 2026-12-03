# Threat model

## Assets

| Asset | Where it lives |
|---|---|
| DB / SSH passwords, key passphrases | macOS Keychain only |
| SSH private keys | User's own files (e.g. `~/.ssh`); Vaaradhi stores only the path |
| Connection metadata | `~/Library/Application Support/com.vaaradhi.app/profiles.json` (0600) |
| Query results | Memory only; never persisted unless the user exports |

## Threats and mitigations

| Threat | Mitigation |
|---|---|
| Malicious content in query results (XSS into webview) | React escaping, no `dangerouslySetInnerHTML`, strict CSP, no remote origins |
| Compromised webview calls backend to exfiltrate secrets | No command returns secrets; capability allowlist; backend validates every input |
| Secrets leaked via logs / crash reports | No secret or query logging; generic IPC errors; no telemetry |
| MITM on SSH | Strict known_hosts verification, no auto-accept. A changed host key is refused; replacing it needs both fingerprints shown, an explicit "I verified" confirmation, and owner authentication (Touch ID / password) every time. Only Vaaradhi's own trusted-host store is written (encrypted, Keychain key; a tampered store is refused, fail closed), never `~/.ssh/known_hosts`; a replacement overrides only the exact `~/.ssh` key it was approved against, so a key later rotated there (e.g. after a host-key leak) takes precedence again |
| MITM on DB connection | New profiles default to `verify-full`; the form warns that `require` (encrypt, no certificate check) lets an on-path attacker impersonate the server and capture the password. Through SSH, `verify-full` still checks the real host name: MySQL via a TLS host-name override, MongoDB by having the forwarder run TLS itself |
| Another local process / user rides an open SSH forward | Loopback forwards (MySQL, MongoDB) relay only connections whose other end is a socket owned by Vaaradhi; anything else is dropped |
| Compromised webview uses "Test connection" to guess passwords | `test_connection` is limited to 10 attempts per minute |
| Compromised webview redirects a saved profile to its own server to receive the stored password | `test_connection` reuses Keychain secrets only when the endpoint they were saved for is unchanged: the DB password needs the same engine, host, port, user, TLS mode and SSH hop; SSH secrets need the same SSH host, port and user. Otherwise the password must be typed |
| Driver copies of passwords | MongoDB and MySQL drivers take the password as a plain `String`, which is not zeroized; accepted driver limitation |
| SQL injection via table filters | Values are bound parameters; columns validated against the catalog and quoted; table browsing always runs in `BEGIN READ ONLY` |
| Injection or wrong-row writes via grid edits (`applyEdits`) | The UI sends column names and text values, never SQL. Columns are validated against the catalog and quoted; values are bound (cast to the column type on Postgres), NULL is the only literal. Rows are addressed only by the full primary key read from the catalog (tables without one cannot be edited). A batch runs in one transaction and every update/delete must match exactly one row, or nothing is saved. Read-only and locked production sessions are refused in the backend; saves are never retried automatically after a reconnect. The UI blocks values clipped for display and binary columns, which would not round-trip |
| Session state set from a query tab (Postgres `search_path`) | Schema names must exist in `pg_namespace`, are quoted, and passed as one bound value to `set_config`; nothing else about the session can be changed this way |
| Raw `WHERE` / ad-hoc SQL on read-only connections | Single prepared statement (no smuggled statements) inside a read-only transaction; writes are rejected by Postgres. Side-effecting functions that are not writes (e.g. `pg_terminate_backend`) are limited only by the DB user's privileges — use least-privilege users for prod |
| Writes through Mongo aggregation | `$out` / `$merge` rejected anywhere in the pipeline (including nested `$facet` / `$lookup`) before it is sent |
| Mongo document edits (`applyEdits`) | Writable sessions only (read-only and locked production sessions are refused in the backend). No free-form commands: the UI sends an `_id`, top-level field paths and extended-JSON values; paths with `$` segments, empty segments or `_id` are refused. Updates compare-and-set on the loaded values of the changed fields, so concurrent changes are reported, not overwritten. Batches are one transaction on replica sets / Atlas / sharded clusters; on standalone servers they stop at the first failure and report what was saved. Never retried automatically after a reconnect |
| Redis edits from the key view (`redisEdit`) | Writable sessions only (read-only and locked production sessions are refused in the backend). Structured actions on one key; values are sent as bulk strings, never as command text. Each change is `WATCH`, an exact-bytes check of the value the user saw, then `MULTI … EXEC`, so concurrent changes and values the UI only showed shortened or as lossy text are never overwritten. Rename never replaces an existing key (`RENAMENX`); create refuses existing keys; deletes and renames ask first. Never retried automatically after a reconnect |
| Redis commands that block or bypass state | `KEYS`, `MONITOR`, pub/sub, blocking pops and console `SELECT` are refused; read-only profiles use an allowlist |
| Writes on read-only MySQL / MariaDB | Session `READ ONLY`, each run in `START TRANSACTION READ ONLY … ROLLBACK`, one statement per run, and statements that change session/transaction state or run DDL (`SET`, `COMMIT`, `CREATE`, `LOAD`, `CALL`, …) refused before sending |
| Writes on read-only SQLite | File opened with `SQLITE_OPEN_READ_ONLY` plus `PRAGMA query_only`; files are never created and directories are rejected |
| Whole-result exports (`export_rows`) write query data to disk | Only into `~/Downloads`, under a sanitised name with a `.csv`/`.json` extension, never overwriting an existing file; a failed or cancelled export removes its partial file. Exports never write to the database, whatever the profile allows: Postgres runs one statement inside `BEGIN READ ONLY … ROLLBACK`, MySQL applies the read-only statement checks inside `START TRANSACTION READ ONLY`, SQLite accepts only a single `SELECT`/`WITH`/`VALUES` statement that SQLite itself reports as read-only, MongoDB only runs `find`. Exports from a production session need a fresh Touch ID / password check every time (never reused). Each export stops at 10 million rows or 2 GB and says so |
| Stopping other sessions' queries from the Overview (`killOperation`) | Writable sessions only, refused in the backend (production needs "Unlock writes", which needs Touch ID); the UI asks for confirmation each time and shows the query. Ids are parsed as numbers (or a `shard:number` MongoDB id) before use: Postgres binds the pid to `pg_cancel_backend` / `pg_terminate_backend`, MySQL formats `KILL [QUERY] n` from the parsed number, MongoDB sends `killOp`. What can be stopped is otherwise limited by the database user's privileges |
| Injection through query parameter values (`:name`, `$1`, `?`) | Placeholders are found by a scanner that skips strings, quoted names, comments, dollar quotes and casts. MySQL and SQLite bind values as real parameters. Postgres runs user SQL over the simple protocol (no parameters), so values become string literals with quotes doubled and a leading space (no `E''`/`U&''` prefix can attach), only while `standard_conforming_strings` is on (checked on every run), and only for a single statement. Values are never written to history or disk |
| Query text leaking to disk | Open tabs are remembered (database, table) but query text never is |
| Accidental write / DROP on production | Prod forced read-only. "Unlock writes" is per session: a fresh Touch ID / password check (never reused) opens a separate writable session that the backend closes after 15 minutes, after which the UI reconnects read-only. Unlock prompts are limited to 5 per minute; the destructive-statement guard still applies while unlocked |
| Malicious dependency | Lockfiles, cargo/npm audit in CI and as a gate before release signing, Dependabot, minimal dependency set |
| Another local user reads profiles | 0700 dir / 0600 file permissions |
| Stolen laptop / someone at an unlocked Mac | FileVault + Keychain lock; production secrets are read only after Touch ID (or the login password), reused for 5 minutes; production sessions close after 15 idle minutes in the backend |

## Out of scope

- An attacker with code execution as the same macOS user (they can read the Keychain via prompts and the user's SSH keys).
