//! MySQL / MariaDB. Through SSH the driver dials a local forward (it cannot take a
//! custom stream). Read-only profiles: session set READ ONLY, every run wrapped in
//! `START TRANSACTION READ ONLY … ROLLBACK`, one statement per run, and statements
//! that could change session/transaction state or run DDL are refused outright.

use std::time::Instant;

use async_trait::async_trait;
use mysql_async::consts::{ColumnType, StatusFlags};
use mysql_async::prelude::FromRow;
use mysql_async::prelude::Queryable;
use mysql_async::{Conn, Opts, OptsBuilder, Params, Row, SslOpts, Value};
use serde_json::{Value as Json, json};

use super::driver::{Canceller, Driver, Sink, SqlExport, SqlOp, parse_op, to_json, unsupported};
use super::edits::{self, Applied, Edit};
use super::sqlgen::{self, Column, Dialect, Param, RowsQuery};
use super::{MAX_ROWS, Node, Secrets, clip, conn_err};
use crate::error::{AppError, AppResult};
use crate::profiles::{Profile, TlsMode};
use crate::tunnel::{LocalForward, Tunnel};

pub(super) const SYSTEM_SCHEMAS: &str = "('information_schema','mysql','performance_schema','sys')";

/// First keywords allowed on a read-only connection. Everything else is refused
/// here; the server's `READ ONLY` transaction is the second line of defence.
const READ_ONLY_ALLOW: &[&str] = &[
    "SELECT", "SHOW", "EXPLAIN", "DESCRIBE", "DESC", "WITH", "TABLE", "VALUES", "HELP",
];

pub fn read_only_allowed(sql: &str) -> AppResult<()> {
    // MySQL runs the body of `/*! … */` (and `/*!50700 … */`) comments, and MariaDB
    // also `/*M! … */`. The keyword check below skips them like any comment, so
    // refuse them outright. Optimizer hints (`/*+ … */`) are not executable.
    let lower = sql.to_ascii_lowercase();
    if lower.contains("/*!") || lower.contains("/*m!") {
        return Err(AppError::Connection(
            "executable comments (/*! … */, /*M! … */) are not allowed on a read-only connection"
                .into(),
        ));
    }
    let kw = sqlgen::first_keyword(sql);
    let parenthesised = kw.is_empty() && sql.trim_start().starts_with('(');
    if !parenthesised && !READ_ONLY_ALLOW.contains(&kw.as_str()) {
        let kw = if kw.is_empty() {
            "that statement".into()
        } else {
            kw
        };
        return Err(AppError::Connection(format!(
            "{kw} is not allowed on a read-only connection"
        )));
    }
    // SELECT … INTO OUTFILE/DUMPFILE writes files on the server despite READ ONLY.
    let writes_file = |w: &[String]| {
        w.windows(2)
            .any(|p| p[0] == "INTO" && matches!(p[1].as_str(), "OUTFILE" | "DUMPFILE"))
    };
    if super::danger::any_reading(sql, writes_file) {
        return Err(AppError::Connection(
            "SELECT … INTO OUTFILE/DUMPFILE is not allowed on a read-only connection".into(),
        ));
    }
    Ok(())
}

pub(super) fn my_err(e: mysql_async::Error) -> AppError {
    match &e {
        mysql_async::Error::Server(s) => AppError::Connection(s.message.clone()),
        mysql_async::Error::Io(_) | mysql_async::Error::Driver(_) => {
            AppError::Disconnected(format!("MySQL: {e}"))
        }
        _ => conn_err("MySQL", e),
    }
}

pub async fn connect(
    p: &Profile,
    s: &Secrets,
    tunnel: Option<&Tunnel>,
) -> AppResult<(Conn, Option<LocalForward>)> {
    let tunneled = tunnel.is_some();
    let (host, port, forward) = match tunnel {
        Some(t) => {
            // MySQL upgrades to TLS mid-handshake, so the driver keeps doing TLS itself.
            let (port, fwd) = t.forward_local(&p.host, p.port, None).await?;
            ("127.0.0.1".to_owned(), port, Some(fwd))
        }
        None => (p.host.clone(), p.port, None),
    };
    let ssl = match p.tls {
        TlsMode::Disable => None,
        // Via a tunnel the driver dials 127.0.0.1; verify the certificate against the
        // real server name instead, so verify-full stays full through SSH.
        TlsMode::VerifyFull => {
            let ssl = SslOpts::default()
                .with_danger_tls_hostname_override(tunneled.then(|| p.host.clone()));
            Some(match p.ca_file.as_deref() {
                Some(ca) => ssl.with_disable_built_in_roots(true).with_root_certs(
                    crate::tls::read_ca_file(ca.as_ref())?
                        .into_iter()
                        .map(|c| c.to_vec().into())
                        .collect(),
                ),
                None => ssl,
            })
        }
        TlsMode::Require => Some(
            SslOpts::default()
                .with_danger_accept_invalid_certs(true)
                .with_danger_skip_domain_validation(true),
        ),
    };
    let opts = OptsBuilder::default()
        .ip_or_hostname(host)
        .tcp_port(port)
        .user(p.username.clone().or(Some("root".into())))
        .pass(s.db_password.as_ref().map(|pw| pw.to_string()))
        .db_name(p.database.clone())
        .prefer_socket(false)
        .ssl_opts(ssl);
    let mut conn = tokio::time::timeout(super::TIMEOUT, Conn::new(Opts::from(opts)))
        .await
        .map_err(|_| AppError::Timeout)?
        .map_err(|e| match e {
            mysql_async::Error::Server(s) => AppError::Connection(s.message),
            e => conn_err("MySQL", e),
        })?;
    // Best effort: MariaDB names this max_statement_time.
    let _ = conn
        .query_drop("SET SESSION max_execution_time = 120000")
        .await;
    if p.read_only {
        conn.query_drop("SET SESSION TRANSACTION READ ONLY")
            .await
            .map_err(my_err)?;
    }
    Ok((conn, forward))
}

