# Adding a database engine

Read [ARCHITECTURE.md](ARCHITECTURE.md) first. Touch points, in order:

## Backend (`src-tauri/src`)

1. **Profile:** add a variant to `profiles::Engine`, plus any validation rules.
2. **Driver:** create `engine/<name>.rs` with a struct implementing `engine::driver::Driver`:
   - `connect` over `engine::raw` (direct TCP or the SSH tunnel stream), or a
     `LocalForward` when the client library cannot take a custom stream.
   - Parse requests into your own `#[serde(tag = "op")]` enum with `parse_op`.
     Relational engines reuse `SqlOp` and `sqlgen` (implement `Dialect`).
   - **Read-only:** enforce it in the driver with the engine's own mechanism.
     Prefer server-enforced (read-only transactions, read-only users) over
     parsing; when you must parse, use an allowlist, never a denylist.
   - `danger`: return a reason for destructive statements (see `engine::danger`).
   - `canceller`: pick the right `Canceller`; set `breaks_session` if an abort can
     leave the protocol mid-reply.
   - Cap results with `MAX_ROWS` / `clip`, and map driver errors through
     `conn_err`, so secrets never reach the UI (the session also scrubs them).
3. **Register:** one line in `engine::connect`.
4. **Contract test:** add a `Case` in `contract_tests.rs` (a read, a write that
   read-only must refuse, and a destructive statement if the engine has free-form
   queries). Live servers go behind `#[ignore]`.

## Frontend (`src`)

5. **Registry:** add the engine to `Engine` and `ENGINES` in `types.ts`: label,
   data model, default port, capabilities, form hints.
6. **Icon:** add it to `ENGINE_ICON` in `ui.tsx` and an `.engine-<name>` colour in `styles.css`.
7. A new **data model** (not sql / keyvalue / document) also needs a workspace view.
   Engines that share an existing model reuse its view.

## Checks

```bash
cd src-tauri && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test
cargo test -- --ignored   # live, with the server running locally
npm test && npm run build
```
