//! Live MySQL and MariaDB tests (`cargo test -- --ignored`), run against every port
//! in `VAARADHI_TEST_MYSQL_PORTS`. The defaults are not MySQL's own 3306, so a
//! local run never touches a server that was not started for these tests; see
//! docs/contributing/index.md. The user is `root` without a password.

use std::sync::{Arc, Mutex};

use serde_json::{Value as Json, json};
use tokio::sync::oneshot;

use crate::error::{AppError, AppResult};
use crate::probe::live::{local, no_secrets};
use crate::profiles::{Engine, Profile};
use crate::row_reader::{Import, Spec};
use crate::row_writer::{Format, RowWriter};
use crate::session::{self, Request, SessionTx};

pub(crate) fn ports() -> Vec<u16> {
    std::env::var("VAARADHI_TEST_MYSQL_PORTS")
        .unwrap_or_else(|_| "33306,33307".into())
        .split(',')
        .map(|p| p.trim().parse().expect("a port number"))
        .collect()
}

pub(crate) fn profile(port: u16, read_only: bool) -> Profile {
    let mut p = local(Engine::Mysql, port, Some("root".into()), None);
    p.read_only = read_only;
    p
}

async fn open(p: Profile) -> SessionTx {
    crate::tls::install_default_provider();
    let (tx, ready) = session::spawn(p, no_secrets(), None).unwrap();
    ready.await.unwrap().unwrap();
    tx
}

async fn send(
    tx: &SessionTx,
    op: Json,
    sink: Option<crate::row_writer::Sink>,
    source: Option<crate::row_reader::Data>,
) -> AppResult<Json> {
    let (reply, rx) = oneshot::channel();
    tx.send(Request {
        op: op.into(),
        secrets: None,
        sink,
        source,
        reply,
    })
    .unwrap();
    rx.await.unwrap()
}

async fn call(tx: &SessionTx, op: Json) -> AppResult<Json> {
    send(tx, op, None, None).await
}

async fn sql(tx: &SessionTx, text: &str) -> AppResult<Json> {
    call(
        tx,
        json!({ "op": "query", "text": text, "confirmed": true }),
    )
    .await
}

/// A database of its own per test, dropped at the end.
struct Db {
    tx: SessionTx,
    name: String,
    port: u16,
}

impl Db {
    async fn new(port: u16, statements: &[&str]) -> Self {
        let tx = open(profile(port, false)).await;
        let name = format!("vaaradhi_test_{}", uuid::Uuid::new_v4().simple());
        sql(&tx, &format!("CREATE DATABASE {name}")).await.unwrap();
        for s in statements {
            sql(&tx, &s.replace("{db}", &name)).await.unwrap();
        }
        Self { tx, name, port }
    }

    async fn sql(&self, text: &str) -> AppResult<Json> {
        sql(&self.tx, &text.replace("{db}", &self.name)).await
    }

    async fn rows(&self, table: &str) -> Json {
        call(
            &self.tx,
            json!({ "op": "tableRows", "schema": self.name, "table": table, "limit": 100,
                    "sort": [{ "column": "id" }] }),
        )
        .await
        .unwrap()
    }

    async fn export(&self, op: Json, format: Format) -> AppResult<String> {
        #[derive(Clone, Default)]
        struct Buf(Arc<Mutex<Vec<u8>>>);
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
        let sink = RowWriter::new(Box::new(buf.clone()), format).into_sink();
        send(&self.tx, op, Some(sink.clone()), None).await?;
        crate::row_writer::lock(&sink).finish()?;
        let bytes = buf.0.lock().unwrap().clone();
        Ok(String::from_utf8(bytes).unwrap())
    }

    async fn drop(self) {
        self.sql("DROP DATABASE {db}").await.unwrap();
    }
}

const TYPES: &str = "CREATE TABLE {db}.t (
    id INT PRIMARY KEY, d DATE, dt DATETIME(6), tm TIME(6), y YEAR, dec1 DECIMAL(20,4),
    f FLOAT, dbl DOUBLE, big BIGINT UNSIGNED, flag BIT(8), bin BINARY(4), blb BLOB,
    txt TEXT, js JSON, en ENUM('a','b'))";

