//! SQLite (local files). Read-only profiles open the file with SQLITE_OPEN_READ_ONLY,
//! so SQLite itself rejects every write. Work runs on a blocking thread so `cancel`
//! can interrupt it.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use rusqlite::types::ValueRef;
use rusqlite::{Connection, InterruptHandle, OpenFlags, params_from_iter};
use serde_json::{Value as Json, json};

use super::driver::{Canceller, Driver, Sink, SqlExport, SqlOp, parse_op, to_json, unsupported};
use super::edits::{self, Applied, Edit};
use super::graph::{GraphColumn, GraphEdge, SchemaGraph};
use super::sqlgen::{self, Column, Dialect, Flavor, Param, RowsQuery};
use super::{MAX_ROWS, Node, clip};
use crate::error::{AppError, AppResult};
use crate::profiles::Profile;
use crate::row_writer;
use crate::tunnel::expand_home;

pub struct Conn {
    db: Arc<Mutex<Connection>>,
    interrupt: Arc<InterruptHandle>,
    read_only: bool,
}

impl Conn {
    /// Thread-safe handle that aborts the running statement.
    pub fn interrupt_handle(&self) -> Arc<InterruptHandle> {
        self.interrupt.clone()
    }

    /// Run blocking work on the connection off the session's async thread.
    pub(super) async fn run<T: Send + 'static>(
        &self,
        f: impl FnOnce(&Connection) -> AppResult<T> + Send + 'static,
    ) -> AppResult<T> {
        let db = self.db.clone();
        tokio::task::spawn_blocking(move || {
            let guard = db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            f(&guard)
        })
        .await
        .map_err(|_| AppError::Disconnected("SQLite worker stopped".into()))?
    }
}

pub(super) fn err(e: rusqlite::Error) -> AppError {
    if let rusqlite::Error::SqliteFailure(f, _) = &e
        && f.code == rusqlite::ErrorCode::OperationInterrupted
    {
        return AppError::Cancelled;
    }
    AppError::Connection(format!("SQLite: {e}"))
}

pub fn open(p: &Profile) -> AppResult<Conn> {
    let raw = p
        .path
        .as_deref()
        .ok_or(AppError::Invalid("SQLite needs a database file"))?;
    let path: PathBuf = expand_home(std::path::Path::new(raw));
    let meta =
        std::fs::metadata(&path).map_err(|_| AppError::Invalid("database file not found"))?;
    if !meta.is_file() {
        return Err(AppError::Invalid("database path is not a file"));
    }
    // Never create files; never follow URI parameters from the path.
    let mode = if p.read_only {
        OpenFlags::SQLITE_OPEN_READ_ONLY
    } else {
        OpenFlags::SQLITE_OPEN_READ_WRITE
    };
    let db =
        Connection::open_with_flags(&path, mode | OpenFlags::SQLITE_OPEN_NO_MUTEX).map_err(err)?;
    db.busy_timeout(Duration::from_secs(5)).map_err(err)?;
    if p.read_only {
        db.pragma_update(None, "query_only", true).map_err(err)?;
    }
    let interrupt = Arc::new(db.get_interrupt_handle());
    Ok(Conn {
        db: Arc::new(Mutex::new(db)),
        interrupt,
        read_only: p.read_only,
    })
}

fn text(v: ValueRef<'_>) -> Option<String> {
    match v {
        ValueRef::Text(t) => Some(clip(String::from_utf8_lossy(t).into_owned())),
        ValueRef::Blob(b) => Some(hex(&b[..b.len().min(4096)])),
        v => full_text(v),
    }
}

/// A value exactly as stored (exports: nothing is clipped).
fn full_text(v: ValueRef<'_>) -> Option<String> {
    match v {
        ValueRef::Null => None,
        ValueRef::Integer(i) => Some(i.to_string()),
        ValueRef::Real(f) => Some(f.to_string()),
        ValueRef::Text(t) => Some(String::from_utf8_lossy(t).into_owned()),
        ValueRef::Blob(b) => Some(hex(b)),
    }
}

fn hex(b: &[u8]) -> String {
    let mut s = String::with_capacity(2 + b.len() * 2);
    s.push_str("\\x");
    for x in b {
        s.push_str(&format!("{x:02x}"));
    }
    s
}

pub fn quote(ident: &str) -> String {
    format!("\"{}\"", ident.replace('"', "\"\""))
}

