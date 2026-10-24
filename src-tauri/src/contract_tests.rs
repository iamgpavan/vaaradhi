//! The contract every driver must satisfy, run end to end through a session.
//! A new engine adds one `Case` here. SQLite runs in CI; the server engines are
//! live tests (`cargo test -- --ignored`) against local servers.

use serde_json::{Value as Json, json};
use tokio::sync::oneshot;

use crate::error::AppError;
use crate::probe::live::{local, no_secrets};
use crate::profiles::{Engine, Profile};
use crate::session::{self, Request, SessionTx};
use crate::sqlite_tests;

struct Case {
    profile: Profile,
    /// A harmless read that must succeed.
    read: Json,
    /// A write that a read-only connection must refuse.
    write: Json,
    /// A statement the confirmation guard must stop on writable connections.
    destructive: Option<Json>,
}

async fn open(p: Profile) -> SessionTx {
    crate::tls::install_default_provider();
    let (tx, ready) = session::spawn(p, no_secrets(), None).unwrap();
    let ready = ready.await.unwrap().unwrap();
    assert!(!ready.server.is_empty());
    tx
}

async fn call(tx: &SessionTx, op: &Json) -> Result<Json, AppError> {
    let (reply, rx) = oneshot::channel();
    tx.send(Request {
        op: op.clone().into(),
        secrets: None,
        reply,
    })
    .unwrap();
    rx.await.unwrap()
}

async fn check(case: Case) {
    let mut ro = case.profile.clone();
    ro.read_only = true;
    let tx = open(ro).await;
    call(&tx, &case.read).await.expect("read succeeds");

    // Ops the engine does not know are refused cleanly and leave it usable.
    let err = call(&tx, &json!({ "op": "noSuchOp" })).await.unwrap_err();
    assert!(err.to_string().contains("not supported"), "{err}");
    call(&tx, &case.read)
        .await
        .expect("usable after unknown op");

    // Read-only is enforced by the driver itself, not only by the confirmation guard.
    let err = call(&tx, &case.write).await.unwrap_err();
    assert!(!matches!(err, AppError::NeedsConfirmation(_)), "{err}");
    call(&tx, &case.read)
        .await
        .expect("usable after refused write");

    // Nothing running: cancel is a no-op.
    let r = call(&tx, &json!({ "op": "cancel" })).await.unwrap();
    assert_eq!(r["cancelled"], false);

    // Writable connections stop before running a destructive statement.
    if let Some(destructive) = case.destructive {
        let mut rw = case.profile;
        rw.read_only = false;
        let tx = open(rw).await;
        let err = call(&tx, &destructive).await.unwrap_err();
        assert!(matches!(err, AppError::NeedsConfirmation(_)), "{err}");
    }
}

fn query(text: &str) -> Json {
    json!({ "op": "query", "text": text })
}

#[tokio::test]
async fn sqlite_honours_the_driver_contract() {
    let path = sqlite_tests::fixture();
    check(Case {
        profile: sqlite_tests::profile(&path, true),
        read: query("select count(*) from users"),
        write: query("update users set score = 0 where id = 1"),
        destructive: Some(query("delete from users")),
    })
    .await;
}

#[tokio::test]
#[ignore]
async fn postgres_honours_the_driver_contract() {
    check(Case {
        profile: local(
            Engine::Postgres,
            5432,
            std::env::var("USER").ok(),
            Some("postgres"),
        ),
        read: query("select 1"),
        write: query("select lo_create(0)"),
        destructive: Some(query("delete from vaaradhi_contract_probe")),
    })
    .await;
}

#[tokio::test]
#[ignore]
async fn postgres_overview_works_read_only() {
    let mut p = local(
        Engine::Postgres,
        5432,
        std::env::var("USER").ok(),
        Some("postgres"),
    );
    p.read_only = true;
    let tx = open(p).await;
    let r = call(&tx, &json!({ "op": "overview" })).await.unwrap();
    let sections = r["sections"].as_array().unwrap();
    assert_eq!(sections.len(), 4);
    for s in sections {
        assert!(s.get("error").is_none(), "{s}");
    }
    assert_eq!(sections[0]["facts"][0][0], "Version");
    assert_eq!(
        sections[0]["facts"][4][2]["level"], "ok",
        "connections meter"
    );
    let tables = &sections[1];
    assert_eq!(
        tables["chart"]["values"].as_array().unwrap().len(),
        tables["rows"].as_array().unwrap().len()
    );
    assert_eq!(tables["rows"][0].as_array().map_or(6, Vec::len), 6);
    let idx = &sections[2];
    assert_eq!(
        idx["inlineBar"]["values"].as_array().unwrap().len(),
        idx["rows"].as_array().unwrap().len()
    );
}

#[tokio::test]
#[ignore]
async fn redis_honours_the_driver_contract() {
    check(Case {
        profile: local(Engine::Redis, 6379, None, None),
        read: query("PING"),
        write: query("SET vaaradhi_contract x"),
        destructive: Some(query("FLUSHDB")),
    })
    .await;
}

#[tokio::test]
#[ignore]
async fn mongo_honours_the_driver_contract() {
    // Mongo has no free-form statements, so no confirmation case.
    check(Case {
        profile: local(Engine::Mongo, 27017, None, None),
        read: json!({ "op": "browse", "path": [] }),
        write: json!({ "op": "aggregate", "db": "admin", "collection": "system.version",
                       "pipeline": r#"[{"$merge": "x"}]"#, "limit": 1 }),
        destructive: None,
    })
    .await;
}
