//! SQLite overview: file facts, largest tables and indexes.
//!
//! Sizes come from the `dbstat` virtual table, which reads every page, so they
//! are skipped for large files. SQLite keeps no index usage statistics, so only
//! duplicate indexes are flagged.

use std::collections::HashMap;

use rusqlite::Connection;
use serde_json::{Value as Json, json};

use super::overview::{fmt_bytes, meter, section, table};
use super::sqlite::{Conn, err};
use crate::error::{AppError, AppResult};

/// Above this the size breakdown is skipped: `dbstat` would read the whole file.
const SIZE_SCAN_LIMIT: i64 = 1 << 30;

pub async fn overview(c: &Conn) -> AppResult<Json> {
    c.run(|db| {
        let bytes = file_bytes(db)?;
        let sizes = if bytes <= SIZE_SCAN_LIMIT {
            object_sizes(db)
        } else {
            Err(AppError::Invalid(
                "Sizes skipped: the file is over 1 GB and measuring them reads every page.",
            ))
        };
        let sections = vec![
            section("Database", facts(db, bytes)),
            section(
                "Largest tables",
                sizes
                    .as_ref()
                    .map_err(clone_err)
                    .and_then(|s| largest(db, s)),
            ),
            section("Indexes", indexes(db, sizes.as_ref().ok())),
        ];
        Ok(json!({ "sections": sections }))
    })
    .await
}

fn clone_err(e: &AppError) -> AppError {
    AppError::Connection(e.to_string())
}

fn pragma_i64(db: &Connection, name: &str) -> AppResult<i64> {
    db.query_row(&format!("PRAGMA {name}"), [], |r| r.get(0))
        .map_err(err)
}

fn file_bytes(db: &Connection) -> AppResult<i64> {
    Ok(pragma_i64(db, "page_count")? * pragma_i64(db, "page_size")?)
}

fn facts(db: &Connection, bytes: i64) -> AppResult<Json> {
    let version: String = db
        .query_row("SELECT sqlite_version()", [], |r| r.get(0))
        .map_err(err)?;
    let journal: String = db
        .query_row("PRAGMA journal_mode", [], |r| r.get(0))
        .map_err(err)?;
    let (pages, free) = (
        pragma_i64(db, "page_count")?,
        pragma_i64(db, "freelist_count")?,
    );
    let (tables, idx): (i64, i64) = db
        .query_row(
            "SELECT count(*) FILTER (WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'),
                    count(*) FILTER (WHERE type = 'index')
             FROM sqlite_schema",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(err)?;
    let free_fraction = if pages > 0 {
        free as f64 / pages as f64
    } else {
        0.0
    };
    // Lots of free pages: VACUUM would shrink the file.
    let free_meter = meter(free_fraction, free_fraction >= 0.25, free_fraction >= 0.5);
    Ok(json!({ "facts": [
        ["Version", version],
        ["Size", fmt_bytes(bytes as f64)],
        ["Free space", format!("{:.0}% ({})", free_fraction * 100.0, fmt_bytes((free * pragma_i64(db, "page_size")?) as f64)), free_meter],
        ["Journal mode", journal.to_uppercase()],
        ["Tables", tables.to_string()],
        ["Indexes", idx.to_string()],
    ] }))
}

/// Bytes per b-tree (table or index), by name.
fn object_sizes(db: &Connection) -> AppResult<HashMap<String, f64>> {
    let mut st = db
        .prepare("SELECT name, SUM(pgsize) FROM dbstat GROUP BY name")
        .map_err(err)?;
    let rows = st
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, f64>(1)?)))
        .map_err(err)?;
    rows.collect::<Result<_, _>>().map_err(err)
}

fn largest(db: &Connection, sizes: &HashMap<String, f64>) -> AppResult<Json> {
    let mut st = db
        .prepare(
            "SELECT t.name, i.name FROM sqlite_schema t
             LEFT JOIN sqlite_schema i ON i.type = 'index' AND i.tbl_name = t.name
             WHERE t.type = 'table' AND t.name NOT LIKE 'sqlite\\_%' ESCAPE '\\'",
        )
        .map_err(err)?;
    let mut per_table: HashMap<String, (f64, f64)> = HashMap::new();
    let pairs = st
        .query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
        })
        .map_err(err)?;
    for pair in pairs {
        let (t, i) = pair.map_err(err)?;
        let e = per_table
            .entry(t.clone())
            .or_insert((sizes.get(&t).copied().unwrap_or(0.0), 0.0));
        if let Some(i) = i {
            e.1 += sizes.get(&i).copied().unwrap_or(0.0);
        }
    }
    let mut list: Vec<_> = per_table.into_iter().collect();
    list.sort_by(|a, b| (b.1.0 + b.1.1).total_cmp(&(a.1.0 + a.1.1)));
    list.truncate(10);
    let rows = list
        .iter()
        .map(|(name, (d, i))| {
            vec![
                Some("main".to_owned()),
                Some(name.clone()),
                Some(fmt_bytes(d + i)),
                Some(fmt_bytes(*d)),
                Some(fmt_bytes(*i)),
            ]
        })
        .collect();
    let values: Vec<[f64; 2]> = list.iter().map(|(_, (d, i))| [*d, *i]).collect();
    let mut t = table(&["Schema", "Table", "Total", "Data", "Indexes"], rows, None);
    t["chart"] = json!({ "label": [1], "total": 2, "series": ["Data", "Indexes"], "unit": "bytes", "values": values });
    Ok(t)
}

fn indexes(db: &Connection, sizes: Option<&HashMap<String, f64>>) -> AppResult<Json> {
    let mut st = db
        .prepare(
            "SELECT t.name, il.name, il.\"unique\", il.origin,
                    (SELECT group_concat(name, ', ') FROM
                       (SELECT name FROM pragma_index_info(il.name) ORDER BY seqno))
             FROM sqlite_schema t JOIN pragma_index_list(t.name) il
             WHERE t.type = 'table'
             ORDER BY t.name, il.name",
        )
        .map_err(err)?;
    type Row = (String, String, bool, String, Option<String>);
    let list: Vec<Row> = st
        .query_map([], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
        })
        .map_err(err)?
        .collect::<Result<_, _>>()
        .map_err(err)?;
    let mut seen: HashMap<(&str, &str), usize> = HashMap::new();
    for (t, _, _, _, cols) in &list {
        *seen.entry((t, cols.as_deref().unwrap_or(""))).or_default() += 1;
    }
    let size = |name: &str| sizes.and_then(|s| s.get(name)).copied();
    let rows: Vec<Vec<Option<String>>> = list
        .iter()
        .map(|(t, name, unique, origin, cols)| {
            let dup = cols.is_some() && seen[&(t.as_str(), cols.as_deref().unwrap_or(""))] > 1;
            vec![
                Some(t.clone()),
                Some(name.clone()),
                cols.clone(),
                size(name).map(fmt_bytes),
                match (origin.as_str(), unique) {
                    ("pk", _) => Some("primary".to_owned()),
                    (_, true) => Some("unique".to_owned()),
                    _ => None,
                },
                dup.then(|| "duplicate".to_owned()),
            ]
        })
        .collect();
    let mut out = table(
        &["Table", "Index", "Columns", "Size", "Kind", "Hint"],
        rows,
        Some("SQLite keeps no index usage statistics, so unused indexes cannot be detected."),
    );
    if sizes.is_some() {
        let values: Vec<f64> = list.iter().map(|r| size(&r.1).unwrap_or(0.0)).collect();
        out["inlineBar"] = json!({ "column": 3, "values": values });
    }
    out["statusColumn"] = json!(5);
    Ok(out)
}