/// A cell for the grid: [`full_text`], cut to the size limit.
fn text(v: &Value, ty: ColumnType) -> Option<String> {
    full_text(v, ty).map(clip)
}

/// A value exactly as stored (exports: nothing is clipped). The same value reads
/// the same over the text protocol (queries) and the binary one (tables), which
/// need the column's type to tell a DATE from a DATETIME and a BIT from bytes.
fn full_text(v: &Value, ty: ColumnType) -> Option<String> {
    let fraction = |us: u32| match us {
        0 => String::new(),
        us => format!(".{us:06}"),
    };
    Some(match v {
        Value::NULL => return None,
        Value::Bytes(b) if ty == ColumnType::MYSQL_TYPE_BIT && b.len() <= 8 => b
            .iter()
            .fold(0u64, |n, x| n << 8 | u64::from(*x))
            .to_string(),
        Value::Bytes(b) => bytes_text(b),
        Value::Int(i) => i.to_string(),
        Value::UInt(u) => u.to_string(),
        Value::Float(f) => float_text(f64::from(*f), f.to_string()),
        Value::Double(d) => float_text(*d, d.to_string()),
        Value::Date(y, mo, d, ..)
            if matches!(
                ty,
                ColumnType::MYSQL_TYPE_DATE | ColumnType::MYSQL_TYPE_NEWDATE
            ) =>
        {
            format!("{y:04}-{mo:02}-{d:02}")
        }
        Value::Date(y, mo, d, h, mi, s, us) => {
            format!(
                "{y:04}-{mo:02}-{d:02} {h:02}:{mi:02}:{s:02}{}",
                fraction(*us)
            )
        }
        Value::Time(neg, days, h, mi, s, us) => format!(
            "{}{:02}:{mi:02}:{s:02}{}",
            if *neg { "-" } else { "" },
            *days * 24 + u32::from(*h),
            fraction(*us)
        ),
    })
}

/// Text as is; bytes that are not text as a hexadecimal literal, so binary
/// columns are never shown or exported with bytes replaced.
fn bytes_text(b: &[u8]) -> String {
    match std::str::from_utf8(b) {
        Ok(s) if !s.contains('\0') => s.to_owned(),
        _ => {
            let mut out = String::with_capacity(2 + b.len() * 2);
            out.push_str("0x");
            for x in b {
                out.push_str(&format!("{x:02x}"));
            }
            out
        }
    }
}

/// `plain`, or the exponent form MySQL itself uses for very large and small numbers.
fn float_text(v: f64, plain: String) -> String {
    if v != 0.0 && !(1e-15..1e15).contains(&v.abs()) {
        format!("{v:e}")
    } else {
        plain
    }
}

/// Column `i` of a row as text, cut to the grid's cell limit unless `full`.
fn cell(r: &Row, i: usize, full: bool) -> Option<String> {
    let ty = r.columns_ref().get(i)?.column_type();
    r.as_ref(i)
        .and_then(|v| if full { full_text(v, ty) } else { text(v, ty) })
}

pub(super) fn row_text(r: &Row, n: usize) -> Vec<Option<String>> {
    (0..n).map(|i| cell(r, i, false)).collect()
}

/// Typed rows without mysql_async's panicking conversion: decoding straight into
/// a tuple panics when a value does not fit (a NULL `GROUP_CONCAT` for a
/// functional index, a MariaDB metadata quirk). Rows are fetched as [`Row`] and
/// converted here, so a surprise is an error, not a crashed session.
/// Parameterless statements use the text protocol, like `query`.
async fn typed<T: FromRow>(
    c: &mut Conn,
    sql: impl AsRef<str>,
    params: impl Into<Params>,
) -> AppResult<Vec<T>> {
    let rows: Vec<Row> = match params.into() {
        Params::Empty => c.query(sql.as_ref()).await,
        p => c.exec(sql.as_ref(), p).await,
    }
    .map_err(my_err)?;
    rows.into_iter()
        .map(|r| {
            T::from_row_opt(r).map_err(|_| {
                AppError::Connection("MySQL: unexpected value in a server reply".into())
            })
        })
        .collect()
}

