# Vaaradhi (వారధి)

*Vaaradhi* is Telugu for **bridge**. A minimal, security-first desktop client for
**PostgreSQL**, **Redis** and **MongoDB**, with built-in SSH tunnels.

- Unlimited connections and tabs
- Credentials in the macOS Keychain, never on disk
- Production connections locked read-only
- No telemetry

> Status: early development (v0.1). macOS first.

## Develop

Requirements: Rust (stable), Node 22+, Xcode Command Line Tools.

```bash
npm install
npm run tauri dev      # run the app
npm run tauri build    # produce .app / .dmg
```

Checks:

```bash
npm run build
cd src-tauri && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test
```

## Roadmap

| Phase | Scope |
|---|---|
| 0 | Hardened scaffold, Keychain secrets, connection profiles ✅ |
| 1 | SSH tunnel (known_hosts, agent/key/password), PostgreSQL browser + SQL editor |
| 2 | Redis key browser (SCAN-based), typed viewers, console |
| 3 | MongoDB collections, find/aggregate editor |
| 4 | Safety: write unlock, query history, Touch ID on connect |
| 5 | Signed + notarized builds, auto-update |

## Security

See [SECURITY.md](SECURITY.md).

## License

MIT
