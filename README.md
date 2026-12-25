<h1 align="center">Vaaradhi</h1>

<p align="center">
  <a href="docs/public/demo/vaaradhi-demo.mp4"><img src="docs/public/demo/vaaradhi-demo.gif" alt="Vaaradhi demo: a schema diagram, a SQL query, a live Redis stream and MongoDB documents" width="820"></a>
</p>

<h3 align="center">The database client that keeps production safe.</h3>

<p align="center">
  PostgreSQL, MySQL / MariaDB, SQLite, Redis and MongoDB in one desktop app.<br/>
  Passwords stay in your system keychain. Production stays read-only until you unlock it.
</p>

<p align="center">
  <a href="#install"><img src="https://img.shields.io/badge/Download_for_macOS,_Windows_or_Linux-%E2%86%92-7c6cf0?style=for-the-badge" alt="Download for macOS, Windows or Linux" height="40"></a>
</p>

<p align="center">
  <sub>Free and open source · No account · No telemetry · No connection limit · Runs on your computer</sub>
</p>

<p align="center">
  <a href="https://github.com/iamgpavan/vaaradhi-releases/releases"><img src="https://img.shields.io/github/v/release/iamgpavan/vaaradhi-releases?include_prereleases&label=release&color=7c6cf0&style=flat-square" alt="Latest release"></a>
  <a href="https://github.com/iamgpavan/vaaradhi-releases/releases"><img src="https://img.shields.io/github/downloads/iamgpavan/vaaradhi-releases/total?color=7c6cf0&style=flat-square" alt="Downloads"></a>
  <a href="https://github.com/iamgpavan/vaaradhi/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/iamgpavan/vaaradhi/ci.yml?branch=main&label=CI&style=flat-square" alt="CI"></a>
  <a href="https://scorecard.dev/viewer/?uri=github.com/iamgpavan/vaaradhi"><img src="https://img.shields.io/ossf-scorecard/github.com/iamgpavan/vaaradhi?label=OpenSSF%20Scorecard&style=flat-square" alt="OpenSSF Scorecard"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-2AA845?style=flat-square" alt="License: Apache-2.0"></a>
  <a href="https://iamgpavan.github.io/vaaradhi/"><img src="https://img.shields.io/badge/docs-online-2AA845?style=flat-square" alt="Documentation"></a>
</p>

<p align="center">
  <a href="#at-a-glance">At a glance</a> ·
  <a href="#production-stays-safe">Production safety</a> ·
  <a href="#sql-databases">SQL</a> ·
  <a href="#redis">Redis</a> ·
  <a href="#mongodb">MongoDB</a> ·
  <a href="#every-connection">Every connection</a> ·
  <a href="#your-data-stays-yours">Privacy</a> ·
  <a href="#install">Install</a> ·
  <a href="#keyboard">Keyboard</a> ·
  <a href="#faq">FAQ</a>
</p>

---

## At a glance

| | |
|---|---|
| **Databases** | PostgreSQL · MySQL / MariaDB · SQLite · Redis · MongoDB |
| **Systems** | macOS 12 or later (Apple Silicon and Intel) · Windows (64-bit) · Linux (64-bit, Ubuntu 22.04 or newer) |
| **Reach your servers** | Direct, or through an SSH bastion with an SSH agent, a key file (OpenSSH or PuTTY `.ppk`) or a password. TLS checks the certificate and host name by default. |
| **Passwords** | macOS Keychain, Windows Credential Manager or the Linux Secret Service. Never in a file. |
| **Production** | Read-only, owner check on open (Touch ID, Windows Hello or your password), closes after 15 idle minutes. |
| **Price** | Free. No paid tier, no account, no limit on connections or tabs. |
| **Network** | Only your own servers. An optional daily update check stays off until you agree to it. |
| **Status** | Release candidate for 1.0. Installers are not signed by a certificate authority yet; every release ships checksums and build provenance. |

Want to try it without touching a real database? The [demo setup](scripts/demo/README.md) starts PostgreSQL, MySQL, Redis and MongoDB with made-up data.

---

## Production stays safe

<p align="center">
  <img src="docs/public/screenshots/connection-prod.png" alt="A connection tagged prod" width="820">
</p>

Every connection carries an environment tag: `local`, `dev`, `uat`, `stage` or `prod`. The tag colours the connection everywhere in the app, and `prod` changes how it behaves. These rules are enforced below the interface, so a bug in a screen cannot switch them off.

