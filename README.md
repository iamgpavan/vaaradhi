<p align="center">
  <a href="https://iamgpavan.github.io/vaaradhi/"><img src="docs/public/banner.png" alt="Vaaradhi: the database client that keeps production safe. PostgreSQL, MySQL / MariaDB, SQLite, Redis and MongoDB on macOS, Windows and Linux." width="100%"></a>
</p>

<p align="center">
  <a href="https://github.com/iamgpavan/vaaradhi-releases/releases"><img src="https://img.shields.io/github/v/release/iamgpavan/vaaradhi-releases?include_prereleases&label=release&color=7c6cf0" alt="Latest release"></a>
  <img src="https://img.shields.io/badge/platforms-macOS%20%C2%B7%20Windows%20%C2%B7%20Linux-555" alt="Platforms: macOS, Windows, Linux">
  <a href="https://github.com/iamgpavan/vaaradhi/actions/workflows/ci.yml"><img src="https://github.com/iamgpavan/vaaradhi/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://scorecard.dev/viewer/?uri=github.com/iamgpavan/vaaradhi"><img src="https://api.scorecard.dev/projects/github.com/iamgpavan/vaaradhi/badge" alt="OpenSSF Scorecard"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="License: Apache-2.0"></a>
</p>

<p align="center">
  <b><a href="#install">Download</a></b> &nbsp;·&nbsp;
  <b><a href="https://iamgpavan.github.io/vaaradhi/">Documentation</a></b> &nbsp;·&nbsp;
  <b><a href="https://iamgpavan.github.io/vaaradhi/security/">Security model</a></b> &nbsp;·&nbsp;
  <b><a href="CHANGELOG.md">Changelog</a></b>
</p>

<br>

<table>
  <tr>
    <td width="33%" valign="top">
      <h3>🔐 Passwords stay in the keychain</h3>
      <p>Stored only in the macOS Keychain, Windows Credential Manager or the Linux Secret Service. The UI can save a password but never read it back.</p>
    </td>
    <td width="33%" valign="top">
      <h3>🛡️ Production is read-only</h3>
      <p>Connections tagged <code>prod</code> are read-only in the back end, ask for Touch ID, Windows Hello or your password, and close after 15 idle minutes.</p>
    </td>
    <td width="33%" valign="top">
      <h3>🙈 No telemetry</h3>
      <p>Nothing leaves your computer except connections to your own servers. Query history is encrypted, and production queries never reach it.</p>
    </td>
  </tr>
</table>

<p align="center">
  <a href="#see-it-in-action">Demo</a> ·
  <a href="#why-vaaradhi">Why</a> ·
  <a href="#one-window-five-databases">Databases</a> ·
  <a href="#production-safety">Production safety</a> ·
  <a href="#privacy-and-security">Privacy</a> ·
  <a href="#install">Install</a> ·
  <a href="#keyboard-first">Shortcuts</a> ·
  <a href="#how-it-works">Architecture</a> ·
  <a href="#roadmap">Roadmap</a> ·
  <a href="#faq">FAQ</a>
</p>

## See it in action

<p align="center">
  <img src="docs/public/demo/vaaradhi-demo.gif" alt="Demo: a schema diagram, a query, a Redis stream and MongoDB documents" width="100%">
  <br><sub>Made-up data from the <a href="scripts/demo/README.md">demo setup</a>. <a href="docs/public/demo/vaaradhi-demo.mp4">Watch the full video with sound</a>.</sub>
</p>

## Why Vaaradhi

Database clients hold the keys to your most sensitive systems, yet most of them keep passwords in config files, run every statement you type, and send usage data home. Vaaradhi starts from the opposite end:

- **A desktop app that is safe to leave open.** Production sessions close on their own after 15 idle minutes, and reopening one asks for your fingerprint, face or password.
- **A wrong-tab `DELETE` should not reach production.** Production is read-only in the back end, not just greyed out in the UI, and writes need a deliberate, time-limited unlock.
- **Your queries are your business.** No telemetry, no account, no cloud sync. History stays on your computer, encrypted.
- **One tool instead of five.** SQL, Redis and MongoDB share one window, one set of shortcuts and one SSH tunnel per server.
- **Open source and auditable.** Apache-2.0, with releases built in public CI and shipped with checksums, SBOMs and build provenance you can verify.

*Vaaradhi* (వారధి) is Telugu for **bridge**: a bridge between you and your data that doesn't let anything fall off the side.

## One window, five databases

### PostgreSQL, MySQL / MariaDB and SQLite

