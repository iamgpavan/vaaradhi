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
| MITM on SSH | Strict known_hosts verification, no auto-accept |
| MITM on DB connection | TLS `require` by default; `verify-full` available |
| SQL injection via table filters | Values are bound parameters; columns validated against the catalog and quoted; table browsing always runs in `BEGIN READ ONLY` |
| Raw `WHERE` / ad-hoc SQL on read-only connections | Single prepared statement (no smuggled statements) inside a read-only transaction; writes are rejected by Postgres. Side-effecting functions that are not writes (e.g. `pg_terminate_backend`) are limited only by the DB user's privileges — use least-privilege users for prod |
| Writes through Mongo aggregation | `$out` / `$merge` rejected anywhere in the pipeline (including nested `$facet` / `$lookup`) before it is sent |
| Redis commands that block or bypass state | `KEYS`, `MONITOR`, pub/sub, blocking pops and console `SELECT` are refused; read-only profiles use an allowlist |
| Writes on read-only MySQL / MariaDB | Session `READ ONLY`, each run in `START TRANSACTION READ ONLY … ROLLBACK`, one statement per run, and statements that change session/transaction state or run DDL (`SET`, `COMMIT`, `CREATE`, `LOAD`, `CALL`, …) refused before sending |
| Writes on read-only SQLite | File opened with `SQLITE_OPEN_READ_ONLY` plus `PRAGMA query_only`; files are never created and directories are rejected |
| Query text leaking to disk | Open tabs are remembered (database, table) but query text never is |
| Accidental write / DROP on production | Prod forced read-only; write unlock is explicit and per session (planned) |
| Known advisory RUSTSEC-2023-0071 (`rsa` Marvin timing) | Reachable only when signing SSH user auth with an RSA key (local, once per connection). Prefer Ed25519 keys or the SSH agent. Tracked as a documented exception in `deny.toml` until upstream ships a fix |
| Malicious dependency | Lockfiles, cargo/npm audit in CI, Dependabot, minimal dependency set |
| Another local user reads profiles | 0700 dir / 0600 file permissions |
| Stolen laptop | Relies on FileVault + Keychain lock; app can require Touch ID on connect (planned) |

## Out of scope

- An attacker with code execution as the same macOS user (they can read the Keychain via prompts and the user's SSH keys).
