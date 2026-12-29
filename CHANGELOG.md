# Changelog

Notable changes to Vaaradhi, newest first. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/). Installers are on the [releases page](https://github.com/iamgpavan/vaaradhi-releases/releases).

## [Unreleased]

### Added

- **Export loaded rows as Markdown or SQL INSERT from the grid menu:** **Copy all as Markdown**, **Export Markdown to Downloads** and **Export SQL INSERT to Downloads** work on the rows on screen, staged changes included, beside the CSV and JSON exports. The SQL export leaves a new row's unset columns out, so the table's defaults apply.

## [1.0.0-rc.1] - 2026-12-25

The release candidate for 1.0. New features are frozen; only fixes go in before 1.0.0.

### Added

- **Query plans as a tree** (PostgreSQL). **Explain** shows each step with its own share of the cost, or of the run time when you ask for real timings. It points out steps that read many rows to keep few, row estimates that are far off, and sorts, groupings and hash tables that spilled to disk. **Text** shows PostgreSQL's own output.
- **CA certificate file per connection,** for servers whose certificate comes from a private CA, such as AWS RDS. The certificate and host name are fully checked, and only the CAs in the file are trusted for that server.

### Changed

- **Quieter query toolbar.** Save and Format are icons, and `EXPLAIN ANALYZE` moved from a switch into the menu beside **Explain**. It now applies to one run instead of staying on. On writable connections, where it is unavailable, the menu says why.
- **Homebrew** no longer prints a deprecation warning for Vaaradhi when it installs or updates the app.

### Fixed

- **Stop really stops a MySQL or MariaDB statement.** Before, Stop only closed our side: the server ran a stopped `UPDATE` to its end and committed it. Statements that reach the time limit are now stopped on the server too. If the server can't be told to stop, the message says that the statement may still take effect.
- **MySQL and MariaDB values are shown and exported as stored.** In table tabs and exports, `DATE` columns no longer gain `00:00:00`, `TIME` keeps its fractions of a second, and `BIT` is a number that can be edited and filtered. Bytes that are not text appear as hexadecimal (`0xdeadbeef`); before, the grid and exports replaced them with `�`.
- **Saving edits or importing on MySQL** no longer fails now and then with "a transaction is open", and a transaction you did open is always noticed, whatever the user's privileges.
- **JSON import into a table keeps every digit.** Long decimals and very large integers were rounded on the way in. Nested objects and arrays keep their key order.
- **Copy and export as JSON** from the grid menu keep both columns when a result has two with the same name (`id`, `id_2`), as **Export all** already did.
- **Paging through a sorted table shows every row once** (PostgreSQL, MySQL, SQLite). Sorting by a column with repeated values, such as a status or a date, could repeat rows on the next page and never show others. Rows with equal values are now ordered by the primary key. Tables without one can still be affected.
- Stopping a PostgreSQL query just as it finished could leave the next query without a working Stop button.
- The schema name in the query toolbar sat too high in its box; the picker now also shows an arrow.
- **PostgreSQL connection errors say why.** A refused certificate, a wrong password or a missing database showed only "error performing TLS handshake" or "db error"; the server's reason now follows.
- **The macOS app has a valid signature.** Its signature was incomplete, so macOS could not check that the app was intact. Builds are still not notarised by Apple, and the first launch of a downloaded `.dmg` still needs **Open Anyway**.

## [0.1.0-beta.10] - 2026-12-13

### Added

- **Row details panel for big values.** JSON is indented and grows to fit; **Expand** (or double-click) opens a large view with a Tree / Text toggle, expand and collapse all, Format, and a JSON check before Apply. Search finds keys and values and opens the branches that hold them; each tree node can copy its path as SQL (`detail->'request'->>'id'` in PostgreSQL, `JSON_EXTRACT` in MySQL and SQLite). Move between rows with ⌥↑ / ⌥↓ without closing the view. The panel can be resized and, on wide tables, filtered by column name.
- **Load full value:** cells cut at 10 KB show a notice; in a table tab, **Load full value** reads the whole value by primary key, and it can then be viewed and edited in full.
- **Exact row count:** an estimated total in the table footer is a button that counts the rows exactly.
- **Follow foreign keys** (PostgreSQL, MySQL, SQLite): right-click a foreign key cell to open the referenced row in its table, or any cell to list the rows in other tables that reference this one. The target tab opens filtered to the key; an open tab with unsaved changes is left alone and a second tab opens. Foreign key cells are underlined.
- **Hide and reorder columns** in a table tab: the **Columns** button lists every column with a checkbox and move buttons, and a column header's menu has **Hide column**. The layout is kept per table while the app runs, like column widths, and is not saved to disk. Row details still show every column; **Export all** exports every column.
- **Export as SQL INSERT or Markdown** (PostgreSQL, MySQL, SQLite): **Export all** streams a whole table or result as `INSERT` statements of 100 rows each, with names and strings quoted for the engine, or as a Markdown table. The grid menu adds **Copy row as SQL INSERT** and **Copy all as SQL INSERT**; a new row's unset columns are left out, so the table's defaults apply. A query result inserts into `query_result`; rename it before running.
- **Download and install updates from the app** (the `.dmg`, the Windows installer and AppImages): when an update is available, one click downloads the installer from the GitHub release, checks it against the release's `SHA256SUMS`, saves it to Downloads and opens it. Nothing is downloaded until you click. Homebrew, `.deb` and `.rpm` installs keep showing their upgrade command.

### Changed

- **Faster with big values:** Redis hashes, sets, sorted sets and lists over 300 rows render only the rows in view; the JSON tree shows 500 children per branch with **Show more**; a JSON field is parsed once per row.
- **MongoDB** totals for an unfiltered collection come from the collection's metadata instead of counting every document. **SQLite** stops counting a table page's rows after 3 seconds, as PostgreSQL and MySQL already did.
- **Tab labels** keep the table name readable when many tabs are open; the database name gives way first.

### Fixed

- **Next page no longer disappears when a table's row estimate is out of date.** An estimate never hides Next or shows a total below the rows on screen, and the last page shows the exact total.
- **Row details:** the expanded value in a query result no longer closes when moving to the next row.

### Security

- **Dependencies:** serde_json 1.0.157 (RUSTSEC-2026-0649, -0650, -0659), p521 0.14.1 (RUSTSEC-2026-0662) and serde 1.0.230 (1.0.229 was yanked).

## [0.1.0-beta.9] - 2026-12-06

The first public release, and the first with Windows and Linux builds. It replaces
0.1.0-beta.8, whose release run built every installer but failed before publishing,
so beta.8 was never released.

### Added

- **Windows and Linux.** Releases include Windows installers (`.msi` and setup `.exe`) and Linux packages (`.deb`, `.rpm`, `.AppImage`) beside the macOS `.dmg`. Passwords use Windows Credential Manager or the Secret Service, and production connections ask for Windows Hello or, on Linux, your password through polkit.
- **Documentation site** at <https://iamgpavan.github.io/vaaradhi/>: install and user guide, security model, threat model, contributor guide and decision records, with screenshots and a demo video.
- **Demo setup** in `scripts/demo/`: seeded servers with made-up data and a demo build with its own data folder and secret store entries.

### Changed

- **Source is public** under the Apache License 2.0, and the documentation is under the same license.
- **The secret store service name follows the app identifier**, so builds with another identifier keep separate passwords. The installed app keeps `com.vaaradhi.app`; nothing changes for existing profiles.
- **Dependencies:** Tauri 2.13, Vite 8.4.1 and other minor updates.

### Fixed

- **The release run installs npm packages before writing the SBOM,** which stopped the beta.8 release from publishing.

### Security

- **Releases are built in public CI** and carry a build provenance attestation you can check with `gh attestation verify`. Building and publishing a release each need the maintainer's approval, and published releases are immutable.
- **CodeQL and OpenSSF Scorecard** scan the source and the repository's practices.

## [0.1.0-beta.7] - 2026-12-04

### Added

- **Query tools:** query parameters, a saved queries panel, result compare, SQL formatting (⌘⇧F), pinned tables.
- **Import and export:** CSV and JSON import into tables and collections; **Export all** streams a whole result or table to CSV or JSON.
- **Update check**, off until you agree on first launch, and an About panel.
- **⌘/** lists every keyboard shortcut.

### Changed

- **Grid:** arrow-key cell navigation, keyboard column resize, multi-line values keep their newlines, column widths remembered per result.
- **One tab strip for every engine**, with an overflow list and arrow-key navigation. Failed loads offer Retry; the overview keeps its data when a refresh fails.
- **Accessibility:** dialogs keep focus inside them, the grid and tree have ARIA roles, icon buttons have labels.
- **Licensed under Apache-2.0.** Dependency updates, including TypeScript 7, rusqlite 0.43 and aes-gcm 0.11.

### Fixed

- **Background reads no longer end your open transaction.** They run in a savepoint, or are refused with a clear message when they would write.
- **No crash on unusual server data,** such as Redis replies with multi-byte text or MySQL aggregates returning NULL.
- **A raw WHERE filter can no longer get past the row limit.**
- **MongoDB:** ⌘S saves only the visible tab, and switching away asks before discarding staged edits. **Redis:** Load more continues the right scan.

### Security

- **SSH:** a host key of a different algorithm for a known host counts as changed, not unknown; `known_hosts` parse errors fail closed; `@revoked` entries are honoured; connect and login have timeouts.
- **Destructive-statement check** reads SQL with each engine's own quoting and comment rules, and covers more Redis commands (`REPLICAOF`, `DEBUG`, `SWAPDB`, `ACL`, `MODULE` and others).
- **Read-only connections:** MySQL uses an allowlist and refuses `INTO OUTFILE`; SQLite refuses `ATTACH`, `VACUUM INTO` and `PRAGMA query_only`.
- **Exported files are readable only by you** (mode 0600).

## [0.1.0-beta.6] - 2026-12-02

### Added

- **Edit data in place:** table cells (set NULL, add, duplicate and delete rows, saved in one transaction after an SQL review), MongoDB documents (in place or in a JSON or mongosh editor), and Redis keys of every type, with compare-and-set so a concurrent change is not overwritten.
- **Multi-database sidebar:** the PostgreSQL tree lists every database; ⌘K jumps to one; query tabs pick the database they run on.
- **Copy and export grid data** as TSV, CSV, JSON or Markdown.
- **⌘P quick-opens a table**; a PostgreSQL default schema picker in query tabs; recent and saved queries in an empty query tab.

### Changed

- **MongoDB:** one compact query bar with shell syntax, paging and header sort; one card per document in Tree view; copy buttons on documents and values.
- **Redis:** deleting a key or a stream entry needs a confirmation.
- **Grid** draws cells by type and highlights rows changed by a save.

### Fixed

- **MongoDB connection failures are explained,** with more time to connect to Atlas.

## [0.1.0-beta.5] - 2026-12-01

### Added

- **Replace a changed SSH host key inside the app.** The connection panel shows the previously trusted and the new fingerprint and where the old one was saved. After you confirm with your server administrator, tick **I verified** and click **Replace key and connect**; Touch ID or your password is needed every time. `~/.ssh/known_hosts` is never modified.

### Security

- **Trusted SSH host keys are encrypted at rest** in `known_hosts.enc` (AES-256-GCM, key in the Keychain). A tampered file is refused. An existing plain-text `known_hosts` file is migrated on first SSH connect and then deleted.

## [0.1.0-beta.4] - 2026-12-01

### Added

- **MongoDB connection strings:** paste a `mongodb://` or `mongodb+srv://` URI into the host field; `mongodb+srv` keeps TLS on.
- **Disconnect** from the left rail and the home list.

## [0.1.0-beta.3] - 2026-12-01

The first release published to the public releases repository and the Homebrew tap.

### Added

- **Redis live views:** stream live tail, Pub/Sub, and key watch.
- **Filter bar** with chips, typed operators and a free WHERE editor; colour-coded SQL tabs.
- **Release hardening:** one version across the app, `SHA256SUMS` and SBOMs on every release, and verified signing when Apple secrets are configured.

### Security

- **Production needs Touch ID** (or the login password) before its stored secrets are read, and writes can be unlocked per session behind the same check.
- **The production idle close is enforced in the back end.**
- **Stored secrets are not sent to a changed endpoint:** testing a profile whose host, port, user, TLS or SSH settings changed needs the password typed again.
- **The Redis reply decoder is bounded** against hostile servers, and MySQL executable comments are refused on read-only connections.
- **TLS through SSH tunnels is verified,** and dependencies with known advisories were updated.

## [0.1.0-beta.2] - 2026-10-24

### Changed

- **The release workflow builds unsigned** when the Apple signing secrets are absent.

## [0.1.0-beta.1] - 2026-10-24

The first beta, for macOS.

### Added

- PostgreSQL, MySQL / MariaDB, SQLite, Redis and MongoDB, with shared SSH tunnels.
- Home screen, connection rail and tabs; table tabs with filters, sorting, pagination, structure and row details.
- SQL editor with autocomplete, multi-statement runs, explain, encrypted query history and saved queries.
- Redis key tree, server information and slow log; MongoDB table and tree views, an aggregation builder and schema sampling.
- Passwords in the macOS Keychain, read-only production connections with an idle disconnect, and confirmation for destructive statements.

[Unreleased]: https://github.com/iamgpavan/vaaradhi/compare/v1.0.0-rc.1...HEAD
[1.0.0-rc.1]: https://github.com/iamgpavan/vaaradhi/compare/v0.1.0-beta.10...v1.0.0-rc.1
[0.1.0-beta.10]: https://github.com/iamgpavan/vaaradhi/compare/v0.1.0-beta.9...v0.1.0-beta.10
[0.1.0-beta.9]: https://github.com/iamgpavan/vaaradhi/compare/v0.1.0-beta.7...v0.1.0-beta.9
[0.1.0-beta.7]: https://github.com/iamgpavan/vaaradhi/compare/v0.1.0-beta.6...v0.1.0-beta.7
[0.1.0-beta.6]: https://github.com/iamgpavan/vaaradhi/compare/v0.1.0-beta.5...v0.1.0-beta.6
[0.1.0-beta.5]: https://github.com/iamgpavan/vaaradhi/compare/v0.1.0-beta.4...v0.1.0-beta.5
[0.1.0-beta.4]: https://github.com/iamgpavan/vaaradhi/compare/v0.1.0-beta.3...v0.1.0-beta.4
[0.1.0-beta.3]: https://github.com/iamgpavan/vaaradhi/compare/v0.1.0-beta.2...v0.1.0-beta.3
[0.1.0-beta.2]: https://github.com/iamgpavan/vaaradhi/compare/v0.1.0-beta.1...v0.1.0-beta.2
[0.1.0-beta.1]: https://github.com/iamgpavan/vaaradhi/releases/tag/v0.1.0-beta.1