pub async fn version(c: &Conn) -> AppResult<String> {
    c.run(|db| {
        let v: String = db
            .query_row("SELECT sqlite_version()", [], |r| r.get(0))
            .map_err(err)?;
        Ok(format!("SQLite {v}"))
    })
    .await
}

pub async fn browse(c: &Conn, path: &[String]) -> AppResult<Vec<Node>> {
    let path = path.to_vec();
    c.run(move |db| {
        let nodes = match path.as_slice() {
            [] => {
                let mut st = db.prepare("SELECT name FROM pragma_database_list ORDER BY seq").map_err(err)?;
                st.query_map([], |r| r.get::<_, String>(0))
                    .map_err(err)?
                    .filter_map(Result::ok)
                    .map(|name| Node { name, kind: "schema", detail: None, leaf: false, rows: None })
                    .collect()
            }
            [schema] => {
                let sql = format!(
                    "SELECT name, type FROM {}.sqlite_schema WHERE type IN ('table','view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name",
                    quote(schema)
                );
                let mut st = db.prepare(&sql).map_err(err)?;
                st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                    .map_err(err)?
                    .filter_map(Result::ok)
                    .map(|(name, ty)| Node { name, kind: if ty == "view" { "view" } else { "table" }, detail: None, leaf: false, rows: None })
                    .collect()
            }
            [schema, table] => columns(db, schema, table)?
                .into_iter()
                .map(|c| Node { name: c.name, kind: "column", detail: Some(c.ty), leaf: true, rows: None })
                .collect(),
            _ => Vec::new(),
        };
        Ok(nodes)
    })
    .await
}

