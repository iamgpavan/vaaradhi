//! End-to-end SQLite tests on a throwaway database file (no server needed, so these
//! run in CI by default).

use std::time::Duration;

use serde_json::json;
use tokio::sync::oneshot;

use crate::engine::Secrets;
use crate::profiles::{Engine, Environment, Profile, TlsMode};
use crate::session::{self, Request};
use crate::tunnel::SshSecrets;

pub(crate) fn fixture() -> std::path::PathBuf {
    let path = std::env::temp_dir().join(format!("vaaradhi-{}.db", uuid::Uuid::new_v4()));
    let db = rusqlite::Connection::open(&path).unwrap();
    db.execute_batch(
        "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, handle TEXT, score REAL);
         CREATE INDEX users_handle ON users(handle);
         CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER REFERENCES users(id), total REAL);
         INSERT INTO users (name, handle, score) VALUES
           ('Asha', 'asha_k', 9.5), ('Ravi', NULL, 7.0), ('Meera', 'meera_s', 8.25),
           ('Arjun', 'arjun_p', 6.0), ('O''Brien', 'obrien', 5.5);",
    )
    .unwrap();
    path
}

pub(crate) fn profile(path: &std::path::Path, read_only: bool) -> Profile {
    Profile {
        id: None,
        name: "sqlite".into(),
        engine: Engine::Sqlite,
        environment: Environment::Local,
        host: String::new(),
        port: 0,
        database: None,
        username: None,
        tls: TlsMode::Disable,
        ca_file: None,
        read_only,
        ssh: None,
        group: None,
        favorite: false,
        pinned: false,
        path: Some(path.to_string_lossy().into_owned()),
    }
}

pub(crate) fn secrets() -> Secrets {
    Secrets {
        db_password: None,
        ssh: SshSecrets {
            password: None,
            key_passphrase: None,
        },
    }
}

async fn call(
    tx: &session::SessionTx,
    op: serde_json::Value,
) -> crate::error::AppResult<serde_json::Value> {
    let (reply, rx) = oneshot::channel();
    tx.send(Request {
        op: op.into(),
        secrets: None,
        sink: None,
        source: None,
        reply,
    })
    .unwrap();
    rx.await.unwrap()
}

fn q(text: &str, confirmed: bool) -> serde_json::Value {
    json!({ "op": "query", "text": text, "confirmed": confirmed })
}

fn rows_op(extra: serde_json::Value) -> serde_json::Value {
    let mut v = json!({ "op": "tableRows", "schema": "main", "table": "users", "limit": 50 });
    v.as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    v
}

fn names(v: &serde_json::Value) -> Vec<String> {
    v["rows"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r[1].as_str().unwrap().to_owned())
        .collect()
}

