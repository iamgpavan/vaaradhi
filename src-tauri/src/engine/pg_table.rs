//! PostgreSQL table browsing: filtered, sorted, paginated rows and structure.
//!
//! Safety rules:
//! - Column names come from the catalog; filters/sorts naming anything else are rejected,
//!   and every identifier is quoted.
//! - Filter values are always bound parameters (`$n`), never spliced into SQL.
//! - Everything runs inside `BEGIN READ ONLY … ROLLBACK`, whatever the profile allows.

use std::time::Instant;

use futures_util::StreamExt;
use serde_json::{Value as Json, json};
use tokio_postgres::Client;
use tokio_postgres::types::ToSql;

use super::edits::{self, Applied, Edit};
use super::pg::{pg_err, quote_ident};
use super::sqlgen::{self, Column, Dialect, Param, RowsQuery};
use super::{MAX_ROWS, clip};
use crate::error::{AppError, AppResult};

trait AsSql {
    fn as_sql(&self) -> &(dyn ToSql + Sync);
}

impl AsSql for Param {
    fn as_sql(&self) -> &(dyn ToSql + Sync) {
        match self {
            Param::One(s) => s,
            Param::Many(v) => v,
        }
    }
}

fn qualified(schema: &str, table: &str) -> String {
    format!("{}.{}", quote_ident(schema), quote_ident(table))
}

/// Primary-key columns in key order (empty when the table has none).
pub async fn primary_key(c: &Client, schema: &str, table: &str) -> AppResult<Vec<String>> {
    let rows = c
        .query(
            "SELECT a.attname
             FROM pg_index i
             JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
             WHERE i.indrelid = $1::text::regclass AND i.indisprimary
             ORDER BY array_position(i.indkey::int2[], a.attnum)",
            &[&qualified(schema, table)],
        )
        .await
        .map_err(pg_err)?;
    Ok(rows.iter().map(|r| r.get(0)).collect())
}

/// Save grid edits in one transaction (see `edits` for the rules).
pub async fn apply_edits(
    c: &Client,
    read_only: bool,
    schema: &str,
    table: &str,
    edits: &[Edit],
) -> AppResult<Json> {
    if read_only {
        return Err(AppError::Invalid("read-only connection"));
    }
    let cols = columns(c, schema, table).await?;
    let pk = primary_key(c, schema, table).await?;
    edits::check_batch(edits, &pk)?;
    let target = qualified(schema, table);
    let plans = edits
        .iter()
        .map(|e| edits::plan(&target, &cols, &pk, e, &PgDialect, "DEFAULT VALUES"))
        .collect::<AppResult<Vec<_>>>()?;
    super::pg::no_user_transaction(c).await?;
    c.batch_execute("BEGIN").await.map_err(pg_err)?;
    let res = async {
        for p in &plans {
            let refs: Vec<&(dyn ToSql + Sync)> =
                p.params.iter().map(|s| s as &(dyn ToSql + Sync)).collect();
            let n = c.execute(&p.sql, &refs).await.map_err(pg_err)?;
            if p.one_row && n != 1 {
                return Err(edits::row_changed());
            }
        }
        Ok(())
    }
    .await;
    match res {
        Ok(()) => c.batch_execute("COMMIT").await.map_err(pg_err)?,
        Err(e) => {
            let _ = c.batch_execute("ROLLBACK").await;
            return Err(e);
        }
    }
    let mut applied = Applied::default();
    edits.iter().for_each(|e| applied.count(e));
    Ok(serde_json::to_value(applied)?)
}

pub async fn columns(c: &Client, schema: &str, table: &str) -> AppResult<Vec<Column>> {
    let rows = c
        .query(
            "SELECT a.attname, format_type(a.atttypid, a.atttypmod)
             FROM pg_attribute a
             WHERE a.attrelid = $1::text::regclass AND a.attnum > 0 AND NOT a.attisdropped
             ORDER BY a.attnum",
            &[&qualified(schema, table)],
        )
        .await
        .map_err(pg_err)?;
    if rows.is_empty() {
        return Err(AppError::Invalid("table not found or has no columns"));
    }
    Ok(rows
        .iter()
        .map(|r| Column {
            name: r.get(0),
            ty: r.get(1),
        })
        .collect())
}

