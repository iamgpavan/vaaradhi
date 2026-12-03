//! MySQL / MariaDB schema graph and overview, from `information_schema`.
//!
//! Index sizes (`mysql.innodb_index_stats`) and usage
//! (`performance_schema`) need extra privileges; without them those columns
//! are left blank rather than failing the section.

use std::collections::HashMap;

use mysql_async::prelude::Queryable;
use mysql_async::{Conn, Params, Row};
use serde_json::{Value as Json, json};

use super::graph::{GraphColumn, GraphEdge, SchemaGraph};
use super::mysql_db::{SYSTEM_SCHEMAS, my_err, row_text};
use super::overview::{fmt_bytes, meter, section, split_numbers, table};
use crate::error::AppResult;

/// Every value as text. Parameterless statements use the text protocol:
/// some servers refuse `SHOW` as a prepared statement.
async fn rows(
    c: &mut Conn,
    sql: &str,
    params: impl Into<Params>,
) -> AppResult<Vec<Vec<Option<String>>>> {
    let rows: Vec<Row> = match params.into() {
        Params::Empty => c.query(sql).await,
        p => c.exec(sql, p).await,
    }
    .map_err(my_err)?;
    Ok(rows.iter().map(|r| row_text(r, r.len())).collect())
}

fn s(v: &Option<String>) -> String {
    v.clone().unwrap_or_default()
}

pub async fn schema_graph(c: &mut Conn, schema: &str) -> AppResult<Json> {
    let mut g = SchemaGraph::default();
    let cols = rows(
        c,
        "SELECT c.table_name, t.table_type, c.column_name, c.column_type, c.is_nullable, c.column_key
         FROM information_schema.columns c
         JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
         WHERE c.table_schema = ?
         ORDER BY c.table_name, c.ordinal_position",
        (schema,),
    )
    .await?;
    for r in &cols {
        let kind = if s(&r[1]).contains("VIEW") {
            "view"
        } else {
            "table"
        };
        g.push_column(
            schema,
            &s(&r[0]),
            kind,
            GraphColumn {
                name: s(&r[2]),
                ty: s(&r[3]),
                nullable: s(&r[4]) == "YES",
                pk: s(&r[5]) == "PRI",
            },
        );
    }
    let fks = rows(
        c,
        "SELECT constraint_name, table_schema, table_name, column_name,
                referenced_table_schema, referenced_table_name, referenced_column_name
         FROM information_schema.key_column_usage
         WHERE referenced_table_name IS NOT NULL AND (table_schema = ? OR referenced_table_schema = ?)
         ORDER BY table_schema, table_name, constraint_name, ordinal_position",
        (schema, schema),
    )
    .await?;
    g.edges = group_foreign_keys(fks.iter().map(|r| r.iter().map(s).collect()));
    super::driver::to_json(g)
}

/// One row per column of each foreign key, ordered by key, into one edge per key.
fn group_foreign_keys(rows: impl Iterator<Item = Vec<String>>) -> Vec<GraphEdge> {
    let mut edges: Vec<GraphEdge> = Vec::new();
    for r in rows {
        let [name, fs, ft, fc, ts, tt, tc] = <[String; 7]>::try_from(r).unwrap_or_default();
        match edges.last_mut() {
            Some(e) if e.name == name && e.from_schema == fs && e.from_table == ft => {
                e.from_columns.push(fc);
                e.to_columns.push(tc);
            }
            _ => edges.push(GraphEdge {
                name,
                from_schema: fs,
                from_table: ft,
                from_columns: vec![fc],
                to_schema: ts,
                to_table: tt,
                to_columns: vec![tc],
                inferred: false,
            }),
        }
    }
    edges
}

/// The current database, or every non-system database when none is selected.
fn in_scope(col: &str) -> String {
    format!("(({col} = DATABASE()) OR (DATABASE() IS NULL AND {col} NOT IN {SYSTEM_SCHEMAS}))")
}

pub async fn overview(c: &mut Conn) -> AppResult<Json> {
    let sections = vec![
        section("Server", server(c).await),
        section("Largest tables", largest_tables(c).await),
        section("Indexes", indexes(c).await),
        section("Active queries", activity(c).await),
    ];
    Ok(json!({ "sections": sections }))
}

fn uptime(secs: u64) -> String {
    let (d, h, m, s) = (secs / 86400, secs / 3600 % 24, secs / 60 % 60, secs % 60);
    match d {
        0 => format!("{h:02}:{m:02}:{s:02}"),
        1 => format!("1 day {h:02}:{m:02}:{s:02}"),
        _ => format!("{d} days {h:02}:{m:02}:{s:02}"),
    }
}

