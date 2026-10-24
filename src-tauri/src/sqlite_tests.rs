//! End-to-end SQLite tests on a throwaway database file (no server needed, so these
//! run in CI by default).

use std::time::Duration;

use serde_json::json;
use tokio::sync::oneshot;

use crate::engine::Secrets;
use crate::profiles::{Engine, Environment, Profile, TlsMode};
use crate::session::{self, Op, Request};
use crate::tunnel::SshSecrets;

fn fixture() -> std::path::PathBuf {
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

fn profile(path: &std::path::Path, read_only: bool) -> Profile {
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
        read_only,
        ssh: None,
        group: None,
        favorite: false,
        path: Some(path.to_string_lossy().into_owned()),
    }
}

fn secrets() -> Secrets {
    Secrets {
        db_password: None,
        ssh: SshSecrets {
            password: None,
            key_passphrase: None,
        },
    }
}

async fn call(tx: &session::SessionTx, op: Op) -> crate::error::AppResult<serde_json::Value> {
    let (reply, rx) = oneshot::channel();
    tx.send(Request {
        op,
        secrets: None,
        reply,
    })
    .unwrap();
    rx.await.unwrap()
}

fn rows_op(extra: serde_json::Value) -> Op {
    let mut v = json!({ "op": "tableRows", "schema": "main", "table": "users", "limit": 50 });
    v.as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    serde_json::from_value(v).unwrap()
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
    let tables = call(
        &tx,
        Op::Browse {
            path: vec!["main".into()],
        },
    )
    .await
    .unwrap();
    assert_eq!(tables.as_array().unwrap().len(), 2);

    // Writes are refused by SQLite itself (file opened read-only).
    let err = call(
        &tx,
        Op::Query {
            text: "DELETE FROM users".into(),
            confirmed: false,
        },
    )
    .await
    .unwrap_err();
    assert!(err.to_string().to_lowercase().contains("readonly"), "{err}");
    let err = call(
        &tx,
        Op::Query {
            text: "select 1; select 2".into(),
            confirmed: false,
        },
    )
    .await
    .unwrap_err();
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
        Op::TableStructure {
            schema: "main".into(),
            table: "orders".into(),
        },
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
        Op::TableStructure {
            schema: "main".into(),
            table: "users".into(),
        },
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
    let comp = call(&tx, Op::Completions).await.unwrap();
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
            op: Op::Query { text: "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c".into(), confirmed: false },
            secrets: None,
            reply,
        })
        .unwrap();
        rx
    };
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(call(&tx, Op::Cancel).await.unwrap()["cancelled"], true);
    let err = tokio::time::timeout(Duration::from_secs(3), slow)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert!(matches!(err, crate::error::AppError::Cancelled), "{err}");
    let ok = call(
        &tx,
        Op::Query {
            text: "select count(*) from users".into(),
            confirmed: false,
        },
    )
    .await
    .unwrap();
    assert_eq!(ok["rows"][0][0], "5");
}

#[tokio::test]
async fn destructive_statements_need_confirmation_on_writable_connections() {
    let path = fixture();
    let (tx, ready) = session::spawn(profile(&path, false), secrets(), None).unwrap();
    ready.await.unwrap().unwrap();
    let q = |text: &str, confirmed: bool| Op::Query {
        text: text.into(),
        confirmed,
    };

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