pub async fn version(c: &mut Conn) -> AppResult<String> {
    let v: Option<String> = typed(c, "SELECT VERSION()", ()).await?.into_iter().next();
    let v = v.unwrap_or_default();
    Ok(if v.to_lowercase().contains("mariadb") {
        format!("MariaDB {v}")
    } else {
        format!("MySQL {v}")
    })
}

pub async fn browse(c: &mut Conn, path: &[String]) -> AppResult<Vec<Node>> {
    match path {
        [] => {
            let names: Vec<String> = typed(
                c,
                format!(
                    "SELECT schema_name FROM information_schema.schemata WHERE schema_name NOT IN {SYSTEM_SCHEMAS} ORDER BY 1"
                ),
                (),
            )
            .await?;
            Ok(names
                .into_iter()
                .map(|name| Node {
                    name,
                    kind: "schema",
                    detail: None,
                    leaf: false,
                    rows: None,
                })
                .collect())
        }
        [schema] => {
            let rows: Vec<(String, String, Option<u64>)> = typed(
                c,
                "SELECT table_name, table_type, table_rows FROM information_schema.tables WHERE table_schema = ? ORDER BY 1",
                (schema,),
            )
            .await?;
            Ok(rows
                .into_iter()
                .map(|(name, ty, n)| Node {
                    name,
                    kind: if ty.contains("VIEW") { "view" } else { "table" },
                    detail: None,
                    leaf: false,
                    // InnoDB's estimate; can be far off on small tables.
                    rows: n.map(|n| n as i64),
                })
                .collect())
        }
        [schema, table] => Ok(columns(c, schema, table)
            .await?
            .into_iter()
            .map(|c| Node {
                name: c.name,
                kind: "column",
                detail: Some(c.ty),
                leaf: true,
                rows: None,
            })
            .collect()),
        _ => Ok(Vec::new()),
    }
}

/// Primary-key columns in key order (empty when the table has none).
async fn primary_key(c: &mut Conn, schema: &str, table: &str) -> AppResult<Vec<String>> {
    typed(
        c,
        "SELECT column_name FROM information_schema.key_column_usage
         WHERE table_schema = ? AND table_name = ? AND constraint_name = 'PRIMARY'
         ORDER BY ordinal_position",
        (schema, table),
    )
    .await
}

/// Rows an UPDATE matched. MySQL's affected count leaves out rows whose values
/// did not change, so read "Rows matched" from the status info instead.
fn matched_rows(c: &Conn) -> u64 {
    let info = c.info();
    info.split("Rows matched:")
        .nth(1)
        .and_then(|s| s.split_whitespace().next())
        .and_then(|n| n.parse().ok())
        .unwrap_or_else(|| c.affected_rows())
}

/// Save grid edits in one transaction (see `edits` for the rules).
async fn apply_edits(
    c: &mut Conn,
    read_only: bool,
    schema: &str,
    table: &str,
    list: &[Edit],
) -> AppResult<Json> {
    if read_only {
        return Err(AppError::Invalid("read-only connection"));
    }
    let cols = columns(c, schema, table).await?;
    let pk = primary_key(c, schema, table).await?;
    edits::check_batch(list, &pk)?;
    let target = format!("{}.{}", quote(schema), quote(table));
    let plans = list
        .iter()
        .map(|e| edits::plan(&target, &cols, &pk, e, &MySqlDialect, "() VALUES ()"))
        .collect::<AppResult<Vec<_>>>()?;
    no_user_transaction(c).await?;
    c.query_drop("START TRANSACTION").await.map_err(my_err)?;
    let mut res = Ok(());
    for (p, e) in plans.iter().zip(list) {
        let params: Vec<Value> = p.params.iter().map(|v| Value::from(v.as_str())).collect();
        if let Err(err) = c.exec_drop(&p.sql, params).await {
            res = Err(my_err(err));
            break;
        }
        let n = if matches!(e, Edit::Update { .. }) {
            matched_rows(c)
        } else {
            c.affected_rows()
        };
        if p.one_row && n != 1 {
            res = Err(edits::row_changed());
            break;
        }
    }
    match res {
        Ok(()) => c.query_drop("COMMIT").await.map_err(my_err)?,
        Err(e) => {
            let _ = c.query_drop("ROLLBACK").await;
            return Err(e);
        }
    }
    let mut applied = Applied::default();
    list.iter().for_each(|e| applied.count(e));
    Ok(serde_json::to_value(applied)?)
}

async fn columns(c: &mut Conn, schema: &str, table: &str) -> AppResult<Vec<Column>> {
    let rows: Vec<(String, String)> = typed(
        c,
        "SELECT column_name, column_type FROM information_schema.columns WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position",
        (schema, table),
    )
    .await?;
    if rows.is_empty() {
        return Err(AppError::Invalid("table not found or has no columns"));
    }
    Ok(rows
        .into_iter()
        .map(|(name, ty)| Column { name, ty })
        .collect())
}

/// Whether the user left a transaction open (ran `BEGIN` in a query tab). The
/// server says so in the status of every reply; `DO 0` is the cheapest one that
/// always ends in an OK packet and has no effect.
async fn in_user_transaction(c: &mut Conn) -> AppResult<bool> {
    c.query_drop("DO 0").await.map_err(my_err)?;
    Ok(c.last_ok_packet().is_some_and(|ok| {
        ok.status_flags()
            .contains(StatusFlags::SERVER_STATUS_IN_TRANS)
    }))
}