- **An owner check to open it.** Touch ID, Windows Hello, or your password on Linux. No check available means no production connection. A passed check counts for 5 minutes when opening more production connections, nothing else.
- **Read-only by default.** Each engine's own mechanism, not a greyed-out button: read-only transactions on PostgreSQL and MySQL, a read-only file on SQLite, a command allowlist on Redis, no write operations on MongoDB.
- **Writes on purpose.** Click **Unlock writes**, pass a fresh owner check (an earlier one is never reused), and the session accepts writes for 15 minutes, with a countdown.
- **Bulk copies need you too.** Exporting production data to a file asks for the owner check every time, and so does replacing a changed SSH host key.
- **Closes when you walk away.** A production session closes after 15 idle minutes, even with the app left open.
- **Nothing written to disk.** Production queries live in memory only and never reach the history file.

```mermaid
flowchart LR
    A[Open a prod connection] --> B{Touch ID / Windows Hello / password}
    B -- refused --> X[Not opened]
    B -- passed --> C[Read-only session]
    C -- 15 min idle --> D[Closed]
    C -- Unlock writes --> E{Owner check again}
    E -- passed --> F[Writable for 15 minutes]
    F -- time up --> C
```

**Destructive statements ask first, on every writable connection.** `DROP`, `TRUNCATE`, `ALTER`, `GRANT`, `REVOKE`, `UPDATE` or `DELETE` without `WHERE`, `FLUSHALL`, `FLUSHDB`, `CONFIG`, `SHUTDOWN` and similar need a confirmation. The check understands each engine's quoting and comments, so `select 'DROP TABLE x'` is not flagged.

---

## SQL databases

PostgreSQL, MySQL / MariaDB and SQLite share one workspace: a schema tree on the left, and tabs for tables, queries, diagrams and the server overview.

<table>
  <tr>
    <td width="50%"><img src="docs/public/screenshots/postgres-table.png" alt="Browsing a PostgreSQL table"></td>
    <td width="50%"><img src="docs/public/screenshots/postgres-query.png" alt="A query and its results"></td>
  </tr>
</table>

| | |
|---|---|
| **Browse** | Rows load a page at a time and sort on the server. A filter bar builds a parameterised `WHERE` per column. Structure view shows columns, types, defaults, constraints, indexes and referencing tables. ⌘I opens a row in a side panel. |
| **Query** | Syntax highlighting, completion of tables and columns, formatting (⌘⇧F), parameters (`:name`, `$1`, `?`), one result per statement, `EXPLAIN` and `EXPLAIN ANALYZE`, cancel with ⌘. |
| **Keep your work** | Encrypted history for 30 days, saved queries in folders, built-in snippets, and pinned results to compare before and after a change. |
| **Edit** | Change cells, set NULL, add, duplicate or delete rows. Nothing is sent until you save. **Review SQL** shows the exact statements, and **Save** runs them in one transaction. |
| **Move data** | Copy as TSV, CSV, JSON or Markdown. Import CSV (comma, semicolon, tab or pipe) or JSON with a column mapping. **Export all** streams a table or result to CSV or JSON, up to 10 million rows or 2 GiB. |
| **See the schema** | ER diagrams laid out for you. Click a table to focus on it and its neighbours, then export as SVG or PNG. |
| **Move fast** | Every database on the server in one sidebar. ⌘K jumps to a database, ⌘P opens a table, and tabs are colour-coded per database. |

<table>
  <tr>
    <td width="50%"><img src="docs/public/screenshots/postgres-edit-review.png" alt="Reviewing staged edits as SQL before saving"></td>
    <td width="50%"><img src="docs/public/screenshots/postgres-diagram.png" alt="Schema diagram"></td>
  </tr>
</table>

A single query result holds up to 50,000 rows; **Export all** handles anything larger.

---

## Redis

<table>
  <tr>
    <td width="50%"><img src="docs/public/screenshots/redis-sorted-set.png" alt="A Redis sorted set"></td>
    <td width="50%"><img src="docs/public/screenshots/redis-live-tail.png" alt="Live tail of a Redis stream"></td>
  </tr>
</table>

| | |
|---|---|
| **Key tree** | Keys grouped by `:` namespaces, loaded with `SCAN`, never `KEYS`, so a large keyspace never blocks the server. Type and TTL on every key. |
| **Every type** | Strings, hashes, lists, sets, sorted sets and streams, each with its own view and "Load more" paging. |
| **Safe edits** | Edit in place, add members, change or remove the expiry. Compare-and-set means you never overwrite a value that changed since you loaded it. Rename never replaces an existing key. |
| **Live views** | Follow a stream as entries arrive, subscribe to Pub/Sub channels and patterns, or watch keys change (needs `notify-keyspace-events` on the server). |
| **Console** | Run any command. Blocking or connection-breaking commands (`KEYS`, `MONITOR`, `SELECT`) are refused; dangerous ones ask first. |
| **Server insight** | Memory, eviction policy, hit ratio, clients, keyspace, biggest keys and the slow log with its real threshold. |

---

## MongoDB