struct PgDialect;

impl Dialect for PgDialect {
    fn quote(&self, ident: &str) -> String {
        quote_ident(ident)
    }
    fn placeholder(&self, n: usize) -> String {
        format!("${n}")
    }
    fn typed(&self, p: &str, ty: &str) -> String {
        format!("{p}::text::{ty}")
    }
    fn as_text(&self, ident: &str) -> String {
        format!("{ident}::text")
    }
    fn contains(&self, text: &str, p: &str) -> String {
        format!("strpos(lower({text}), lower({p})) > 0")
    }
    fn array_in(&self) -> bool {
        true
    }
    // Postgres substr() does not count from the end for negative starts.
    fn ends_with(&self, text: &str, a: &str, b: &str) -> String {
        format!("right(lower({text}), length({a})) = lower({b})")
    }
}

fn build_clauses(q: &RowsQuery, cols: &[Column]) -> AppResult<(String, String, Vec<Param>)> {
    sqlgen::build_clauses(q, cols, &PgDialect)
}

async fn in_read_only<T>(
    c: &Client,
    work: impl std::future::Future<Output = AppResult<T>>,
) -> AppResult<T> {
    // Inside a transaction the user opened, a BEGIN/ROLLBACK of ours would end
    // theirs: use a savepoint instead and undo back to it.
    if super::pg::in_user_transaction(c).await? {
        c.batch_execute("SAVEPOINT vaaradhi_read")
            .await
            .map_err(pg_err)?;
        let res = work.await;
        let _ = c
            .batch_execute("ROLLBACK TO SAVEPOINT vaaradhi_read; RELEASE SAVEPOINT vaaradhi_read")
            .await;
        return res;
    }
    c.batch_execute("BEGIN READ ONLY").await.map_err(pg_err)?;
    let res = work.await;
    let _ = c.batch_execute("ROLLBACK").await;
    res
}

pub async fn rows(c: &Client, mut q: RowsQuery) -> AppResult<Json> {
    let limit = (q.limit as usize).clamp(1, MAX_ROWS);
    let started = Instant::now();
    in_read_only(c, async {
        let cols = columns(c, &q.schema, &q.table).await?;
        if q.sorted() {
            q.break_ties(&primary_key(c, &q.schema, &q.table).await?);
        }
        let (where_sql, order_sql, params) = build_clauses(&q, &cols)?;
        let refs: Vec<&(dyn ToSql + Sync)> = params.iter().map(Param::as_sql).collect();
        let select = cols
            .iter()
            .map(|c| format!("{}::text", quote_ident(&c.name)))
            .collect::<Vec<_>>()
            .join(", ");
        let table = qualified(&q.schema, &q.table);
        let sql = format!(
            "SELECT {select} FROM {table}{where_sql}{order_sql} LIMIT {limit} OFFSET {}",
            q.offset
        );
        // Stop at the limit even if a raw filter managed to defeat the LIMIT clause.
        let stream = c
            .query_raw(&sql, refs.iter().copied())
            .await
            .map_err(pg_err)?;
        let mut stream = std::pin::pin!(stream);
        let mut rows: Vec<Vec<Option<String>>> = Vec::new();
        while rows.len() < limit
            && let Some(r) = stream.next().await
        {
            let r = r.map_err(pg_err)?;
            rows.push(
                (0..cols.len())
                    .map(|i| r.get::<_, Option<String>>(i).map(clip))
                    .collect(),
            );
        }
        let elapsed = started.elapsed().as_millis() as u64;
        let (total, estimated) = count(c, &table, &where_sql, &refs).await;
        Ok(json!({
            "columns": cols,
            "rows": rows,
            "total": total,
            "estimated": estimated,
            "elapsedMs": elapsed,
        }))
    })
    .await
}