<table>
  <tr>
    <td width="50%"><img src="docs/public/screenshots/postgres-table.png" alt="Table browsing"></td>
    <td width="50%"><img src="docs/public/screenshots/postgres-explain.png" alt="EXPLAIN plan"></td>
  </tr>
</table>

- **Browse tables** in a virtualised grid with server-side sorting, paging and a filter bar that builds a parameterised `WHERE` for you. Structure view and a row details panel included.
- **Write queries** in an editor with syntax highlighting, schema autocomplete, formatting (⌘⇧F), query parameters (`:name`, `$1`, `?`), several result sets per run, `EXPLAIN` / `EXPLAIN ANALYZE`, and cancel (⌘.).
- **Keep your work:** encrypted history for 30 days, saved queries in folders, built-in snippets, and pinned results to compare before and after a change.
- **Edit data safely:** change cells, set NULL, add, duplicate or delete rows. Nothing is sent until you save, and you can review the exact SQL first. All changes run in one transaction.
- **Move data:** copy as TSV, CSV, JSON or Markdown; import CSV or JSON with a column mapping; stream whole results to CSV or JSON (up to 10 million rows).
- **See the schema:** ER diagrams laid out automatically, with focus on one table and its neighbours, exported as SVG or PNG.
- **Navigate fast:** every database on the server in one sidebar, ⌘K to jump to a database, ⌘P to open a table, colour-coded tabs per database.

### Redis

<table>
  <tr>
    <td width="50%"><img src="docs/public/screenshots/redis-sorted-set.png" alt="Redis sorted set"></td>
    <td width="50%"><img src="docs/public/screenshots/redis-stream.png" alt="Redis stream"></td>
  </tr>
</table>

- **Key tree** grouped by `:` namespaces, loaded with `SCAN` so a large keyspace never blocks the server.
- **Every type has its own view:** strings, hashes, lists, sets, sorted sets and streams, each paged with "Load more".
- **Edit in place** with compare-and-set (`WATCH` / `MULTI`), so you never overwrite a value that changed since you loaded it. Rename never replaces an existing key.
- **Live views:** follow a stream as entries arrive, subscribe to Pub/Sub channels and patterns, or watch keys change.
- **Console** for any command, with blocking or connection-breaking commands (`KEYS`, `MONITOR`, `SELECT`) refused and dangerous ones (`FLUSHALL`, `CONFIG`, `SHUTDOWN` and more) confirmed first.
- **Server insight:** memory, eviction policy, hit ratio, clients, biggest keys and the slow log with its real threshold.

### MongoDB

<table>
  <tr>
    <td width="50%"><img src="docs/public/screenshots/mongo-table.png" alt="MongoDB table view"></td>
    <td width="50%"><img src="docs/public/screenshots/mongo-json.png" alt="MongoDB JSON view"></td>
  </tr>
</table>

- **Three views of the same documents:** a table for scanning, Extended JSON for reading, and a tree for deeply nested data.
- **Query bar** with filter, sort and projection in shell syntax, plus an **aggregation builder** where every stage can be toggled and previewed. `$out` and `$merge` are refused, so an aggregation never writes.
- **Schema sampling** shows each field's types and how often it is present; indexes are listed per collection.
- **Edit documents** in place or in a JSON or mongosh-syntax editor, with compare-and-set on the loaded values and a transaction where the server supports one.
- **Connection strings:** paste `mongodb://` or `mongodb+srv://` and the password moves to the keychain automatically.

### Every engine

<table>
  <tr>
    <td width="50%"><img src="docs/public/screenshots/postgres-overview.png" alt="PostgreSQL overview"></td>
    <td width="50%"><img src="docs/public/screenshots/mysql-overview.png" alt="MySQL overview"></td>
  </tr>
</table>

- **Overview tab:** version, uptime, size, connections, largest tables or collections, active queries (stoppable on writable connections) and hints about unused or duplicate indexes. A snapshot on demand, never a background poller.
- **SSH tunnels** through a bastion with an SSH agent, a key file (OpenSSH or PuTTY `.ppk`) or a password. Host keys are checked against `~/.ssh/known_hosts` and Vaaradhi's own encrypted store.
- **TLS** verifies the certificate and host name by default, even through a tunnel.
- **Resilient:** dropped connections reopen on next use, and running queries can always be cancelled.
- **Comfortable:** light and dark themes, a glass or solid look, and a home screen with groups and favourites.

## Production safety

Tag a connection `prod` and Vaaradhi changes how it behaves. Every rule below is enforced in the Rust back end, so a bug or a compromised web view in the UI cannot switch it off.

