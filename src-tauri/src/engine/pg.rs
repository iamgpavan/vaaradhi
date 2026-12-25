//! PostgreSQL.

use std::sync::Arc;
use std::time::Instant;

use async_trait::async_trait;

use futures_util::StreamExt;
use serde::Serialize;
use serde_json::{Value as Json, json};
use tokio_postgres::config::SslMode;
use tokio_postgres::tls::{MakeTlsConnect, TlsConnect};
use tokio_postgres::{CancelToken, Client, Config, NoTls, SimpleQueryMessage};
use tokio_postgres_rustls::MakeRustlsConnect;

use super::driver::{Canceller, Driver, Sink, SqlExport, SqlOp, parse_op, to_json};
use super::{BoxIo, Node, Secrets, TIMEOUT, client_tls, clip, conn_err, pg_table, raw, scrub};
use crate::error::{AppError, AppResult};
use crate::profiles::{Profile, TlsMode};
use crate::tunnel::Tunnel;

pub async fn connect(p: &Profile, s: &Secrets, tunnel: Option<&Tunnel>) -> AppResult<Client> {
    let mut cfg = Config::new();
    cfg.host(&p.host)
        .port(p.port)
        .application_name("Vaaradhi")
        .connect_timeout(TIMEOUT)
        .user(p.username.as_deref().unwrap_or("postgres"))
        .options("-c statement_timeout=120000");
    if let Some(db) = &p.database {
        cfg.dbname(db);
    }
    if let Some(pw) = &s.db_password {
        cfg.password(pw.as_bytes());
    }
    if p.read_only {
        cfg.options("-c statement_timeout=120000 -c default_transaction_read_only=on");
    }
    let stream = raw(p, tunnel).await?;
    if matches!(p.tls, TlsMode::Disable) {
        cfg.ssl_mode(SslMode::Disable);
        finish(cfg, stream, NoTls).await
    } else {
        cfg.ssl_mode(SslMode::Require);
        let mut make = MakeRustlsConnect::new(client_tls(p)?);
        // Infallible: building the connector cannot fail (host names are checked later).
        let Ok(tls) =
            <MakeRustlsConnect as MakeTlsConnect<BoxIo>>::make_tls_connect(&mut make, &p.host);
        finish(cfg, stream, tls).await
    }
}

async fn finish<T>(cfg: Config, stream: BoxIo, tls: T) -> AppResult<Client>
where
    T: TlsConnect<BoxIo> + 'static,
    T::Stream: 'static,
{
    let (client, conn) = cfg
        .connect_raw(stream, tls)
        .await
        .map_err(|e| conn_err("PostgreSQL", with_cause(&e)))?;
    tokio::task::spawn_local(conn);
    Ok(client)
}