/// Stream every matching row (filters and sort as in the grid) into `sink`.
pub async fn export(c: &Client, q: &RowsQuery, sink: &crate::row_writer::Sink) -> AppResult<()> {
    in_read_only(c, async {
        let cols = columns(c, &q.schema, &q.table).await?;
        let (where_sql, order_sql, params) = build_clauses(q, &cols)?;
        let refs: Vec<&(dyn ToSql + Sync)> = params.iter().map(Param::as_sql).collect();
        let select = cols
            .iter()
            .map(|c| format!("{}::text", quote_ident(&c.name)))
            .collect::<Vec<_>>()
            .join(", ");
        let table = qualified(&q.schema, &q.table);
        // One past the cap, so a capped export is reported as truncated.
        let cap = crate::row_writer::MAX_ROWS + 1;
        let sql = format!("SELECT {select} FROM {table}{where_sql}{order_sql} LIMIT {cap}");
        let names: Vec<String> = cols.iter().map(|c| c.name.clone()).collect();
        crate::row_writer::lock(sink).columns(&names)?;
        let stream = c
            .query_raw(&sql, refs.iter().copied())
            .await
            .map_err(pg_err)?;
        let mut stream = std::pin::pin!(stream);
        while let Some(row) = stream.next().await {
            let row = row.map_err(pg_err)?;
            let values = (0..cols.len()).map(|i| row.get::<_, Option<&str>>(i));
            if !crate::row_writer::lock(sink).row(values)? {
                break;
            }
        }
        Ok(())
    })
    .await
}

/// Import rows with `COPY … FROM STDIN` (text format) inside one transaction:
/// all rows or none. Columns are checked against the catalog and quoted.
pub async fn import(
    c: &Client,
    schema: &str,
    table: &str,
    data: &crate::row_reader::Import,
) -> AppResult<Json> {
    use futures_util::SinkExt;
    let mapped = data.columns();
    let cols = columns(c, schema, table).await?;
    super::driver::check_import_columns(&mapped, &cols)?;
    let list = mapped
        .iter()
        .map(|c| quote_ident(c))
        .collect::<Vec<_>>()
        .join(", ");
    let sql = format!("COPY {} ({list}) FROM STDIN", qualified(schema, table));
    super::pg::no_user_transaction(c).await?;
    c.batch_execute("BEGIN").await.map_err(pg_err)?;
    let res = async {
        let sink = c
            .copy_in::<_, std::io::Cursor<Vec<u8>>>(&sql)
            .await
            .map_err(pg_err)?;
        let mut sink = std::pin::pin!(sink);
        let mut buf = String::with_capacity(1 << 20);
        let mut n = 0u64;
        for row in data.rows()? {
            let row = row?;
            for (i, v) in row.iter().enumerate() {
                if i > 0 {
                    buf.push('\t');
                }
                crate::row_reader::copy_field(&mut buf, v.as_deref());
            }
            buf.push('\n');
            n += 1;
            if buf.len() >= 1 << 20 {
                let chunk = std::mem::replace(&mut buf, String::with_capacity(1 << 20));
                sink.send(std::io::Cursor::new(chunk.into_bytes()))
                    .await
                    .map_err(pg_err)?;
                data.progress(n, false);
            }
        }
        if !buf.is_empty() {
            sink.send(std::io::Cursor::new(buf.into_bytes()))
                .await
                .map_err(pg_err)?;
        }
        let written = sink.as_mut().finish().await.map_err(pg_err)?;
        data.progress(n, true);
        Ok::<_, AppError>(written)
    }
    .await;
    match res {
        Ok(n) => {
            c.batch_execute("COMMIT").await.map_err(pg_err)?;
            Ok(json!({ "inserted": n }))
        }
        Err(e) => {
            let _ = c.batch_execute("ROLLBACK").await;
            Err(e)
        }
    }
}

/// Row count: planner estimate when unfiltered, otherwise an exact count capped at 3s.
async fn count(
    c: &Client,
    table: &str,
    where_sql: &str,
    params: &[&(dyn ToSql + Sync)],
) -> (Option<i64>, bool) {
    if where_sql.is_empty()
        && let Ok(row) = c
            .query_one(
                "SELECT reltuples::bigint FROM pg_class WHERE oid = $1::text::regclass",
                &[&table],
            )
            .await
    {
        let n: i64 = row.get(0);
        if n >= 0 {
            return (Some(n), true);
        }
    }
    if c.batch_execute("SAVEPOINT vaaradhi_count; SET LOCAL statement_timeout = 3000")
        .await
        .is_err()
    {
        return (None, false);
    }
    let sql = format!("SELECT count(*) FROM {table}{where_sql}");
    match c.query_one(&sql, params).await {
        Ok(row) => (Some(row.get(0)), false),
        Err(_) => {
            let _ = c
                .batch_execute("ROLLBACK TO SAVEPOINT vaaradhi_count")
                .await;
            (None, false)
        }
    }
}

