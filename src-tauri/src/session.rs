//! Live connections. Each session is an actor on its own OS thread with a
//! single-threaded runtime: it owns the driver (sharing the server's SSH tunnel),
//! and serves one
//! request at a time from the UI. Secrets are dropped once connected.

use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;

use futures_util::future::{AbortHandle, Aborted, abortable};
use serde::Deserialize;
use serde_json::{Value as Json, json};
use tokio::sync::{mpsc, oneshot};

use crate::engine::{self, Secrets, scrub};
use crate::error::{AppError, AppResult};
use crate::profiles::{Engine, Profile};
use crate::tunnel::{LocalForward, Tunnel};

const OP_TIMEOUT: Duration = Duration::from_secs(150);
const OPEN_TIMEOUT: Duration = Duration::from_secs(25);

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum Op {
    Browse {
        path: Vec<String>,
    },
    Query {
        text: String,
        /// The user confirmed a destructive statement (see `engine::danger`).
        #[serde(default)]
        confirmed: bool,
    },
    Preview {
        schema: String,
        table: String,
    },
    Scan {
        pattern: String,
        cursor: String,
        #[serde(default)]
        kind: Option<String>,
    },
    RedisInfo,
    RedisSlowlog,
    Aggregate {
        db: String,
        collection: String,
        pipeline: String,
        limit: u32,
    },
    SampleSchema {
        db: String,
        collection: String,
    },
    Indexes {
        db: String,
        collection: String,
    },
    GetKey {
        key: String,
    },
    Find {
        db: String,
        collection: String,
        filter: String,
        sort: String,
        limit: u32,
    },
    Databases,
    UseDatabase {
        name: String,
    },
    Cancel,
    TableRows {
        #[serde(flatten)]
        query: engine::sqlgen::RowsQuery,
    },
    TableStructure {
        schema: String,
        table: String,
    },
    Completions,
}

pub struct Request {
    pub op: Op,
    /// Fresh Keychain secrets, attached only for ops that must reconnect.
    pub secrets: Option<Secrets>,
    pub reply: oneshot::Sender<AppResult<Json>>,
}

pub struct Ready {
    pub server: String,
    pub database: Option<String>,
}

pub type SessionTx = mpsc::UnboundedSender<Request>;

