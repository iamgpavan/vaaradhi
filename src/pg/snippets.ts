import type { Engine } from "../types";

export interface Snippet {
  name: string;
  sql: string;
}

/** Built-in read-only queries per engine, offered under "Snippets" in the Saved panel. */
export const SNIPPETS: Partial<Record<Engine, Snippet[]>> = {
  postgres: [
    {
      name: "Table and index sizes",
      sql: `SELECT n.nspname AS schema, c.relname AS table,
  pg_size_pretty(pg_total_relation_size(c.oid)) AS total,
  pg_size_pretty(pg_relation_size(c.oid)) AS data,
  pg_size_pretty(pg_indexes_size(c.oid)) AS indexes
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'm', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
ORDER BY pg_total_relation_size(c.oid) DESC
LIMIT 50;`,
    },
    {
      name: "Locks and who is blocking whom",
      sql: `SELECT blocked.pid AS blocked_pid, blocked.usename AS blocked_user,
  blocking.pid AS blocking_pid, blocking.usename AS blocking_user,
  now() - blocked.query_start AS waiting_for,
  left(blocked.query, 200) AS blocked_query,
  left(blocking.query, 200) AS blocking_query
FROM pg_stat_activity blocked
JOIN LATERAL unnest(pg_blocking_pids(blocked.pid)) AS b(pid) ON true
JOIN pg_stat_activity blocking ON blocking.pid = b.pid
ORDER BY waiting_for DESC;`,
    },
    {
      name: "Unused indexes",
      sql: `SELECT s.schemaname AS schema, s.relname AS table, s.indexrelname AS index,
  pg_size_pretty(pg_relation_size(s.indexrelid)) AS size, s.idx_scan AS scans
FROM pg_stat_user_indexes s
JOIN pg_index i ON i.indexrelid = s.indexrelid
WHERE s.idx_scan = 0 AND NOT i.indisunique AND NOT i.indisprimary
ORDER BY pg_relation_size(s.indexrelid) DESC;`,
    },
    {
      name: "Long-running transactions",
      sql: `SELECT pid, usename, state, now() - xact_start AS in_transaction_for, left(query, 200) AS query
FROM pg_stat_activity
WHERE xact_start IS NOT NULL AND pid <> pg_backend_pid()
ORDER BY xact_start
LIMIT 50;`,
    },
  ],
  mysql: [
    {
      name: "Process list",
      sql: `SELECT id, user, host, db, command, time, state, LEFT(info, 200) AS query
FROM information_schema.processlist
WHERE command <> 'Sleep'
ORDER BY time DESC;`,
    },
    {
      name: "Table sizes",
      sql: `SELECT table_schema AS \`schema\`, table_name AS \`table\`, table_rows AS approx_rows,
  ROUND((data_length + index_length) / 1024 / 1024, 1) AS total_mb,
  ROUND(index_length / 1024 / 1024, 1) AS index_mb
FROM information_schema.tables
WHERE table_schema NOT IN ('mysql', 'information_schema', 'performance_schema', 'sys')
ORDER BY data_length + index_length DESC
LIMIT 50;`,
    },
  ],
  sqlite: [
    {
      name: "Schema objects",
      sql: `SELECT type, name, tbl_name, sql
FROM sqlite_schema
WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
ORDER BY type, name;`,
    },
    {
      name: "Page and size stats",
      sql: `SELECT page_count, page_size, page_count * page_size AS bytes, freelist_count
FROM pragma_page_count(), pragma_page_size(), pragma_freelist_count();`,
    },
  ],
};
