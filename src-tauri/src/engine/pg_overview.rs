//! PostgreSQL overview: a snapshot of the server and the current database.
//!
//! Every query reads catalog or statistics views only, so it is cheap and works
//! on read-only connections. Sections fail independently: a user without rights
//! to one view still sees the rest.

use serde_json::{Value as Json, json};
use tokio_postgres::Client;

use super::clip;
use super::pg::pg_err;
use crate::error::AppResult;

/// Rows shown per table section.
const LIMIT: usize = 200;

pub async fn overview(c: &Client) -> AppResult<Json> {
    let sections = vec![
        section("Server", server(c).await),
        section("Largest tables", largest_tables(c).await),
        section("Indexes", indexes(c).await),
        section("Active queries", activity(c).await),
    ];
    Ok(json!({ "sections": sections }))
}

fn section(title: &str, body: AppResult<Json>) -> Json {
    match body {
        Ok(Json::Object(mut m)) => {
            m.insert("title".into(), title.into());
            Json::Object(m)
        }
        Ok(_) => json!({ "title": title }),
        Err(e) => json!({ "title": title, "error": e.to_string() }),
    }
}

/// Run a query whose columns are all cast to text.
async fn text_rows(c: &Client, sql: &str) -> AppResult<Vec<Vec<Option<String>>>> {
    let rows = c.query(sql, &[]).await.map_err(pg_err)?;
    Ok(rows
        .iter()
        .take(LIMIT)
        .map(|r| {
            (0..r.len())
                .map(|i| r.get::<_, Option<String>>(i).map(clip))
                .collect()
        })
        .collect())
}

fn table(columns: &[&str], rows: Vec<Vec<Option<String>>>, note: Option<&str>) -> Json {
    json!({ "columns": columns, "rows": rows, "note": note })
}

async fn server(c: &Client) -> AppResult<Json> {
    let r = c
        .query_one(
            "SELECT current_setting('server_version'),
                    date_trunc('second', now() - pg_postmaster_start_time())::text,
                    current_database(),
                    pg_size_pretty(pg_database_size(current_database())),
                    (SELECT count(*) FROM pg_stat_activity)::text || ' / ' || current_setting('max_connections'),
                    CASE WHEN pg_is_in_recovery() THEN 'Replica' ELSE 'Primary' END,
                    (SELECT CASE WHEN blks_hit + blks_read = 0 THEN '—'
                            ELSE round(100.0 * blks_hit / (blks_hit + blks_read), 1)::text || '%' END
                     FROM pg_stat_database WHERE datname = current_database())",
            &[],
        )
        .await
        .map_err(pg_err)?;
    let labels = [
        "Version",
        "Uptime",
        "Database",
        "Size",
        "Connections",
        "Role",
        "Cache hit ratio",
    ];
    let facts: Vec<Json> = labels
        .iter()
        .enumerate()
        .map(|(i, l)| {
            json!([
                l,
                r.get::<_, Option<String>>(i).unwrap_or_else(|| "—".into())
            ])
        })
        .collect();
    Ok(json!({ "facts": facts }))
}

async fn largest_tables(c: &Client) -> AppResult<Json> {
    let rows = text_rows(
        c,
        "SELECT n.nspname, c.relname,
                pg_size_pretty(pg_total_relation_size(c.oid)),
                pg_size_pretty(pg_relation_size(c.oid)),
                pg_size_pretty(pg_indexes_size(c.oid)),
                CASE WHEN c.reltuples < 0 THEN NULL ELSE to_char(c.reltuples::bigint, 'FM999,999,999,999') END
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relkind IN ('r', 'm', 'p')
           AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_toast%'
         ORDER BY pg_total_relation_size(c.oid) DESC
         LIMIT 10",
    )
    .await?;
    Ok(table(
        &["Schema", "Table", "Total", "Data", "Indexes", "Rows (est.)"],
        rows,
        None,
    ))
}

async fn indexes(c: &Client) -> AppResult<Json> {
    // Duplicate: same table, columns, operator classes, expressions and predicate.
    let rows = text_rows(
        c,
        "SELECT s.schemaname, s.relname, s.indexrelname,
                pg_size_pretty(pg_relation_size(s.indexrelid)),
                s.idx_scan::text,
                CASE WHEN ix.indisprimary THEN 'primary' WHEN ix.indisunique THEN 'unique' END,
                CASE
                  WHEN EXISTS (
                    SELECT 1 FROM pg_index o
                    WHERE o.indrelid = ix.indrelid AND o.indexrelid <> ix.indexrelid
                      AND o.indkey::text = ix.indkey::text AND o.indclass::text = ix.indclass::text
                      AND pg_get_expr(o.indexprs, o.indrelid) IS NOT DISTINCT FROM pg_get_expr(ix.indexprs, ix.indrelid)
                      AND pg_get_expr(o.indpred, o.indrelid) IS NOT DISTINCT FROM pg_get_expr(ix.indpred, ix.indrelid)
                  ) THEN 'duplicate'
                  WHEN s.idx_scan = 0 AND NOT ix.indisunique THEN 'unused'
                END
         FROM pg_stat_user_indexes s JOIN pg_index ix ON ix.indexrelid = s.indexrelid
         ORDER BY pg_relation_size(s.indexrelid) DESC
         LIMIT 200",
    )
    .await?;
    Ok(table(
        &["Schema", "Table", "Index", "Size", "Scans", "Kind", "Hint"],
        rows,
        Some(
            "Scans count since statistics were last reset, on this server only. \
             Check replicas before dropping an index marked unused.",
        ),
    ))
}

async fn activity(c: &Client) -> AppResult<Json> {
    let rows = text_rows(
        c,
        "SELECT pid::text, usename, state,
                date_trunc('second', now() - query_start)::text,
                wait_event_type || ': ' || wait_event,
                left(query, 300)
         FROM pg_stat_activity
         WHERE state <> 'idle' AND pid <> pg_backend_pid() AND backend_type = 'client backend'
         ORDER BY query_start
         LIMIT 20",
    )
    .await?;
    Ok(table(
        &["PID", "User", "State", "Running for", "Waiting on", "Query"],
        rows,
        Some("Other users' queries are hidden unless you have pg_read_all_stats."),
    ))
}
