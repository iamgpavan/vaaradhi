<div align="center">

<img src="docs/public/logo.png" alt="Vaaradhi logo" width="112" height="112">

# Vaaradhi

**A security-first desktop client for PostgreSQL, MySQL / MariaDB, SQLite, Redis and MongoDB.**

[![CI](https://github.com/iamgpavan/vaaradhi/actions/workflows/ci.yml/badge.svg)](https://github.com/iamgpavan/vaaradhi/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/iamgpavan/vaaradhi-releases?include_prereleases&label=release)](https://github.com/iamgpavan/vaaradhi-releases/releases)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/iamgpavan/vaaradhi/badge)](https://scorecard.dev/viewer/?uri=github.com/iamgpavan/vaaradhi)

[Install](#install) · [Documentation](https://iamgpavan.github.io/vaaradhi/) · [Security model](https://iamgpavan.github.io/vaaradhi/security/) · [Changelog](CHANGELOG.md)

<img src="docs/public/demo/vaaradhi-demo.gif" alt="Vaaradhi demo: browsing a PostgreSQL table, running a query, a Redis stream and MongoDB documents" width="880">

</div>

*Vaaradhi* (వారధి) is Telugu for **bridge**. It connects you to your databases, through SSH tunnels when needed, while keeping passwords in the system keychain and production connections read-only. It runs on macOS, Windows and Linux.

> [!NOTE]
> Vaaradhi is in beta (v0.1). Installers are not code-signed yet, so the first launch shows a system warning; the [install guide](https://iamgpavan.github.io/vaaradhi/guide/install) explains how to verify the download and open it.

## Features

- **Five engines, one window.** PostgreSQL, MySQL / MariaDB, SQLite, Redis and MongoDB, with unlimited connections and tabs, and shared SSH tunnels with host key checks.
- **SQL.** Table browsing with server-side filters and sorting, a query editor with schema autocomplete, explain, query parameters, saved queries, and an ER diagram.
- **Edit with a safety net.** Grid edits are staged and saved in one transaction after an optional SQL review. MongoDB documents and Redis keys of every type are edited in place, with compare-and-set so a concurrent change is never overwritten.
- **Redis live views.** Stream tail, Pub/Sub, and key watch.
- **MongoDB.** Table, JSON and tree views, an aggregation builder, schema sampling and indexes.
- **Import and export.** CSV and JSON import; whole results streamed to CSV or JSON.
- **Overview per server.** Version, size, connections, largest tables, active queries, and hints about unused or duplicate indexes.

## Security

| Area | Protection |
|---|---|
| Passwords | Only in the macOS Keychain, Windows Credential Manager or the Linux Secret Service. The UI can store a password but never read it back. |
| Production | Connections tagged `prod` are read-only in the back end, ask for Touch ID, Windows Hello or your password before opening, and close after 15 idle minutes. |
| Destructive statements | `DROP`, `TRUNCATE`, `ALTER`, `UPDATE` / `DELETE` without `WHERE`, `FLUSHALL` and similar ask for confirmation first. |
| Privacy | No telemetry. Query history is encrypted on disk, and production queries never reach it. |
| Supply chain | CI actions pinned to commits, `cargo-deny` and `npm audit` before every release, and `SHA256SUMS`, SBOMs and build provenance attestations on releases. |

Details are in the [security model](https://iamgpavan.github.io/vaaradhi/security/) and the [threat model](https://iamgpavan.github.io/vaaradhi/security/threat-model). To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Install

**macOS** with Homebrew:

```bash
brew tap iamgpavan/vaaradhi
brew trust iamgpavan/vaaradhi
brew install vaaradhi
```

**macOS, Windows and Linux** by hand: download the `.dmg`, `.msi` / `-setup.exe`, or `.deb` / `.rpm` / `.AppImage` from the [releases page](https://github.com/iamgpavan/vaaradhi-releases/releases), and check it against `SHA256SUMS`.

The [install guide](https://iamgpavan.github.io/vaaradhi/guide/install) covers requirements, verification and the first launch on each system.

## Build from source

You need Rust (stable) and Node 22 or later, plus the [system dependencies for Tauri](https://iamgpavan.github.io/vaaradhi/contributing/#requirements).

```bash
git clone https://github.com/iamgpavan/vaaradhi.git
cd vaaradhi
npm install
npm run tauri dev      # run with hot reload
npm run tauri build    # build installers for this system
```

> [!TIP]
> To try Vaaradhi without touching your own connections, run the [demo setup](scripts/demo/README.md): seeded servers with made-up data and a build with its own data folder.

## Learn more

- [User guide](https://iamgpavan.github.io/vaaradhi/guide/install): connections, production safety, each engine, shortcuts and troubleshooting.
- [Develop and test](https://iamgpavan.github.io/vaaradhi/contributing/), [architecture](https://iamgpavan.github.io/vaaradhi/contributing/architecture) and [adding a database](https://iamgpavan.github.io/vaaradhi/contributing/adding-a-database).
- [Roadmap](https://iamgpavan.github.io/vaaradhi/contributing/roadmap) and [decision records](https://iamgpavan.github.io/vaaradhi/decisions/).
