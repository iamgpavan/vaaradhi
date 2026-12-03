# Roadmap

Each milestone ships independently with tests; the app stays usable throughout.

| # | Milestone | Status |
|---|---|---|
| 0 | Resilience: panic isolation, error boundaries, query cancel, auto-reconnect | ✅ |
| A | Navigation: connection rail, tabs (any connection × any database), shared tunnel per server, home screen with groups/favourites | ✅ |
| B | Table tab: virtualised grid, server-side sort + pagination, filter bar, Structure view, row inspector | ✅ |
| C | Query tab: syntax-highlighting editor + schema autocomplete, run current/all, explain, cancel, multi-result, history + saved queries | ✅ |
| D | Non-relational depth: Redis namespace tree, TTL, INFO/slowlog, streams; Mongo table/JSON/tree views, aggregation builder, schema sampling, indexes. Redis live views (opt-in, `live` capability): stream Live tail (XREAD BLOCK), Pub/Sub tab (channels + patterns), key Watch (keyspace events when the server already emits them, else 2 s polling); own connection per view, batched with drop-oldest backpressure; no MONITOR, no CONFIG SET | ✅ (live views unit-tested; stream/Pub/Sub/watch checked against a local Redis 8.2; not yet against managed Redis or through SSH) |
| E | Driver interface (capability-driven UI), then Tier 2 engines: Kafka, MySQL, SQLite, SQL Server, ClickHouse, Elasticsearch/OpenSearch, DynamoDB, Cassandra | in progress: driver interface ✅, SQLite ✅, MySQL/MariaDB ✅ (unit-tested; live test pending a server); next Kafka |
| F | Security: dangerous-query guard, optional Touch ID write unlock, Touch ID for prod secrets, encrypted history, pinned CI actions + cargo-deny, idle lock | interleaved |
| G | Release pipeline, app icon, install guide ✅; signing/notarisation ready (needs Apple secrets); auto-update after repo is public | ✅ partial |
| R | Architecture: `Driver` interface, single engine registry (backend + UI), shared driver contract tests, architecture + "adding a database" docs | ✅ |
| V | Glass appearance (default) with Solid toggle in the rail; follows macOS Reduce transparency | ✅ |
| U | UI polish from screenshot review: unified title bar + slim rail, two-pane home, SQL tree/tabs/grid sizing, Redis/Mongo single tab row, stream + JSON rendering, collapsible console | in progress: two-pane home, title-bar drag regions, collapsible console ✅; design tokens (syntax, type scale, radii, focus ring), keyboard focus rings everywhere, one read-only marker, labelled loading states, error boundary with details ✅; only recently used connections stay mounted, with Redis/Mongo drafts kept (memory) ✅; screenshot pass: query tab shows its database, INFO clipping, sticky headers ✅; Redis single tab row ✅; slow log shows its real threshold ✅; color-coded SQL tabs (auto per database, right-click to pick) ✅; engine views and idle ELK worker load/unload on demand ✅. Multi-database sidebar: Postgres tree lists every database (expand to connect, session released on collapse when no tab uses it, expanded set remembered, ⌘K jumps to a database, right-click for new query / overview / diagram / close); query tab toolbar on top with a "Run on" database picker (MySQL: default schema per tab), resizable and collapsible (⌘J) results ✅. Tree refresh (and automatic after DDL), arrow-key / type-ahead tree navigation, copy/export of grid data (TSV, CSV, JSON, Markdown; CSV/JSON to Downloads), Postgres default-schema picker ✅. Grid editing (Postgres, SQLite live-tested; MySQL unit-tested): edit cells, set NULL, add / duplicate / delete rows, staged and saved in one transaction with an SQL review ✅. MongoDB editing: double-click simple fields in Table view (type kept), Edit/Delete on JSON/Tree cards with a document editor (JSON or mongosh syntax), add/duplicate documents; compare-and-set on `_id` + loaded values, one transaction where the server supports it ✅ (live-tested on a standalone server). Redis editing from the key view: edit strings, add/edit/remove hash fields, list items, set members, sorted-set scores, add stream entries and delete single entries (after confirming), TTL, rename, delete and new keys; each change applied right away with WATCH/MULTI compare-and-set ✅. Mongo single tab row (collection title + view switch in the tab bar; layout switch at the end of the query bar) ✅; grid column sizing: auto widths only grow while paging, manual widths kept per table for the session (memory only), header menu Fit column / Fit all / Reset ✅; control characters shown as `\x12` chips in stream fields and JSON trees, same-database tabs numbered ✅. Next: re-shoot to verify |
| P | Performance + data export: Mongo tabs share one backend session; idle non-production sessions close after 30 min (unless a live view uses them); Redis hashes, lists, sets, sorted sets and streams page with "Load more"; SQL formatter (⌘⇧F / Format button, undoable) and "Run selection"; query results can keep up to 50,000 rows ("Load up to 50,000"); whole-result export streamed in the backend to Downloads as CSV or JSON (query, table with its filters and sort, Mongo matches as JSON), with progress and Cancel, always read-only, Touch ID for production, capped at 10M rows / 2 GB | ✅ (Postgres, SQLite, MongoDB live-tested; MySQL unit-tested, live test pending a server) |
| Q | Query tools + data import: stop running queries from the Overview (cancel / terminate; writable sessions only), saved-query folders + built-in snippets, query parameters, pin & compare results, CSV/JSON import, Kafka (row E) | in progress: stop running queries ✅ (Postgres live-tested; MySQL unit-tested; MongoDB `killOp`); saved-query folders (rename, move) + built-in snippets per engine, inserted at the cursor ✅ |
| O | Overview tab per connection: generic `overview` driver op returning sections (key/value, tables, gauges) rendered by one UI. Cheap queries only, refresh on demand (no tight polling); sections the user lacks rights for show "not permitted". Postgres + Redis first (version, uptime, size, connections vs max, largest tables / memory, long-running queries / slowlog), then Mongo, MySQL, SQLite. Includes database-wide index list with size and usage (unused/duplicate index hints). Later: last-seen snapshot (no secrets) on Home. Snapshot, not monitoring — no history charts or alerts | in progress: Postgres ✅, SQLite ✅ (dbstat sizes, skipped over 1 GB; duplicate indexes), MySQL/MariaDB ✅ (unit-tested; live test pending a server; index sizes/usage when privileged); MongoDB ✅ (serverStatus/dbStats/$collStats, redundant prefix indexes, $indexStats usage when privileged, currentOp); Redis ✅ (INFO facts with memory/clients/hit-ratio meters, keyspace bars, SCAN-sampled key namespaces and biggest keys via MEMORY USAGE, slowest commands) |
| S | Schema (ER) diagram for SQL engines: bulk `schema_graph` op (tables, columns, FKs in 2–3 catalog queries per schema, cached per database); `elkjs` layout in a web worker, cached; own pan/zoom canvas rendering only visible nodes, columns shown only when zoomed in; focus mode (table + 1–2 hops) or per-schema view for >150 tables; click to open table; SVG/PNG export. Mongo relationship inference from sampling later | ✅ Postgres, SQLite, MySQL (MySQL unit-tested; live test pending a server): bulk fetch, worker layout with cache, d3-free canvas (frozen-prototype safe), focus 1–2 hops, SVG/PNG export to Downloads; MongoDB ✅ with inferred links (reference-named fields confirmed against sampled `_id`s, DBRefs), drawn dashed |

## Layout target

```
┌──┬──────────────┬───────────────────────────────────────────────┐
│PG│ db: orders ▾ │ [orders.users ×] [Query 1 ×] [db3: sessions ×] + │
│● │ ▸ public     ├───────────────────────────────────────────────┤
│RD│   ▸ users    │ Filter: [status ▾][= ▾][active ] [+]  Apply   │
│  │   ▸ orders   ├───────────────────────────────────────────────┤
│MG│ ▸ audit      │  grid (virtualised, sortable, paginated)      │
│  │              │                                   ┊ row       │
│ +│              ├───────────────────────────────────────────────┤
│  │              │ Data │ Structure │ History │ Messages          │
└──┴──────────────┴───────────────────────────────────────────────┘
```

## Principles

- **Capability-driven UI:** engines declare what they support; adding an engine never forks the UI.
- **Disposable sessions:** a dead connection is replaced, never patched; writes are never auto-retried.
- **Filters are data, not strings:** one filter model, translated per engine with bound parameters.
- **Security first:** see [SECURITY.md](../SECURITY.md) and [THREAT_MODEL.md](THREAT_MODEL.md).