```mermaid
flowchart LR
    A[Open a prod connection] --> B{Touch ID / Windows Hello / password}
    B -- refused --> X[Not opened]
    B -- passed --> C[Read-only session]
    C -- 15 min idle --> D[Closed by the back end]
    C -- Unlock writes --> E{Owner check again, every time}
    E -- passed --> F[Writable for 15 minutes]
    F -- time up --> C
```

| Rule | What it means |
|---|---|
| **Owner check** | Opening a production connection needs Touch ID, Windows Hello or your password (polkit on Linux). No check available means no production connection. |
| **Read-only** | Enforced by each engine's own mechanism: `BEGIN READ ONLY` on PostgreSQL, read-only transactions and an allowlist on MySQL, a read-only file on SQLite, a command allowlist on Redis, no write operations on MongoDB. |
| **Unlock writes** | A deliberate button, a fresh owner check every time, and a 15-minute window with a countdown. |
| **Idle close** | Production sessions close after 15 minutes without use, even if the app is left open. |
| **No disk history** | Production queries are kept in memory only, never in the history file. |
| **Destructive statements** | On every writable connection, `DROP`, `TRUNCATE`, `ALTER`, `GRANT`, `REVOKE`, `UPDATE` / `DELETE` without `WHERE`, `FLUSHALL`, `FLUSHDB` and similar ask for confirmation. The check understands quoting and comments, so `select 'DROP TABLE x'` is not flagged. |

## Privacy and security

| What | How it's protected |
|---|---|
| Database and SSH passwords | Only in the macOS Keychain, Windows Credential Manager or the Linux Secret Service. No IPC command returns a secret; the back end reads them just before connecting and holds them in buffers wiped after use. |
| Connection profiles | A `profiles.json` readable only by you, holding hosts, ports and users, never passwords. |
| Query history and saved queries | Encrypted with AES-256-GCM, key in the system keychain, kept 30 days. |
| Trusted SSH host keys | Encrypted store; your `~/.ssh/known_hosts` is read, never written. A changed key is refused until you verify both fingerprints. |
| Stored passwords and changed servers | A saved password is only sent to the exact server it was saved for. Change the host, port, user, TLS mode or tunnel, and you must type it again. |
| The app itself | Strict Content Security Policy, no remote code, a minimal permission set pinned by tests, no telemetry. The only optional network call is a daily update check that is off until you agree. |
| Supply chain | Locked dependencies, CI actions pinned to commits, `cargo-deny` and `npm audit` before every release, CodeQL and OpenSSF Scorecard, and immutable releases with `SHA256SUMS`, SBOMs and build provenance. |