/// Refuse work that needs its own transaction while the user has one open:
/// `START TRANSACTION` would silently commit theirs.
async fn no_user_transaction(c: &mut Conn) -> AppResult<()> {
    if in_user_transaction(c).await? {
        return Err(AppError::Invalid(
            "a transaction is open on this connection; run COMMIT or ROLLBACK in the query tab first",
        ));
    }
    Ok(())
}

/// Run `f` inside `START TRANSACTION READ ONLY … ROLLBACK`, or, inside a
/// transaction the user opened, between a savepoint and a rollback to it.
async fn in_read_only<T>(
    c: &mut Conn,
    f: impl AsyncFnOnce(&mut Conn) -> AppResult<T>,
) -> AppResult<T> {
    if in_user_transaction(c).await? {
        c.query_drop("SAVEPOINT vaaradhi_read")
            .await
            .map_err(my_err)?;
        let res = f(c).await;
        let _ = c.query_drop("ROLLBACK TO SAVEPOINT vaaradhi_read").await;
        let _ = c.query_drop("RELEASE SAVEPOINT vaaradhi_read").await;
        return res;
    }
    c.query_drop("START TRANSACTION READ ONLY")
        .await
        .map_err(my_err)?;
    let res = f(c).await;
    let _ = c.query_drop("ROLLBACK").await;
    res
}

/// Bound values for `exec_iter` (`None` = run as plain text, no parameters).
fn mysql_values(values: &[Option<String>]) -> Vec<Value> {
    values
        .iter()
        .map(|v| v.as_ref().map_or(Value::NULL, |s| Value::from(s.as_str())))
        .collect()
}

/// Read a running result into the grid's shape, keeping at most `limit` rows.
async fn collect_result<P: mysql_async::prelude::Protocol>(
    mut result: mysql_async::QueryResult<'_, '_, P>,
    limit: usize,
    started: Instant,
) -> AppResult<Json> {
    let columns: Vec<String> = result
        .columns_ref()
        .iter()
        .map(|col| col.name_str().into_owned())
        .collect();
    let (mut rows, mut count) = (Vec::new(), 0u64);
    while let Some(r) = result.next().await.map_err(my_err)? {
        count += 1;
        if rows.len() < limit {
            rows.push(row_text(&r, columns.len()));
        }
    }
    let affected = result.affected_rows();
    result.drop_result().await.map_err(my_err)?;
    Ok(json!({
        "columns": columns, "rows": rows, "rowCount": count, "truncated": count as usize > rows.len(),
        "affected": if columns.is_empty() { Some(affected) } else { None },
        "elapsedMs": started.elapsed().as_millis() as u64,
    }))
}

pub async fn query(
    c: &mut Conn,
    sql: &str,
    read_only: bool,
    limit: usize,
    values: Option<Vec<Option<String>>>,
) -> AppResult<Json> {
    match sqlgen::mysql_statement_count(sql) {
        0 => return Err(AppError::Invalid("nothing to run")),
        1 => {}
        _ => return Err(AppError::Invalid("MySQL runs one statement at a time")),
    }
    let started = Instant::now();
    let run = async |c: &mut Conn| -> AppResult<Json> {
        match &values {
            None => collect_result(c.query_iter(sql).await.map_err(my_err)?, limit, started).await,
            Some(v) => {
                let result = c.exec_iter(sql, mysql_values(v)).await.map_err(my_err)?;
                collect_result(result, limit, started).await
            }
        }
    };
    if read_only {
        read_only_allowed(sql)?;
        // Re-assert in case anything changed it, then isolate the run.
        c.query_drop("SET SESSION TRANSACTION READ ONLY")
            .await
            .map_err(my_err)?;
        in_read_only(c, run).await
    } else {
        run(c).await
    }
}

/// Write the rows of a running result into `sink`, stopping early when it is full.
async fn drain<P: mysql_async::prelude::Protocol>(
    mut result: mysql_async::QueryResult<'_, '_, P>,
    sink: &Sink,
) -> AppResult<()> {
    let names: Vec<String> = result
        .columns_ref()
        .iter()
        .map(|col| col.name_str().into_owned())
        .collect();
    if names.is_empty() {
        return Err(AppError::Invalid(
            "that statement returns no rows to export",
        ));
    }
    crate::row_writer::lock(sink).columns(&names)?;
    while let Some(r) = result.next().await.map_err(my_err)? {
        let values: Vec<Option<String>> = (0..names.len()).map(|i| cell(&r, i, true)).collect();
        if !crate::row_writer::lock(sink).row(values.iter().map(Option::as_deref))? {
            break;
        }
    }
    // Read the rest of the reply (if stopped early) so the connection stays in step.
    result.drop_result().await.map_err(my_err)
}

