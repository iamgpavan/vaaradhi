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
        sink: None,
        source: None,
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
async fn mysql_and_mariadb_honour_the_driver_contract() {
    for port in crate::mysql_tests::ports() {
        check(Case {
            profile: crate::mysql_tests::profile(port, true),
            read: query("select 1"),
            write: query("create database vaaradhi_contract_probe"),
            destructive: Some(query("delete from vaaradhi_contract_probe.t")),
        })
        .await;
    }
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

#[tokio::test]
#[ignore]
async fn postgres_schema_graph_reads_tables_and_foreign_keys() {
    // Temporary tables live in this session's own schema, so nothing persists.
    let mut p = local(
        Engine::Postgres,
        5432,
        std::env::var("USER").ok(),
        Some("postgres"),
    );
    p.read_only = false;
    let tx = open(p).await;
    call(
        &tx,
        &query(
            "CREATE TEMP TABLE g_users (id int PRIMARY KEY, name text NOT NULL);
             CREATE TEMP TABLE g_orders (id int PRIMARY KEY, user_id int REFERENCES g_users, note text)",
        ),
    )
    .await
    .unwrap();
    let r = call(
        &tx,
        &query("SELECT nspname FROM pg_namespace WHERE oid = pg_my_temp_schema()"),
    )
    .await
    .unwrap();
    let schema = r["rows"][0][0].as_str().unwrap().to_owned();
    let g = call(&tx, &json!({ "op": "schemaGraph", "schema": schema }))
        .await
        .unwrap();
    let names: Vec<&str> = g["tables"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, ["g_orders", "g_users"]);
    assert_eq!(g["tables"][1]["columns"][0]["pk"], true);
    assert_eq!(g["tables"][0]["columns"][2]["nullable"], true);
    let e = &g["edges"][0];
    assert_eq!(e["fromColumns"], json!(["user_id"]));
    assert_eq!(e["toTable"], "g_users");
    assert_eq!(e["toColumns"], json!(["id"]));
}

#[tokio::test]
#[ignore]
async fn mongo_overview_and_inferred_relationships() {
    use mongodb::bson::{doc, oid::ObjectId};
    let db_name = format!("vaaradhi_test_{}", uuid::Uuid::new_v4().simple());
    let client = mongodb::Client::with_uri_str("mongodb://localhost:27017")
        .await
        .unwrap();
    let db = client.database(&db_name);
    let (u1, u2, p1) = (ObjectId::new(), ObjectId::new(), ObjectId::new());
    db.collection("users")
        .insert_many([
            doc! { "_id": u1, "name": "a" },
            doc! { "_id": u2, "name": "b" },
        ])
        .await
        .unwrap();
    db.collection("posts")
        .insert_one(doc! { "_id": p1, "title": "t" })
        .await
        .unwrap();
    db.collection("orders")
        .insert_many([
            doc! { "user_id": u1, "status": "new", "total": 3, "shopId": ObjectId::new() },
            doc! { "user_id": u2, "status": "paid", "total": 5, "shopId": ObjectId::new() },
        ])
        .await
        .unwrap();
    db.collection("comments")
        .insert_one(doc! { "postId": p1, "text": "hi" })
        .await
        .unwrap();
    // Looks like a reference, but none of these ids exist in users.
    db.collection("logs")
        .insert_one(doc! { "user_id": ObjectId::new() })
        .await
        .unwrap();
    let orders = db.collection::<mongodb::bson::Document>("orders");
    for keys in [doc! { "status": 1 }, doc! { "status": 1, "total": -1 }] {
        orders
            .create_index(mongodb::IndexModel::builder().keys(keys).build())
            .await
            .unwrap();
    }

    let result = std::panic::AssertUnwindSafe(async {
        let tx = open(local(Engine::Mongo, 27017, None, None)).await;
        let g = call(&tx, &json!({ "op": "schemaGraph", "schema": db_name }))
            .await
            .unwrap();
        let mut links: Vec<String> = g["edges"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| {
                format!(
                    "{}.{}->{}",
                    e["fromTable"].as_str().unwrap(),
                    e["fromColumns"][0].as_str().unwrap(),
                    e["toTable"].as_str().unwrap()
                )
            })
            .collect();
        links.sort();
        assert_eq!(links, ["comments.postId->posts", "orders.user_id->users"]);
        assert_eq!(g["edges"][0]["inferred"], true);
        let users = g["tables"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["name"] == "users")
            .unwrap();
        assert_eq!(users["columns"][0]["name"], "_id");
        assert_eq!(users["columns"][0]["pk"], true);

        let o = call(&tx, &json!({ "op": "overview" })).await.unwrap();
        let s = o["sections"].as_array().unwrap();
        for sec in s {
            assert!(sec.get("error").is_none(), "{sec}");
        }
        assert_eq!(s[0]["facts"][0][0], "Version");
        let dbs = s[1]["rows"].as_array().unwrap();
        assert!(dbs.iter().any(|r| r[0] == db_name.as_str()));
        let idx = s[3]["rows"].as_array().unwrap();
        let hint = |name: &str| {
            idx.iter()
                .find(|r| r[1] == "orders" && r[2] == name)
                .map(|r| r[7].clone())
                .unwrap()
        };
        assert_eq!(hint("status_1"), "redundant");
        // The longer index is not redundant; it is merely unused on a fresh server.
        assert_ne!(hint("status_1_total_-1"), "redundant");
    });
    let outcome = futures_util::FutureExt::catch_unwind(result).await;
    db.drop().await.unwrap();
    if let Err(p) = outcome {
        std::panic::resume_unwind(p);
    }
}

#[tokio::test]
#[ignore]
async fn redis_overview_works_read_only() {
    let mut p = local(Engine::Redis, 6379, None, None);
    p.read_only = true;
    let tx = open(p).await;
    let r = call(&tx, &json!({ "op": "overview" })).await.unwrap();
    let s = r["sections"].as_array().unwrap();
    let titles: Vec<&str> = s.iter().map(|x| x["title"].as_str().unwrap()).collect();
    assert_eq!(
        titles,
        [
            "Server",
            "Keyspace",
            "Key namespaces",
            "Biggest keys",
            "Slow commands"
        ]
    );
    for sec in s {
        assert!(sec.get("error").is_none(), "{sec}");
    }
    assert_eq!(s[0]["facts"][0][0], "Version");
    let ns = &s[2];
    if let Some(chart) = ns.get("chart") {
        assert_eq!(
            chart["values"].as_array().unwrap().len(),
            ns["rows"].as_array().unwrap().len()
        );
    }
}

#[tokio::test]
#[ignore]
async fn redis_info_all_includes_command_stats() {
    let mut p = local(Engine::Redis, 6379, None, None);
    p.read_only = true;
    let tx = open(p).await;
    let all = call(&tx, &json!({ "op": "redisInfo", "all": true }))
        .await
        .unwrap();
    assert!(
        all["commandstats"]
            .as_object()
            .is_some_and(|m| !m.is_empty()),
        "{all}"
    );
    let default = call(&tx, &json!({ "op": "redisInfo" })).await.unwrap();
    assert!(default.get("commandstats").is_none());
    assert!(
        default["server"]["redis_version"].is_string()
            || default["server"]["valkey_version"].is_string()
    );
}