enum Conn {
    Pg(tokio_postgres::Client),
    Redis(engine::redis::Conn),
    /// The forward is only held, to keep the tunneled port open.
    Mongo(mongodb::Client, #[allow(dead_code)] Option<LocalForward>),
    Mysql(mysql_async::Conn, #[allow(dead_code)] Option<LocalForward>),
    Sqlite(engine::sqlite::Conn),
}

/// Shared by the session's tasks. Lives on one thread, so `Rc`/`RefCell` suffice.
struct Shared {
    /// Serializes operations; `Cancel` bypasses it.
    conn: tokio::sync::Mutex<Conn>,
    profile: RefCell<Profile>,
    tunnel: Option<Arc<Tunnel>>,
    inflight: RefCell<Option<InFlight>>,
    /// Set when the connection can no longer be trusted; the session then ends.
    broken: Cell<bool>,
}

type Reply = Rc<RefCell<Option<oneshot::Sender<AppResult<Json>>>>>;

struct InFlight {
    reply: Reply,
    abort: AbortHandle,
    pg_cancel: Option<tokio_postgres::CancelToken>,
    sqlite_interrupt: Option<Arc<rusqlite::InterruptHandle>>,
}

/// Spawn a session thread. Resolves with the server version once connected.
/// `tunnel` is the server's shared SSH tunnel, if the profile uses one.
pub fn spawn(
    profile: Profile,
    secrets: Secrets,
    tunnel: Option<Arc<Tunnel>>,
) -> AppResult<(SessionTx, oneshot::Receiver<AppResult<Ready>>)> {
    let (tx, mut rx) = mpsc::unbounded_channel::<Request>();
    let (ready_tx, ready_rx) = oneshot::channel();
    std::thread::Builder::new()
        .name("vaaradhi-session".into())
        .spawn(move || {
            let rt = match tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            {
                Ok(rt) => rt,
                Err(e) => {
                    let _ = ready_tx.send(Err(e.into()));
                    return;
                }
            };
            let local = tokio::task::LocalSet::new();
            local.block_on(&rt, async move {
                let opened =
                    tokio::time::timeout(OPEN_TIMEOUT, open(&profile, &secrets, tunnel.as_deref()))
                        .await
                        .unwrap_or(Err(AppError::Timeout))
                        .map_err(|e| scrub(e, &secrets));
                drop(secrets);
                let (mut conn, server) = match opened {
                    Ok(v) => v,
                    Err(e) => {
                        let _ = ready_tx.send(Err(e));
                        return;
                    }
                };
                let database = current_database(&mut conn, &profile).await;
                let _ = ready_tx.send(Ok(Ready { server, database }));

                let shared = Rc::new(Shared {
                    conn: tokio::sync::Mutex::new(conn),
                    profile: RefCell::new(profile),
                    tunnel,
                    inflight: RefCell::new(None),
                    broken: Cell::new(false),
                });
                while let Some(req) = rx.recv().await {
                    if shared.broken.get() {
                        let _ = req
                            .reply
                            .send(Err(AppError::Disconnected("session ended".into())));
                        break;
                    }
                    match req.op {
                        Op::Cancel => {
                            let _ = req.reply.send(cancel(&shared).await);
                        }
                        op => {
                            tokio::task::spawn_local(run(
                                shared.clone(),
                                op,
                                req.secrets,
                                req.reply,
                            ));
                        }
                    }
                }
            });
        })?;
    Ok((tx, ready_rx))
}

async fn run(
    sh: Rc<Shared>,
    op: Op,
    secrets: Option<Secrets>,
    reply: oneshot::Sender<AppResult<Json>>,
) {
    let reply: Reply = Rc::new(RefCell::new(Some(reply)));
    let mut conn = sh.conn.lock().await;
    let pg_cancel = match &*conn {
        Conn::Pg(c) => Some(c.cancel_token()),
        _ => None,
    };
    let sqlite_interrupt = match &*conn {
        Conn::Sqlite(c) => Some(c.interrupt_handle()),
        _ => None,
    };
    let mut profile = sh.profile.borrow().clone();
    let work = async {
        match op {
            Op::UseDatabase { name } => {
                let r = use_database(&mut conn, &mut profile, sh.tunnel.as_deref(), secrets, name)
                    .await;
                if r.is_ok() {
                    *sh.profile.borrow_mut() = profile.clone();
                }
                r
            }
            op => handle(&mut conn, &profile, op).await,
        }
    };
    let (work, abort) = abortable(work);
    *sh.inflight.borrow_mut() = Some(InFlight {
        reply: reply.clone(),
        abort,
        pg_cancel,
        sqlite_interrupt,
    });
    let res = match tokio::time::timeout(OP_TIMEOUT, work).await {
        Err(_) => Err(AppError::Timeout),
        Ok(Err(Aborted)) => Err(AppError::Cancelled),
        Ok(Ok(r)) => r,
    };
    sh.inflight.borrow_mut().take();
    if matches!(res, Err(AppError::Disconnected(_)) | Err(AppError::Timeout)) {
        sh.broken.set(true);
    }
    if let Some(tx) = reply.borrow_mut().take() {
        let _ = tx.send(res);
    }
}

/// Cancel the running operation. Postgres is cancelled server-side and the query
/// returns its own error; other engines are aborted client-side, and Redis is then
/// marked broken because the protocol stream may be mid-reply.
async fn cancel(sh: &Shared) -> AppResult<Json> {
    let Some(inflight) = sh.inflight.borrow_mut().take() else {
        return Ok(json!({ "cancelled": false }));
    };
    if let Some(token) = &inflight.pg_cancel {
        let profile = sh.profile.borrow().clone();
        engine::pg::cancel(token, &profile, sh.tunnel.as_deref()).await?;
        // Keep tracking it so a second cancel can still abort client-side.
        *sh.inflight.borrow_mut() = Some(InFlight {
            reply: inflight.reply,
            abort: inflight.abort,
            pg_cancel: None,
            sqlite_interrupt: None,
        });
        return Ok(json!({ "cancelled": true }));
    }
    // SQLite stops the running statement itself; the connection stays usable.
    if let Some(handle) = &inflight.sqlite_interrupt {
        handle.interrupt();
        return Ok(json!({ "cancelled": true }));
    }
    if let Some(tx) = inflight.reply.borrow_mut().take() {
        let _ = tx.send(Err(AppError::Cancelled));
    }
    inflight.abort.abort();
    // Mid-reply protocol state is unknown after an abort; the UI will reconnect.
    if matches!(sh.profile.borrow().engine, Engine::Redis | Engine::Mysql) {
        sh.broken.set(true);
    }
    Ok(json!({ "cancelled": true }))
}

async fn open(p: &Profile, s: &Secrets, tunnel: Option<&Tunnel>) -> AppResult<(Conn, String)> {
    if p.ssh.is_some() && tunnel.is_none() {
        return Err(AppError::Invalid("SSH tunnel missing"));
    }
    let (conn, server) = match p.engine {
        Engine::Postgres => {
            let c = engine::pg::connect(p, s, tunnel).await?;
            let v = engine::pg::version(&c).await?;
            (Conn::Pg(c), v)
        }
        Engine::Redis => {
            let mut c = engine::redis::connect(p, s, tunnel).await?;
            let v = engine::redis::version(&mut c).await?;
            (Conn::Redis(c), v)
        }
        Engine::Mongo => {
            let (c, fwd) = engine::mongo::connect(p, s, tunnel).await?;
            let v = engine::mongo::version(&c).await?;
            (Conn::Mongo(c, fwd), v)
        }
        Engine::Mysql => {
            let (mut c, fwd) = engine::mysql_db::connect(p, s, tunnel).await?;
            let v = engine::mysql_db::version(&mut c).await?;
            (Conn::Mysql(c, fwd), v)
        }
        Engine::Sqlite => {
            let c = engine::sqlite::open(p)?;
            let v = engine::sqlite::version(&c).await?;
            (Conn::Sqlite(c), v)
        }
    };
    Ok((conn, server))
}

async fn current_database(conn: &mut Conn, p: &Profile) -> Option<String> {
    match conn {
        Conn::Pg(c) => engine::pg::current_database(c).await.ok(),
        Conn::Redis(_) => Some(p.database.clone().unwrap_or_else(|| "0".into())),
        Conn::Mongo(..) | Conn::Mysql(..) => p.database.clone(),
        Conn::Sqlite(_) => Some("main".into()),
    }
}

/// Switch database. Postgres cannot change database on a live connection, so we
/// reconnect over the existing tunnel; Redis uses SELECT.
async fn use_database(
    conn: &mut Conn,
    profile: &mut Profile,
    tunnel: Option<&Tunnel>,
    secrets: Option<Secrets>,
    name: String,
) -> AppResult<Json> {
    match conn {
        Conn::Pg(_) => {
            let secrets = secrets.ok_or(AppError::Invalid("credentials unavailable"))?;
            let mut next = profile.clone();
            next.database = Some(name);
            let client = engine::pg::connect(&next, &secrets, tunnel)
                .await
                .map_err(|e| scrub(e, &secrets))?;
            let database = engine::pg::current_database(&client).await?;
            *conn = Conn::Pg(client);
            *profile = next;
            Ok(json!({ "database": database }))
        }
        Conn::Redis(c) => {
            engine::redis::select(c, &name).await?;
            profile.database = Some(name.clone());
            Ok(json!({ "database": name }))
        }
        Conn::Mongo(..) | Conn::Mysql(..) | Conn::Sqlite(_) => {
            Err(AppError::Invalid("pick a database in the sidebar"))
        }
    }
}

fn to_json<T: serde::Serialize>(v: T) -> AppResult<Json> {
    Ok(serde_json::to_value(v)?)
}

/// Destructive statements on write-capable connections need an explicit confirmation.
/// (Read-only connections reject them anyway.)
fn guard(p: &Profile, op: &Op) -> AppResult<()> {
    let Op::Query { text, confirmed } = op else {
        return Ok(());
    };
    if *confirmed || p.read_only {
        return Ok(());
    }
    let reason = match p.engine {
        Engine::Redis => engine::redis::tokenize(text)
            .ok()
            .and_then(|a| a.first().map(|c| c.to_ascii_uppercase()))
            .and_then(|c| engine::danger::redis_danger(&c)),
        Engine::Mongo => None,
        _ => engine::danger::sql_danger(text),
    };
    match reason {
        Some(r) => Err(AppError::NeedsConfirmation(r)),
        None => Ok(()),
    }
}

async fn handle(conn: &mut Conn, p: &Profile, op: Op) -> AppResult<Json> {
    guard(p, &op)?;
    match (conn, op) {
        (Conn::Pg(c), Op::Browse { path }) => to_json(engine::pg::browse(c, &path).await?),
        (Conn::Pg(c), Op::Query { text, .. }) => {
            to_json(engine::pg::query(c, &text, p.read_only).await?)
        }
        (Conn::Pg(c), Op::Preview { schema, table }) => {
            to_json(engine::pg::preview(c, &schema, &table).await?)
        }
        (
            Conn::Redis(c),
            Op::Scan {
                pattern,
                cursor,
                kind,
            },
        ) => engine::redis::scan(c, &pattern, &cursor, kind.as_deref()).await,
        (
            Conn::Mongo(c, _),
            Op::Aggregate {
                db,
                collection,
                pipeline,
                limit,
            },
        ) => engine::mongo::aggregate(c, &db, &collection, &pipeline, limit).await,
        (Conn::Mongo(c, _), Op::SampleSchema { db, collection }) => {
            engine::mongo::sample_schema(c, &db, &collection).await
        }
        (Conn::Mongo(c, _), Op::Indexes { db, collection }) => {
            engine::mongo::indexes(c, &db, &collection).await
        }
        (Conn::Redis(c), Op::RedisInfo) => engine::redis::info(c).await,
        (Conn::Redis(c), Op::RedisSlowlog) => engine::redis::slowlog(c).await,
        (Conn::Redis(c), Op::GetKey { key }) => engine::redis::get_key(c, &key).await,
        (Conn::Redis(c), Op::Query { text, .. }) => {
            Ok(json!({ "reply": engine::redis::command(c, &text, p.read_only).await? }))
        }
        (Conn::Mongo(c, _), Op::Browse { path }) => {
            to_json(engine::mongo::browse(c, p, &path).await?)
        }
        (
            Conn::Mongo(c, _),
            Op::Find {
                db,
                collection,
                filter,
                sort,
                limit,
            },
        ) => engine::mongo::find(c, &db, &collection, &filter, &sort, limit).await,
        (Conn::Pg(c), Op::Databases) => engine::pg::databases(c).await,
        (Conn::Pg(c), Op::Completions) => engine::pg_table::completions(c).await,
        (Conn::Pg(c), Op::TableRows { query }) => engine::pg_table::rows(c, &query).await,
        (Conn::Pg(c), Op::TableStructure { schema, table }) => {
            engine::pg_table::structure(c, &schema, &table).await
        }
        (Conn::Redis(c), Op::Databases) => {
            let current = p.database.as_deref().unwrap_or("0");
            engine::redis::databases(c, current).await
        }
        (Conn::Mysql(c, _), Op::Browse { path }) => {
            to_json(engine::mysql_db::browse(c, &path).await?)
        }
        (Conn::Mysql(c, _), Op::Query { text, .. }) => {
            engine::mysql_db::query(c, &text, p.read_only).await
        }
        (Conn::Mysql(c, _), Op::TableRows { query }) => {
            engine::mysql_db::table_rows(c, &query).await
        }
        (Conn::Mysql(c, _), Op::TableStructure { schema, table }) => {
            engine::mysql_db::structure(c, &schema, &table).await
        }
        (Conn::Mysql(c, _), Op::Completions) => engine::mysql_db::completions(c).await,
        (Conn::Sqlite(c), Op::Browse { path }) => to_json(engine::sqlite::browse(c, &path).await?),
        (Conn::Sqlite(c), Op::Query { text, .. }) => engine::sqlite::query(c, &text).await,
        (Conn::Sqlite(c), Op::TableRows { query }) => engine::sqlite::table_rows(c, query).await,
        (Conn::Sqlite(c), Op::TableStructure { schema, table }) => {
            engine::sqlite::structure(c, schema, table).await
        }
        (Conn::Sqlite(c), Op::Completions) => engine::sqlite::completions(c).await,
        _ => Err(AppError::Invalid(
            "operation not supported for this database",
        )),
    }
}

#[cfg(test)]
mod live {
    use super::*;
    use crate::probe::live::{local, no_secrets};

    async fn with<F, Fut>(p: Profile, f: F)
    where
        F: FnOnce(Conn, Profile) -> Fut,
        Fut: std::future::Future<Output = ()>,
    {
        crate::tls::install_default_provider();
        let local = tokio::task::LocalSet::new();
        local
            .run_until(async move {
                let (conn, _) = open(&p, &no_secrets(), None).await.unwrap();
                f(conn, p).await;
            })
            .await;
    }

    #[tokio::test]
    #[ignore]
    async fn postgres_browse_query_and_read_only() {
        let p = local(
            Engine::Postgres,
            5432,
            std::env::var("USER").ok(),
            Some("postgres"),
        );
        with(p, |mut c, p| async move {
            let schemas = handle(&mut c, &p, Op::Browse { path: vec![] })
                .await
                .unwrap();
            assert!(
                schemas
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|n| n["name"] == "public")
            );
            let r = handle(
                &mut c,
                &p,
                Op::Query {
                    text: "select 1 as one, 'x;y' as two".into(),
                    confirmed: false,
                },
            )
            .await
            .unwrap();
            assert_eq!(r["columns"], serde_json::json!(["one", "two"]));
            assert_eq!(r["rows"][0][1], "x;y");
            // Creating a large object is a write; it must fail inside the read-only wrapper.
            let err = handle(
                &mut c,
                &p,
                Op::Query {
                    text: "select lo_create(0)".into(),
                    confirmed: false,
                },
            )
            .await
            .unwrap_err();
            assert!(err.to_string().contains("read-only"), "{err}");
            let err = handle(
                &mut c,
                &p,
                Op::Query {
                    text: "select 1; commit; select 2".into(),
                    confirmed: false,
                },
            )
            .await
            .unwrap_err();
            assert!(err.to_string().contains("one statement"), "{err}");
        })
        .await;
    }

    #[tokio::test]
    #[ignore]
    async fn redis_scan_get_and_read_only() {
        with(
            local(Engine::Redis, 6379, None, None),
            |mut c, p| async move {
                let r = handle(
                    &mut c,
                    &p,
                    Op::Scan {
                        pattern: "*".into(),
                        cursor: "0".into(),
                        kind: None,
                    },
                )
                .await
                .unwrap();
                assert!(r["keys"].is_array());
                let r = handle(
                    &mut c,
                    &p,
                    Op::Query {
                        text: "PING".into(),
                        confirmed: false,
                    },
                )
                .await
                .unwrap();
                assert_eq!(r["reply"], "PONG");
                let err = handle(
                    &mut c,
                    &p,
                    Op::Query {
                        text: "SET vaaradhi x".into(),
                        confirmed: false,
                    },
                )
                .await
                .unwrap_err();
                assert!(err.to_string().contains("read-only"), "{err}");
                let err = handle(
                    &mut c,
                    &p,
                    Op::Query {
                        text: "KEYS *".into(),
                        confirmed: false,
                    },
                )
                .await
                .unwrap_err();
                assert!(err.to_string().contains("SCAN"), "{err}");
            },
        )
        .await;
    }

    #[tokio::test]
    #[ignore]
    async fn mongo_browse_and_find() {
        with(
            local(Engine::Mongo, 27017, None, None),
            |mut c, p| async move {
                let dbs = handle(&mut c, &p, Op::Browse { path: vec![] })
                    .await
                    .unwrap();
                assert!(dbs.as_array().unwrap().iter().any(|n| n["name"] == "admin"));
                let r = handle(
                    &mut c,
                    &p,
                    Op::Find {
                        db: "admin".into(),
                        collection: "system.version".into(),
                        filter: "{}".into(),
                        sort: "".into(),
                        limit: 5,
                    },
                )
                .await
                .unwrap();
                assert!(r["documents"].is_array());
            },
        )
        .await;
    }

    #[tokio::test]
    #[ignore]
    async fn postgres_list_and_switch_database() {
        let p = local(
            Engine::Postgres,
            5432,
            std::env::var("USER").ok(),
            Some("postgres"),
        );
        with(p, |mut c, mut p| async move {
            let dbs = handle(&mut c, &p, Op::Databases).await.unwrap();
            let dbs = dbs.as_array().unwrap();
            assert!(
                dbs.iter()
                    .any(|d| d["name"] == "postgres" && d["current"] == true)
            );
            let target = dbs
                .iter()
                .map(|d| d["name"].as_str().unwrap().to_owned())
                .next_back()
                .unwrap();
            let r = use_database(&mut c, &mut p, None, Some(no_secrets()), target.clone())
                .await
                .unwrap();
            assert_eq!(r["database"], target);
            assert_eq!(current_database(&mut c, &p).await.unwrap(), target);
        })
        .await;
    }

    #[tokio::test]
    #[ignore]
    async fn redis_list_and_select() {
        with(
            local(Engine::Redis, 6379, None, None),
            |mut c, mut p| async move {
                let dbs = handle(&mut c, &p, Op::Databases).await.unwrap();
                assert!(dbs.as_array().unwrap().len() >= 16);
                use_database(&mut c, &mut p, None, None, "1".into())
                    .await
                    .unwrap();
                assert_eq!(p.database.as_deref(), Some("1"));
                let err = use_database(&mut c, &mut p, None, None, "x".into())
                    .await
                    .unwrap_err();
                assert!(err.to_string().contains("number"), "{err}");
                let err = handle(
                    &mut c,
                    &p,
                    Op::Query {
                        text: "SELECT 2".into(),
                        confirmed: false,
                    },
                )
                .await
                .unwrap_err();
                assert!(err.to_string().contains("picker"), "{err}");
            },
        )
        .await;
    }

    #[tokio::test]
    #[ignore]
    async fn postgres_cancel_stops_long_query_and_session_survives() {
        crate::tls::install_default_provider();
        let p = local(
            Engine::Postgres,
            5432,
            std::env::var("USER").ok(),
            Some("postgres"),
        );
        let (tx, ready) = spawn(p, no_secrets(), None).unwrap();
        ready.await.unwrap().unwrap();
        let call = |op: Op| {
            let (reply, rx) = oneshot::channel();
            tx.send(Request {
                op,
                secrets: None,
                reply,
            })
            .unwrap();
            rx
        };
        let started = std::time::Instant::now();
        let slow = call(Op::Query {
            text: "select pg_sleep(10)".into(),
            confirmed: false,
        });
        tokio::time::sleep(Duration::from_millis(300)).await;
        let c = call(Op::Cancel).await.unwrap().unwrap();
        assert_eq!(c["cancelled"], true);
        let err = slow.await.unwrap().unwrap_err();
        assert!(err.to_string().contains("cancel"), "{err}");
        assert!(started.elapsed() < Duration::from_secs(3));
        // Same session keeps working after a cancel.
        let ok = call(Op::Query {
            text: "select 1".into(),
            confirmed: false,
        })
        .await
        .unwrap()
        .unwrap();
        assert_eq!(ok["rows"][0][0], "1");
    }

    fn rows_op(extra: serde_json::Value) -> Op {
        let mut v =
            serde_json::json!({ "op": "tableRows", "schema": "pg_catalog", "table": "pg_type" });
        v.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        serde_json::from_value(v).unwrap()
    }

    #[tokio::test]
    #[ignore]
    async fn postgres_table_rows_filters_sort_and_safety() {
        let p = local(
            Engine::Postgres,
            5432,
            std::env::var("USER").ok(),
            Some("postgres"),
        );
        with(p, |mut c, p| async move {
            // Sort + limit + estimated total.
            let r = handle(&mut c, &p, rows_op(serde_json::json!({ "limit": 5, "sort": [{ "column": "typname", "desc": true }] }))).await.unwrap();
            let names: Vec<&str> = r["rows"].as_array().unwrap().iter().map(|row| row[1].as_str().unwrap()).collect();
            assert_eq!(names.len(), 5);
            assert!(names.windows(2).all(|w| w[0] >= w[1]), "{names:?}");
            assert!(r["total"].as_i64().unwrap() > 100);

            // Typed comparison through a bound parameter.
            let r = handle(&mut c, &p, rows_op(serde_json::json!({ "limit": 10, "filters": [{ "column": "typname", "op": "eq", "value": "int4" }] }))).await.unwrap();
            assert_eq!(r["rows"].as_array().unwrap().len(), 1);
            assert_eq!(r["total"], 1);

            // IN and OR.
            let r = handle(&mut c, &p, rows_op(serde_json::json!({ "limit": 10, "filters": [{ "column": "typname", "op": "in", "values": ["int4", "int8"] }] }))).await.unwrap();
            assert_eq!(r["rows"].as_array().unwrap().len(), 2);
            let r = handle(&mut c, &p, rows_op(serde_json::json!({ "limit": 10, "any": true, "filters": [
                { "column": "typname", "op": "eq", "value": "int4" }, { "column": "typname", "op": "eq", "value": "bool" }] }))).await.unwrap();
            assert_eq!(r["rows"].as_array().unwrap().len(), 2);

            // Injection attempt via value matches nothing (it is data, not SQL).
            let r = handle(&mut c, &p, rows_op(serde_json::json!({ "limit": 10, "filters": [{ "column": "typname", "op": "eq", "value": "int4' OR '1'='1" }] }))).await.unwrap();
            assert_eq!(r["rows"].as_array().unwrap().len(), 0);

            // Raw WHERE cannot write, and cannot smuggle a second statement.
            let err = handle(&mut c, &p, rows_op(serde_json::json!({ "limit": 1, "raw": "lo_create(0) > 0" }))).await.unwrap_err();
            assert!(err.to_string().contains("read-only"), "{err}");
            let err = handle(&mut c, &p, rows_op(serde_json::json!({ "limit": 1, "raw": "true; select 1" }))).await.unwrap_err();
            assert!(!err.to_string().is_empty());

            // Unknown column rejected before reaching the server.
            let err = handle(&mut c, &p, rows_op(serde_json::json!({ "limit": 1, "sort": [{ "column": "nope" }] }))).await.unwrap_err();
            assert!(err.to_string().contains("unknown column"), "{err}");

            // Structure.
            let s = handle(&mut c, &p, Op::TableStructure { schema: "pg_catalog".into(), table: "pg_type".into() }).await.unwrap();
            assert!(s["columns"].as_array().unwrap().iter().any(|c| c["name"] == "typname"));
            assert!(!s["indexes"].as_array().unwrap().is_empty());

            // Autocomplete metadata comes back as a list of tables with columns.
            let comp = handle(&mut c, &p, Op::Completions).await.unwrap();
            assert!(comp.is_array());

            // Session still healthy after all the errors above.
            let ok = handle(&mut c, &p, Op::Query { text: "select 1".into(), confirmed: false }).await.unwrap();
            assert_eq!(ok["rows"][0][0], "1");
        })
        .await;
    }

    #[tokio::test]
    #[ignore]
    async fn redis_info_slowlog_and_typed_scan() {
        with(
            local(Engine::Redis, 6379, None, None),
            |mut c, p| async move {
                let info = handle(&mut c, &p, Op::RedisInfo).await.unwrap();
                assert!(
                    info["server"]["redis_version"].is_string()
                        || info["server"]["valkey_version"].is_string()
                );
                assert!(info["memory"]["used_memory"].is_string());
                assert!(
                    handle(&mut c, &p, Op::RedisSlowlog)
                        .await
                        .unwrap()
                        .is_array()
                );
                let r = handle(
                    &mut c,
                    &p,
                    Op::Scan {
                        pattern: "*".into(),
                        cursor: "0".into(),
                        kind: Some("hash".into()),
                    },
                )
                .await
                .unwrap();
                assert!(
                    r["keys"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .all(|k| k["type"] == "hash")
                );
                let err = handle(
                    &mut c,
                    &p,
                    Op::Scan {
                        pattern: "*".into(),
                        cursor: "0".into(),
                        kind: Some("bogus".into()),
                    },
                )
                .await
                .unwrap_err();
                assert!(err.to_string().contains("unknown Redis type"), "{err}");
            },
        )
        .await;
    }

    #[tokio::test]
    #[ignore]
    async fn mongo_aggregate_sample_and_indexes() {
        with(
            local(Engine::Mongo, 27017, None, None),
            |mut c, p| async move {
                let (db, coll) = ("local".to_string(), "startup_log".to_string());
                let r = handle(
                    &mut c,
                    &p,
                    Op::Aggregate {
                        db: db.clone(),
                        collection: coll.clone(),
                        pipeline: r#"[{"$project": {"hostname": 1}}, {"$sort": {"_id": -1}}]"#
                            .into(),
                        limit: 3,
                    },
                )
                .await
                .unwrap();
                let docs = r["documents"].as_array().unwrap();
                assert!(!docs.is_empty() && docs.len() <= 3);
                assert!(docs[0]["hostname"].is_string());

                let err = handle(
                    &mut c,
                    &p,
                    Op::Aggregate {
                        db: db.clone(),
                        collection: coll.clone(),
                        pipeline: r#"[{"$out": "stolen"}]"#.into(),
                        limit: 1,
                    },
                )
                .await
                .unwrap_err();
                assert!(err.to_string().contains("not allowed"), "{err}");

                let s = handle(
                    &mut c,
                    &p,
                    Op::SampleSchema {
                        db: db.clone(),
                        collection: coll.clone(),
                    },
                )
                .await
                .unwrap();
                let fields = s["fields"].as_array().unwrap();
                assert_eq!(fields[0]["path"], "_id");
                assert!(
                    fields
                        .iter()
                        .any(|f| f["path"] == "hostname" && f["types"][0] == "string")
                );
                assert!(
                    fields
                        .iter()
                        .any(|f| f["path"].as_str().unwrap().contains('.')),
                    "nested paths sampled"
                );

                let ix = handle(
                    &mut c,
                    &p,
                    Op::Indexes {
                        db,
                        collection: coll,
                    },
                )
                .await
                .unwrap();
                assert!(ix.is_array());
            },
        )
        .await;
    }

    #[tokio::test]
    #[ignore]
    async fn redis_user_without_info_permission_can_still_connect() {
        crate::tls::install_default_provider();
        let local = tokio::task::LocalSet::new();
        local
            .run_until(async {
                // Temporary ACL user that may do everything except INFO; removed at the end.
                let admin_p = local_profile(Engine::Redis, 6379, None);
                let (mut admin, _) = open(&admin_p, &no_secrets(), None).await.unwrap();
                let Conn::Redis(a) = &mut admin else {
                    unreachable!()
                };
                let setup = a
                    .call(&[
                        "ACL",
                        "SETUSER",
                        "vaaradhi_noinfo",
                        "reset",
                        "on",
                        ">t3st-pw",
                        "~*",
                        "&*",
                        "+@all",
                        "-info",
                    ])
                    .await
                    .unwrap();
                assert!(!matches!(setup, engine::redis::Resp::Error(_)), "{setup:?}");

                let p = local_profile(Engine::Redis, 6379, Some("vaaradhi_noinfo".into()));
                let secrets = Secrets {
                    db_password: Some(zeroize::Zeroizing::new("t3st-pw".into())),
                    ssh: crate::tunnel::SshSecrets {
                        password: None,
                        key_passphrase: None,
                    },
                };
                let result = async {
                    let (mut c, server) = open(&p, &secrets, None).await?;
                    assert_eq!(server, "Redis (version hidden by ACL)");
                    let dbs = handle(&mut c, &p, Op::Databases).await?;
                    assert!(dbs.as_array().unwrap().len() >= 16);
                    let err = handle(&mut c, &p, Op::RedisInfo).await.unwrap_err();
                    assert!(err.to_string().contains("not allowed to run INFO"), "{err}");
                    let pong = handle(
                        &mut c,
                        &p,
                        Op::Query {
                            text: "PING".into(),
                            confirmed: false,
                        },
                    )
                    .await?;
                    assert_eq!(pong["reply"], "PONG");
                    Ok::<_, AppError>(())
                }
                .await;

                let Conn::Redis(a) = &mut admin else {
                    unreachable!()
                };
                a.call(&["ACL", "DELUSER", "vaaradhi_noinfo"])
                    .await
                    .unwrap();
                result.unwrap();
            })
            .await;
    }

    fn local_profile(engine: Engine, port: u16, user: Option<String>) -> Profile {
        let mut p = local(engine, port, user, None);
        p.read_only = true;
        p
    }
}