pub async fn structure(c: &Client, schema: &str, table: &str) -> AppResult<Json> {
    in_read_only(c, async {
        let rel = qualified(schema, table);
        let p: &[&(dyn ToSql + Sync)] = &[&rel];
        let cols = c
            .query(
                "SELECT a.attname, format_type(a.atttypid, a.atttypmod), NOT a.attnotnull,
                        pg_get_expr(d.adbin, d.adrelid),
                        COALESCE(a.attnum = ANY(pk.conkey), false),
                        col_description(a.attrelid, a.attnum)
                 FROM pg_attribute a
                 LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
                 LEFT JOIN pg_constraint pk ON pk.conrelid = a.attrelid AND pk.contype = 'p'
                 WHERE a.attrelid = $1::text::regclass AND a.attnum > 0 AND NOT a.attisdropped
                 ORDER BY a.attnum",
                p,
            )
            .await
            .map_err(pg_err)?;
        let indexes = c
            .query(
                "SELECT i.relname, pg_get_indexdef(i.oid), ix.indisunique, ix.indisprimary
                 FROM pg_index ix JOIN pg_class i ON i.oid = ix.indexrelid
                 WHERE ix.indrelid = $1::text::regclass ORDER BY i.relname",
                p,
            )
            .await
            .map_err(pg_err)?;
        let constraints = c
            .query(
                "SELECT conname, contype::text, pg_get_constraintdef(oid)
                 FROM pg_constraint WHERE conrelid = $1::text::regclass ORDER BY contype, conname",
                p,
            )
            .await
            .map_err(pg_err)?;
        let referenced_by = c
            .query(
                "SELECT conrelid::regclass::text, conname, pg_get_constraintdef(oid)
                 FROM pg_constraint WHERE confrelid = $1::text::regclass AND contype = 'f'
                 ORDER BY 1, 2",
                p,
            )
            .await
            .map_err(pg_err)?;
        let info = c
            .query_one(
                "SELECT c.relkind::text, c.reltuples::bigint,
                        pg_total_relation_size(c.oid), obj_description(c.oid, 'pg_class'),
                        CASE WHEN c.relkind IN ('v','m') THEN pg_get_viewdef(c.oid, true) END
                 FROM pg_class c WHERE c.oid = $1::text::regclass",
                p,
            )
            .await
            .map_err(pg_err)?;
        Ok(json!({
            "columns": cols.iter().map(|r| json!({
                "name": r.get::<_, String>(0),
                "type": r.get::<_, String>(1),
                "nullable": r.get::<_, bool>(2),
                "default": r.get::<_, Option<String>>(3),
                "primaryKey": r.get::<_, bool>(4),
                "comment": r.get::<_, Option<String>>(5),
            })).collect::<Vec<_>>(),
            "indexes": indexes.iter().map(|r| json!({
                "name": r.get::<_, String>(0),
                "definition": r.get::<_, String>(1),
                "unique": r.get::<_, bool>(2),
                "primary": r.get::<_, bool>(3),
            })).collect::<Vec<_>>(),
            "constraints": constraints.iter().map(|r| json!({
                "name": r.get::<_, String>(0),
                "kind": match r.get::<_, String>(1).as_str() {
                    "p" => "primary key", "f" => "foreign key", "u" => "unique",
                    "c" => "check", "x" => "exclusion", _ => "other",
                },
                "definition": r.get::<_, String>(2),
            })).collect::<Vec<_>>(),
            "referencedBy": referenced_by.iter().map(|r| json!({
                "table": r.get::<_, String>(0),
                "name": r.get::<_, String>(1),
                "definition": r.get::<_, String>(2),
            })).collect::<Vec<_>>(),
            "kind": info.get::<_, String>(0),
            "estimatedRows": info.get::<_, i64>(1),
            "sizeBytes": info.get::<_, i64>(2),
            "comment": info.get::<_, Option<String>>(3),
            "viewDefinition": info.get::<_, Option<String>>(4),
        }))
    })
    .await
}