async fn server(c: &mut Conn) -> AppResult<Json> {
    let base = rows(
        c,
        &format!(
            "SELECT VERSION(), COALESCE(DATABASE(), 'all databases'), @@max_connections, @@read_only,
                    (SELECT COALESCE(SUM(data_length + index_length), 0) FROM information_schema.tables
                     WHERE {})",
            in_scope("table_schema")
        ),
        (),
    )
    .await?;
    let b = base.first().cloned().unwrap_or_default();
    let status: HashMap<String, f64> = rows(
        c,
        "SHOW GLOBAL STATUS WHERE Variable_name IN
           ('Uptime', 'Threads_connected', 'Innodb_buffer_pool_reads', 'Innodb_buffer_pool_read_requests')",
        (),
    )
    .await?
    .into_iter()
    .map(|r| (s(&r[0]), s(&r[1]).parse().unwrap_or(0.0)))
    .collect();
    let num = |i: usize| {
        b.get(i)
            .map(s)
            .and_then(|v| v.parse::<f64>().ok())
            .unwrap_or(0.0)
    };
    let (used, max) = (
        status.get("Threads_connected").copied().unwrap_or(0.0),
        num(2),
    );
    let mut facts = vec![
        json!(["Version", b.first().map(s).unwrap_or_default()]),
        json!([
            "Uptime",
            uptime(status.get("Uptime").copied().unwrap_or(0.0) as u64)
        ]),
        json!(["Database", b.get(1).map(s).unwrap_or_default()]),
        json!(["Size", fmt_bytes(num(4))]),
    ];
    let mut conn = json!(["Connections", format!("{used} / {max}")]);
    if max > 0.0 {
        let f = used / max;
        conn.as_array_mut()
            .unwrap()
            .push(meter(f, f >= 0.8, f >= 0.95));
    }
    facts.push(conn);
    facts.push(json!([
        "Read only",
        if num(3) > 0.0 { "ON" } else { "OFF" }
    ]));
    let requests = status
        .get("Innodb_buffer_pool_read_requests")
        .copied()
        .unwrap_or(0.0);
    if requests > 0.0 {
        // Reads that missed the buffer pool and went to disk.
        let hit = 1.0
            - status
                .get("Innodb_buffer_pool_reads")
                .copied()
                .unwrap_or(0.0)
                / requests;
        facts.push(json!([
            "Buffer pool hit ratio",
            format!("{:.1}%", hit * 100.0),
            meter(hit, hit < 0.95, hit < 0.9)
        ]));
    }
    Ok(json!({ "facts": facts }))
}

async fn largest_tables(c: &mut Conn) -> AppResult<Json> {
    let mut list = rows(
        c,
        &format!(
            "SELECT table_schema, table_name, table_rows, data_length, index_length
             FROM information_schema.tables
             WHERE table_type = 'BASE TABLE' AND {}
             ORDER BY data_length + index_length DESC LIMIT 10",
            in_scope("table_schema")
        ),
        (),
    )
    .await?;
    let values = split_numbers(&mut list, 2);
    let rows: Vec<Vec<Option<String>>> = list
        .into_iter()
        .zip(&values)
        .map(|(r, v)| {
            vec![
                r[0].clone(),
                r[1].clone(),
                Some(fmt_bytes(v[0] + v[1])),
                Some(fmt_bytes(v[0])),
                Some(fmt_bytes(v[1])),
                r[2].clone(),
            ]
        })
        .collect();
    let mut t = table(
        &["Schema", "Table", "Total", "Data", "Indexes", "Rows (est.)"],
        rows,
        None,
    );
    t["chart"] = json!({ "label": [0, 1], "total": 2, "series": ["Data", "Indexes"], "unit": "bytes", "values": values });
    Ok(t)
}

type IndexKey = (String, String, String);

