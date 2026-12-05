# 0001 Tauri 2 with a Rust back end

**Status:** Accepted. Recorded 2026-12-05 for a decision made when the project started.

## Context

A database client holds passwords and production access. The part that touches them must be small, memory-safe and separate from the part that renders untrusted data such as query results and document contents.

## Decision

Build the app with [Tauri 2](https://v2.tauri.app/). The Rust back end owns connections, secrets, SSH tunnels and every safety rule; the React front end renders and sends requests over IPC. The front end never receives a secret.

## Consequences

- Secrets and enforcement live in Rust, where buffers holding secrets are wiped on drop and the web view cannot reach them (see the [security model](../security/)).
- The web view is locked down with a strict CSP, frozen prototypes and a capability allowlist checked by a test.
- The app uses the system web view (WebKit on macOS and Linux, WebView2 on Windows), so rendering can differ between systems and each needs testing.
- Contributors need both Rust and TypeScript.
