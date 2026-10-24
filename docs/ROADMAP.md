# Roadmap

Each milestone ships independently with tests; the app stays usable throughout.

| # | Milestone | Status |
|---|---|---|
| 0 | Resilience: panic isolation, error boundaries, query cancel, auto-reconnect | ✅ |
| A | Navigation: connection rail, tabs (any connection × any database), shared tunnel per server, home screen with groups/favourites | ✅ |
| B | Table tab: virtualised grid, server-side sort + pagination, filter bar, Structure view, row inspector | ✅ |
| C | Query tab: syntax-highlighting editor + schema autocomplete, run current/all, explain, cancel, multi-result, history + saved queries | ✅ |
| D | Non-relational depth: Redis namespace tree, TTL, INFO/slowlog, streams; Mongo table/JSON/tree views, aggregation builder, schema sampling, indexes | ✅ |
| E | Driver interface (capability-driven UI), then Tier 2 engines: Kafka, MySQL, SQLite, SQL Server, ClickHouse, Elasticsearch/OpenSearch, DynamoDB, Cassandra | in progress: driver interface ✅, SQLite ✅, MySQL/MariaDB ✅ (unit-tested; live test pending a server); next Kafka |
| F | Security: dangerous-query guard, optional Touch ID write unlock, Touch ID for prod secrets, encrypted history, pinned CI actions + cargo-deny, idle lock | interleaved |
| G | Release pipeline, app icon, install guide ✅; signing/notarisation ready (needs Apple secrets); auto-update after repo is public | ✅ partial |
| R | Architecture: `Driver` interface, single engine registry (backend + UI), shared driver contract tests, architecture + "adding a database" docs | ✅ |
| V | Glass appearance (default) with Solid toggle in the rail; follows macOS Reduce transparency | ✅ |
| U | UI polish from screenshot review: unified title bar + slim rail, two-pane home, SQL tree/tabs/grid sizing, Redis/Mongo single tab row, stream + JSON rendering, collapsible console | next |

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