Read the full [security model](https://iamgpavan.github.io/vaaradhi/security/) and [threat model](https://iamgpavan.github.io/vaaradhi/security/threat-model). Found a vulnerability? Please report it privately, see [SECURITY.md](SECURITY.md).

## Install

> [!NOTE]
> Vaaradhi is in beta, and the installers are not code-signed yet. The [install guide](https://iamgpavan.github.io/vaaradhi/guide/install) shows how to verify a download and open it on each system.

<details open>
<summary><b>macOS</b> (12 or later, Apple Silicon and Intel)</summary>

```bash
brew tap iamgpavan/vaaradhi && brew trust iamgpavan/vaaradhi
brew install vaaradhi
```

Or download the `.dmg` from the [releases page](https://github.com/iamgpavan/vaaradhi-releases/releases).
</details>

<details>
<summary><b>Windows</b> (64-bit)</summary>

Download the `.msi` or `-setup.exe` from the [releases page](https://github.com/iamgpavan/vaaradhi-releases/releases) and run it. SmartScreen warns on the first run because the installer is not signed yet: choose **More info**, then **Run anyway**. Production connections use Windows Hello.
</details>

<details>
<summary><b>Linux</b> (64-bit, Ubuntu 22.04 or newer)</summary>

Download the `.deb`, `.rpm` or `.AppImage` from the [releases page](https://github.com/iamgpavan/vaaradhi-releases/releases). On Debian or Ubuntu:

```bash
sudo apt install ./<downloaded-file>.deb
```

Passwords are stored through the Secret Service (GNOME Keyring or KWallet). The `.deb` and `.rpm` packages install the polkit policy that production connections need.
</details>

### Verify your download

Every release lists a `SHA256SUMS` file and a build provenance attestation. With the [GitHub CLI](https://cli.github.com/):

```bash
shasum -a 256 -c SHA256SUMS --ignore-missing          # macOS (sha256sum on Linux)
gh attestation verify <installer> --repo iamgpavan/vaaradhi
```

The second command proves the file was built by this repository's release workflow from public source.

<details>
<summary><b>Build from source</b></summary>

You need Rust (stable), Node 22 or later, and the [system packages for Tauri](https://iamgpavan.github.io/vaaradhi/contributing/#requirements).

```bash
git clone https://github.com/iamgpavan/vaaradhi.git && cd vaaradhi
npm install
npm run tauri dev
```
</details>

## Keyboard first

| Keys | Action | Keys | Action |
|---|---|---|---|
| ⌘N | New connection | ⌘↵ | Run statement or selection |
| ⌘K | Jump to a database | ⌘⇧↵ | Run all |
| ⌘P | Open a table | ⌘E | Explain |
| ⌘T | New tab or query | ⌘. | Cancel the running query |
| ⌘1 to ⌘9 | Switch connection | ⌘⇧F | Format SQL |
| ⌘S | Save staged edits | ⌘/ | Show every shortcut |

On Windows and Linux, use Ctrl instead of ⌘. The [full list](https://iamgpavan.github.io/vaaradhi/guide/shortcuts) is in the docs.

## How it works

Vaaradhi is a [Tauri 2](https://v2.tauri.app/) app. The React interface only renders and asks; the Rust back end owns every connection, secret and safety rule.

```mermaid
flowchart LR
    UI["React UI<br/>(renders, never sees secrets)"] -- IPC --> CMD["Commands<br/>profiles, keychain, SSH tunnels"]
    CMD --> SES["Session actor<br/>cancel, timeouts, confirmation guard"]
    SES --> DRV["Driver per engine<br/>wire protocol, read-only enforcement"]
    DRV --> DB[(Your database)]
    CMD -.-> KC[["System keychain"]]
```

Each engine is one driver behind a shared interface, so adding a database touches one module and the capability registry, not the whole app. Read the [architecture](https://iamgpavan.github.io/vaaradhi/contributing/architecture) and the guide to [adding a database](https://iamgpavan.github.io/vaaradhi/contributing/adding-a-database).

## Roadmap

- **Next:** signed and notarised builds, in-app updates, and more hardening and live tests for MySQL / MariaDB.
- **More engines** under consideration: ClickHouse, SQL Server, Elasticsearch / OpenSearch, DynamoDB and Cassandra.
- **Kafka** is on hold until its Rust client can decode broker replies safely; the [decision record](https://iamgpavan.github.io/vaaradhi/decisions/0005-kafka-deferred) explains why.

The full plan lives in the [roadmap](https://iamgpavan.github.io/vaaradhi/contributing/roadmap). Ideas are welcome as [feature requests](https://github.com/iamgpavan/vaaradhi/issues/new/choose).

## FAQ

<details>
<summary><b>Is it free?</b></summary>

Yes. Vaaradhi is open source under the Apache License 2.0, with no paid tier, account or connection limit.
</details>

<details>
<summary><b>Why does my system warn me when I first open it?</b></summary>

The beta builds are not code-signed yet. Verify the download with `SHA256SUMS` or `gh attestation verify`, then follow the [first-launch steps](https://iamgpavan.github.io/vaaradhi/guide/install) for your system. Homebrew handles this for you on macOS.
</details>

<details>
<summary><b>Can I write to production at all?</b></summary>

Yes, on purpose: click **Unlock writes**, pass the owner check, and the session accepts writes for 15 minutes. Destructive statements still ask for confirmation.
</details>

<details>
<summary><b>Does Vaaradhi send anything to the internet?</b></summary>

Only connections to the servers you configure. The optional update check fetches the public release list from GitHub once a day, sends nothing about you, and stays off until you agree to it.
</details>

<details>
<summary><b>Can I try it without touching my real databases?</b></summary>

Yes. The [demo setup](scripts/demo/README.md) starts seeded PostgreSQL, MySQL, Redis and MongoDB containers with made-up data, and runs a build with its own data folder and keychain entries.
</details>

<details>
<summary><b>How do I report a bug or suggest a feature?</b></summary>

Open an [issue](https://github.com/iamgpavan/vaaradhi/issues/new/choose). Never paste passwords, connection strings or production data. Security problems go to [private reporting](https://github.com/iamgpavan/vaaradhi/security/advisories/new) instead.
</details>

## Contributing

Bug fixes, docs, tests and new engines are all welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md) and the [develop and test](https://iamgpavan.github.io/vaaradhi/contributing/) guide; settled design choices are in the [decision records](https://iamgpavan.github.io/vaaradhi/decisions/). Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).

<br>

<p align="center">
  <img src="docs/public/logo.png" alt="" width="48"><br>
  <sub>Built with Rust, Tauri and React · Apache-2.0 · <i>Vaaradhi</i> (వారధి) means <b>bridge</b></sub>
</p>
