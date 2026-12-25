//! Live connections. Each session is an actor on its own OS thread with a
//! single-threaded runtime: it owns one `Driver` (sharing the server's SSH
//! tunnel) and serves one request at a time from the UI. Secrets are dropped
//! once connected. Nothing here depends on which engine is behind the driver.

use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;

use futures_util::future::{AbortHandle, Aborted, abortable};
use serde::Deserialize;
use serde_json::{Value as Json, json};
use tokio::sync::{mpsc, oneshot};

use crate::engine::driver::{Canceller, Driver, ImportData, Sink, StopOnServer, parse_op};
use crate::engine::{self, Secrets, scrub};
use crate::error::{AppError, AppResult};
use crate::profiles::Profile;
use crate::tunnel::Tunnel;

const OP_TIMEOUT: Duration = Duration::from_secs(150);
/// Exports stream whole tables, so they get far longer (and stay cancellable).
const EXPORT_TIMEOUT: Duration = Duration::from_secs(4 * 60 * 60);
/// Longest wait for the server to accept a stop request.
const STOP_TIMEOUT: Duration = Duration::from_secs(10);
const OPEN_TIMEOUT: Duration = Duration::from_secs(25);

/// A request from the UI, `{"op": "...", ...}`. The session handles `cancel`
/// and `useDatabase` itself, guards `query`, and passes the rest to the driver.
#[derive(Deserialize)]
#[serde(transparent)]
pub struct Op(Json);

impl Op {
    fn name(&self) -> &str {
        self.0.get("op").and_then(Json::as_str).unwrap_or_default()
    }

    pub fn is_cancel(&self) -> bool {
        self.name() == "cancel"
    }

    /// Ops that reconnect, and so need fresh secrets from the Keychain.
    pub fn reconnects(&self) -> bool {
        self.name() == "useDatabase"
    }

    /// Ops that read an import file.
    pub fn is_import(&self) -> bool {
        self.name() == "importRows"
    }

    /// Ops that stream rows into an export sink.
    pub fn is_export(&self) -> bool {
        matches!(self.name(), "exportQuery" | "exportTable" | "exportFind")
    }
}

impl From<Json> for Op {
    fn from(v: Json) -> Self {
        Self(v)
    }
}

pub struct Request {
    pub op: Op,
    /// Fresh Keychain secrets, attached only for ops that must reconnect.
    pub secrets: Option<Secrets>,
    /// Where an export op writes its rows; `None` for every other op.
    pub sink: Option<Sink>,
    /// The file an import op reads; `None` for every other op.
    pub source: Option<ImportData>,
    pub reply: oneshot::Sender<AppResult<Json>>,
}

pub struct Ready {
    pub server: String,
    pub database: Option<String>,
}

pub type SessionTx = mpsc::UnboundedSender<Request>;

/// Shared by the session's tasks. Lives on one thread, so `Rc`/`RefCell` suffice.
struct Shared {
    /// Serializes operations; `cancel` bypasses it.
    driver: tokio::sync::Mutex<Box<dyn Driver>>,
    read_only: bool,
    /// Held so the shared tunnel outlives every stream the driver opened on it.
    _tunnel: Option<Arc<Tunnel>>,
    inflight: RefCell<Option<InFlight>>,
    /// Set when the connection can no longer be trusted; the session then ends.
    broken: Cell<bool>,
}

type Reply = Rc<RefCell<Option<oneshot::Sender<AppResult<Json>>>>>;

struct InFlight {
    reply: Reply,
    abort: AbortHandle,
    /// Taken by the first cancel; a second cancel aborts client-side.
    canceller: Option<Canceller>,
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
                let opened = tokio::time::timeout(
                    OPEN_TIMEOUT,
                    engine::connect(&profile, &secrets, tunnel.clone()),
                )
                .await
                .unwrap_or(Err(AppError::Timeout))
                .map_err(|e| scrub(e, &secrets));
                drop(secrets);
                let driver = match opened {
                    Ok(d) => d,
                    Err(e) => {
                        let _ = ready_tx.send(Err(e));
                        return;
                    }
                };
                let _ = ready_tx.send(Ok(Ready {
                    server: driver.server().to_owned(),
                    database: driver.database(),
                }));

                let shared = Rc::new(Shared {
                    driver: tokio::sync::Mutex::new(driver),
                    read_only: profile.read_only,
                    _tunnel: tunnel,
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
                    if req.op.name() == "cancel" {
                        let _ = req.reply.send(cancel(&shared).await);
                    } else {
                        tokio::task::spawn_local(run(shared.clone(), req));
                    }
                }
            });
        })?;
    Ok((tx, ready_rx))
}