<table>
  <tr>
    <td width="50%"><img src="docs/public/screenshots/mongo-table.png" alt="MongoDB documents in table view"></td>
    <td width="50%"><img src="docs/public/screenshots/mongo-tree.png" alt="MongoDB documents in tree view"></td>
  </tr>
</table>

| | |
|---|---|
| **Three views** | A table for scanning (nested fields become columns), Extended JSON for reading, and a tree for deeply nested documents and arrays. |
| **Query** | Filter, sort and projection in shell syntax, run on the server. |
| **Aggregate** | Build a pipeline stage by stage, toggle stages on and off, and preview each one. `$out` and `$merge` are refused, so an aggregation never writes. |
| **Understand a collection** | Sample it to see each field's types and how often it is present. Indexes listed per collection. A diagram infers links between collections from fields that hold another collection's `_id`. |
| **Edit** | In place, or in a JSON or mongosh-syntax editor. Insert, duplicate and delete documents, with compare-and-set on the loaded values and a transaction where the server supports one. |
| **Move data** | Import a JSON file into a collection; **Export all** streams a collection to JSON. |
| **Connection strings** | Paste `mongodb://` or `mongodb+srv://`. The user goes to its field and the password moves to the keychain. |

---

## Every connection

<p align="center">
  <img src="docs/public/screenshots/postgres-overview.png" alt="PostgreSQL overview tab" width="820">
</p>

**An overview tab for every server.** A snapshot taken when you open or refresh it, never a background poller.

| | |
|---|---|
| **PostgreSQL** | Version, uptime, connections, cache hit ratio, database size, largest tables, active queries, index hints |
| **MySQL / MariaDB** | Version, uptime, connections, buffer pool hit ratio, largest tables, active queries, index hints |
| **SQLite** | Version, file size, free space, journal mode, largest tables, index hints |
| **Redis** | Version, mode, uptime, memory, eviction policy, hit ratio, clients, keyspace, namespaces, biggest keys, slow commands |
| **MongoDB** | Version, role, uptime, connections, storage engine, cache used, databases, largest collections, active operations, index hints |

Index hints point at indexes that look unused or duplicated. On a writable connection you can stop an active query from the overview.

- **SSH tunnels.** Connections to the same bastion share one tunnel. The host key is checked before any credential is sent: keys in `~/.ssh/known_hosts` or trusted earlier connect silently, an unknown key shows its fingerprint, and a changed key is refused until you compare both fingerprints.
- **TLS.** *Verify certificate and hostname* by default, even through a tunnel. For a private CA such as AWS RDS, give the connection its CA certificate file. *Encrypt, don't verify certificate* and *Off* are there when you need them.
- **Resilient.** A dropped connection reopens on next use, and a running query can always be cancelled. Idle sessions close on their own: production after 15 minutes, others after 30 unless a live view is open.
- **Comfortable.** Light and dark themes, a glass or solid look, and a home screen with groups and favourites. ⌘1 to ⌘9 switch connections, ⌘0 goes home.

<p align="center">
  <img src="docs/public/screenshots/light-theme.png" alt="Light theme" width="820">
</p>

---

## Your data stays yours

| | |
|---|---|
| **Database and SSH passwords** | Only in the macOS Keychain, Windows Credential Manager or the Linux Secret Service. The interface can save a password but can never read it back. |
| **Saved passwords follow the server** | A password is only sent to the exact server it was saved for. Change the host, port, user, TLS mode, CA file or tunnel, and you type it again. |
| **Connection profiles** | A file readable only by you, holding hosts, ports and users. Never passwords. |
| **History and saved queries** | Encrypted with AES-256-GCM, key in the system keychain, kept 30 days. |
| **Trusted SSH host keys** | Kept in an encrypted store. Your `~/.ssh/known_hosts` is read, never written. |
| **Exports** | Files you export are readable only by you. |
| **The app** | No telemetry, no remote code, no cloud sync. |
| **Releases** | Built in public CI, published immutable, with `SHA256SUMS`, SBOMs and a build provenance attestation you can verify. |