/// Export one statement's rows. Exports always run as on a read-only connection:
/// the same statement checks, inside `START TRANSACTION READ ONLY … ROLLBACK`.
pub async fn export_query(
    c: &mut Conn,
    sql: &str,
    values: Option<Vec<Option<String>>>,
    sink: &Sink,
) -> AppResult<()> {
    if sqlgen::mysql_statement_count(sql) != 1 {
        return Err(AppError::Invalid("export runs exactly one statement"));
    }
    read_only_allowed(sql)?;
    in_read_only(c, async |c: &mut Conn| match &values {
        None => drain(c.query_iter(sql).await.map_err(my_err)?, sink).await,
        Some(v) => {
            drain(
                c.exec_iter(sql, mysql_values(v)).await.map_err(my_err)?,
                sink,
            )
            .await
        }
    })
    .await
}

/// Export every matching row of a table (filters and sort as in the grid).
pub async fn export_table(c: &mut Conn, q: &RowsQuery, sink: &Sink) -> AppResult<()> {
    in_read_only(c, async |c: &mut Conn| {
        let cols = columns(c, &q.schema, &q.table).await?;
        let (where_sql, order_sql, params) = sqlgen::build_clauses(q, &cols, &MySqlDialect)?;
        let values: Vec<Value> = params
            .into_iter()
            .map(|p| match p {
                Param::One(v) => Value::from(v),
                Param::Many(_) => unreachable!("MySQL binds lists element-wise"),
            })
            .collect();
        let table = format!("{}.{}", quote(&q.schema), quote(&q.table));
        let select = cols
            .iter()
            .map(|c| quote(&c.name))
            .collect::<Vec<_>>()
            .join(", ");
        let cap = crate::row_writer::MAX_ROWS + 1;
        let sql = format!("SELECT {select} FROM {table}{where_sql}{order_sql} LIMIT {cap}");
        let result = c.exec_iter(sql, values).await.map_err(my_err)?;
        drain(result, sink).await
    })
    .await
}

/// Import rows with batched multi-row INSERTs inside one transaction: all or none.
pub async fn import(
    c: &mut Conn,
    schema: &str,
    table: &str,
    data: &crate::row_reader::Import,
) -> AppResult<Json> {
    let mapped = data.columns();
    let cols = columns(c, schema, table).await?;
    super::driver::check_import_columns(&mapped, &cols)?;
    // MySQL allows 65,535 placeholders per statement.
    let per = (60_000 / mapped.len()).clamp(1, 500);
    let head = format!(
        "INSERT INTO {}.{} ({}) VALUES ",
        quote(schema),
        quote(table),
        mapped
            .iter()
            .map(|c| quote(c))
            .collect::<Vec<_>>()
            .join(", ")
    );
    let tuple = format!("({})", vec!["?"; mapped.len()].join(", "));
    no_user_transaction(c).await?;
    c.query_drop("START TRANSACTION").await.map_err(my_err)?;
    let res = async {
        let (mut values, mut in_batch, mut n) = (Vec::new(), 0usize, 0u64);
        let flush = async |c: &mut Conn,
                           values: &mut Vec<Value>,
                           rows: usize,
                           first: u64|
               -> AppResult<()> {
            if rows == 0 {
                return Ok(());
            }
            let sql = format!("{head}{}", vec![tuple.as_str(); rows].join(", "));
            c.exec_drop(sql, std::mem::take(values))
                .await
                .map_err(|e| match my_err(e) {
                    AppError::Connection(m) => AppError::Connection(format!(
                        "rows {first}–{}: {m}",
                        first + rows as u64 - 1
                    )),
                    other => other,
                })
        };
        for row in data.rows()? {
            for v in row? {
                values.push(v.map_or(Value::NULL, Value::from));
            }
            in_batch += 1;
            n += 1;
            if in_batch == per {
                flush(c, &mut values, in_batch, n - in_batch as u64 + 1).await?;
                in_batch = 0;
                data.progress(n, false);
            }
        }
        flush(c, &mut values, in_batch, n - in_batch as u64 + 1).await?;
        data.progress(n, true);
        Ok::<_, AppError>(n)
    }
    .await;
    match res {
        Ok(n) => {
            c.query_drop("COMMIT").await.map_err(my_err)?;
            Ok(json!({ "inserted": n }))
        }
        Err(e) => {
            let _ = c.query_drop("ROLLBACK").await;
            Err(e)
        }
    }
}

/// Placeholders rewritten to `?` with their values in order; `None` without params.
fn bound(
    sql: &str,
    params: Option<Vec<super::params::Param>>,
) -> AppResult<(String, Option<Vec<Option<String>>>)> {
    match params {
        None => Ok((sql.to_owned(), None)),
        Some(p) => {
            let b = super::params::bind(sql, super::params::Kind::MySql, &p)?;
            Ok((b.sql, Some(b.values)))
        }
    }
}

pub fn quote(ident: &str) -> String {
    format!("`{}`", ident.replace('`', "``"))
}

struct MySqlDialect;

