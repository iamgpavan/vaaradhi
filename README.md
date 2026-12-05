<p align="center">
  <a href="https://iamgpavan.github.io/vaaradhi/"><img src="docs/public/banner.png" alt="Vaaradhi: the database client that keeps production safe. PostgreSQL, MySQL / MariaDB, SQLite, Redis and MongoDB on macOS, Windows and Linux." width="100%"></a>
</p>

<p align="center">
  <a href="https://github.com/iamgpavan/vaaradhi-releases/releases"><img src="https://img.shields.io/github/v/release/iamgpavan/vaaradhi-releases?include_prereleases&label=release&color=7c6cf0" alt="Latest release"></a>
  <img src="https://img.shields.io/badge/platforms-macOS%20%C2%B7%20Windows%20%C2%B7%20Linux-555" alt="Platforms: macOS, Windows, Linux">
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

## See it in action

<p align="center">
  <img src="docs/public/demo/vaaradhi-demo.gif" alt="Demo: browsing a PostgreSQL table, running a query, a Redis stream and MongoDB documents" width="100%">
  <br><sub>Made-up data from the <a href="scripts/demo/README.md">demo setup</a>. <a href="docs/public/demo/vaaradhi-demo.mp4">Watch the full video with sound</a>.</sub>
</p>

<table>
  <tr>
    <td width="50%"><img src="docs/public/screenshots/postgres-diagram.png" alt="Schema diagram"><p align="center"><b>Schema diagrams</b> with focus mode, exported as SVG or PNG</p></td>
    <td width="50%"><img src="docs/public/screenshots/postgres-edit-review.png" alt="Reviewing SQL before saving edits"><p align="center"><b>Edits staged</b> and saved in one transaction, after you review the SQL</p></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/public/screenshots/redis-live-tail.png" alt="Redis stream live tail"><p align="center"><b>Redis live views:</b> stream tail, Pub/Sub and key watch</p></td>
    <td width="50%"><img src="docs/public/screenshots/mongo-tree.png" alt="MongoDB tree view"><p align="center"><b>MongoDB</b> as a table, JSON or a tree, with an aggregation builder</p></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/public/screenshots/postgres-overview.png" alt="Server overview"><p align="center"><b>Server overview:</b> size, connections, active queries, index hints</p></td>
    <td width="50%"><img src="docs/public/screenshots/light-theme.png" alt="Light theme"><p align="center"><b>Light and dark</b> themes, with a glass or solid look</p></td>
  </tr>
</table>

## Features

| Area | What you get |
|---|---|
| **Connections** | Unlimited connections and tabs, shared SSH tunnels (agent, key file or password) with host key checks, TLS verified by default |
| **SQL** | Server-side filters and sorting, an editor with schema autocomplete, explain, parameters, saved queries and history, ⌘K and ⌘P navigation |
| **Editing** | Grid edits, MongoDB documents and Redis keys of every type, with compare-and-set so a concurrent change is never overwritten |
| **Data in and out** | Copy as TSV, CSV, JSON or Markdown; import CSV and JSON; stream whole results to CSV or JSON |
| **Safety net** | `DROP`, `TRUNCATE`, `UPDATE` or `DELETE` without `WHERE`, `FLUSHALL` and similar ask before they run, on every connection |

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

Download the `.msi` or `-setup.exe` from the [releases page](https://github.com/iamgpavan/vaaradhi-releases/releases) and run it.
</details>

<details>
<summary><b>Linux</b> (64-bit, Ubuntu 22.04 or newer)</summary>

Download the `.deb`, `.rpm` or `.AppImage` from the [releases page](https://github.com/iamgpavan/vaaradhi-releases/releases). On Debian or Ubuntu:

```bash
sudo apt install ./<downloaded-file>.deb
```
</details>

<details>
<summary><b>Build from source</b></summary>

You need Rust (stable), Node 22 or later, and the [system packages for Tauri](https://iamgpavan.github.io/vaaradhi/contributing/#requirements).

```bash
git clone https://github.com/iamgpavan/vaaradhi.git && cd vaaradhi
npm install
npm run tauri dev
```
</details>

## Learn more

- **[User guide](https://iamgpavan.github.io/vaaradhi/guide/install):** connections, production safety, each engine, shortcuts, troubleshooting.
- **[Security model](https://iamgpavan.github.io/vaaradhi/security/)** and **[threat model](https://iamgpavan.github.io/vaaradhi/security/threat-model)**. Report vulnerabilities privately, see [SECURITY.md](SECURITY.md).
- **[Contributing](CONTRIBUTING.md):** develop and test, architecture, adding a database, decision records.

<p align="center"><sub><i>Vaaradhi</i> (వారధి) is Telugu for <b>bridge</b>.</sub></p>