/// Tables and columns for editor autocomplete, in one round trip (capped).
pub async fn completions(c: &Client) -> AppResult<Json> {
    let rows = c
        .query(
            "SELECT n.nspname, c.relname, a.attname
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
             JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
             WHERE c.relkind IN ('r','p','v','m','f')
               AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'
             ORDER BY n.nspname, c.relname, a.attnum
             LIMIT 50000",
            &[],
        )
        .await
        .map_err(pg_err)?;
    let mut tables: Vec<Json> = Vec::new();
    let mut last: Option<(String, String)> = None;
    for r in &rows {
        let (schema, table, column): (String, String, String) = (r.get(0), r.get(1), r.get(2));
        if last.as_ref() != Some(&(schema.clone(), table.clone())) {
            tables.push(json!({ "schema": schema, "name": table, "columns": [] }));
            last = Some((schema, table));
        }
        if let Some(cols) = tables.last_mut().and_then(|t| t["columns"].as_array_mut()) {
            cols.push(json!(column));
        }
    }
    Ok(Json::Array(tables))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::sqlgen::{Filter, FilterOp, Sort};

    fn cols() -> Vec<Column> {
        ["id", "name", "weird\"col"]
            .iter()
            .map(|n| Column {
                name: (*n).into(),
                ty: if *n == "id" {
                    "integer".into()
                } else {
                    "text".into()
                },
            })
            .collect()
    }

    fn q(filters: Vec<Filter>, sort: Vec<Sort>) -> RowsQuery {
        RowsQuery {
            schema: "s".into(),
            table: "t".into(),
            filters,
            any: false,
            raw: None,
            sort,
            limit: 10,
            offset: 0,
        }
    }

    fn f(column: &str, op: FilterOp, value: Option<&str>) -> Filter {
        Filter {
            column: column.into(),
            op,
            value: value.map(Into::into),
            values: vec![],
        }
    }

    #[test]
    fn values_are_bound_never_spliced() {
        let evil = "x'; DROP TABLE t; --";
        let (w, _, params) = build_clauses(
            &q(vec![f("name", FilterOp::Eq, Some(evil))], vec![]),
            &cols(),
        )
        .unwrap();
        assert_eq!(w, " WHERE (\"name\" = $1::text::text)");
        assert!(!w.contains("DROP"));
        assert!(matches!(&params[0], Param::One(v) if v == evil));
    }

    #[test]
    fn unknown_columns_are_rejected() {
        let bad = q(vec![f("id\" OR 1=1 --", FilterOp::IsNull, None)], vec![]);
        assert!(build_clauses(&bad, &cols()).is_err());
        let bad_sort = q(
            vec![],
            vec![Sort {
                column: "nope".into(),
                desc: false,
            }],
        );
        assert!(build_clauses(&bad_sort, &cols()).is_err());
    }

    #[test]
    fn identifiers_are_quoted() {
        let (w, o, _) = build_clauses(
            &q(
                vec![f("weird\"col", FilterOp::NotNull, None)],
                vec![Sort {
                    column: "weird\"col".into(),
                    desc: true,
                }],
            ),
            &cols(),
        )
        .unwrap();
        assert_eq!(w, " WHERE (\"weird\"\"col\" IS NOT NULL)");
        assert_eq!(o, " ORDER BY \"weird\"\"col\" DESC");
    }

    #[test]
    fn combines_with_or_and_raw() {
        let mut query = q(
            vec![
                f("id", FilterOp::Gt, Some("5")),
                f("name", FilterOp::Contains, Some("a")),
            ],
            vec![],
        );
        query.any = true;
        query.raw = Some("id < 100".into());
        let (w, _, p) = build_clauses(&query, &cols()).unwrap();
        assert_eq!(
            w,
            " WHERE (\"id\" > $1::text::integer OR strpos(lower(\"name\"::text), lower($2)) > 0) AND (\nid < 100\n)"
        );
        assert_eq!(p.len(), 2);
    }

    #[test]
    fn requires_values() {
        assert!(build_clauses(&q(vec![f("id", FilterOp::Eq, None)], vec![]), &cols()).is_err());
        let between = Filter {
            column: "id".into(),
            op: FilterOp::Between,
            value: None,
            values: vec!["1".into()],
        };
        assert!(build_clauses(&q(vec![between], vec![]), &cols()).is_err());
    }
}