impl Dialect for MySqlDialect {
    fn quote(&self, ident: &str) -> String {
        quote(ident)
    }
    fn placeholder(&self, _: usize) -> String {
        "?".into()
    }
    fn typed(&self, placeholder: &str, ty: &str) -> String {
        // BIT is shown as a number; as text, '5' would mean its character code.
        if ty.starts_with("bit") {
            format!("CAST({placeholder} AS UNSIGNED)")
        } else {
            placeholder.to_owned()
        }
    }
    fn as_text(&self, ident: &str) -> String {
        format!("CAST({ident} AS CHAR)")
    }
    fn contains(&self, text: &str, p: &str) -> String {
        format!("LOCATE(LOWER({p}), LOWER({text})) > 0")
    }
    fn length(&self) -> &'static str {
        "CHAR_LENGTH"
    }
}

pub async fn table_rows(c: &mut Conn, mut q: RowsQuery) -> AppResult<Json> {
    let started = Instant::now();
    in_read_only(c, async |c: &mut Conn| {
        let cols = columns(c, &q.schema, &q.table).await?;
        if q.sorted() {
            q.break_ties(&primary_key(c, &q.schema, &q.table).await?);
        }
        let (where_sql, order_sql, params) = sqlgen::build_clauses(&q, &cols, &MySqlDialect)?;
        let values: Vec<Value> = params
            .into_iter()
            .map(|p| match p {
                Param::One(v) => Value::from(v),
                Param::Many(_) => unreachable!("MySQL binds lists element-wise"),
            })
            .collect();
        let table = format!("{}.{}", quote(&q.schema), quote(&q.table));
        let limit = (q.limit as usize).clamp(1, MAX_ROWS);
        let select = cols
            .iter()
            .map(|c| quote(&c.name))
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!(
            "SELECT {select} FROM {table}{where_sql}{order_sql} LIMIT {limit} OFFSET {}",
            q.offset
        );
        // Stop at the limit even if a raw filter managed to defeat the LIMIT clause.
        let mut result = c.exec_iter(sql, values.clone()).await.map_err(my_err)?;
        let mut rows: Vec<Vec<Option<String>>> = Vec::new();
        while rows.len() < limit
            && let Some(r) = result.next().await.map_err(my_err)?
        {
            rows.push(row_text(&r, cols.len()));
        }
        result.drop_result().await.map_err(my_err)?;
        let elapsed = started.elapsed().as_millis() as u64;
        let (total, estimated) = if where_sql.is_empty() {
            let est: Option<Option<u64>> = typed(
                c,
                "SELECT table_rows FROM information_schema.tables WHERE table_schema = ? AND table_name = ?",
                (&q.schema, &q.table),
            )
            .await?
            .into_iter()
            .next();
            (est.flatten().map(|n| n as i64), true)
        } else {
            let n: Option<i64> = typed(
                c,
                format!("SELECT /*+ MAX_EXECUTION_TIME(3000) */ count(*) FROM {table}{where_sql}"),
                values,
            )
            .await
            .ok()
            .and_then(|v| v.into_iter().next());
            (n, false)
        };
        Ok(json!({ "columns": cols, "rows": rows, "total": total, "estimated": estimated, "elapsedMs": elapsed }))
    })
    .await
}

pub async fn structure(c: &mut Conn, schema: &str, table: &str) -> AppResult<Json> {
    type ColRow = (String, String, String, Option<String>, String, String);
    let cols: Vec<ColRow> = typed(
        c,
        "SELECT column_name, column_type, is_nullable, column_default, column_key, column_comment
         FROM information_schema.columns WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position",
        (schema, table),
    )
    .await?;
    // The column list is NULL for functional (expression) indexes.
    let indexes: Vec<(String, i64, Option<String>)> = typed(
        c,
        "SELECT index_name, MIN(non_unique), GROUP_CONCAT(column_name ORDER BY seq_in_index SEPARATOR ', ')
         FROM information_schema.statistics WHERE table_schema = ? AND table_name = ? GROUP BY index_name ORDER BY index_name",
        (schema, table),
    )
    .await?;
    let fks: Vec<(String, String, String, String)> = typed(
        c,
        "SELECT constraint_name, column_name, referenced_table_name, referenced_column_name
         FROM information_schema.key_column_usage
         WHERE table_schema = ? AND table_name = ? AND referenced_table_name IS NOT NULL ORDER BY constraint_name",
        (schema, table),
    )
    .await?;
    let referenced_by: Vec<(String, String, String)> = typed(
        c,
        "SELECT CONCAT(table_schema, '.', table_name), constraint_name, column_name
         FROM information_schema.key_column_usage WHERE referenced_table_schema = ? AND referenced_table_name = ? ORDER BY 1, 2",
        (schema, table),
    )
    .await?;
    type InfoRow = (String, Option<u64>, Option<u64>, Option<u64>, String);
    let info: Option<InfoRow> = typed(
        c,
        "SELECT table_type, table_rows, data_length, index_length, table_comment FROM information_schema.tables WHERE table_schema = ? AND table_name = ?",
        (schema, table),
    )
    .await?
    .into_iter()
    .next();
    let (ty, rows, data, idx, comment) = info.ok_or(AppError::Invalid("table not found"))?;
    let ddl_row: Option<Row> = c
        .query_first(format!(
            "SHOW CREATE TABLE {}.{}",
            quote(schema),
            quote(table)
        ))
        .await
        .ok()
        .flatten();
    let ddl = ddl_row.and_then(|r| cell(&r, 1, false));
    Ok(json!({
        "columns": cols.iter().map(|(n, t, nullable, d, key, cm)| json!({
            "name": n, "type": t, "nullable": nullable == "YES", "default": d,
            "primaryKey": key == "PRI", "comment": if cm.is_empty() { None } else { Some(cm) },
        })).collect::<Vec<_>>(),
        "indexes": indexes.iter().map(|(n, non_unique, cols)| json!({
            "name": n, "definition": format!("({})", cols.as_deref().unwrap_or("expression")), "unique": *non_unique == 0, "primary": n == "PRIMARY",
        })).collect::<Vec<_>>(),
        "constraints": fks.iter().map(|(n, col, rt, rc)| json!({
            "name": n, "kind": "foreign key", "definition": format!("FOREIGN KEY ({col}) REFERENCES {rt}({rc})"),
        })).collect::<Vec<_>>(),
        "referencedBy": referenced_by.iter().map(|(t, n, col)| json!({
            "table": t, "name": n, "definition": format!("via {col}"),
        })).collect::<Vec<_>>(),
        "kind": if ty.contains("VIEW") { "v" } else { "r" },
        "estimatedRows": rows.map_or(-1, |n| n as i64),
        "sizeBytes": data.unwrap_or(0) + idx.unwrap_or(0),
        "comment": if comment.is_empty() { None } else { Some(comment) },
        "viewDefinition": null,
        "ddl": ddl,
    }))
}