#[tokio::test]
#[ignore]
async fn values_read_the_same_in_a_table_a_query_and_an_export() {
    for port in ports() {
        let db = Db::new(
            port,
            &[
                TYPES,
                "INSERT INTO {db}.t VALUES (1, '2026-01-02', '2026-01-02 03:04:05.678900',
                 '-26:03:04.500000', 2026, 12345678901234.5678, 1.5, 1e300, 18446744073709551615,
                 b'101', x'DEADBEEF', x'00FF10', 'naïve', '{\"a\": 1}', 'b')",
                "INSERT INTO {db}.t (id, blb) VALUES (2, 'plain text')",
            ],
        )
        .await;
        let want = [
            Some("1"),
            Some("2026-01-02"),
            Some("2026-01-02 03:04:05.678900"),
            Some("-26:03:04.500000"),
            Some("2026"),
            Some("12345678901234.5678"),
            Some("1.5"),
            Some("1e300"),
            Some("18446744073709551615"),
            Some("5"),
            Some("0xdeadbeef"),
            Some("0x00ff10"),
            Some("naïve"),
            Some("{\"a\": 1}"),
            Some("b"),
        ];
        // The grid uses the binary protocol, a query the text one.
        let grid = db.rows("t").await;
        assert_eq!(grid["rows"][0], json!(want), "grid on {port}");
        assert_eq!(grid["rows"][1][11], "plain text");
        let q = db.sql("SELECT * FROM {db}.t ORDER BY id").await.unwrap();
        assert_eq!(q["rows"][0], json!(want), "query on {port}");
        let out = db
            .export(
                json!({ "op": "exportTable", "schema": db.name, "table": "t", "sort": [{ "column": "id" }] }),
                Format::Csv,
            )
            .await
            .unwrap();
        let line = out.split("\r\n").nth(1).unwrap();
        assert!(
            line.starts_with("1,2026-01-02,2026-01-02 03:04:05.678900,-26:03:04.500000,"),
            "{line}"
        );
        assert!(line.contains(",5,0xdeadbeef,0x00ff10,"), "{line}");
        db.drop().await;
    }
}

#[tokio::test]
#[ignore]
async fn grid_edits_save_all_or_nothing() {
    for port in ports() {
        let db = Db::new(
            port,
            &[
                TYPES,
                "INSERT INTO {db}.t (id, d, flag, txt) VALUES (1, '2026-01-02', b'101', 'a'), (2, NULL, NULL, 'b')",
            ],
        )
        .await;
        let edit = |edits: Json| json!({ "op": "applyEdits", "schema": db.name, "table": "t", "edits": edits });
        let r = call(
            &db.tx,
            edit(json!([
                { "kind": "update", "key": { "id": "1" }, "set": { "txt": "it's", "flag": "6", "d": "2026-02-03" } },
                { "kind": "insert", "values": { "id": "3", "txt": null } },
                { "kind": "delete", "key": { "id": "2" } },
            ])),
        )
        .await
        .unwrap();
        assert_eq!(r, json!({ "updated": 1, "deleted": 1, "inserted": 1 }));
        let rows = db.rows("t").await["rows"].clone();
        assert_eq!(rows.as_array().unwrap().len(), 2);
        assert_eq!(
            (&rows[0][1], &rows[0][9], &rows[0][12]),
            (&json!("2026-02-03"), &json!("6"), &json!("it's"))
        );

        // Setting the value a row already has matches it, though nothing changes.
        call(
            &db.tx,
            edit(json!([{ "kind": "update", "key": { "id": "1" }, "set": { "txt": "it's" } }])),
        )
        .await
        .unwrap();
        // One missing row undoes the batch.
        let err = call(
            &db.tx,
            edit(json!([
                { "kind": "update", "key": { "id": "1" }, "set": { "txt": "lost" } },
                { "kind": "update", "key": { "id": "99" }, "set": { "txt": "x" } },
            ])),
        )
        .await
        .unwrap_err();
        assert!(err.to_string().contains("nothing was saved"), "{err}");
        assert_eq!(db.rows("t").await["rows"][0][12], "it's");

        // Never commits a transaction the user opened.
        db.sql("BEGIN").await.unwrap();
        db.sql("INSERT INTO {db}.t (id) VALUES (50)").await.unwrap();
        let err = call(
            &db.tx,
            edit(json!([{ "kind": "delete", "key": { "id": "1" } }])),
        )
        .await
        .unwrap_err();
        assert!(err.to_string().contains("transaction is open"), "{err}");
        db.rows("t").await;
        db.sql("ROLLBACK").await.unwrap();
        assert_eq!(db.rows("t").await["rows"].as_array().unwrap().len(), 2);
        db.drop().await;
    }
}

