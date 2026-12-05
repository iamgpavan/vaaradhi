# Architecture

## Layers

```
React UI ──IPC──▶ commands.rs ──▶ session.rs ──▶ dyn Driver ──▶ database
 (capability        (Tauri commands:   (one actor thread    (one module per
  registry,          profiles, secrets, per connection:      engine: pg, mysql_db,
  SessionClient)     tunnels, history)  cancel, guard,       sqlite, redis, mongo)
                                        timeouts)
```

| Layer | Owns | Must not |
|---|---|---|
| UI (`src/`) | Rendering, the per-engine capability registry (`types.ts` `ENGINES`), reconnect | Branch on engine names; see secrets |
| Commands (`commands.rs`) | Profiles, Keychain lookups, shared SSH tunnels, session registry, history | Know engine protocols |
| Session (`session.rs`) | One connection's lifecycle: serialising ops, cancel, timeouts, the confirmation guard | Know which engine it holds |
| Driver (`engine/*`) | Wire protocol, the engine's operations, **read-only enforcement** | Touch the Keychain or UI state |

## Decisions

**Driver interface (`engine/driver.rs`).** Every engine implements one trait:
`server`, `database`, `danger`, `canceller`, `call`, `use_database`. Each driver
parses its own operations from the request JSON, so a new engine adds its own ops
without editing shared enums. Relational engines share `SqlOp`.
*Why:* adding an engine used to touch ~35 match arms across the backend.

**Static registry, no plugins.** `engine::connect` is the only `match` on the
engine. Dynamic loading would add an attack surface for no current need.

**Safety stays split in two, on purpose.**
- *Read-only* is enforced inside each driver, using the engine's own mechanism
  (`BEGIN READ ONLY`, read-only file open, command allowlists). The session cannot
  do this generically.
- *Destructive-statement confirmation* is applied centrally by the session to every
  `query` op, using the driver's `danger` rules, so a driver cannot forget it.

**Cancellation is a strategy the driver declares** (`Canceller`): server-side
cancel (Postgres), local interrupt (SQLite), or abort, which marks the session
broken when the wire protocol may be left mid-reply (Redis, MySQL).

**One actor thread per session.** Each session runs on a single-threaded runtime,
so a panic or hang in one driver cannot affect other connections, and drivers
need not be `Send`.

**Live views are pushed, not polled (`engine/redis_live.rs`).** Redis stream
tail, Pub/Sub and key watch are opt-in. Each subscription gets its own
connection on its own thread (a subscribed connection cannot run other
commands), reuses the server's shared SSH tunnel, and sends only fixed read
commands with user input as arguments, so read-only stays read-only. Events
reach the UI over a Tauri `Channel`: a 1000-entry drop-oldest ring flushed every
200 ms, with a dropped count. Key watch uses keyspace notifications only when the
server already emits them (read with `CONFIG GET`, never `CONFIG SET`), else polls
the one key every 2 s. `MONITOR` is not offered. Subscriptions stop on
`live_stop`, when their session closes or is lost, or when the UI side goes away;
the UI (`live.ts` `useLive`) stops them on pause, unmount and reconnect.
*Why:* live data without load on the server or the webview.

**Contract tests (`contract_tests.rs`).** Every driver must pass the same checks:
unknown ops refused cleanly, read-only enforced by the driver itself, destructive
statements stopped on writable connections, the session stays usable after errors.

## Principles

- SOLID where it pays: one responsibility per layer, open for new engines without
  edits to the session, small interfaces.
- YAGNI: no plugin system, no dependency-injection framework, no abstractions with
  a single caller. Add them when a second real use appears.
- Security first: see the [security model](../security/) and the [threat model](../security/threat-model).