pub async fn completions(c: &mut Conn) -> AppResult<Json> {
    let rows: Vec<(String, String, String)> = typed(c, format!(
            "SELECT table_schema, table_name, column_name FROM information_schema.columns
             WHERE table_schema NOT IN {SYSTEM_SCHEMAS} ORDER BY table_schema, table_name, ordinal_position LIMIT 50000"
        ), ()).await?;
    let mut tables: Vec<Json> = Vec::new();
    for (schema, table, col) in rows {
        if tables
            .last()
            .is_none_or(|t| t["schema"] != schema || t["name"] != table)
        {
            tables.push(json!({ "schema": schema, "name": table, "columns": [] }));
        }
        if let Some(cols) = tables.last_mut().and_then(|t| t["columns"].as_array_mut()) {
            cols.push(json!(col));
        }
    }
    Ok(Json::Array(tables))
}

pub struct MysqlDriver {
    conn: Conn,
    read_only: bool,
    server: String,
    database: Option<String>,
    /// Held only to keep the tunneled port open.
    _forward: Option<LocalForward>,
}

impl MysqlDriver {
    pub async fn connect(p: &Profile, s: &Secrets, tunnel: Option<&Tunnel>) -> AppResult<Self> {
        let (mut conn, forward) = connect(p, s, tunnel).await?;
        let server = version(&mut conn).await?;
        Ok(Self {
            conn,
            read_only: p.read_only,
            server,
            database: p.database.clone(),
            _forward: forward,
        })
    }
}

#[async_trait(?Send)]
impl Driver for MysqlDriver {
    fn server(&self) -> &str {
        &self.server
    }

    fn database(&self) -> Option<String> {
        self.database.clone()
    }