/// Primary-key columns in key order (empty for rowid-only tables).
fn primary_key(db: &Connection, schema: &str, table: &str) -> AppResult<Vec<String>> {
    let mut st = db
        .prepare("SELECT name FROM pragma_table_info(?1, ?2) WHERE pk > 0 ORDER BY pk")
        .map_err(err)?;
    let names = st
        .query_map([table, schema], |r| r.get::<_, String>(0))
        .map_err(err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(err)?;
    Ok(names)
}

/// Save grid edits in one transaction (see `edits` for the rules). Read-only
/// profiles open the file read-only, so writes fail there anyway.
pub async fn apply_edits(
    c: &Conn,
    schema: String,
    table: String,
    list: Vec<Edit>,
) -> AppResult<Json> {
    c.run(move |db| {
        let cols = columns(db, &schema, &table)?;
        let pk = primary_key(db, &schema, &table)?;
        edits::check_batch(&list, &pk)?;
        let target = format!("{}.{}", quote(&schema), quote(&table));
        let plans = list
            .iter()
            .map(|e| edits::plan(&target, &cols, &pk, e, &SqliteDialect, "DEFAULT VALUES"))
            .collect::<AppResult<Vec<_>>>()?;
        db.execute_batch("BEGIN IMMEDIATE").map_err(err)?;
        let res = plans.iter().try_for_each(|p| {
            let n = db
                .execute(&p.sql, params_from_iter(p.params.iter()))
                .map_err(err)?;
            if p.one_row && n != 1 {
                Err(edits::row_changed())
            } else {
                Ok(())
            }
        });
        match res {
            Ok(()) => db.execute_batch("COMMIT").map_err(err)?,
            Err(e) => {
                let _ = db.execute_batch("ROLLBACK");
                return Err(e);
            }
        }
        let mut applied = Applied::default();
        list.iter().for_each(|e| applied.count(e));
        Ok(serde_json::to_value(applied)?)
    })
    .await
}

fn columns(db: &Connection, schema: &str, table: &str) -> AppResult<Vec<Column>> {
    let mut st = db
        .prepare("SELECT name, type FROM pragma_table_info(?1, ?2) ORDER BY cid")
        .map_err(err)?;
    let cols: Vec<Column> = st
        .query_map([table, schema], |r| {
            let ty: String = r.get(1)?;
            Ok(Column {
                name: r.get(0)?,
                ty: if ty.is_empty() { "any".into() } else { ty },
            })
        })
        .map_err(err)?
        .filter_map(Result::ok)
        .collect();
    if cols.is_empty() {
        return Err(AppError::Invalid("table not found or has no columns"));
    }
    Ok(cols)
}

/// Tables, columns and foreign keys of one attached database, in two queries.
pub async fn schema_graph(c: &Conn, schema: String) -> AppResult<Json> {
    c.run(move |db| {
        let mut g = SchemaGraph::default();
        let sql = format!(
            "SELECT m.name, m.type, p.name, p.type, p.\"notnull\", p.pk
             FROM {}.sqlite_schema m JOIN pragma_table_info(m.name, ?1) p
             WHERE m.type IN ('table','view') AND m.name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
             ORDER BY m.name, p.cid",
            quote(&schema)
        );
        let mut st = db.prepare(&sql).map_err(err)?;
        let mut rows = st.query([&schema]).map_err(err)?;
        while let Some(r) = rows.next().map_err(err)? {
            let (table, kind, name, ty): (String, String, String, String) = (
                r.get(0).map_err(err)?,
                r.get(1).map_err(err)?,
                r.get(2).map_err(err)?,
                r.get(3).map_err(err)?,
            );
            let (not_null, pk): (bool, i64) = (r.get(4).map_err(err)?, r.get(5).map_err(err)?);
            let kind = if kind == "view" { "view" } else { "table" };
            g.push_column(
                &schema,
                &table,
                kind,
                GraphColumn {
                    name,
                    ty: if ty.is_empty() { "any".into() } else { ty },
                    pk: pk > 0,
                    nullable: !not_null,
                },
            );
        }
        let sql = format!(
            "SELECT m.name, f.id, f.\"table\", f.\"from\", f.\"to\"
             FROM {}.sqlite_schema m JOIN pragma_foreign_key_list(m.name, ?1) f
             WHERE m.type = 'table' ORDER BY m.name, f.id, f.seq",
            quote(&schema)
        );
        let mut st = db.prepare(&sql).map_err(err)?;
        let mut rows = st.query([&schema]).map_err(err)?;
        let mut last: Option<(String, i64)> = None;
        while let Some(r) = rows.next().map_err(err)? {
            let (table, id, target, from, to): (String, i64, String, String, Option<String>) = (
                r.get(0).map_err(err)?,
                r.get(1).map_err(err)?,
                r.get(2).map_err(err)?,
                r.get(3).map_err(err)?,
                r.get(4).map_err(err)?,
            );
            let key = Some((table.clone(), id));
            if last != key {
                g.edges.push(GraphEdge {
                    name: format!("{table}_fk{id}"),
                    from_schema: schema.clone(),
                    from_table: table,
                    from_columns: Vec::new(),
                    to_schema: schema.clone(),
                    to_table: target,
                    to_columns: Vec::new(),
                    inferred: false,
                });
                last = key;
            }
            let e = g.edges.last_mut().unwrap();
            e.from_columns.push(from);
            e.to_columns.push(to.unwrap_or_default());
        }
        g.fill_implicit_targets();
        to_json(g)
    })
    .await
}

/// Statements refused on a read-only connection even though the file is opened
/// read-only: turning `query_only` off, attaching other files, or `VACUUM INTO`
/// a new one.
fn read_only_allowed(sql: &str) -> AppResult<()> {
    let kw = sqlgen::first_keyword(sql);
    let refused = match kw.as_str() {
        "ATTACH" | "DETACH" | "VACUUM" => true,
        "PRAGMA" => sql.to_ascii_lowercase().contains("query_only"),
        _ => false,
    };
    if refused {
        return Err(AppError::Invalid(
            "that statement is not allowed on a read-only connection",
        ));
    }
    Ok(())
}

/// Run one statement; at most MAX_ROWS rows are returned.
pub async fn query(
    c: &Conn,
    sql: &str,
    limit: usize,
    values: Vec<Option<String>>,
) -> AppResult<Json> {
    match sqlgen::statement_count(sql, Flavor::Sqlite) {
        0 => return Err(AppError::Invalid("nothing to run")),
        1 => {}
        _ => return Err(AppError::Invalid("SQLite runs one statement at a time")),
    }
    if c.read_only {
        read_only_allowed(sql)?;
    }
    let sql = sql.to_owned();
    c.run(move |db| {
        let started = Instant::now();
        let mut st = db.prepare(&sql).map_err(err)?;
        let columns: Vec<String> = st.column_names().map(str::to_owned).collect();
        if columns.is_empty() {
            let n = st.execute(params_from_iter(values.iter())).map_err(err)?;
            return Ok(json!({ "columns": [], "rows": [], "rowCount": 0, "truncated": false, "affected": n, "elapsedMs": started.elapsed().as_millis() as u64 }));
        }
        let mut rows = st.query(params_from_iter(values.iter())).map_err(err)?;
        let (mut out, mut count) = (Vec::new(), 0u64);
        while let Some(r) = rows.next().map_err(err)? {
            count += 1;
            if out.len() < limit {
                out.push((0..columns.len()).map(|i| r.get_ref(i).map(text).unwrap_or(None)).collect::<Vec<_>>());
            } else if count > 100_000.max(limit as u64) {
                break; // stop counting huge results
            }
        }
        Ok(json!({
            "columns": columns, "rows": out, "rowCount": count, "truncated": count as usize > out.len(),
            "affected": null, "elapsedMs": started.elapsed().as_millis() as u64,
        }))
    })
    .await
}

/// Write every row of `st` (already bound) into `sink`.
fn drain(mut rows: rusqlite::Rows<'_>, n: usize, sink: &Sink) -> AppResult<()> {
    while let Some(r) = rows.next().map_err(err)? {
        let values: Vec<Option<String>> = (0..n)
            .map(|i| r.get_ref(i).map(full_text).unwrap_or(None))
            .collect();
        if !row_writer::lock(sink).row(values.iter().map(Option::as_deref))? {
            break;
        }
    }
    Ok(())
}

/// Export one statement's rows. Only a read-only SELECT/WITH/VALUES statement is
/// accepted, so an export never writes even on a writable connection.
pub async fn export_query(
    c: &Conn,
    sql: &str,
    values: Vec<Option<String>>,
    sink: &Sink,
) -> AppResult<()> {
    if sqlgen::statement_count(sql, Flavor::Sqlite) != 1 {
        return Err(AppError::Invalid("export runs exactly one statement"));
    }
    if !matches!(
        sqlgen::first_keyword(sql).as_str(),
        "SELECT" | "WITH" | "VALUES"
    ) {
        return Err(AppError::Invalid(
            "only SELECT, WITH and VALUES statements can be exported",
        ));
    }
    let (sql, sink) = (sql.to_owned(), sink.clone());
    c.run(move |db| {
        let mut st = db.prepare(&sql).map_err(err)?;
        if !st.readonly() || st.column_count() == 0 {
            return Err(AppError::Invalid(
                "only statements that read rows can be exported",
            ));
        }
        let names: Vec<String> = st.column_names().map(str::to_owned).collect();
        row_writer::lock(&sink).columns(&names)?;
        drain(
            st.query(params_from_iter(values.iter())).map_err(err)?,
            names.len(),
            &sink,
        )
    })
    .await
}

/// Export every matching row of a table (filters and sort as in the grid).
pub async fn export_table(c: &Conn, q: RowsQuery, sink: &Sink) -> AppResult<()> {
    let sink = sink.clone();
    c.run(move |db| {
        let cols = columns(db, &q.schema, &q.table)?;
        let (where_sql, order_sql, params) = sqlgen::build_clauses(&q, &cols, &SqliteDialect)?;
        let values: Vec<String> = params
            .into_iter()
            .map(|p| match p {
                Param::One(v) => v,
                Param::Many(_) => unreachable!("SQLite binds lists element-wise"),
            })
            .collect();
        let table = format!("{}.{}", quote(&q.schema), quote(&q.table));
        let select = cols
            .iter()
            .map(|c| quote(&c.name))
            .collect::<Vec<_>>()
            .join(", ");
        let cap = row_writer::MAX_ROWS + 1;
        let sql = format!("SELECT {select} FROM {table}{where_sql}{order_sql} LIMIT {cap}");
        let mut st = db.prepare(&sql).map_err(err)?;
        if !st.readonly() {
            return Err(AppError::Invalid(
                "only statements that read rows can be exported",
            ));
        }
        let names: Vec<String> = cols.iter().map(|c| c.name.clone()).collect();
        row_writer::lock(&sink).columns(&names)?;
        drain(
            st.query(params_from_iter(values.iter())).map_err(err)?,
            names.len(),
            &sink,
        )
    })
    .await
}

/// Import rows with one prepared INSERT inside a transaction: all or none.
/// Errors name the record that failed.
pub async fn import(
    c: &Conn,
    schema: String,
    table: String,
    data: super::driver::ImportData,
) -> AppResult<Json> {
    c.run(move |db| {
        let mapped = data.columns();
        let cols = columns(db, &schema, &table)?;
        super::driver::check_import_columns(&mapped, &cols)?;
        let sql = format!(
            "INSERT INTO {}.{} ({}) VALUES ({})",
            quote(&schema),
            quote(&table),
            mapped
                .iter()
                .map(|c| quote(c))
                .collect::<Vec<_>>()
                .join(", "),
            (1..=mapped.len())
                .map(|i| format!("?{i}"))
                .collect::<Vec<_>>()
                .join(", ")
        );
        let tx = db.unchecked_transaction().map_err(err)?;
        let mut n = 0u64;
        {
            let mut st = tx.prepare(&sql).map_err(err)?;
            for row in data.rows()? {
                let row = row?;
                n += 1;
                st.execute(params_from_iter(row.iter()))
                    .map_err(|e| match err(e) {
                        AppError::Connection(m) => AppError::Connection(format!("row {n}: {m}")),
                        other => other,
                    })?;
                data.progress(n, false);
            }
        }
        tx.commit().map_err(err)?;
        data.progress(n, true);
        Ok(json!({ "inserted": n }))
    })
    .await
}

/// Placeholders rewritten to `?` with their values in order (none without params).
fn bound(
    sql: &str,
    params: Option<Vec<super::params::Param>>,
) -> AppResult<(String, Vec<Option<String>>)> {
    match params {
        None => Ok((sql.to_owned(), Vec::new())),
        Some(p) => {
            let b = super::params::bind(sql, super::params::Kind::Sqlite, &p)?;
            Ok((b.sql, b.values))
        }
    }
}

struct SqliteDialect;

impl Dialect for SqliteDialect {
    fn quote(&self, ident: &str) -> String {
        quote(ident)
    }
    fn placeholder(&self, n: usize) -> String {
        format!("?{n}")
    }
    fn as_text(&self, ident: &str) -> String {
        format!("CAST({ident} AS TEXT)")
    }
    fn contains(&self, text: &str, p: &str) -> String {
        format!("instr(lower({text}), lower({p})) > 0")
    }
}

/// How long a table page may spend counting its rows.
pub(crate) const COUNT_LIMIT: std::time::Duration = std::time::Duration::from_secs(3);

/// Run `f` on `db`, interrupting it if it is still running after `limit`. An
/// interrupt that lands after `f` returned finds no statement running and does nothing.
pub(crate) fn within<T>(
    db: &Connection,
    limit: std::time::Duration,
    f: impl FnOnce() -> rusqlite::Result<T>,
) -> rusqlite::Result<T> {
    let handle = db.get_interrupt_handle();
    let (done, wait) = std::sync::mpsc::channel::<()>();
    let watcher = std::thread::spawn(move || {
        if let Err(std::sync::mpsc::RecvTimeoutError::Timeout) = wait.recv_timeout(limit) {
            handle.interrupt();
        }
    });
    let out = f();
    let _ = done.send(());
    let _ = watcher.join();
    out
}

pub async fn table_rows(c: &Conn, mut q: RowsQuery) -> AppResult<Json> {
    c.run(move |db| {
        let started = Instant::now();
        let cols = columns(db, &q.schema, &q.table)?;
        if q.sorted() {
            q.break_ties(&primary_key(db, &q.schema, &q.table)?);
        }
        let (where_sql, order_sql, params) = sqlgen::build_clauses(&q, &cols, &SqliteDialect)?;
        let values: Vec<String> = params
            .into_iter()
            .map(|p| match p {
                Param::One(v) => v,
                Param::Many(_) => unreachable!("SQLite binds lists element-wise"),
            })
            .collect();
        let table = format!("{}.{}", quote(&q.schema), quote(&q.table));
        let limit = (q.limit as usize).clamp(1, MAX_ROWS);
        let select = cols.iter().map(|c| quote(&c.name)).collect::<Vec<_>>().join(", ");
        let sql = format!("SELECT {select} FROM {table}{where_sql}{order_sql} LIMIT {limit} OFFSET {}", q.offset);
        let mut st = db.prepare(&sql).map_err(err)?;
        let rows: Vec<Vec<Option<String>>> = st
            .query_map(params_from_iter(values.iter()), |r| Ok((0..cols.len()).map(|i| r.get_ref(i).map(text).unwrap_or(None)).collect()))
            .map_err(err)?
            // Stop at the limit even if a raw filter managed to defeat the LIMIT clause.
            .take(limit)
            .collect::<Result<_, _>>()
            .map_err(err)?;
        let elapsed = started.elapsed().as_millis() as u64;
        // SQLite has no row-count metadata: count, but give up after COUNT_LIMIT
        // (as Postgres and MySQL do) so a big table doesn't stall every page.
        let total: Option<i64> = within(db, COUNT_LIMIT, || {
            db.query_row(&format!("SELECT count(*) FROM {table}{where_sql}"), params_from_iter(values.iter()), |r| r.get(0))
        })
        .ok();
        Ok(json!({ "columns": cols, "rows": rows, "total": total, "estimated": false, "elapsedMs": elapsed }))
    })
    .await
}

pub async fn structure(c: &Conn, schema: String, table: String) -> AppResult<Json> {
    c.run(move |db| {
        let s = quote(&schema);
        let mut st = db.prepare("SELECT name, type, \"notnull\", dflt_value, pk FROM pragma_table_info(?1, ?2) ORDER BY cid").map_err(err)?;
        let columns: Vec<Json> = st
            .query_map([&table, &schema], |r| {
                Ok(json!({
                    "name": r.get::<_, String>(0)?, "type": r.get::<_, String>(1)?,
                    "nullable": r.get::<_, i64>(2)? == 0, "default": r.get::<_, Option<String>>(3)?,
                    "primaryKey": r.get::<_, i64>(4)? > 0, "comment": null,
                }))
            })
            .map_err(err)?
            .collect::<Result<_, _>>()
            .map_err(err)?;
        let mut st = db
            .prepare(&format!("SELECT name, coalesce(sql, ''), type FROM {s}.sqlite_schema WHERE tbl_name = ?1 ORDER BY type, name"))
            .map_err(err)?;
        let objects: Vec<(String, String, String)> = st
            .query_map([&table], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .map_err(err)?
            .collect::<Result<_, _>>()
            .map_err(err)?;
        let ddl = objects.iter().filter(|o| o.2 == "table" || o.2 == "view").map(|o| o.1.clone()).next();
        let indexes: Vec<Json> = objects
            .iter()
            .filter(|o| o.2 == "index")
            .map(|o| json!({ "name": o.0, "definition": if o.1.is_empty() { "(automatic)".to_owned() } else { o.1.clone() }, "unique": o.1.to_uppercase().contains("UNIQUE"), "primary": false }))
            .collect();
        let mut st = db.prepare("SELECT \"table\", \"from\", \"to\" FROM pragma_foreign_key_list(?1, ?2)").map_err(err)?;
        let constraints: Vec<Json> = st
            .query_map([&table, &schema], |r| {
                let (t, from, to): (String, String, Option<String>) = (r.get(0)?, r.get(1)?, r.get(2)?);
                Ok(json!({ "name": format!("fk_{from}"), "kind": "foreign key", "definition": format!("FOREIGN KEY ({from}) REFERENCES {t}({})", to.unwrap_or_default()) }))
            })
            .map_err(err)?
            .collect::<Result<_, _>>()
            .map_err(err)?;
        let kind = objects.iter().find(|o| o.0 == table).map_or("r", |o| if o.2 == "view" { "v" } else { "r" });
        Ok(json!({
            "columns": columns, "indexes": indexes, "constraints": constraints, "referencedBy": [],
            "kind": kind, "estimatedRows": -1, "sizeBytes": 0, "comment": null,
            "viewDefinition": null, "ddl": ddl,
        }))
    })
    .await
}

pub async fn completions(c: &Conn) -> AppResult<Json> {
    c.run(|db| {
        let mut st = db
            .prepare(
                "SELECT m.name, p.name FROM sqlite_schema m JOIN pragma_table_info(m.name) p
                 WHERE m.type IN ('table','view') AND m.name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY m.name, p.cid LIMIT 50000",
            )
            .map_err(err)?;
        let mut tables: Vec<Json> = Vec::new();
        for row in st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).map_err(err)? {
            let (t, col) = row.map_err(err)?;
            if tables.last().is_none_or(|x| x["name"] != t) {
                tables.push(json!({ "schema": "main", "name": t, "columns": [] }));
            }
            if let Some(cols) = tables.last_mut().and_then(|x| x["columns"].as_array_mut()) {
                cols.push(json!(col));
            }
        }
        Ok(Json::Array(tables))
    })
    .await
}

pub struct SqliteDriver {
    conn: Conn,
    server: String,
}

impl SqliteDriver {
    pub async fn open(p: &Profile) -> AppResult<Self> {
        let conn = open(p)?;
        let server = version(&conn).await?;
        Ok(Self { conn, server })
    }
}

#[async_trait(?Send)]
impl Driver for SqliteDriver {
    fn server(&self) -> &str {
        &self.server
    }

    fn database(&self) -> Option<String> {
        Some("main".into())
    }

    fn danger(&self, query: &str) -> Option<&'static str> {
        super::danger::sql_danger(query)
    }

    fn canceller(&self) -> Canceller {
        let handle = self.conn.interrupt_handle();
        Canceller::Interrupt(Box::new(move || handle.interrupt()))
    }

    /// Read-only profiles open the file read-only, so SQLite refuses there too.
    async fn import(&mut self, op: Json, data: &super::driver::ImportData) -> AppResult<Json> {
        let t: super::driver::ImportTable = parse_op(op)?;
        import(&self.conn, t.schema, t.table, data.clone()).await
    }

    async fn export(&mut self, op: Json, sink: &Sink) -> AppResult<()> {
        match parse_op(op)? {
            SqlExport::ExportQuery { text, params } => {
                let (text, values) = bound(&text, params)?;
                export_query(&self.conn, &text, values, sink).await
            }
            SqlExport::ExportTable { query } => export_table(&self.conn, query, sink).await,
        }
    }

    /// Read-only is enforced by opening the file read-only (see `open`).
    async fn call(&mut self, op: Json) -> AppResult<Json> {
        let c = &self.conn;
        match parse_op(op)? {
            SqlOp::Browse { path } => to_json(browse(c, &path).await?),
            SqlOp::Query {
                text,
                max_rows,
                params,
            } => {
                let (text, values) = bound(&text, params)?;
                query(c, &text, super::query_limit(max_rows), values).await
            }
            SqlOp::TableRows { query } => table_rows(c, query).await,
            SqlOp::TableStructure { schema, table } => structure(c, schema, table).await,
            SqlOp::Completions => completions(c).await,
            SqlOp::SchemaGraph { schema } => schema_graph(c, schema).await,
            SqlOp::Overview => super::sqlite_overview::overview(c).await,
            SqlOp::ApplyEdits {
                schema,
                table,
                edits,
            } => apply_edits(c, schema, table, edits).await,
            SqlOp::Databases
            | SqlOp::SearchPath
            | SqlOp::SetSearchPath { .. }
            | SqlOp::KillOperation { .. } => Err(unsupported()),
        }
    }
}