async fn indexes(c: &mut Conn) -> AppResult<Json> {
    let list = rows(
        c,
        &format!(
            "SELECT table_schema, table_name, index_name,
                    GROUP_CONCAT(column_name ORDER BY seq_in_index SEPARATOR ', '), MIN(non_unique)
             FROM information_schema.statistics WHERE {}
             GROUP BY table_schema, table_name, index_name
             ORDER BY table_schema, table_name, index_name LIMIT 200",
            in_scope("table_schema")
        ),
        (),
    )
    .await?;
    let keyed = |r: &[Option<String>]| (s(&r[0]), s(&r[1]), s(&r[2]));
    // Optional: both need privileges a read-only user often lacks.
    let sizes: Option<HashMap<IndexKey, f64>> = rows(
        c,
        &format!(
            "SELECT database_name, table_name, index_name, stat_value * @@innodb_page_size
             FROM mysql.innodb_index_stats WHERE stat_name = 'size' AND {}",
            in_scope("database_name")
        ),
        (),
    )
    .await
    .ok()
    .map(|rs| {
        rs.iter()
            .map(|r| (keyed(r), s(&r[3]).parse().unwrap_or(0.0)))
            .collect()
    });
    let usage: Option<HashMap<IndexKey, f64>> = rows(
        c,
        &format!(
            "SELECT object_schema, object_name, index_name, count_star
             FROM performance_schema.table_io_waits_summary_by_index_usage
             WHERE index_name IS NOT NULL AND {}",
            in_scope("object_schema")
        ),
        (),
    )
    .await
    .ok()
    .map(|rs| {
        rs.iter()
            .map(|r| (keyed(r), s(&r[3]).parse().unwrap_or(0.0)))
            .collect()
    });

    let mut same_cols: HashMap<(String, String, String), usize> = HashMap::new();
    for r in &list {
        *same_cols.entry((s(&r[0]), s(&r[1]), s(&r[3]))).or_default() += 1;
    }
    let mut out: Vec<(f64, Vec<Option<String>>)> = list
        .iter()
        .map(|r| {
            let k = keyed(r);
            let primary = k.2 == "PRIMARY";
            let unique = s(&r[4]) == "0";
            let size = sizes.as_ref().and_then(|m| m.get(&k)).copied();
            let scans = usage.as_ref().and_then(|m| m.get(&k)).copied();
            let hint = if same_cols[&(s(&r[0]), s(&r[1]), s(&r[3]))] > 1 {
                Some("duplicate")
            } else if scans == Some(0.0) && !unique {
                Some("unused")
            } else {
                None
            };
            let row = vec![
                r[0].clone(),
                r[1].clone(),
                r[2].clone(),
                r[3].clone(),
                size.map(fmt_bytes),
                scans.map(|n| format!("{n}")),
                match (primary, unique) {
                    (true, _) => Some("primary".to_owned()),
                    (_, true) => Some("unique".to_owned()),
                    _ => None,
                },
                hint.map(str::to_owned),
            ];
            (size.unwrap_or(0.0), row)
        })
        .collect();
    if sizes.is_some() {
        out.sort_by(|a, b| b.0.total_cmp(&a.0));
    }
    let note = match (sizes.is_some(), usage.is_some()) {
        (true, true) => {
            "Scans count since the server started (performance_schema). Check replicas before dropping an index marked unused."
        }
        (_, false) => {
            "Usage needs SELECT on performance_schema; unused indexes cannot be detected without it."
        }
        (false, true) => "Index sizes need SELECT on mysql.innodb_index_stats.",
    };
    let values: Vec<f64> = out.iter().map(|o| o.0).collect();
    let mut t = table(
        &[
            "Schema", "Table", "Index", "Columns", "Size", "Scans", "Kind", "Hint",
        ],
        out.into_iter().map(|o| o.1).collect(),
        Some(note),
    );
    if sizes.is_some() {
        t["inlineBar"] = json!({ "column": 4, "values": values });
    }
    t["statusColumn"] = json!(7);
    Ok(t)
}

async fn activity(c: &mut Conn) -> AppResult<Json> {
    let list = rows(
        c,
        "SELECT id, user, command, time, state, LEFT(info, 300)
         FROM information_schema.processlist
         WHERE command NOT IN ('Sleep', 'Daemon', 'Binlog Dump') AND id <> CONNECTION_ID()
         ORDER BY time DESC LIMIT 20",
        (),
    )
    .await?;
    let rows = list
        .into_iter()
        .map(|mut r| {
            r[3] = r[3].as_deref().and_then(|t| t.parse().ok()).map(uptime);
            r
        })
        .collect();
    Ok(super::overview::killable(
        table(
            &["ID", "User", "Command", "Running for", "State", "Query"],
            rows,
            Some("Other users' queries are hidden unless you have the PROCESS privilege."),
        ),
        0,
        true,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(name: &str, table: &str, col: &str, target: &str, tcol: &str) -> Vec<String> {
        [name, "app", table, col, "app", target, tcol]
            .map(str::to_owned)
            .to_vec()
    }

    #[test]
    fn foreign_key_rows_group_into_one_edge_per_key() {
        let edges = group_foreign_keys(
            [
                row("fk_a", "orders", "user_id", "users", "id"),
                row("fk_b", "orders", "shop_id", "shops", "id"),
                row("fk_b", "orders", "region", "shops", "region"),
                row("fk_a", "returns", "user_id", "users", "id"),
            ]
            .into_iter(),
        );
        assert_eq!(edges.len(), 3);
        assert_eq!(edges[1].from_columns, ["shop_id", "region"]);
        assert_eq!(edges[1].to_columns, ["id", "region"]);
        // Same constraint name on another table is a separate key.
        assert_eq!(edges[2].from_table, "returns");
    }

    #[test]
    fn uptime_reads_naturally() {
        assert_eq!(uptime(59), "00:00:59");
        assert_eq!(uptime(86400 + 3661), "1 day 01:01:01");
        assert_eq!(uptime(3 * 86400), "3 days 00:00:00");
    }
}