    fn danger(&self, query: &str) -> Option<&'static str> {
        super::danger::sql_danger(query)
    }

    /// An aborted reply leaves the wire protocol mid-packet.
    fn canceller(&self) -> Canceller {
        // Dropping our end is not enough: MySQL runs the statement to its end and
        // commits it. The options are the session's own, so a tunneled session
        // reaches the server through the same forwarded port.
        let (opts, id) = (self.conn.opts().clone(), self.conn.id());
        Canceller::Server(Box::new(move || {
            Box::pin(async move {
                let mut c = Conn::new(opts).await.map_err(my_err)?;
                // KILL takes no placeholders; the id is a number.
                c.query_drop(format!("KILL QUERY {id}"))
                    .await
                    .map_err(my_err)?;
                let _ = c.disconnect().await;
                Ok(())
            })
        }))
    }

    async fn import(&mut self, op: Json, data: &super::driver::ImportData) -> AppResult<Json> {
        super::driver::import_allowed(self.read_only)?;
        let t: super::driver::ImportTable = parse_op(op)?;
        import(&mut self.conn, &t.schema, &t.table, data).await
    }

    async fn export(&mut self, op: Json, sink: &Sink) -> AppResult<()> {
        let c = &mut self.conn;
        match parse_op(op)? {
            SqlExport::ExportQuery { text, params } => {
                let (text, values) = bound(&text, params)?;
                export_query(c, &text, values, sink).await
            }
            SqlExport::ExportTable { query } => export_table(c, &query, sink).await,
        }
    }

    async fn call(&mut self, op: Json) -> AppResult<Json> {
        let c = &mut self.conn;
        match parse_op(op)? {
            SqlOp::Browse { path } => to_json(browse(c, &path).await?),
            SqlOp::Query {
                text,
                max_rows,
                params,
            } => {
                let (text, values) = bound(&text, params)?;
                query(
                    c,
                    &text,
                    self.read_only,
                    super::query_limit(max_rows),
                    values,
                )
                .await
            }
            SqlOp::TableRows { query } => table_rows(c, query).await,
            SqlOp::TableStructure { schema, table } => structure(c, &schema, &table).await,
            SqlOp::Completions => completions(c).await,
            SqlOp::Overview => super::mysql_meta::overview(c).await,
            SqlOp::SchemaGraph { schema } => super::mysql_meta::schema_graph(c, &schema).await,
            SqlOp::ApplyEdits {
                schema,
                table,
                edits,
            } => apply_edits(c, self.read_only, &schema, &table, &edits).await,
            SqlOp::KillOperation { id, terminate } => {
                super::driver::kill_allowed(self.read_only)?;
                let n = match super::driver::op_id(&id)? {
                    super::driver::OpId::Number(n) => n,
                    super::driver::OpId::Sharded(_) => {
                        return Err(AppError::Invalid("not a connection id"));
                    }
                };
                // KILL takes no placeholders; the id is formatted from a parsed number.
                let sql = if terminate {
                    format!("KILL {n}")
                } else {
                    format!("KILL QUERY {n}")
                };
                c.query_drop(sql).await.map_err(my_err)?;
                Ok(json!({ "killed": true }))
            }
            SqlOp::Databases | SqlOp::SearchPath | SqlOp::SetSearchPath { .. } => {
                Err(unsupported())
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_only_denies_state_changes_and_ddl() {
        for sql in [
            "SET SESSION TRANSACTION READ WRITE",
            " -- c\n commit",
            "create table t (x int)",
            "/* x */ drop table t",
            "call p()",
            "LOAD DATA INFILE 'x' INTO TABLE t",
            // Executable comments hide the real statement from the keyword check.
            "/*!SET SESSION TRANSACTION READ WRITE*/",
            "/*!50700 DROP TABLE t */",
            "select 1 /*!, (select 1) */",
            "/*M!KILL 1234*/",
            "/*m!100100 SET SESSION TRANSACTION READ WRITE */",
            // Allow-list: anything not known to be a read is refused.
            "RESTART",
            "STOP REPLICA",
            "CLONE LOCAL DATA DIRECTORY = '/tmp/x'",
            "BINLOG 'abc'",
            "IMPORT TABLE FROM 'x.sdi'",
            "CACHE INDEX t IN hot",
            "select * from t into outfile '/tmp/x'",
            "SELECT 1 INTO   DUMPFILE '/tmp/x'",
            "",
        ] {
            assert!(read_only_allowed(sql).is_err(), "{sql}");
        }
        for sql in [
            "select 1",
            "SHOW TABLES",
            "explain select 1",
            "with x as (select 1) select * from x",
            "(select 1)",
            "SELECT /*+ MAX_EXECUTION_TIME(1000) */ 1",
            "select 'into outfile' from t",
            "DESC t",
            "TABLE t",
        ] {
            assert!(read_only_allowed(sql).is_ok(), "{sql}");
        }
    }

    #[test]
    fn statement_count_holds_under_either_backslash_mode() {
        use super::sqlgen::mysql_statement_count as n;
        assert_eq!(n("select 1"), 1);
        assert_eq!(n("select 'a''b'"), 1);
        assert_eq!(n("select 1; select 2"), 2);
        // Under NO_BACKSLASH_ESCAPES the quote closes after the backslash.
        assert!(n(r"select 'a\' ; DELETE FROM t; -- '") > 1);
        assert!(n(r#"select "a\" ; DELETE FROM t; -- ""#) > 1);
    }

    #[test]
    fn renders_binary_protocol_values() {
        use ColumnType::*;
        let t = |v: Value, ty| text(&v, ty);
        assert_eq!(t(Value::NULL, MYSQL_TYPE_LONG), None);
        assert_eq!(t(Value::Int(-3), MYSQL_TYPE_LONG).unwrap(), "-3");
        let date = Value::Date(2026, 1, 2, 0, 0, 0, 0);
        assert_eq!(
            t(date.clone(), MYSQL_TYPE_DATETIME).unwrap(),
            "2026-01-02 00:00:00"
        );
        assert_eq!(t(date, MYSQL_TYPE_DATE).unwrap(), "2026-01-02");
        assert_eq!(
            t(Value::Time(true, 1, 2, 3, 4, 50), MYSQL_TYPE_TIME).unwrap(),
            "-26:03:04.000050"
        );
        let bytes = |b: &[u8], ty| t(Value::Bytes(b.to_vec()), ty).unwrap();
        assert_eq!(bytes(b"\x01\x02", MYSQL_TYPE_BIT), "258");
        assert_eq!(bytes(b"\xff\x00", MYSQL_TYPE_BLOB), "0xff00");
        assert_eq!(bytes("é".as_bytes(), MYSQL_TYPE_BLOB), "é");
        assert_eq!(t(Value::Double(1e300), MYSQL_TYPE_DOUBLE).unwrap(), "1e300");
        assert_eq!(t(Value::Double(0.1), MYSQL_TYPE_DOUBLE).unwrap(), "0.1");
        assert_eq!(quote("we`ird"), "`we``ird`");
    }
}