#[cfg(test)]
mod count_limit_tests {
    use super::within;
    use rusqlite::Connection;
    use std::time::{Duration, Instant};

    /// A query that runs for far longer than any limit used here.
    const SLOW: &str = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT count(*) FROM n WHERE i < 0 OR i > 0 LIMIT 1";

    #[test]
    fn a_slow_statement_is_interrupted_at_the_limit() {
        let db = Connection::open_in_memory().unwrap();
        let started = Instant::now();
        let r: rusqlite::Result<i64> = within(&db, Duration::from_millis(200), || {
            db.query_row(SLOW, [], |r| r.get(0))
        });
        assert!(r.is_err(), "interrupted");
        assert!(started.elapsed() < Duration::from_secs(5));
        // The connection is still usable afterwards.
        let one: i64 = db.query_row("SELECT 1", [], |r| r.get(0)).unwrap();
        assert_eq!(one, 1);
    }

    #[test]
    fn a_quick_statement_returns_normally_and_later_ones_are_not_interrupted() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE t(x); INSERT INTO t VALUES (1), (2), (3);")
            .unwrap();
        let n: i64 = within(&db, Duration::from_millis(50), || {
            db.query_row("SELECT count(*) FROM t", [], |r| r.get(0))
        })
        .unwrap();
        assert_eq!(n, 3);
        std::thread::sleep(Duration::from_millis(100)); // past the limit
        let again: i64 = db
            .query_row("SELECT count(*) FROM t", [], |r| r.get(0))
            .unwrap();
        assert_eq!(again, 3);
    }
}