#[tokio::test]
#[ignore]
async fn read_only_sessions_cannot_write() {
    for port in ports() {
        let db = Db::new(
            port,
            &[
                "CREATE TABLE {db}.t (id INT PRIMARY KEY)",
                "INSERT INTO {db}.t VALUES (1)",
            ],
        )
        .await;
        let ro = open(profile(db.port, true)).await;
        for text in [
            "INSERT INTO {db}.t VALUES (2)",
            "WITH x AS (SELECT 1) DELETE FROM {db}.t",
            "EXPLAIN ANALYZE DELETE FROM {db}.t",
            "SELECT 1; DELETE FROM {db}.t",
            "/*! DELETE FROM {db}.t */",
            "SET SESSION TRANSACTION READ WRITE",
            "SELECT 1 INTO OUTFILE '/tmp/vaaradhi'",
        ] {
            assert!(
                sql(&ro, &text.replace("{db}", &db.name)).await.is_err(),
                "{text} on {port}"
            );
        }
        for op in [
            json!({ "op": "applyEdits", "schema": db.name, "table": "t", "edits": [{ "kind": "delete", "key": { "id": "1" } }] }),
            json!({ "op": "killOperation", "id": "1" }),
        ] {
            let err = call(&ro, op).await.unwrap_err();
            assert!(err.to_string().contains("read-only"), "{err}");
        }
        assert_eq!(db.rows("t").await["rows"], json!([["1"]]));
        // Still usable, and a writable session still asks first.
        sql(&ro, "SHOW DATABASES").await.unwrap();
        let err = call(
            &db.tx,
            json!({ "op": "query", "text": format!("DELETE FROM {}.t", db.name) }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, AppError::NeedsConfirmation(_)), "{err}");
        db.drop().await;
    }
}

#[tokio::test]
#[ignore]
async fn filters_and_parameters_are_bound() {
    for port in ports() {
        let db = Db::new(
            port,
            &["CREATE TABLE {db}.t (id INT PRIMARY KEY, name VARCHAR(50), flag BIT(8), d DATE)",
              "INSERT INTO {db}.t VALUES (1, 'Asha', b'101', '2026-01-02'), (2, 'O''Brien', b'1', NULL), (3, '100%', b'0', NULL)"],
        )
        .await;
        let count = async |filters: Json, raw: Option<&str>| {
            call(&db.tx, json!({ "op": "tableRows", "schema": db.name, "table": "t", "limit": 10, "filters": filters, "raw": raw }))
                .await
                .unwrap()["total"].clone()
        };
        for (filter, n) in [
            (
                json!({ "column": "name", "op": "eq", "value": "O'Brien" }),
                1,
            ),
            (
                json!({ "column": "name", "op": "contains", "value": "%" }),
                1,
            ),
            (
                json!({ "column": "name", "op": "starts_with", "value": "AS" }),
                1,
            ),
            (
                json!({ "column": "name", "op": "ends_with", "value": "ien" }),
                1,
            ),
            (
                json!({ "column": "id", "op": "in", "values": ["1", "3"] }),
                2,
            ),
            (
                json!({ "column": "id", "op": "between", "values": ["2", "3"] }),
                2,
            ),
            (json!({ "column": "flag", "op": "eq", "value": "5" }), 1),
            (
                json!({ "column": "d", "op": "eq", "value": "2026-01-02" }),
                1,
            ),
            (json!({ "column": "d", "op": "is_null" }), 2),
        ] {
            assert_eq!(count(json!([filter]), None).await, n, "{filter} on {port}");
        }
        assert_eq!(count(json!([]), Some("id > 1 -- x")).await, 2);
        let r = call(
            &db.tx,
            json!({ "op": "query", "text": format!("SELECT id FROM {}.t WHERE name = :n OR id = ?", db.name),
                    "params": [{ "name": "n", "value": "O'Brien" }, { "name": "1", "value": "3" }] }),
        )
        .await
        .unwrap();
        assert_eq!(r["rows"], json!([["2"], ["3"]]));
        db.drop().await;
    }
}

#[tokio::test]
#[ignore]
async fn imports_are_all_or_nothing() {
    for port in ports() {
        let db = Db::new(
            port,
            &["CREATE TABLE {db}.t (id INT PRIMARY KEY, name VARCHAR(5))"],
        )
        .await;
        let load = async |csv: String| {
            let spec: Spec = serde_json::from_value(json!({
                "format": "csv", "emptyIsNull": true,
                "mapping": [{ "column": "id", "source": 0 }, { "column": "name", "source": 1 }],
            }))
            .unwrap();
            let data = Arc::new(Import::new(csv.into_bytes(), spec).unwrap());
            send(
                &db.tx,
                json!({ "op": "importRows", "schema": db.name, "table": "t" }),
                None,
                Some(data),
            )
            .await
        };
        let good: String = (1..=1200).map(|i| format!("{i},n\n")).collect();
        assert!(
            load(format!("id,name\n{good}1201,too long\n"))
                .await
                .is_err()
        );
        assert_eq!(db.rows("t").await["rows"], json!([]));
        assert_eq!(
            load(format!("id,name\n{good}1201,\n")).await.unwrap()["inserted"],
            1201
        );
        let r = db
            .sql("SELECT count(*), count(name) FROM {db}.t")
            .await
            .unwrap();
        assert_eq!(r["rows"][0], json!(["1201", "1200"]));
        db.drop().await;
    }
}