#[tokio::test]
async fn sqlite_read_only_browse_filters_structure_and_cancel() {
    let path = fixture();
    let (tx, ready) = session::spawn(profile(&path, true), secrets(), None).unwrap();
    let info = ready.await.unwrap().unwrap();
    assert!(info.server.starts_with("SQLite"));

    // Tree.
    let tables = call(&tx, json!({ "op": "browse", "path": ["main"] }))
        .await
        .unwrap();
    assert_eq!(tables.as_array().unwrap().len(), 2);

    // Writes are refused by SQLite itself (file opened read-only).
    let err = call(&tx, q("DELETE FROM users", false)).await.unwrap_err();
    assert!(err.to_string().to_lowercase().contains("readonly"), "{err}");
    let err = call(&tx, q("select 1; select 2", false)).await.unwrap_err();
    assert!(err.to_string().contains("one statement"), "{err}");

    // Filters, all as bound parameters.
    let r = call(
        &tx,
        rows_op(json!({ "sort": [{ "column": "score", "desc": true }] })),
    )
    .await
    .unwrap();
    assert_eq!(names(&r)[0], "Asha");
    assert_eq!(r["total"], 5);
    let f = |op: &str, value: serde_json::Value| {
        rows_op(json!({ "filters": [{ "column": "name", "op": op, "value": value }] }))
    };
    assert_eq!(
        names(&call(&tx, f("starts_with", json!("ar"))).await.unwrap()),
        ["Arjun"]
    );
    assert_eq!(
        names(&call(&tx, f("ends_with", json!("RA"))).await.unwrap()),
        ["Meera"]
    );
    assert_eq!(
        names(&call(&tx, f("contains", json!("'b"))).await.unwrap()),
        ["O'Brien"]
    );
    assert_eq!(
        names(&call(&tx, f("eq", json!("x' OR '1'='1"))).await.unwrap()).len(),
        0
    );
    let r = call(
        &tx,
        rows_op(json!({ "filters": [{ "column": "handle", "op": "is_null" }] })),
    )
    .await
    .unwrap();
    assert_eq!(names(&r), ["Ravi"]);
    let r = call(
        &tx,
        rows_op(
            json!({ "filters": [{ "column": "score", "op": "between", "values": ["6", "8.5"] }] }),
        ),
    )
    .await
    .unwrap();
    assert_eq!(r["total"], 3);
    let r = call(
        &tx,
        rows_op(json!({ "filters": [{ "column": "id", "op": "in", "values": ["1", "3"] }] })),
    )
    .await
    .unwrap();
    assert_eq!(names(&r), ["Asha", "Meera"]);

    // Structure and completions.
    let s = call(
        &tx,
        json!({ "op": "tableStructure", "schema": "main", "table": "orders" }),
    )
    .await
    .unwrap();
    assert!(
        s["constraints"][0]["definition"]
            .as_str()
            .unwrap()
            .contains("REFERENCES users")
    );
    assert!(s["ddl"].as_str().unwrap().starts_with("CREATE TABLE"));
    let s = call(
        &tx,
        json!({ "op": "tableStructure", "schema": "main", "table": "users" }),
    )
    .await
    .unwrap();
    assert!(
        s["indexes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i["name"] == "users_handle")
    );
    let comp = call(&tx, json!({ "op": "completions" })).await.unwrap();
    assert!(
        comp.as_array()
            .unwrap()
            .iter()
            .any(|t| t["name"] == "users" && t["columns"].as_array().unwrap().len() == 4)
    );

    // Cancel interrupts a long-running statement; the session keeps working.
    let slow = {
        let (reply, rx) = oneshot::channel();
        tx.send(Request {
            op: q("WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c", false).into(),
            secrets: None,
            sink: None,
            source: None,
            reply,
        })
        .unwrap();
        rx
    };
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(
        call(&tx, json!({ "op": "cancel" })).await.unwrap()["cancelled"],
        true
    );
    let err = tokio::time::timeout(Duration::from_secs(3), slow)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert!(matches!(err, crate::error::AppError::Cancelled), "{err}");
    let ok = call(&tx, q("select count(*) from users", false))
        .await
        .unwrap();
    assert_eq!(ok["rows"][0][0], "5");
}

#[tokio::test]
async fn destructive_statements_need_confirmation_on_writable_connections() {
    let path = fixture();
    let (tx, ready) = session::spawn(profile(&path, false), secrets(), None).unwrap();
    ready.await.unwrap().unwrap();

    let err = call(&tx, q("DELETE FROM users", false)).await.unwrap_err();
    assert!(
        matches!(err, crate::error::AppError::NeedsConfirmation(_)),
        "{err}"
    );
    // Nothing was deleted.
    assert_eq!(
        call(&tx, q("select count(*) from users", false))
            .await
            .unwrap()["rows"][0][0],
        "5"
    );

    // Scoped writes run without a prompt.
    let r = call(&tx, q("DELETE FROM users WHERE name = 'Ravi'", false))
        .await
        .unwrap();
    assert_eq!(r["affected"], 1);

    // Confirmed destructive statements run.
    let r = call(&tx, q("DELETE FROM users", true)).await.unwrap();
    assert_eq!(r["affected"], 4);
}

#[tokio::test]
async fn sqlite_never_creates_files_and_rejects_directories() {
    let missing =
        std::env::temp_dir().join(format!("vaaradhi-missing-{}.db", uuid::Uuid::new_v4()));
    let (_, ready) = session::spawn(profile(&missing, false), secrets(), None).unwrap();
    assert!(ready.await.unwrap().is_err());
    assert!(!missing.exists());
    let (_, ready) =
        session::spawn(profile(&std::env::temp_dir(), false), secrets(), None).unwrap();
    assert!(ready.await.unwrap().is_err());
}

#[tokio::test]
async fn sqlite_schema_graph_has_tables_columns_and_foreign_keys() {
    let path = fixture();
    let (tx, ready) = session::spawn(profile(&path, true), secrets(), None).unwrap();
    ready.await.unwrap().unwrap();
    let g = call(&tx, json!({ "op": "schemaGraph", "schema": "main" }))
        .await
        .unwrap();
    let tables: Vec<&str> = g["tables"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert_eq!(tables, ["orders", "users"]);
    assert_eq!(g["tables"][1]["columns"][0]["name"], "id");
    assert_eq!(g["tables"][1]["columns"][0]["pk"], true);
    assert_eq!(g["tables"][1]["columns"][1]["nullable"], false);
    assert_eq!(g["edges"].as_array().unwrap().len(), 1);
    let e = &g["edges"][0];
    assert_eq!(
        (
            &e["fromTable"],
            &e["fromColumns"][0],
            &e["toTable"],
            &e["toColumns"][0]
        ),
        (
            &json!("orders"),
            &json!("user_id"),
            &json!("users"),
            &json!("id")
        )
    );
    assert_eq!(g["truncated"], false);
}

#[tokio::test]
async fn sqlite_overview_sizes_tables_and_flags_duplicate_indexes() {
    let path = fixture();
    rusqlite::Connection::open(&path)
        .unwrap()
        .execute_batch("CREATE INDEX users_handle_again ON users(handle)")
        .unwrap();
    let (tx, ready) = session::spawn(profile(&path, true), secrets(), None).unwrap();
    ready.await.unwrap().unwrap();
    let r = call(&tx, json!({ "op": "overview" })).await.unwrap();
    let s = r["sections"].as_array().unwrap();
    for sec in s {
        assert!(sec.get("error").is_none(), "{sec}");
    }
    assert_eq!(s[0]["facts"][0][0], "Version");
    assert_eq!(s[0]["facts"][4], json!(["Tables", "2"]));
    assert_eq!(s[0]["facts"][2][2]["level"], "ok", "free-space meter");

    // dbstat is compiled in: every table has a size, and the chart matches the rows.
    let tables = &s[1];
    assert_eq!(tables["rows"].as_array().unwrap().len(), 2);
    assert_eq!(tables["chart"]["values"].as_array().unwrap().len(), 2);
    assert!(tables["chart"]["values"][0][0].as_f64().unwrap() > 0.0);

    let idx = &s[2];
    let hint = |name: &str| {
        idx["rows"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r[1] == name)
            .map(|r| r[5].clone())
            .unwrap()
    };
    assert_eq!(hint("users_handle"), "duplicate");
    assert_eq!(hint("users_handle_again"), "duplicate");
    assert!(idx["inlineBar"]["values"].as_array().is_some());
}

#[tokio::test]
async fn sqlite_grid_edits_are_atomic_and_keyed_by_primary_key() {
    let path = fixture();
    let (tx, ready) = session::spawn(profile(&path, false), secrets(), None).unwrap();
    ready.await.unwrap().unwrap();
    let apply = |edits: serde_json::Value| json!({ "op": "applyEdits", "schema": "main", "table": "users", "edits": edits });

    let r = call(
        &tx,
        apply(json!([
            { "kind": "update", "key": { "id": "2" }, "set": { "handle": "ravi'); DROP TABLE users; --", "score": null } },
            { "kind": "delete", "key": { "id": "4" } },
            { "kind": "insert", "values": { "name": "Kiran", "score": "4.5" } },
        ])),
    )
    .await
    .unwrap();
    assert_eq!(r, json!({ "updated": 1, "deleted": 1, "inserted": 1 }));
    let rows = call(
        &tx,
        rows_op(json!({ "sort": [{ "column": "id", "desc": false }] })),
    )
    .await
    .unwrap();
    assert_eq!(names(&rows), ["Asha", "Ravi", "Meera", "O'Brien", "Kiran"]);
    assert_eq!(rows["rows"][1][2], "ravi'); DROP TABLE users; --");
    assert!(rows["rows"][1][3].is_null());

    // A row that no longer exists rolls back the whole batch, including earlier edits.
    let err = call(
        &tx,
        apply(json!([
            { "kind": "update", "key": { "id": "1" }, "set": { "name": "Changed" } },
            { "kind": "delete", "key": { "id": "4" } },
        ])),
    )
    .await
    .unwrap_err();
    assert!(err.to_string().contains("nothing was saved"), "{err}");
    let rows = call(
        &tx,
        rows_op(json!({ "sort": [{ "column": "id", "desc": false }] })),
    )
    .await
    .unwrap();
    assert_eq!(names(&rows)[0], "Asha");

    // Rows are only addressed by the full primary key; unknown columns are refused.
    for bad in [
        json!([{ "kind": "update", "key": { "name": "Asha" }, "set": { "score": "1" } }]),
        json!([{ "kind": "update", "key": { "id": "1" }, "set": { "nope": "1" } }]),
        json!([]),
    ] {
        assert!(call(&tx, apply(bad)).await.is_err());
    }

    // Read-only profiles cannot write.
    let (ro, ready) = session::spawn(profile(&path, true), secrets(), None).unwrap();
    ready.await.unwrap().unwrap();
    let err = call(
        &ro,
        apply(json!([{ "kind": "delete", "key": { "id": "1" } }])),
    )
    .await
    .unwrap_err();
    assert!(err.to_string().to_lowercase().contains("readonly"), "{err}");
}

/// Run an export op into an in-memory writer; returns the file text.
async fn export(
    tx: &session::SessionTx,
    op: serde_json::Value,
    format: crate::row_writer::Format,
) -> crate::error::AppResult<(String, crate::row_writer::Progress)> {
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
    let (reply, rx) = oneshot::channel();
    tx.send(Request {
        op: op.into(),
        secrets: None,
        sink: Some(sink.clone()),
        source: None,
        reply,
    })
    .unwrap();
    rx.await.unwrap()?;
    let p = crate::row_writer::lock(&sink).finish()?;
    let text = String::from_utf8(buf.0.lock().unwrap().clone()).unwrap();
    Ok((text, p))
}

#[tokio::test]
async fn sqlite_exports_every_row_read_only() {
    use crate::row_writer::Format;
    let path = fixture();
    {
        let db = rusqlite::Connection::open(&path).unwrap();
        db.execute_batch(
            "CREATE TABLE big (n INTEGER, s TEXT, b BLOB);
             WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 5000)
             INSERT INTO big SELECT n, 'row, \"' || n || '\"', NULL FROM c;
             UPDATE big SET s = printf('%.20000c', 'x'), b = x'00ff' WHERE n = 5000;",
        )
        .unwrap();
    }
    // A writable connection: exports must still never write.
    let (tx, ready) = session::spawn(profile(&path, false), secrets(), None).unwrap();
    ready.await.unwrap().unwrap();

    // The whole query result, past the grid's 1000-row cap, with nothing clipped.
    let (csv, p) = export(
        &tx,
        json!({ "op": "exportQuery", "text": "select n, s, b from big order by n" }),
        Format::Csv,
    )
    .await
    .unwrap();
    assert_eq!((p.rows, p.truncated), (5000, false));
    let lines: Vec<&str> = csv.split("\r\n").collect();
    assert_eq!(lines[0], "n,s,b");
    assert_eq!(lines[1], "1,\"row, \"\"1\"\"\",");
    assert!(lines[5000].starts_with(&format!("5000,{},", "x".repeat(20000))));
    assert!(lines[5000].ends_with(",\\x00ff"));

    // A table with the grid's filters and sort, as JSON.
    let (json_text, p) = export(
        &tx,
        json!({ "op": "exportTable", "schema": "main", "table": "users",
                "filters": [{ "column": "score", "op": "gt", "value": "6" }],
                "sort": [{ "column": "score", "desc": true }] }),
        Format::Json,
    )
    .await
    .unwrap();
    assert_eq!(p.rows, 3);
    let v: serde_json::Value = serde_json::from_str(&json_text).unwrap();
    assert_eq!(v[0]["name"], "Asha");
    assert_eq!(v[2]["handle"], serde_json::Value::Null);

    // Anything that is not a plain read is refused, and nothing changes.
    for text in [
        "DELETE FROM big",
        "INSERT INTO big VALUES (1, 'x', NULL) RETURNING n",
        "WITH x AS (SELECT 1) DELETE FROM big",
        "select 1; select 2",
        "PRAGMA user_version = 7",
    ] {
        let err = export(
            &tx,
            json!({ "op": "exportQuery", "text": text }),
            Format::Csv,
        )
        .await
        .unwrap_err();
        assert!(
            matches!(err, crate::error::AppError::Invalid(_)),
            "{text}: {err}"
        );
    }
    let left = call(&tx, q("select count(*) from big", false))
        .await
        .unwrap();
    assert_eq!(left["rows"][0][0], "5000");

    // Export ops need a sink; a plain call cannot run one.
    let err = call(&tx, json!({ "op": "exportQuery", "text": "select 1" }))
        .await
        .unwrap_err();
    assert!(err.to_string().contains("needs a file"), "{err}");

    // The grid can ask for more than 1000 rows, up to 50,000.
    let r = call(
        &tx,
        json!({ "op": "query", "text": "select n from big", "maxRows": 3000 }),
    )
    .await
    .unwrap();
    assert_eq!(r["rows"].as_array().unwrap().len(), 3000);
    assert_eq!(r["truncated"], true);
    let r = call(&tx, q("select n from big", false)).await.unwrap();
    assert_eq!(r["rows"].as_array().unwrap().len(), 1000);
    // Best effort: Windows keeps the file locked until the worker closes it.
    let _ = std::fs::remove_file(path);
}

#[tokio::test]
async fn sqlite_query_parameters_are_bound() {
    let path = fixture();
    let (tx, ready) = session::spawn(profile(&path, true), secrets(), None).unwrap();
    ready.await.unwrap().unwrap();
    let run = |text: &str, params: serde_json::Value| json!({ "op": "query", "text": text, "params": params });
    let r = call(
        &tx,
        run(
            "select name from users where handle = :h or id = ?",
            json!([{ "name": "h", "value": "asha_k" }, { "name": "1", "value": "3" }]),
        ),
    )
    .await
    .unwrap();
    assert_eq!(r["rows"], json!([["Asha"], ["Meera"]]));

    // Values are data, never SQL.
    let r = call(
        &tx,
        run(
            "select count(*) from users where name = :n",
            json!([{ "name": "n", "value": "x' or '1'='1" }]),
        ),
    )
    .await
    .unwrap();
    assert_eq!(r["rows"][0][0], "0");
    let r = call(
        &tx,
        run(
            "select :v is null, ':v'",
            json!([{ "name": "v", "value": null }]),
        ),
    )
    .await
    .unwrap();
    assert_eq!(r["rows"][0], json!(["1", ":v"]));

    let err = call(&tx, run("select :a", json!([]))).await.unwrap_err();
    assert!(err.to_string().contains("no value"), "{err}");
    // Best effort: Windows keeps the file locked until the worker closes it.
    let _ = std::fs::remove_file(path);
}

/// Send an import op with a file; returns the reply.
async fn import(
    tx: &session::SessionTx,
    op: serde_json::Value,
    file: &str,
    spec: serde_json::Value,
) -> crate::error::AppResult<serde_json::Value> {
    let data = crate::row_reader::Import::new(
        file.as_bytes().to_vec(),
        serde_json::from_value(spec).unwrap(),
    )?;
    let (reply, rx) = oneshot::channel();
    tx.send(Request {
        op: op.into(),
        secrets: None,
        sink: None,
        source: Some(std::sync::Arc::new(data)),
        reply,
    })
    .unwrap();
    rx.await.unwrap()
}

#[tokio::test]
async fn sqlite_import_is_all_or_nothing() {
    let path = fixture();
    {
        let db = rusqlite::Connection::open(&path).unwrap();
        db.execute_batch(
            "CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL, note TEXT);",
        )
        .unwrap();
    }
    let target = json!({ "op": "importRows", "schema": "main", "table": "items" });
    let spec = json!({ "format": "csv", "emptyIsNull": true,
                       "mapping": [{ "column": "id", "source": "id" }, { "column": "label", "source": "label" },
                                   { "column": "note", "source": "note" }] });
    let mut csv = String::from("id,label,note\n");
    for i in 1..=10_000 {
        csv.push_str(&format!("{i},\"item, {i}\",\n"));
    }
    let (tx, ready) = session::spawn(profile(&path, false), secrets(), None).unwrap();
    ready.await.unwrap().unwrap();

    let r = import(&tx, target.clone(), &csv, spec.clone())
        .await
        .unwrap();
    assert_eq!(r["inserted"], 10_000);
    let r = call(
        &tx,
        q("select count(*), max(label), count(note) from items", false),
    )
    .await
    .unwrap();
    assert_eq!(r["rows"][0], json!(["10000", "item, 9999", "0"]));

    // A bad row (NOT NULL label) at 7,000 rolls everything back and names the row.
    let mut bad = String::from("id,label,note\n");
    for i in 20_001..=30_000 {
        let label = if i == 27_000 {
            String::new()
        } else {
            format!("x{i}")
        };
        bad.push_str(&format!("{i},{label},\n"));
    }
    let err = import(&tx, target.clone(), &bad, spec.clone())
        .await
        .unwrap_err();
    assert!(err.to_string().contains("row 7000"), "{err}");
    let r = call(&tx, q("select count(*) from items", false))
        .await
        .unwrap();
    assert_eq!(r["rows"][0][0], "10000");

    // Unknown or repeated columns are refused before anything runs.
    for mapping in [
        json!([{ "column": "nope", "source": 0 }]),
        json!([{ "column": "id", "source": 0 }, { "column": "id", "source": 1 }]),
    ] {
        let err = import(
            &tx,
            target.clone(),
            "1,2\n",
            json!({ "format": "csv", "header": false, "mapping": mapping }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, crate::error::AppError::Invalid(_)), "{err}");
    }

    // JSON records, mapped by key.
    let r = import(
        &tx,
        target.clone(),
        r#"[{"id": 50001, "label": "from json", "note": {"a": 1}}]"#,
        json!({ "format": "json", "mapping": [{ "column": "id", "source": "id" }, { "column": "label", "source": "label" }, { "column": "note", "source": "note" }] }),
    )
    .await
    .unwrap();
    assert_eq!(r["inserted"], 1);
    let r = call(&tx, q("select note from items where id = 50001", false))
        .await
        .unwrap();
    assert_eq!(r["rows"][0][0], r#"{"a":1}"#);

    // Read-only connections refuse imports.
    let (ro, ready) = session::spawn(profile(&path, true), secrets(), None).unwrap();
    ready.await.unwrap().unwrap();
    let err = import(&ro, target, "id,label\n9,x\n", json!({ "format": "csv", "mapping": [{ "column": "id", "source": 0 }, { "column": "label", "source": 1 }] }))
        .await
        .unwrap_err();
    assert!(err.to_string().to_lowercase().contains("readonly"), "{err}");
    // Best effort: Windows keeps the file locked until the worker closes it.
    let _ = std::fs::remove_file(path);
}

#[tokio::test]
async fn raw_filter_cannot_comment_out_the_limit() {
    let path = fixture();
    let (tx, ready) = session::spawn(profile(&path, true), secrets(), None).unwrap();
    ready.await.unwrap().unwrap();
    // `--` would comment out ORDER BY and LIMIT if the fragment were pasted inline.
    let r = call(&tx, rows_op(json!({ "raw": "1=1) --", "limit": 2 }))).await;
    match r {
        // The trailing `)` no longer balances: SQLite reports a syntax error.
        Err(e) => assert!(e.to_string().contains("syntax"), "{e}"),
        Ok(v) => assert!(v["rows"].as_array().unwrap().len() <= 2),
    }
    // A well-formed fragment ending in a comment still keeps the sort and limit.
    let r = call(
        &tx,
        rows_op(json!({
            "raw": "score > 0 -- note",
            "limit": 2,
            "sort": [{ "column": "score", "desc": true }],
        })),
    )
    .await
    .unwrap();
    assert_eq!(names(&r), ["Asha", "Meera"]);
}

#[tokio::test]
async fn sqlite_read_only_refuses_attach_vacuum_and_query_only() {
    let path = fixture();
    let (tx, ready) = session::spawn(profile(&path, true), secrets(), None).unwrap();
    ready.await.unwrap().unwrap();
    let copy = std::env::temp_dir().join(format!("vaaradhi-{}.db", uuid::Uuid::new_v4()));
    for sql in [
        "PRAGMA query_only = 0".to_owned(),
        "pragma QUERY_ONLY=false".to_owned(),
        format!("VACUUM INTO '{}'", copy.display()),
        format!("ATTACH '{}' AS other", copy.display()),
    ] {
        let err = call(&tx, q(&sql, false)).await.unwrap_err();
        assert!(err.to_string().contains("not allowed"), "{sql}: {err}");
    }
    assert!(!copy.exists());
    // Reading pragmas still works.
    assert!(
        call(&tx, q("PRAGMA table_info(users)", false))
            .await
            .is_ok()
    );
}
