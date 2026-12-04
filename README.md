# Vaaradhi (వారధి)

*Vaaradhi* is Telugu for **bridge**. A minimal, security-first desktop client for
**PostgreSQL**, **MySQL / MariaDB**, **SQLite**, **Redis** and **MongoDB**, with built-in SSH tunnels.

- Unlimited connections and tabs
- Credentials in the macOS Keychain, never on disk
- Production connections locked read-only
- No telemetry (update checks only if you turn them on)

> Status: beta (v0.1). macOS 12+. Docs: <https://iamgpavan.github.io/vaaradhi-releases/> · Install: [docs/INSTALL.md](docs/INSTALL.md) · Releasing: [docs/RELEASING.md](docs/RELEASING.md)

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

Architecture: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · Adding an engine: [docs/ADDING_A_DATABASE.md](docs/ADDING_A_DATABASE.md)

## Roadmap

See [docs/ROADMAP.md](docs/ROADMAP.md).

## Security

See [SECURITY.md](SECURITY.md).

## License

Apache License 2.0. Copyright 2026 Pavan Gattupalli. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