#[tokio::test]
#[ignore]
async fn structure_diagram_overview_and_completions() {
    for port in ports() {
        let db = Db::new(
            port,
            &["CREATE TABLE {db}.users (id INT PRIMARY KEY AUTO_INCREMENT, email VARCHAR(50) NOT NULL, UNIQUE KEY u (email)) COMMENT 'people'",
              "CREATE TABLE {db}.orders (id INT PRIMARY KEY, user_id INT, CONSTRAINT fk_user FOREIGN KEY (user_id) REFERENCES {db}.users (id))",
              "CREATE VIEW {db}.v AS SELECT id FROM {db}.users"],
        )
        .await;
        let s = call(
            &db.tx,
            json!({ "op": "tableStructure", "schema": db.name, "table": "users" }),
        )
        .await
        .unwrap();
        assert_eq!(
            (&s["comment"], &s["columns"][0]["primaryKey"]),
            (&json!("people"), &json!(true))
        );
        assert!(s["ddl"].as_str().unwrap().contains("CREATE TABLE"));
        assert_eq!(s["referencedBy"][0]["name"], "fk_user");
        assert!(
            s["indexes"]
                .as_array()
                .unwrap()
                .iter()
                .any(|i| i["name"] == "u" && i["unique"] == true)
        );

        let g = call(&db.tx, json!({ "op": "schemaGraph", "schema": db.name }))
            .await
            .unwrap();
        assert_eq!(g["tables"].as_array().unwrap().len(), 3, "{g}");
        let e = &g["edges"][0];
        assert_eq!(
            (&e["fromTable"], &e["toTable"], &e["toColumns"]),
            (&json!("orders"), &json!("users"), &json!(["id"]))
        );

        let nodes = call(&db.tx, json!({ "op": "browse", "path": [db.name] }))
            .await
            .unwrap();
        assert!(
            nodes
                .as_array()
                .unwrap()
                .iter()
                .any(|n| n["name"] == "v" && n["kind"] == "view")
        );
        let c = call(&db.tx, json!({ "op": "completions" })).await.unwrap();
        assert!(
            c.as_array()
                .unwrap()
                .iter()
                .any(|t| t["schema"] == db.name && t["name"] == "users")
        );
        let o = call(
            &open(profile(port, true)).await,
            json!({ "op": "overview" }),
        )
        .await
        .unwrap();
        assert!(!o["sections"].as_array().unwrap().is_empty(), "{o}");
        db.drop().await;
    }
}

#[tokio::test]
#[ignore]
async fn a_running_query_can_be_stopped_from_another_session() {
    for port in ports() {
        let (a, b) = (
            open(profile(port, false)).await,
            open(profile(port, false)).await,
        );
        let id = sql(&a, "SELECT CONNECTION_ID()").await.unwrap()["rows"][0][0].clone();
        let slow = tokio::spawn(async move {
            let started = std::time::Instant::now();
            // An interrupted SLEEP returns 1 instead of failing.
            let _ = sql(&a, "SELECT SLEEP(20)").await;
            (started.elapsed(), sql(&a, "SELECT 1").await)
        });
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        call(&b, json!({ "op": "killOperation", "id": id }))
            .await
            .unwrap();
        let (took, after) = slow.await.unwrap();
        assert!(took.as_secs() < 5, "{took:?}");
        after.expect("the session outlives its stopped query");
    }
}

/// Stop must reach the server. Dropping only our end let a stopped UPDATE run to
/// its end there and commit.
#[tokio::test]
#[ignore]
async fn stop_ends_the_statement_on_the_server() {
    for port in ports() {
        let db = Db::new(
            port,
            &[
                "CREATE TABLE {db}.t (id INT PRIMARY KEY, v INT)",
                "INSERT INTO {db}.t VALUES (1, 0)",
            ],
        )
        .await;
        // A few seconds of work before the row changes.
        let slow = "UPDATE {db}.t SET v = 1 WHERE BENCHMARK(20000000, MD5('a')) = 0";
        let stop = async {
            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
            call(&db.tx, json!({ "op": "cancel" })).await.unwrap()
        };
        let (update, _) = tokio::join!(db.sql(slow), stop);
        assert!(update.is_err(), "port {port}: the update was not stopped");

        // Whatever is left of it must end before the row says anything.
        let other = open(profile(port, false)).await;
        let running = "SELECT id FROM information_schema.processlist
                       WHERE info LIKE 'UPDATE%BENCHMARK%'";
        for _ in 0..100 {
            if sql(&other, running).await.unwrap()["rowCount"] == 0 {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        }
        let v = sql(&other, &format!("SELECT v FROM {}.t", db.name)).await;
        assert_eq!(
            v.unwrap()["rows"],
            json!([["0"]]),
            "port {port}: it committed"
        );
        // The session is still usable.
        db.sql("SELECT 1").await.unwrap();
        db.drop().await;
    }
}