/// The error with its cause. The driver's own text stops at "error performing TLS
/// handshake", which hides why the server's certificate was refused.
fn with_cause(e: &(dyn std::error::Error + 'static)) -> String {
    let text = e.to_string();
    match e.source().map(ToString::to_string) {
        Some(cause) if !text.contains(&cause) => format!("{text}: {cause}"),
        _ => text,
    }
}

pub(super) fn pg_err(e: tokio_postgres::Error) -> AppError {
    if e.is_closed() {
        return AppError::Disconnected("PostgreSQL connection closed".into());
    }
    match e.as_db_error() {
        Some(db) => AppError::Connection(db.message().to_owned()),
        None => conn_err("PostgreSQL", e),
    }
}

/// Ask the server to cancel the running query, over the same path (tunnel or direct).
pub async fn cancel(token: &CancelToken, p: &Profile, tunnel: Option<&Tunnel>) -> AppResult<()> {
    let stream = raw(p, tunnel).await?;
    if matches!(p.tls, TlsMode::Disable) {
        token.cancel_query_raw(stream, NoTls).await
    } else {
        let mut make = MakeRustlsConnect::new(client_tls(p)?);
        // Infallible: building the connector cannot fail (host names are checked later).
        let Ok(tls) =
            <MakeRustlsConnect as MakeTlsConnect<BoxIo>>::make_tls_connect(&mut make, &p.host);
        token.cancel_query_raw(stream, tls).await
    }
    .map_err(|e| conn_err("cancel failed", e))
}

pub async fn version(c: &Client) -> AppResult<String> {
    let row = c
        .query_one("SHOW server_version", &[])
        .await
        .map_err(pg_err)?;
    Ok(format!("PostgreSQL {}", row.get::<_, String>(0)))
}

pub async fn current_database(c: &Client) -> AppResult<String> {
    let row = c
        .query_one("SELECT current_database()", &[])
        .await
        .map_err(pg_err)?;
    Ok(row.get(0))
}

const MAX_SEARCH_PATH: usize = 8;

/// Schemas unqualified names resolve against, in order (existing ones only).
pub async fn search_path(c: &Client) -> AppResult<Json> {
    let row = c
        .query_one("SELECT current_schemas(false)::text[]", &[])
        .await
        .map_err(pg_err)?;
    Ok(json!({ "schemas": row.get::<_, Vec<String>>(0) }))
}

/// Session-level `search_path`. Names must be existing schemas; they are quoted
/// here and passed as a bound value, never spliced into SQL. Runs outside any
/// transaction, so it is allowed on read-only sessions and is not rolled back.
pub async fn set_search_path(c: &Client, schemas: &[String]) -> AppResult<()> {
    if schemas.is_empty() || schemas.len() > MAX_SEARCH_PATH {
        return Err(AppError::Invalid("pick between 1 and 8 schemas"));
    }
    let found: i64 = c
        .query_one(
            "SELECT count(DISTINCT nspname) FROM pg_namespace WHERE nspname = ANY($1)",
            &[&schemas],
        )
        .await
        .map_err(pg_err)?
        .get(0);
    let mut unique = schemas.to_vec();
    unique.sort();
    unique.dedup();
    if found as usize != unique.len() || unique.len() != schemas.len() {
        return Err(AppError::Invalid("unknown or repeated schema"));
    }
    let value = schemas
        .iter()
        .map(|s| quote_ident(s))
        .collect::<Vec<_>>()
        .join(", ");
    c.query_one("SELECT set_config('search_path', $1, false)", &[&value])
        .await
        .map_err(pg_err)?;
    Ok(())
}

pub async fn databases(c: &Client) -> AppResult<serde_json::Value> {
    let rows = c
        .query(
            "SELECT datname, datname = current_database()
             FROM pg_database WHERE datallowconn AND NOT datistemplate ORDER BY datname",
            &[],
        )
        .await
        .map_err(pg_err)?;
    let list: Vec<_> = rows
        .iter()
        .map(|r| serde_json::json!({ "name": r.get::<_, String>(0), "current": r.get::<_, bool>(1) }))
        .collect();
    Ok(serde_json::Value::Array(list))
}

pub async fn browse(c: &Client, path: &[String]) -> AppResult<Vec<Node>> {
    let rows = match path {
        [] => c
            .query(
                "SELECT nspname, 'schema', NULL::bigint FROM pg_namespace
                 WHERE nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema'
                 ORDER BY nspname = 'public' DESC, nspname",
                &[],
            )
            .await,
        [schema] => c
            .query(
                "SELECT c.relname,
                        CASE c.relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'matview'
                                       WHEN 'f' THEN 'foreign' ELSE 'table' END,
                        -- Planner estimate; -1 (never analyzed) and views show nothing.
                        CASE WHEN c.relkind IN ('r','p','m') AND c.reltuples >= 0 THEN c.reltuples::bigint END
                 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = $1 AND c.relkind IN ('r','p','v','m','f') AND NOT c.relispartition
                 ORDER BY c.relname",
                &[schema],
            )
            .await,
        [schema, table] => {
            let rows = c
                .query(
                    "SELECT a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull
                     FROM pg_attribute a
                     JOIN pg_class c ON c.oid = a.attrelid
                     JOIN pg_namespace n ON n.oid = c.relnamespace
                     WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped
                     ORDER BY a.attnum",
                    &[schema, table],
                )
                .await
                .map_err(pg_err)?;
            return Ok(rows
                .iter()
                .map(|r| {
                    let ty: String = r.get(1);
                    let not_null: bool = r.get(2);
                    Node {
                        name: r.get(0),
                        kind: "column",
                        detail: Some(if not_null { ty } else { format!("{ty}?") }),
                        leaf: true,
                        rows: None,
                    }
                })
                .collect());
        }
        _ => return Ok(Vec::new()),
    }
    .map_err(pg_err)?;
    Ok(rows
        .iter()
        .map(|r| {
            let kind: &str = r.get(1);
            Node {
                name: r.get(0),
                kind: match kind {
                    "schema" => "schema",
                    "view" => "view",
                    "matview" => "matview",
                    "foreign" => "foreign",
                    _ => "table",
                },
                detail: None,
                leaf: false,
                rows: r.get(2),
            }
        })
        .collect())
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ResultSet {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Option<String>>>,
    pub row_count: u64,
    pub truncated: bool,
    pub affected: Option<u64>,
    pub elapsed_ms: u64,
}

pub fn quote_ident(s: &str) -> String {
    format!("\"{}\"", s.replace('"', "\"\""))
}

/// Run user SQL. In read-only mode the text must be a single statement and is
/// wrapped in `BEGIN READ ONLY … ROLLBACK`, so it cannot escape the transaction.
pub async fn query(c: &Client, sql: &str, read_only: bool, limit: usize) -> AppResult<ResultSet> {
    let n = statement_count(sql);
    if n == 0 {
        return Err(AppError::Invalid("nothing to run"));
    }
    if read_only && n > 1 {
        return Err(AppError::Invalid(
            "read-only connections run one statement at a time",
        ));
    }
    let text = if read_only {
        format!("BEGIN READ ONLY;\n{sql}\n;ROLLBACK;")
    } else {
        sql.to_owned()
    };

    let started = Instant::now();
    let res = collect(c, &text, read_only, limit).await;
    if res.is_err() && read_only {
        // An error skips the trailing ROLLBACK and leaves the transaction aborted;
        // end it so the session stays usable.
        let _ = c.batch_execute("ROLLBACK").await;
    }
    let mut out = res?;
    out.elapsed_ms = started.elapsed().as_millis() as u64;
    Ok(out)
}

async fn collect(c: &Client, text: &str, read_only: bool, limit: usize) -> AppResult<ResultSet> {
    let mut stream = Box::pin(c.simple_query_raw(text).await.map_err(pg_err)?);
    let mut out = ResultSet::default();
    let mut completes = Vec::new();
    let mut has_set = false;
    while let Some(msg) = stream.next().await {
        match msg.map_err(pg_err)? {
            SimpleQueryMessage::RowDescription(cols) => {
                has_set = true;
                out.columns = cols.iter().map(|c| c.name().to_owned()).collect();
                out.rows.clear();
                out.row_count = 0;
                out.truncated = false;
            }
            SimpleQueryMessage::Row(row) => {
                out.row_count += 1;
                if out.rows.len() < limit {
                    out.rows.push(
                        (0..row.len())
                            .map(|i| row.get(i).map(|v| clip(v.to_owned())))
                            .collect(),
                    );
                } else {
                    out.truncated = true;
                }
            }
            SimpleQueryMessage::CommandComplete(n) => completes.push(n),
            _ => {}
        }
    }
    if read_only && completes.len() >= 2 {
        completes.remove(0);
        completes.pop();
    }
    if !has_set {
        out.affected = completes.last().copied();
    }
    Ok(out)
}

/// Put parameter values into `sql` as string literals (see `params`). Only for a
/// single statement, and only while `standard_conforming_strings` is on, so a
/// backslash in a value can never end the literal early.
pub async fn with_params(
    c: &Client,
    sql: &str,
    params: Option<Vec<super::params::Param>>,
) -> AppResult<String> {
    let Some(params) = params else {
        return Ok(sql.to_owned());
    };
    if statement_count(sql) > 1 {
        return Err(AppError::Invalid(
            "a query with parameters runs one statement at a time",
        ));
    }
    let scs: String = c
        .query_one("SHOW standard_conforming_strings", &[])
        .await
        .map_err(pg_err)?
        .get(0);
    if scs != "on" {
        return Err(AppError::Invalid(
            "parameters need standard_conforming_strings = on",
        ));
    }
    Ok(super::params::bind(sql, super::params::Kind::Postgres, &params)?.sql)
}

/// Cancel another backend's running query, or terminate its connection.
pub async fn kill(c: &Client, id: &str, terminate: bool) -> AppResult<Json> {
    let pid = match super::driver::op_id(id)? {
        super::driver::OpId::Number(n) => {
            i32::try_from(n).map_err(|_| AppError::Invalid("not a process id"))?
        }
        super::driver::OpId::Sharded(_) => return Err(AppError::Invalid("not a process id")),
    };
    let sql = if terminate {
        "SELECT pg_terminate_backend($1)"
    } else {
        "SELECT pg_cancel_backend($1)"
    };
    let killed: bool = c.query_one(sql, &[&pid]).await.map_err(pg_err)?.get(0);
    Ok(json!({ "killed": killed }))
}

/// Whether the user left a transaction open on this connection (ran `BEGIN` in a
/// query tab). Inside a transaction block `now()` is fixed at its start, while
/// `statement_timestamp()` is this statement's; they match only outside one.
/// Sent as one simple-protocol message: with the extended protocol, Parse and
/// Execute are separate messages and the two times would differ anyway.
pub(super) async fn in_user_transaction(c: &Client) -> AppResult<bool> {
    let reply = c
        .simple_query("SELECT now() <> statement_timestamp()")
        .await
        .map_err(pg_err)?;
    Ok(reply
        .iter()
        .any(|m| matches!(m, tokio_postgres::SimpleQueryMessage::Row(r) if r.get(0) == Some("t"))))
}

/// Refuse work that needs its own transaction while the user has one open: a
/// `BEGIN`/`COMMIT` here would end theirs.
pub(super) async fn no_user_transaction(c: &Client) -> AppResult<()> {
    if in_user_transaction(c).await? {
        return Err(AppError::Invalid(
            "a transaction is open on this connection; run COMMIT or ROLLBACK in the query tab first",
        ));
    }
    Ok(())
}

/// Stream every row of one statement into `sink`, always inside
/// `BEGIN READ ONLY … ROLLBACK`, whatever the profile allows.
pub async fn export_query(c: &Client, sql: &str, sink: &Sink) -> AppResult<()> {
    if statement_count(sql) != 1 {
        return Err(AppError::Invalid("export runs exactly one statement"));
    }
    no_user_transaction(c).await?;
    let text = format!("BEGIN READ ONLY;\n{sql}\n;ROLLBACK;");
    let res = async {
        let mut stream = Box::pin(c.simple_query_raw(&text).await.map_err(pg_err)?);
        let mut has_set = false;
        while let Some(msg) = stream.next().await {
            match msg.map_err(pg_err)? {
                SimpleQueryMessage::RowDescription(cols) => {
                    let names: Vec<String> = cols.iter().map(|c| c.name().to_owned()).collect();
                    crate::row_writer::lock(sink).columns(&names)?;
                    has_set = true;
                }
                SimpleQueryMessage::Row(row)
                    if !crate::row_writer::lock(sink)
                        .row((0..row.len()).map(|i| row.get(i)))? =>
                {
                    break;
                }
                _ => {}
            }
        }
        if has_set {
            Ok(())
        } else {
            Err(AppError::Invalid(
                "that statement returns no rows to export",
            ))
        }
    }
    .await;
    // An error or an early stop can skip the trailing ROLLBACK; end the transaction
    // either way so the session stays usable.
    let _ = c.batch_execute("ROLLBACK").await;
    res
}

/// Count non-empty SQL statements, honouring quotes, dollar quotes and comments.
pub fn statement_count(sql: &str) -> usize {
    let b: Vec<char> = sql.chars().collect();
    let ident = |c: char| c.is_alphanumeric() || c == '_';
    let (mut i, mut count, mut content) = (0, 0, false);
    while i < b.len() {
        let c = b[i];
        let next = b.get(i + 1).copied();
        match c {
            '-' if next == Some('-') => {
                while i < b.len() && b[i] != '\n' {
                    i += 1;
                }
                continue;
            }
            '/' if next == Some('*') => {
                let mut depth = 0;
                while i < b.len() {
                    if b[i] == '/' && b.get(i + 1) == Some(&'*') {
                        depth += 1;
                        i += 2;
                    } else if b[i] == '*' && b.get(i + 1) == Some(&'/') {
                        depth -= 1;
                        i += 2;
                        if depth == 0 {
                            break;
                        }
                    } else {
                        i += 1;
                    }
                }
                continue;
            }
            '\'' => {
                let escapes = i > 0 && matches!(b[i - 1], 'e' | 'E') && (i < 2 || !ident(b[i - 2]));
                content = true;
                i += 1;
                while i < b.len() {
                    if escapes && b[i] == '\\' {
                        i += 2;
                        continue;
                    }
                    if b[i] == '\'' {
                        break;
                    }
                    i += 1;
                }
            }
            '"' => {
                content = true;
                i += 1;
                while i < b.len() && b[i] != '"' {
                    i += 1;
                }
            }
            '$' if i == 0 || !ident(b[i - 1]) => {
                let mut j = i + 1;
                if j < b.len() && (b[j].is_alphabetic() || b[j] == '_') {
                    while j < b.len() && ident(b[j]) {
                        j += 1;
                    }
                }
                if j < b.len() && b[j] == '$' {
                    let tag: String = b[i..=j].iter().collect();
                    let tag: Vec<char> = tag.chars().collect();
                    content = true;
                    i = j + 1;
                    while i < b.len() && b[i..].iter().take(tag.len()).ne(tag.iter()) {
                        i += 1;
                    }
                    i += tag.len();
                    continue;
                }
                content = true;
            }
            ';' => {
                if content {
                    count += 1;
                }
                content = false;
            }
            c if !c.is_whitespace() => content = true,
            _ => {}
        }
        i += 1;
    }
    count + usize::from(content)
}

pub struct PgDriver {
    client: Client,
    profile: Profile,
    tunnel: Option<Arc<Tunnel>>,
    server: String,
    database: String,
}

impl PgDriver {
    pub async fn connect(p: &Profile, s: &Secrets, tunnel: Option<Arc<Tunnel>>) -> AppResult<Self> {
        let client = connect(p, s, tunnel.as_deref()).await?;
        let server = version(&client).await?;
        let database = current_database(&client).await?;
        Ok(Self {
            client,
            profile: p.clone(),
            tunnel,
            server,
            database,
        })
    }
}

#[async_trait(?Send)]
impl Driver for PgDriver {
    fn server(&self) -> &str {
        &self.server
    }

    fn database(&self) -> Option<String> {
        Some(self.database.clone())
    }

    fn danger(&self, query: &str) -> Option<&'static str> {
        super::danger::sql_danger(query)
    }

    fn canceller(&self) -> Canceller {
        let token = self.client.cancel_token();
        let (profile, tunnel) = (self.profile.clone(), self.tunnel.clone());
        Canceller::Server(Box::new(move || {
            Box::pin(async move { cancel(&token, &profile, tunnel.as_deref()).await })
        }))
    }

    async fn call(&mut self, op: Json) -> AppResult<Json> {
        let c = &self.client;
        match parse_op(op)? {
            SqlOp::Browse { path } => to_json(browse(c, &path).await?),
            SqlOp::Query {
                text,
                max_rows,
                params,
            } => {
                let text = with_params(c, &text, params).await?;
                to_json(
                    query(
                        c,
                        &text,
                        self.profile.read_only,
                        super::query_limit(max_rows),
                    )
                    .await?,
                )
            }
            SqlOp::TableRows { query } => pg_table::rows(c, &query).await,
            SqlOp::TableStructure { schema, table } => {
                pg_table::structure(c, &schema, &table).await
            }
            SqlOp::Completions => pg_table::completions(c).await,
            SqlOp::Databases => databases(c).await,
            SqlOp::Overview => super::pg_overview::overview(c).await,
            SqlOp::SchemaGraph { schema } => to_json(super::graph::postgres(c, &schema).await?),
            SqlOp::ApplyEdits {
                schema,
                table,
                edits,
            } => pg_table::apply_edits(c, self.profile.read_only, &schema, &table, &edits).await,
            SqlOp::KillOperation { id, terminate } => {
                super::driver::kill_allowed(self.profile.read_only)?;
                kill(c, &id, terminate).await
            }
            SqlOp::SearchPath => search_path(c).await,
            SqlOp::SetSearchPath { schemas } => {
                set_search_path(c, &schemas).await?;
                search_path(c).await
            }
        }
    }

    async fn import(&mut self, op: Json, data: &super::driver::ImportData) -> AppResult<Json> {
        super::driver::import_allowed(self.profile.read_only)?;
        let t: super::driver::ImportTable = parse_op(op)?;
        pg_table::import(&self.client, &t.schema, &t.table, data).await
    }

    async fn export(&mut self, op: Json, sink: &Sink) -> AppResult<()> {
        let c = &self.client;
        match parse_op(op)? {
            SqlExport::ExportQuery { text, params } => {
                let text = with_params(c, &text, params).await?;
                export_query(c, &text, sink).await
            }
            SqlExport::ExportTable { query } => pg_table::export(c, &query, sink).await,
        }
    }

    /// A Postgres connection is bound to one database, so switching reconnects
    /// over the same tunnel.
    async fn use_database(&mut self, name: &str, secrets: Option<Secrets>) -> AppResult<Json> {
        let secrets = secrets.ok_or(AppError::Invalid("credentials unavailable"))?;
        let mut next = self.profile.clone();
        next.database = Some(name.to_owned());
        let client = connect(&next, &secrets, self.tunnel.as_deref())
            .await
            .map_err(|e| scrub(e, &secrets))?;
        self.database = current_database(&client).await?;
        self.client = client;
        self.profile = next;
        Ok(json!({ "database": self.database }))
    }
}

#[cfg(test)]
mod tests {
    use super::statement_count as n;

    #[test]
    fn counts_statements() {
        assert_eq!(n(""), 0);
        assert_eq!(n("  ;; -- hi\n"), 0);
        assert_eq!(n("select 1"), 1);
        assert_eq!(n("select 1;"), 1);
        assert_eq!(n("select 1; select 2"), 2);
    }

    #[test]
    fn ignores_semicolons_in_literals_and_comments() {
        assert_eq!(n("select ';'"), 1);
        assert_eq!(n("select 'it''s; fine'"), 1);
        assert_eq!(n(r"select E'a\'; b'"), 1);
        assert_eq!(n("select \"a;b\" from t"), 1);
        assert_eq!(n("select 1 -- ; drop table t"), 1);
        assert_eq!(n("select /* ; /* nested ; */ */ 1"), 1);
        assert_eq!(n("select $$;$$"), 1);
        assert_eq!(n("select $tag$ ; $$ ; $tag$"), 1);
        assert_eq!(n("select $1; select 2"), 2);
    }

    #[test]
    fn catches_smuggled_statements() {
        assert_eq!(n("select 1; commit; delete from t"), 3);
        assert_eq!(n("select 'x'; delete from t"), 2);
    }
}