Read the full [security model](https://iamgpavan.github.io/vaaradhi/security/) and [threat model](https://iamgpavan.github.io/vaaradhi/security/threat-model). Found a vulnerability? Report it privately; see [SECURITY.md](SECURITY.md).

---

## Install

| | |
|---|---|
| **macOS** 12 or later | `.dmg` for Apple Silicon and Intel |
| **Windows** | `.msi` or setup `.exe`, 64-bit |
| **Linux** | `.deb`, `.rpm` or `.AppImage`, 64-bit |

**macOS:** install with Homebrew, and the app opens without a first-launch warning:

```bash
brew tap iamgpavan/vaaradhi && brew trust iamgpavan/vaaradhi
brew install vaaradhi
```

**Windows, Linux, or macOS by hand:** [download from the releases page](https://github.com/iamgpavan/vaaradhi-releases/releases). On Debian or Ubuntu, then run:

```bash
sudo apt install ./<downloaded-file>.deb
```

<details>
<summary><b>First launch warnings</b></summary>

The installers are not signed by a certificate authority yet, so Windows and macOS can warn on first launch. See the [code signing policy](https://iamgpavan.github.io/vaaradhi/security/code-signing).

- **macOS:** no warning with Homebrew. For the `.dmg`, follow the [first-launch steps](https://iamgpavan.github.io/vaaradhi/guide/install).
- **Windows:** SmartScreen shows a warning. Choose **More info**, then **Run anyway**. Windows 11 PCs with Smart App Control on can block it.
- **Linux:** passwords use the Secret Service (GNOME Keyring or KWallet). The `.deb` and `.rpm` packages install the policy that production connections need for the password check.
</details>

<details>
<summary><b>Verify your download</b></summary>

Every release lists a `SHA256SUMS` file and a build provenance attestation. With the [GitHub CLI](https://cli.github.com/):

```bash
shasum -a 256 -c SHA256SUMS --ignore-missing          # macOS (sha256sum on Linux)
gh attestation verify <installer> --repo iamgpavan/vaaradhi
```

The second command proves the file was built by this repository's release workflow from public source.
</details>

<details>
<summary><b>Build from source</b></summary>

See [CONTRIBUTING.md](CONTRIBUTING.md) and the [develop and test guide](https://iamgpavan.github.io/vaaradhi/contributing/).
</details>

---

## Keyboard

| Keys | Action | Keys | Action |
|---|---|---|---|
| ⌘N | New connection | ⌘↵ | Run statement or selection |
| ⌘K | Jump to a database | ⌘⇧↵ | Run all |
| ⌘P | Open a table | ⌘E | Explain |
| ⌘T | New tab or query | ⌘. | Cancel the running query |
| ⌘1 to ⌘9 | Switch connection | ⌘⇧F | Format SQL |
| ⌘0 | Home | ⌘I | Row details |
| ⌘S | Save staged edits | ⌘/ | Show every shortcut |

On Windows and Linux, use Ctrl instead of ⌘. The [full list](https://iamgpavan.github.io/vaaradhi/guide/shortcuts) is in the docs.

---

## Roadmap

- **Next:** a stable 1.0, and signed Windows installers. Notarised macOS builds come later.
- **More databases** under consideration: ClickHouse, SQL Server, Elasticsearch / OpenSearch, DynamoDB and Cassandra.
- **Kafka** is on hold until it can be supported safely; the [decision record](https://iamgpavan.github.io/vaaradhi/decisions/0005-kafka-deferred) explains why.

Ideas are welcome as [feature requests](https://github.com/iamgpavan/vaaradhi/issues/new/choose).

---

## FAQ

### Is it free?

Yes. Open source under the Apache License 2.0, with no paid tier, account or connection limit.

### Why does my system warn me when I first open it?

The builds are not signed by a certificate authority yet. Verify the download with `SHA256SUMS` or `gh attestation verify`, then follow the [first-launch steps](https://iamgpavan.github.io/vaaradhi/guide/install). Homebrew handles this for you on macOS.

### Can I write to production at all?

Yes, on purpose: click **Unlock writes**, pass the owner check, and the session accepts writes for 15 minutes. Destructive statements still ask for confirmation.

### Does it send anything to the internet?

Only connections to the servers you configure. The optional update check fetches the public release list from GitHub once a day, sends nothing about you, and stays off until you agree to it. **Download and install** fetches the installer from the GitHub release only when you click it, and checks it against the release's `SHA256SUMS`.

### Can I try it without touching my real databases?

Yes. The [demo setup](scripts/demo/README.md) starts seeded PostgreSQL, MySQL, Redis and MongoDB containers with made-up data, and runs a build with its own data folder and keychain entries.

### How do I report a bug or suggest a feature?

Open an [issue](https://github.com/iamgpavan/vaaradhi/issues/new/choose). Never paste passwords, connection strings or production data. Security problems go to [private reporting](https://github.com/iamgpavan/vaaradhi/security/advisories/new).

---

## Contributing

Bug fixes, docs, tests and new databases are all welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md); settled design choices are in the [decision records](https://iamgpavan.github.io/vaaradhi/decisions/). Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).

<br>

<p align="center">
  <img src="docs/public/logo.png" alt="" width="48"><br>
  <b><a href="https://github.com/iamgpavan/vaaradhi-releases/releases">Download Vaaradhi</a></b> · <a href="https://iamgpavan.github.io/vaaradhi/">Documentation</a> · <a href="CHANGELOG.md">Changelog</a> · <a href="LICENSE">Apache-2.0</a>
</p>