async fn run(sh: Rc<Shared>, req: Request) {
    let reply: Reply = Rc::new(RefCell::new(Some(req.reply)));
    let mut driver = sh.driver.lock().await;
    let canceller = driver.canceller();
    let limit = if req.op.is_export() || req.op.is_import() {
        EXPORT_TIMEOUT
    } else {
        OP_TIMEOUT
    };
    let (work, abort) = abortable(dispatch(
        &mut **driver,
        sh.read_only,
        req.op,
        req.secrets,
        req.sink,
        req.source,
    ));
    *sh.inflight.borrow_mut() = Some(InFlight {
        reply: reply.clone(),
        abort,
        canceller: Some(canceller),
    });
    let res = match tokio::time::timeout(limit, work).await {
        Err(_) => {
            // Giving up here does not end the statement on the server.
            let canceller = sh.inflight.borrow_mut().take().and_then(|i| i.canceller);
            match canceller {
                Some(Canceller::Server(stop)) => drop(stop_on_server(stop).await),
                Some(Canceller::Interrupt(stop)) => stop(),
                _ => {}
            }
            Err(AppError::Timeout)
        }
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

async fn dispatch(
    d: &mut dyn Driver,
    read_only: bool,
    op: Op,
    secrets: Option<Secrets>,
    sink: Option<Sink>,
    source: Option<ImportData>,
) -> AppResult<Json> {
    if op.is_import() {
        let data = source.ok_or(AppError::Invalid("import needs a file"))?;
        return d.import(op.0, &data).await;
    }
    if op.is_export() {
        let sink = sink.ok_or(AppError::Invalid("export needs a file"))?;
        d.export(op.0, &sink).await?;
        return Ok(Json::Null);
    }
    match op.name() {
        "useDatabase" => {
            #[derive(Deserialize)]
            struct UseDatabase {
                name: String,
            }
            let UseDatabase { name } = parse_op(op.0)?;
            d.use_database(&name, secrets).await
        }
        "query" => {
            guard(d, read_only, &op)?;
            d.call(op.0).await
        }
        _ => d.call(op.0).await,
    }
}

/// Destructive statements on write-capable connections need an explicit confirmation.
/// (Read-only connections reject them anyway.)
fn guard(d: &dyn Driver, read_only: bool, op: &Op) -> AppResult<()> {
    if read_only {
        return Ok(());
    }
    #[derive(Deserialize)]
    struct Query {
        text: String,
        #[serde(default)]
        confirmed: bool,
    }
    let q: Query = parse_op(op.0.clone())?;
    match d.danger(&q.text) {
        Some(reason) if !q.confirmed => Err(AppError::NeedsConfirmation(reason)),
        _ => Ok(()),
    }
}

async fn stop_on_server(stop: StopOnServer) -> AppResult<()> {
    tokio::time::timeout(STOP_TIMEOUT, stop())
        .await
        .unwrap_or(Err(AppError::Timeout))
}

/// The server could not be told to stop. Free the user from waiting, but don't
/// call it cancelled: the statement may still finish and take effect.
fn give_up(sh: &Shared, inflight: InFlight, why: &AppError) -> Json {
    let Some(tx) = inflight.reply.borrow_mut().take() else {
        return json!({ "cancelled": false }); // it ended meanwhile
    };
    // Not `Disconnected`: the UI answers that by reconnecting and resending reads.
    let _ = tx.send(Err(AppError::Connection(format!(
        "The server could not be told to stop ({why}). The statement may still be running and \
         may take effect; check before you run it again"
    ))));
    inflight.abort.abort();
    sh.broken.set(true);
    json!({ "cancelled": false })
}

/// Cancel the running operation using the driver's strategy. Server-side cancels
/// let the query fail on its own; aborts end it client-side and, when the driver
/// says the protocol may be left mid-reply, mark the session broken.
async fn cancel(sh: &Shared) -> AppResult<Json> {
    let Some(mut inflight) = sh.inflight.borrow_mut().take() else {
        return Ok(json!({ "cancelled": false }));
    };
    let breaks_session = match inflight.canceller.take() {
        Some(Canceller::Server(stop)) => {
            if let Err(e) = stop_on_server(stop).await {
                return Ok(give_up(sh, inflight, &e));
            }
            // Keep tracking it so a second cancel can still abort client-side, unless
            // it ended meanwhile: the slot may now belong to the next operation.
            if inflight.reply.borrow().is_some() {
                *sh.inflight.borrow_mut() = Some(inflight);
            }
            return Ok(json!({ "cancelled": true }));
        }
        Some(Canceller::Interrupt(stop)) => {
            stop();
            return Ok(json!({ "cancelled": true }));
        }
        Some(Canceller::Abort { breaks_session }) => breaks_session,
        // The server was asked already and has not ended it. Dropping our end now may
        // leave the protocol mid-reply (MySQL), so don't reuse the connection.
        None => true,
    };
    if let Some(tx) = inflight.reply.borrow_mut().take() {
        let _ = tx.send(Err(AppError::Cancelled));
    }
    inflight.abort.abort();
    if breaks_session {
        sh.broken.set(true);
    }
    Ok(json!({ "cancelled": true }))
}

#[cfg(test)]
mod stop_tests {
    use super::*;

    /// Never finishes a call; its server accepts or refuses the stop request.
    struct Stuck {
        accepts: bool,
        asked: Rc<Cell<bool>>,
    }

    #[async_trait::async_trait(?Send)]
    impl Driver for Stuck {
        fn server(&self) -> &str {
            "stuck"
        }
        fn database(&self) -> Option<String> {
            None
        }
        fn danger(&self, _query: &str) -> Option<&'static str> {
            None
        }
        fn canceller(&self) -> Canceller {
            let (accepts, asked) = (self.accepts, self.asked.clone());
            Canceller::Server(Box::new(move || {
                Box::pin(async move {
                    asked.set(true);
                    accepts.then_some(()).ok_or(AppError::Timeout)
                })
            }))
        }
        async fn call(&mut self, _op: Json) -> AppResult<Json> {
            std::future::pending().await
        }
    }

    fn start(
        accepts: bool,
    ) -> (
        Rc<Shared>,
        Rc<Cell<bool>>,
        oneshot::Receiver<AppResult<Json>>,
    ) {
        let asked = Rc::new(Cell::new(false));
        let driver = Stuck {
            accepts,
            asked: asked.clone(),
        };
        let sh = Rc::new(Shared {
            driver: tokio::sync::Mutex::new(Box::new(driver)),
            read_only: true,
            _tunnel: None,
            inflight: RefCell::new(None),
            broken: Cell::new(false),
        });
        let (reply, rx) = oneshot::channel();
        let req = Request {
            op: json!({ "op": "browse", "path": [] }).into(),
            secrets: None,
            sink: None,
            source: None,
            reply,
        };
        tokio::task::spawn_local(run(sh.clone(), req));
        (sh, asked, rx)
    }

    #[tokio::test(start_paused = true)]
    async fn a_timeout_also_stops_the_statement_on_the_server() {
        tokio::task::LocalSet::new()
            .run_until(async {
                let (sh, asked, rx) = start(true);
                assert!(matches!(rx.await.unwrap(), Err(AppError::Timeout)));
                assert!(asked.get());
                assert!(sh.broken.get());
            })
            .await;
    }

    #[tokio::test]
    async fn a_second_stop_ends_the_session() {
        tokio::task::LocalSet::new()
            .run_until(async {
                let (sh, asked, rx) = start(true);
                tokio::task::yield_now().await;
                cancel(&sh).await.unwrap();
                assert!(asked.get() && !sh.broken.get());
                cancel(&sh).await.unwrap();
                assert!(matches!(rx.await.unwrap(), Err(AppError::Cancelled)));
                assert!(sh.broken.get());
            })
            .await;
    }

    #[tokio::test]
    async fn a_refused_stop_is_not_reported_as_cancelled() {
        tokio::task::LocalSet::new()
            .run_until(async {
                let (sh, _, rx) = start(false);
                tokio::task::yield_now().await;
                assert_eq!(cancel(&sh).await.unwrap(), json!({ "cancelled": false }));
                let err = rx.await.unwrap().unwrap_err();
                assert!(matches!(err, AppError::Connection(_)));
                assert!(err.to_string().contains("may still be running"), "{err}");
                assert!(sh.broken.get());
            })
            .await;
    }
}

#[cfg(test)]
mod live {
    use super::*;
    use crate::probe::live::{local, no_secrets};
    use crate::profiles::Engine;

    type Conn = Box<dyn Driver>;

    async fn with<F, Fut>(p: Profile, f: F)
    where
        F: FnOnce(Conn, Profile) -> Fut,
        Fut: std::future::Future<Output = ()>,
    {
        crate::tls::install_default_provider();
        let local = tokio::task::LocalSet::new();
        local
            .run_until(async move {
                let conn = engine::connect(&p, &no_secrets(), None).await.unwrap();
                f(conn, p).await;
            })
            .await;
    }

    async fn handle(c: &mut Conn, p: &Profile, op: Json) -> AppResult<Json> {
        dispatch(&mut **c, p.read_only, op.into(), None, None, None).await
    }

    fn q(text: &str) -> Json {
        json!({ "op": "query", "text": text })
    }

    fn pg() -> Profile {
        local(
            Engine::Postgres,
            5432,
            std::env::var("USER").ok(),
            Some("postgres"),
        )
    }

    /// Export into memory through the session dispatcher; returns (text, progress).
    async fn export_to_string(
        c: &mut Conn,
        p: &Profile,
        op: Json,
        format: crate::row_writer::Format,
    ) -> AppResult<(String, crate::row_writer::Progress)> {
        #[derive(Clone, Default)]
        struct Buf(std::sync::Arc<std::sync::Mutex<Vec<u8>>>);
        impl std::io::Write for Buf {
            fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
                self.0.lock().unwrap().extend_from_slice(b);
                Ok(b.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let buf = Buf::default();
        let sink = crate::row_writer::RowWriter::new(Box::new(buf.clone()), format).into_sink();
        dispatch(
            &mut **c,
            p.read_only,
            op.into(),
            None,
            Some(sink.clone()),
            None,
        )
        .await?;
        let progress = crate::row_writer::lock(&sink).finish()?;
        let text = String::from_utf8(buf.0.lock().unwrap().clone()).unwrap();
        Ok((text, progress))
    }

    /// Sorting by a column with many equal values must still show every row once.
    #[tokio::test]
    #[ignore]
    async fn postgres_sorted_pages_neither_repeat_nor_skip_rows() {
        let mut p = pg();
        p.read_only = false;
        with(p, |mut c, p| async move {
            let t = format!("vaaradhi_page_{}", uuid::Uuid::new_v4().simple());
            for sql in [
                format!("create table {t} (id int primary key, status text)"),
                format!("insert into {t} select g, 's' || g % 3 from generate_series(1, 5000) g"),
            ] {
                handle(&mut c, &p, q(&sql)).await.unwrap();
            }
            let mut seen = std::collections::HashSet::new();
            for offset in (0..5000).step_by(500) {
                let page = handle(
                    &mut c,
                    &p,
                    json!({ "op": "tableRows", "schema": "public", "table": t, "limit": 500,
                            "offset": offset, "sort": [{ "column": "status", "desc": true }] }),
                )
                .await;
                for r in page.unwrap()["rows"].as_array().unwrap() {
                    seen.insert(r[0].to_string());
                }
            }
            let drop =
                json!({ "op": "query", "text": format!("drop table {t}"), "confirmed": true });
            handle(&mut c, &p, drop).await.unwrap();
            assert_eq!(seen.len(), 5000);
        })
        .await;
    }

    #[tokio::test]
    #[ignore]
    async fn postgres_export_streams_everything_read_only() {
        use crate::row_writer::Format;
        let mut p = pg();
        p.read_only = false;
        with(p, |mut c, p| async move {
            let (csv, prog) = export_to_string(
                &mut c,
                &p,
                json!({ "op": "exportQuery",
                        "text": "select g as n, 'v,' || g as s, null::text as z from generate_series(1, 20000) g" }),
                Format::Csv,
            )
            .await
            .unwrap();
            assert_eq!((prog.rows, prog.truncated), (20000, false));
            let lines: Vec<&str> = csv.trim_end().split("\r\n").collect();
            assert_eq!(lines[0], "n,s,z");
            assert_eq!(lines[1], "1,\"v,1\",");
            assert_eq!(lines.len(), 20001);

            // Writes fail inside the forced read-only transaction, even on a writable
            // profile, and the session stays usable afterwards.
            for text in [
                "create table vaaradhi_export_probe (x int)",
                "select lo_create(0)",
                "select 1; select 2",
            ] {
                let err = export_to_string(&mut c, &p, json!({ "op": "exportQuery", "text": text }), Format::Json)
                    .await
                    .unwrap_err();
                assert!(
                    err.to_string().contains("read-only") || err.to_string().contains("exactly one"),
                    "{text}: {err}"
                );
            }
            let r = handle(&mut c, &p, q("select to_regclass('vaaradhi_export_probe') is null"))
                .await
                .unwrap();
            assert_eq!(r["rows"][0][0], "t");

            // A catalog table with grid filters, as JSON.
            let (text, prog) = export_to_string(
                &mut c,
                &p,
                json!({ "op": "exportTable", "schema": "pg_catalog", "table": "pg_type",
                        "filters": [{ "column": "typname", "op": "eq", "value": "int4" }] }),
                Format::Json,
            )
            .await
            .unwrap();
            assert_eq!(prog.rows, 1);
            let v: Json = serde_json::from_str(&text).unwrap();
            assert_eq!(v[0]["typname"], "int4");

            // The grid may ask for more than 1000 rows.
            let r = handle(
                &mut c,
                &p,
                json!({ "op": "query", "text": "select generate_series(1, 5000)", "maxRows": 50000 }),
            )
            .await
            .unwrap();
            assert_eq!(r["rows"].as_array().unwrap().len(), 5000);
        })
        .await;
    }

    #[tokio::test]
    #[ignore]
    async fn postgres_query_parameters() {
        with(pg(), |mut c, p| async move {
            let run = |text: &str, params: Json| json!({ "op": "query", "text": text, "params": params });
            let r = handle(
                &mut c,
                &p,
                run(
                    "select :a::int + $2, :b, pg_typeof(:a)::text, :n is null, '$2 :a'",
                    json!([{ "name": "a", "value": "40" }, { "name": "2", "value": "2" },
                           { "name": "b", "value": "it's \\ fine" }, { "name": "n", "value": null }]),
                ),
            )
            .await
            .unwrap();
            assert_eq!(r["rows"][0], json!(["42", "it's \\ fine", "unknown", "t", "$2 :a"]));

            // Injection attempts come back as plain data.
            let r = handle(
                &mut c,
                &p,
                run(
                    "select count(*) from pg_class where relname = :n",
                    json!([{ "name": "n", "value": "x' or '1'='1" }]),
                ),
            )
            .await
            .unwrap();
            assert_eq!(r["rows"][0][0], "0");
            let r = handle(&mut c, &p, run("select :v", json!([{ "name": "v", "value": "\\'; select 1; --" }])))
                .await
                .unwrap();
            assert_eq!(r["rows"][0][0], "\\'; select 1; --");

            // Typed by context like a real parameter.
            let r = handle(
                &mut c,
                &p,
                run("select oid::text from pg_class where oid = :o", json!([{ "name": "o", "value": "1259" }])),
            )
            .await
            .unwrap();
            assert_eq!(r["rows"][0][0], "1259");

            let err = handle(&mut c, &p, run("select :a; select 2", json!([{ "name": "a", "value": "1" }])))
                .await
                .unwrap_err();
            assert!(err.to_string().contains("one statement"), "{err}");
        })
        .await;
    }

    async fn import_file(
        c: &mut Conn,
        p: &Profile,
        op: Json,
        file: &str,
        spec: Json,
    ) -> AppResult<Json> {
        let data = crate::row_reader::Import::new(
            file.as_bytes().to_vec(),
            serde_json::from_value(spec).unwrap(),
        )?;
        dispatch(
            &mut **c,
            p.read_only,
            op.into(),
            None,
            None,
            Some(std::sync::Arc::new(data)),
        )
        .await
    }

    #[tokio::test]
    #[ignore]
    async fn postgres_import_copy() {
        let mut p = pg();
        p.read_only = false;
        with(p, |mut c, p| async move {
            let t = format!("import_{}", uuid::Uuid::new_v4().simple());
            handle(&mut c, &p, json!({ "op": "query", "text": format!("create table public.{t} (id int primary key, label text not null, note text, at date)") }))
                .await
                .unwrap();
            let op = json!({ "op": "importRows", "schema": "public", "table": t });
            let spec = json!({ "format": "csv", "emptyIsNull": true, "mapping": [
                { "column": "id", "source": "id" }, { "column": "label", "source": "label" },
                { "column": "note", "source": "note" }, { "column": "at", "source": "at" }] });
            let mut csv = String::from("id,label,note,at\n");
            for i in 1..=20_000 {
                csv.push_str(&format!("{i},\"tab\there \\ back, {i}\",,2024-01-02\n"));
            }
            let r = import_file(&mut c, &p, op.clone(), &csv, spec.clone()).await.unwrap();
            assert_eq!(r["inserted"], 20_000);
            let r = handle(&mut c, &p, q(&format!("select count(*), count(note), max(at)::text, min(label) from public.{t}"))).await.unwrap();
            assert_eq!(r["rows"][0], json!(["20000", "0", "2024-01-02", "tab\there \\ back, 1"]));

            // A bad value rolls the whole COPY back.
            let err = import_file(&mut c, &p, op.clone(), "id,label,note,at\n90001,x,,2024-01-02\n90002,y,,not a date\n", spec.clone())
                .await
                .unwrap_err();
            assert!(err.to_string().contains("date"), "{err}");
            let r = handle(&mut c, &p, q(&format!("select count(*) from public.{t}"))).await.unwrap();
            assert_eq!(r["rows"][0][0], "20000");
            // The session is still usable (the failed transaction was ended).
            handle(&mut c, &p, q("select 1")).await.unwrap();

            handle(&mut c, &p, json!({ "op": "query", "text": format!("drop table public.{t}"), "confirmed": true }))
                .await
                .unwrap();
        })
        .await;

        // Read-only sessions refuse imports.
        with(pg(), |mut c, p| async move {
            let err = import_file(
                &mut c,
                &p,
                json!({ "op": "importRows", "schema": "public", "table": "x" }),
                "a\n",
                json!({ "format": "csv", "mapping": [{ "column": "a", "source": 0 }] }),
            )
            .await
            .unwrap_err();
            assert!(err.to_string().contains("unlock writes"), "{err}");
        })
        .await;
    }

    #[tokio::test]
    #[ignore]
    async fn mongo_import_documents() {
        let coll = format!("import_{}", uuid::Uuid::new_v4().simple());
        let mut p = local(Engine::Mongo, 27017, None, None);
        p.read_only = false;
        let c2 = coll.clone();
        with(p, |mut c, p| async move {
            let op = json!({ "op": "importRows", "db": "vaaradhi_test", "collection": c2 });
            let mut nd = String::new();
            for i in 0..2500 {
                nd.push_str(&format!(
                    "{{\"_id\": {i}, \"at\": {{\"$date\": \"2024-01-02T00:00:00Z\"}}}}\n"
                ));
            }
            let r = import_file(&mut c, &p, op.clone(), &nd, json!({ "format": "json" }))
                .await
                .unwrap();
            assert_eq!(r["inserted"], 2500);
            // A duplicate _id stops the ordered insert; earlier documents stay and are counted.
            let r = import_file(
                &mut c,
                &p,
                op.clone(),
                r#"[{"_id": 9000}, {"_id": 9001}, {"_id": 1}, {"_id": 9002}]"#,
                json!({ "format": "json" }),
            )
            .await
            .unwrap();
            assert_eq!(r["inserted"], 2);
            assert!(
                r["error"]
                    .as_str()
                    .unwrap()
                    .to_lowercase()
                    .contains("duplicate"),
                "{r}"
            );
            // CSV becomes string fields named by the mapping.
            let r = import_file(
                &mut c,
                &p,
                op,
                "n,name\n7,seven\n",
                json!({ "format": "csv", "mapping": [{ "column": "name", "source": "name" }] }),
            )
            .await
            .unwrap();
            assert_eq!(r["inserted"], 1);
        })
        .await;
        let direct = mongodb::Client::with_uri_str("mongodb://127.0.0.1:27017")
            .await
            .unwrap();
        let raw = direct
            .database("vaaradhi_test")
            .collection::<mongodb::bson::Document>(&coll);
        assert_eq!(
            raw.count_documents(mongodb::bson::doc! {}).await.unwrap(),
            2503
        );
        let d = raw
            .find_one(mongodb::bson::doc! { "_id": 0 })
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(
            d.get("at"),
            Some(mongodb::bson::Bson::DateTime(_))
        ));
        raw.drop().await.unwrap();
    }

    #[tokio::test]
    #[ignore]
    async fn postgres_kill_operation() {
        let mut p = pg();
        p.read_only = false;
        with(p, |mut c, p| async move {
            // Another connection runs a long query.
            let mut sleeper = engine::connect(&p, &no_secrets(), None).await.unwrap();
            let sleeping = tokio::task::spawn_local(async move {
                sleeper
                    .call(q("select pg_sleep(30), 'vaaradhi-kill-probe'"))
                    .await
            });
            let mut pid = None;
            for _ in 0..50 {
                tokio::time::sleep(Duration::from_millis(100)).await;
                let r = handle(
                    &mut c,
                    &p,
                    q("select pid::text from pg_stat_activity where query like 'select pg_sleep(30), %' and state = 'active' and pid <> pg_backend_pid()"),
                )
                .await
                .unwrap();
                if let Some(id) = r["rows"][0][0].as_str() {
                    pid = Some(id.to_owned());
                    break;
                }
            }
            let pid = pid.expect("sleeper is running");
            let r = handle(&mut c, &p, json!({ "op": "killOperation", "id": pid }))
                .await
                .unwrap();
            assert_eq!(r["killed"], true);
            let err = sleeping.await.unwrap().unwrap_err();
            assert!(err.to_string().contains("canceling statement"), "{err}");

            // Only validated numeric ids reach the server.
            let err = handle(&mut c, &p, json!({ "op": "killOperation", "id": "1; select 1" }))
                .await
                .unwrap_err();
            assert!(err.to_string().contains("not an operation id"), "{err}");

            // The Overview marks its active list as killable.
            let o = handle(&mut c, &p, json!({ "op": "overview" })).await.unwrap();
            let active = o["sections"]
                .as_array()
                .unwrap()
                .iter()
                .find(|s| s["title"] == "Active queries")
                .unwrap();
            assert_eq!(active["kill"], json!({ "idColumn": 0, "terminate": true }));
        })
        .await;

        // Read-only sessions refuse it.
        with(pg(), |mut c, p| async move {
            let err = handle(&mut c, &p, json!({ "op": "killOperation", "id": "1" }))
                .await
                .unwrap_err();
            assert!(err.to_string().contains("unlock writes"), "{err}");
        })
        .await;
    }

    #[tokio::test]
    #[ignore]
    async fn postgres_browse_query_and_read_only() {
        with(pg(), |mut c, p| async move {
            let schemas = handle(&mut c, &p, json!({ "op": "browse", "path": [] }))
                .await
                .unwrap();
            assert!(
                schemas
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|n| n["name"] == "public")
            );
            let r = handle(&mut c, &p, q("select 1 as one, 'x;y' as two"))
                .await
                .unwrap();
            assert_eq!(r["columns"], json!(["one", "two"]));
            assert_eq!(r["rows"][0][1], "x;y");
            // Creating a large object is a write; it must fail inside the read-only wrapper.
            let err = handle(&mut c, &p, q("select lo_create(0)"))
                .await
                .unwrap_err();
            assert!(err.to_string().contains("read-only"), "{err}");
            let err = handle(&mut c, &p, q("select 1; commit; select 2"))
                .await
                .unwrap_err();
            assert!(err.to_string().contains("one statement"), "{err}");
            // Another engine's op is refused, not misrouted.
            let err = handle(&mut c, &p, json!({ "op": "redisInfo" }))
                .await
                .unwrap_err();
            assert!(err.to_string().contains("not supported"), "{err}");
        })
        .await;
    }

    #[tokio::test]
    #[ignore]
    async fn postgres_grid_edits() {
        let mut p = pg();
        p.read_only = false;
        with(p, |mut c, p| async move {
            // A session-local scratch table keeps the shared database untouched.
            let make = format!("{} TEMP TABLE edit_t (id int PRIMARY KEY, name text, at timestamptz, doc jsonb)", "CREATE");
            handle(&mut c, &p, json!({ "op": "query", "text": make, "confirmed": true })).await.unwrap();
            handle(&mut c, &p, q("insert into edit_t values (1, 'a', now(), '{}'), (2, 'b', null, null)")).await.unwrap();
            let schema = handle(&mut c, &p, q("select nspname from pg_namespace where oid = pg_my_temp_schema()"))
                .await
                .unwrap()["rows"][0][0]
                .as_str()
                .unwrap()
                .to_owned();
            let apply = |edits: serde_json::Value| json!({ "op": "applyEdits", "schema": schema, "table": "edit_t", "edits": edits });
            let r = handle(
                &mut c,
                &p,
                apply(json!([
                    { "kind": "update", "key": { "id": "1" }, "set": { "at": "2024-01-02 03:04:05+00", "doc": "{\"k\": [1, 2]}" } },
                    { "kind": "update", "key": { "id": "2" }, "set": { "name": "b" } },
                    { "kind": "insert", "values": { "id": "3", "name": null } },
                ])),
            )
            .await
            .unwrap();
            assert_eq!(r, json!({ "updated": 2, "deleted": 0, "inserted": 1 }));
            let rows = handle(&mut c, &p, q("select id, doc->'k'->>1, extract(year from at)::int from edit_t order by id")).await.unwrap();
            assert_eq!(rows["rows"][0], json!(["1", "2", "2024"]));
            assert_eq!(rows["rows"].as_array().unwrap().len(), 3);
            // Type errors and missing rows roll everything back.
            let bad = apply(json!([
                { "kind": "delete", "key": { "id": "3" } },
                { "kind": "update", "key": { "id": "1" }, "set": { "at": "not a time" } },
            ]));
            assert!(handle(&mut c, &p, bad).await.is_err());
            let gone = apply(json!([{ "kind": "delete", "key": { "id": "3" } }, { "kind": "delete", "key": { "id": "99" } }]));
            assert!(handle(&mut c, &p, gone).await.unwrap_err().to_string().contains("nothing was saved"));
            let n = handle(&mut c, &p, q("select count(*) from edit_t")).await.unwrap();
            assert_eq!(n["rows"][0][0], "3");
        })
        .await;
        // Read-only profiles are refused before any SQL runs.
        with(pg(), |mut c, p| async move {
            let err = handle(&mut c, &p, json!({ "op": "applyEdits", "schema": "public", "table": "x", "edits": [{ "kind": "insert", "values": {} }] }))
                .await
                .unwrap_err();
            assert!(err.to_string().contains("read-only"), "{err}");
        })
        .await;
    }

    #[tokio::test]
    #[ignore]
    async fn postgres_helpers_keep_the_users_open_transaction() {
        let mut p = pg();
        p.read_only = false;
        with(p, |mut c, p| async move {
            let make = format!("{} TEMP TABLE txn_t (id int PRIMARY KEY, name text)", "CREATE");
            handle(&mut c, &p, json!({ "op": "query", "text": make, "confirmed": true })).await.unwrap();
            let schema = handle(&mut c, &p, q("select nspname from pg_namespace where oid = pg_my_temp_schema()"))
                .await
                .unwrap()["rows"][0][0]
                .as_str()
                .unwrap()
                .to_owned();
            handle(&mut c, &p, q("BEGIN")).await.unwrap();
            handle(&mut c, &p, q("insert into txn_t values (1, 'pending')")).await.unwrap();
            // Browsing sees the uncommitted row and leaves the transaction open.
            let rows = handle(&mut c, &p, json!({ "op": "tableRows", "schema": schema, "table": "txn_t", "limit": 10 }))
                .await
                .unwrap();
            assert_eq!(rows["rows"].as_array().unwrap().len(), 1);
            // Grid edits need their own transaction: refused, not silently committed.
            let err = handle(&mut c, &p, json!({ "op": "applyEdits", "schema": schema, "table": "txn_t", "edits": [{ "kind": "delete", "key": { "id": "1" } }] }))
                .await
                .unwrap_err();
            assert!(err.to_string().contains("transaction is open"), "{err}");
            // The user's ROLLBACK still undoes their insert: nothing ended it early.
            handle(&mut c, &p, q("ROLLBACK")).await.unwrap();
            let n = handle(&mut c, &p, q("select count(*) from txn_t")).await.unwrap();
            assert_eq!(n["rows"][0][0], "0");
            // Outside a transaction, edits work as before.
            handle(&mut c, &p, q("insert into txn_t values (2, 'x')")).await.unwrap();
            let r = handle(&mut c, &p, json!({ "op": "applyEdits", "schema": schema, "table": "txn_t", "edits": [{ "kind": "delete", "key": { "id": "2" } }] }))
                .await
                .unwrap();
            assert_eq!(r["deleted"], 1);
        })
        .await;
    }

    #[tokio::test]
    #[ignore]
    async fn postgres_search_path() {
        with(pg(), |mut c, p| async move {
            let sp =
                |schemas: serde_json::Value| json!({ "op": "setSearchPath", "schemas": schemas });
            let r = handle(&mut c, &p, sp(json!(["pg_catalog"]))).await.unwrap();
            assert_eq!(r["schemas"], json!(["pg_catalog"]));
            // Survives the read-only query wrapper's ROLLBACK.
            handle(&mut c, &p, q("select 1")).await.unwrap();
            let r = handle(&mut c, &p, json!({ "op": "searchPath" }))
                .await
                .unwrap();
            assert_eq!(r["schemas"], json!(["pg_catalog"]));
            for bad in [
                json!([]),
                json!(["no_such_schema"]),
                json!(["public", "public"]),
                json!(["public\"; drop table x; --"]),
            ] {
                assert!(handle(&mut c, &p, sp(bad)).await.is_err());
            }
            let r = handle(&mut c, &p, sp(json!(["public"]))).await.unwrap();
            assert_eq!(r["schemas"], json!(["public"]));
        })
        .await;
    }

    #[tokio::test]
    #[ignore]
    async fn redis_edits() {
        let mut p = local(Engine::Redis, 6379, None, None);
        p.read_only = false;
        with(p, |mut c, p| async move {
            let k = format!("vaaradhi:test:{}", uuid::Uuid::new_v4().simple());
            let edit = |key: &str, a: serde_json::Value| {
                let mut v = json!({ "op": "redisEdit", "key": key });
                v.as_object_mut()
                    .unwrap()
                    .extend(a.as_object().unwrap().clone());
                v
            };
            let run = |text: String| json!({ "op": "query", "text": text, "confirmed": true });
            // Create, then edit a string with compare-and-set.
            let r = handle(
                &mut c,
                &p,
                edit(
                    &k,
                    json!({ "action": "create", "kind": "string", "values": ["a"] }),
                ),
            )
            .await
            .unwrap();
            assert_eq!(r["value"], "a");
            assert!(
                handle(
                    &mut c,
                    &p,
                    edit(
                        &k,
                        json!({ "action": "create", "kind": "string", "values": ["x"] })
                    )
                )
                .await
                .is_err()
            );
            let r = handle(
                &mut c,
                &p,
                edit(
                    &k,
                    json!({ "action": "setString", "value": "b", "expect": "a" }),
                ),
            )
            .await
            .unwrap();
            assert_eq!(r["value"], "b");
            // Someone else changes it: a stale expectation saves nothing.
            handle(&mut c, &p, run(format!("SET {k} c"))).await.unwrap();
            let err = handle(
                &mut c,
                &p,
                edit(
                    &k,
                    json!({ "action": "setString", "value": "d", "expect": "b" }),
                ),
            )
            .await
            .unwrap_err();
            assert!(
                err.to_string().contains("changed since it was loaded"),
                "{err}"
            );
            // TTL and rename.
            let r = handle(
                &mut c,
                &p,
                edit(&k, json!({ "action": "expire", "ttlMs": 60000 })),
            )
            .await
            .unwrap();
            assert!(r["ttl"].as_i64().unwrap() > 0);
            let k2 = format!("{k}:renamed");
            let r = handle(
                &mut c,
                &p,
                edit(&k, json!({ "action": "rename", "to": k2 })),
            )
            .await
            .unwrap();
            assert_eq!(r["key"], k2.as_str());
            // Hash: add, edit, delete field.
            let h = format!("{k}:h");
            handle(
                &mut c,
                &p,
                edit(
                    &h,
                    json!({ "action": "hashSet", "field": "f", "value": "1", "expect": null }),
                ),
            )
            .await
            .unwrap();
            assert!(
                handle(
                    &mut c,
                    &p,
                    edit(
                        &h,
                        json!({ "action": "hashSet", "field": "f", "value": "9", "expect": null })
                    )
                )
                .await
                .is_err()
            );
            let r = handle(
                &mut c,
                &p,
                edit(
                    &h,
                    json!({ "action": "hashSet", "field": "f", "value": "2", "expect": "1" }),
                ),
            )
            .await
            .unwrap();
            assert_eq!(r["value"][0], json!(["f", "2"]));
            // List: remove the element at one position even when the value repeats.
            let l = format!("{k}:l");
            handle(
                &mut c,
                &p,
                edit(
                    &l,
                    json!({ "action": "create", "kind": "list", "values": ["x", "y", "x"] }),
                ),
            )
            .await
            .unwrap();
            let r = handle(
                &mut c,
                &p,
                edit(
                    &l,
                    json!({ "action": "listRemove", "index": 2, "expect": "x" }),
                ),
            )
            .await
            .unwrap();
            assert_eq!(r["value"], json!(["x", "y"]));
            // Sorted set score with expectation.
            let z = format!("{k}:z");
            handle(
                &mut c,
                &p,
                edit(
                    &z,
                    json!({ "action": "zsetAdd", "member": "m", "score": "1" }),
                ),
            )
            .await
            .unwrap();
            let r = handle(
                &mut c,
                &p,
                edit(
                    &z,
                    json!({ "action": "zsetScore", "member": "m", "score": "5", "expect": "1" }),
                ),
            )
            .await
            .unwrap();
            assert_eq!(r["value"][0][1], "5");
            // Deleting the last field removes the key.
            let r = handle(
                &mut c,
                &p,
                edit(
                    &h,
                    json!({ "action": "hashDel", "field": "f", "expect": "2" }),
                ),
            )
            .await
            .unwrap();
            assert_eq!(r["deleted"], h.as_str());
            // Stream: add an entry, delete it by id, deleting it again reports a change.
            let st = format!("{k}:s");
            let r = handle(
                &mut c,
                &p,
                edit(
                    &st,
                    json!({ "action": "create", "kind": "stream", "values": ["event", "a"] }),
                ),
            )
            .await
            .unwrap();
            let id = r["value"]["entries"][0][0].as_str().unwrap().to_owned();
            handle(
                &mut c,
                &p,
                edit(
                    &st,
                    json!({ "action": "streamAdd", "fields": ["event", "b"] }),
                ),
            )
            .await
            .unwrap();
            let r = handle(
                &mut c,
                &p,
                edit(&st, json!({ "action": "streamDel", "id": id })),
            )
            .await
            .unwrap();
            assert_eq!(r["value"]["entries"].as_array().unwrap().len(), 1);
            assert!(
                handle(
                    &mut c,
                    &p,
                    edit(&st, json!({ "action": "streamDel", "id": id }))
                )
                .await
                .is_err()
            );
            assert!(
                handle(
                    &mut c,
                    &p,
                    edit(&st, json!({ "action": "streamDel", "id": "-" }))
                )
                .await
                .is_err()
            );
            handle(&mut c, &p, edit(&st, json!({ "action": "delete" })))
                .await
                .unwrap();
            for key in [&k2, &l, &z] {
                handle(&mut c, &p, edit(key, json!({ "action": "delete" })))
                    .await
                    .unwrap();
            }
        })
        .await;
        // Read-only profiles are refused.
        let mut ro = local(Engine::Redis, 6379, None, None);
        ro.read_only = true;
        with(ro, |mut c, p| async move {
            let err = handle(
                &mut c,
                &p,
                json!({ "op": "redisEdit", "key": "x", "action": "delete" }),
            )
            .await
            .unwrap_err();
            assert!(err.to_string().contains("read-only"), "{err}");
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
                    json!({ "op": "scan", "pattern": "*", "cursor": "0" }),
                )
                .await
                .unwrap();
                assert!(r["keys"].is_array());
                let r = handle(&mut c, &p, q("PING")).await.unwrap();
                assert_eq!(r["reply"], "PONG");
                let err = handle(&mut c, &p, q("SET vaaradhi x")).await.unwrap_err();
                assert!(err.to_string().contains("read-only"), "{err}");
                let err = handle(&mut c, &p, q("KEYS *")).await.unwrap_err();
                assert!(err.to_string().contains("SCAN"), "{err}");
            },
        )
        .await;
    }

    #[tokio::test]
    #[ignore]
    async fn mongo_export_all_matches() {
        use crate::row_writer::Format;
        let coll = format!("export_{}", uuid::Uuid::new_v4().simple());
        let direct = mongodb::Client::with_uri_str("mongodb://127.0.0.1:27017")
            .await
            .unwrap();
        let raw = direct
            .database("vaaradhi_test")
            .collection::<mongodb::bson::Document>(&coll);
        raw.insert_many((0..2500).map(|i| mongodb::bson::doc! { "_id": i, "even": i % 2 == 0 }))
            .await
            .unwrap();
        let c2 = coll.clone();
        with(
            local(Engine::Mongo, 27017, None, None),
            |mut c, p| async move {
                let op = json!({ "op": "exportFind", "db": "vaaradhi_test", "collection": c2,
                             "filter": "{\"even\": true}", "sort": "{\"_id\": -1}" });
                let (text, prog) = export_to_string(&mut c, &p, op.clone(), Format::Json)
                    .await
                    .unwrap();
                assert_eq!(prog.rows, 1250);
                let v: Json = serde_json::from_str(&text).unwrap();
                assert_eq!(v[0]["_id"], 2498);
                let err = export_to_string(&mut c, &p, op, Format::Csv)
                    .await
                    .unwrap_err();
                assert!(err.to_string().contains("JSON only"), "{err}");
            },
        )
        .await;
        raw.drop().await.unwrap();
    }

    #[tokio::test]
    #[ignore]
    async fn mongo_document_edits() {
        let coll = format!("edits_{}", uuid::Uuid::new_v4().simple());
        let direct = mongodb::Client::with_uri_str("mongodb://127.0.0.1:27017")
            .await
            .unwrap();
        let raw = direct
            .database("vaaradhi_test")
            .collection::<mongodb::bson::Document>(&coll);
        raw.insert_many([
            mongodb::bson::doc! { "_id": 1, "name": "a", "n": 1, "old": "x" },
            mongodb::bson::doc! { "_id": 2, "name": "b", "n": 2 },
        ])
        .await
        .unwrap();
        let mut p = local(Engine::Mongo, 27017, None, None);
        p.read_only = false;
        let c2 = coll.clone();
        with(p, |mut c, p| async move {
            let apply = |edits: serde_json::Value| json!({ "op": "applyEdits", "db": "vaaradhi_test", "collection": c2, "edits": edits });
            let r = handle(
                &mut c,
                &p,
                apply(json!([
                    { "kind": "update", "id": 1, "set": { "n": 10, "at": { "$date": "2024-01-02T00:00:00Z" } }, "unset": ["old"],
                      "expect": { "n": 1, "old": "x" }, "missing": ["at"] },
                    { "kind": "delete", "id": 2 },
                    { "kind": "insert", "doc": { "_id": 3, "name": "c" } },
                ])),
            )
            .await
            .unwrap();
            assert_eq!(r["updated"], 1);
            assert_eq!(r["deleted"], 1);
            assert_eq!(r["inserted"], 1);
            let docs = handle(
                &mut c,
                &p,
                json!({ "op": "find", "db": "vaaradhi_test", "collection": c2, "filter": "{}", "sort": "{\"_id\": 1}", "limit": 10 }),
            )
            .await
            .unwrap();
            assert_eq!(docs["documents"][0]["n"], 10);
            assert!(docs["documents"][0].get("old").is_none());
            assert_eq!(docs["documents"][1]["_id"], 3);
            // Stale expectation (n is 10 now): nothing changes.
            let err = handle(&mut c, &p, apply(json!([{ "kind": "update", "id": 1, "set": { "n": 5 }, "expect": { "n": 1 } }])))
                .await
                .unwrap_err();
            assert!(err.to_string().contains("changed or deleted"), "{err}");
            // Standalone: stops at the first problem and reports what was saved.
            let r = handle(
                &mut c,
                &p,
                apply(json!([
                    { "kind": "update", "id": 3, "set": { "name": "C" }, "expect": { "name": "c" } },
                    { "kind": "delete", "id": 99 },
                    { "kind": "insert", "doc": { "_id": 4 } },
                ])),
            )
            .await
            .unwrap();
            if r["atomic"] == false {
                assert_eq!(r["saved"], 1);
                assert!(r["error"].as_str().unwrap().contains("changed or deleted"));
            }
        })
        .await;
        // Read-only profiles are refused.
        let mut ro = local(Engine::Mongo, 27017, None, None);
        ro.read_only = true;
        let c4 = coll.clone();
        with(ro, |mut c, p| async move {
            let err = handle(&mut c, &p, json!({ "op": "applyEdits", "db": "vaaradhi_test", "collection": c4, "edits": [{ "kind": "delete", "id": 1 }] }))
                .await
                .unwrap_err();
            assert!(err.to_string().contains("read-only"), "{err}");
        })
        .await;
        raw.drop().await.unwrap();
    }

    #[tokio::test]
    #[ignore]
    async fn mongo_browse_and_find() {
        with(
            local(Engine::Mongo, 27017, None, None),
            |mut c, p| async move {
                let dbs = handle(&mut c, &p, json!({ "op": "browse", "path": [] }))
                    .await
                    .unwrap();
                assert!(dbs.as_array().unwrap().iter().any(|n| n["name"] == "admin"));
                let r = handle(
                    &mut c,
                    &p,
                    json!({ "op": "find", "db": "admin", "collection": "system.version",
                            "filter": "{}", "sort": "", "limit": 5 }),
                )
                .await
                .unwrap();
                assert!(r["documents"].is_array());
                let n = r["documents"].as_array().unwrap().len();
                // Paging: skipping past every document returns none, and the total is unchanged.
                let r2 = handle(
                    &mut c,
                    &p,
                    json!({ "op": "find", "db": "admin", "collection": "system.version",
                            "filter": "{}", "sort": "", "limit": 5, "skip": n }),
                )
                .await
                .unwrap();
                assert_eq!(r2["documents"].as_array().unwrap().len(), 0);
                assert_eq!(r2["total"], r["total"]);
            },
        )
        .await;
    }

    #[tokio::test]
    #[ignore]
    async fn postgres_list_and_switch_database() {
        with(pg(), |mut c, p| async move {
            let dbs = handle(&mut c, &p, json!({ "op": "databases" }))
                .await
                .unwrap();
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
            let r = c.use_database(&target, Some(no_secrets())).await.unwrap();
            assert_eq!(r["database"], target);
            assert_eq!(c.database().unwrap(), target);
        })
        .await;
    }

    #[tokio::test]
    #[ignore]
    async fn redis_list_and_select() {
        with(
            local(Engine::Redis, 6379, None, None),
            |mut c, p| async move {
                let dbs = handle(&mut c, &p, json!({ "op": "databases" }))
                    .await
                    .unwrap();
                assert!(dbs.as_array().unwrap().len() >= 16);
                c.use_database("1", None).await.unwrap();
                assert_eq!(c.database().as_deref(), Some("1"));
                let err = c.use_database("x", None).await.unwrap_err();
                assert!(err.to_string().contains("number"), "{err}");
                let err = handle(&mut c, &p, q("SELECT 2")).await.unwrap_err();
                assert!(err.to_string().contains("picker"), "{err}");
            },
        )
        .await;
    }

    #[tokio::test]
    #[ignore]
    async fn postgres_cancel_stops_long_query_and_session_survives() {
        crate::tls::install_default_provider();
        let (tx, ready) = spawn(pg(), no_secrets(), None).unwrap();
        ready.await.unwrap().unwrap();
        let call = |op: Json| {
            let (reply, rx) = oneshot::channel();
            tx.send(Request {
                op: op.into(),
                secrets: None,
                sink: None,
                source: None,
                reply,
            })
            .unwrap();
            rx
        };
        let started = std::time::Instant::now();
        let slow = call(q("select pg_sleep(10)"));
        tokio::time::sleep(Duration::from_millis(300)).await;
        let c = call(json!({ "op": "cancel" })).await.unwrap().unwrap();
        assert_eq!(c["cancelled"], true);
        let err = slow.await.unwrap().unwrap_err();
        assert!(err.to_string().contains("cancel"), "{err}");
        assert!(started.elapsed() < Duration::from_secs(3));
        // Same session keeps working after a cancel.
        let ok = call(q("select 1")).await.unwrap().unwrap();
        assert_eq!(ok["rows"][0][0], "1");
    }

    fn rows_op(extra: Json) -> Json {
        let mut v = json!({ "op": "tableRows", "schema": "pg_catalog", "table": "pg_type" });
        v.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        v
    }

    #[tokio::test]
    #[ignore]
    async fn postgres_table_rows_filters_sort_and_safety() {
        with(pg(), |mut c, p| async move {
            // Sort + limit + estimated total.
            let r = handle(&mut c, &p, rows_op(json!({ "limit": 5, "sort": [{ "column": "typname", "desc": true }] }))).await.unwrap();
            let names: Vec<&str> = r["rows"].as_array().unwrap().iter().map(|row| row[1].as_str().unwrap()).collect();
            assert_eq!(names.len(), 5);
            assert!(names.windows(2).all(|w| w[0] >= w[1]), "{names:?}");
            assert!(r["total"].as_i64().unwrap() > 100);

            // Typed comparison through a bound parameter.
            let r = handle(&mut c, &p, rows_op(json!({ "limit": 10, "filters": [{ "column": "typname", "op": "eq", "value": "int4" }] }))).await.unwrap();
            assert_eq!(r["rows"].as_array().unwrap().len(), 1);
            assert_eq!(r["total"], 1);

            // IN and OR.
            let r = handle(&mut c, &p, rows_op(json!({ "limit": 10, "filters": [{ "column": "typname", "op": "in", "values": ["int4", "int8"] }] }))).await.unwrap();
            assert_eq!(r["rows"].as_array().unwrap().len(), 2);
            let r = handle(&mut c, &p, rows_op(json!({ "limit": 10, "any": true, "filters": [
                { "column": "typname", "op": "eq", "value": "int4" }, { "column": "typname", "op": "eq", "value": "bool" }] }))).await.unwrap();
            assert_eq!(r["rows"].as_array().unwrap().len(), 2);

            // Injection attempt via value matches nothing (it is data, not SQL).
            let r = handle(&mut c, &p, rows_op(json!({ "limit": 10, "filters": [{ "column": "typname", "op": "eq", "value": "int4' OR '1'='1" }] }))).await.unwrap();
            assert_eq!(r["rows"].as_array().unwrap().len(), 0);

            // Raw WHERE cannot write, and cannot smuggle a second statement.
            let err = handle(&mut c, &p, rows_op(json!({ "limit": 1, "raw": "lo_create(0) > 0" }))).await.unwrap_err();
            assert!(err.to_string().contains("read-only"), "{err}");
            let err = handle(&mut c, &p, rows_op(json!({ "limit": 1, "raw": "true; select 1" }))).await.unwrap_err();
            assert!(!err.to_string().is_empty());

            // Unknown column rejected before reaching the server.
            let err = handle(&mut c, &p, rows_op(json!({ "limit": 1, "sort": [{ "column": "nope" }] }))).await.unwrap_err();
            assert!(err.to_string().contains("unknown column"), "{err}");

            // Structure.
            let s = handle(&mut c, &p, json!({ "op": "tableStructure", "schema": "pg_catalog", "table": "pg_type" })).await.unwrap();
            assert!(s["columns"].as_array().unwrap().iter().any(|c| c["name"] == "typname"));
            assert!(!s["indexes"].as_array().unwrap().is_empty());

            // Autocomplete metadata comes back as a list of tables with columns.
            let comp = handle(&mut c, &p, json!({ "op": "completions" })).await.unwrap();
            assert!(comp.is_array());

            // Session still healthy after all the errors above.
            let ok = handle(&mut c, &p, q("select 1")).await.unwrap();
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
                let info = handle(&mut c, &p, json!({ "op": "redisInfo" }))
                    .await
                    .unwrap();
                assert!(
                    info["server"]["redis_version"].is_string()
                        || info["server"]["valkey_version"].is_string()
                );
                assert!(info["memory"]["used_memory"].is_string());
                assert!(
                    handle(&mut c, &p, json!({ "op": "redisSlowlog" }))
                        .await
                        .unwrap()
                        .is_array()
                );
                let cfg = handle(&mut c, &p, json!({ "op": "redisSlowlogConfig" }))
                    .await
                    .unwrap();
                assert!(cfg["slowerThanMicros"].is_i64() || cfg["slowerThanMicros"].is_null());
                let r = handle(
                    &mut c,
                    &p,
                    json!({ "op": "scan", "pattern": "*", "cursor": "0", "kind": "hash" }),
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
                    json!({ "op": "scan", "pattern": "*", "cursor": "0", "kind": "bogus" }),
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
                let target = json!({ "db": "local", "collection": "startup_log" });
                let with_target = |mut v: Json| {
                    v.as_object_mut()
                        .unwrap()
                        .extend(target.as_object().unwrap().clone());
                    v
                };
                let r = handle(
                    &mut c,
                    &p,
                    with_target(json!({ "op": "aggregate", "limit": 3,
                        "pipeline": r#"[{"$project": {"hostname": 1}}, {"$sort": {"_id": -1}}]"# })),
                )
                .await
                .unwrap();
                let docs = r["documents"].as_array().unwrap();
                assert!(!docs.is_empty() && docs.len() <= 3);
                assert!(docs[0]["hostname"].is_string());

                let err = handle(
                    &mut c,
                    &p,
                    with_target(json!({ "op": "aggregate", "limit": 1, "pipeline": r#"[{"$out": "stolen"}]"# })),
                )
                .await
                .unwrap_err();
                assert!(err.to_string().contains("not allowed"), "{err}");

                let s = handle(&mut c, &p, with_target(json!({ "op": "sampleSchema" })))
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

                let ix = handle(&mut c, &p, with_target(json!({ "op": "indexes" })))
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
                let mut admin = engine::redis::connect(&admin_p, &no_secrets(), None)
                    .await
                    .unwrap();
                let setup = admin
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
                    let mut c = engine::connect(&p, &secrets, None).await?;
                    assert_eq!(c.server(), "Redis (version hidden by ACL)");
                    let dbs = handle(&mut c, &p, json!({ "op": "databases" })).await?;
                    assert!(dbs.as_array().unwrap().len() >= 16);
                    let err = handle(&mut c, &p, json!({ "op": "redisInfo" }))
                        .await
                        .unwrap_err();
                    assert!(err.to_string().contains("not allowed to run INFO"), "{err}");
                    let pong = handle(&mut c, &p, q("PING")).await?;
                    assert_eq!(pong["reply"], "PONG");
                    Ok::<_, AppError>(())
                }
                .await;

                admin
                    .call(&["ACL", "DELUSER", "vaaradhi_noinfo"])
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
