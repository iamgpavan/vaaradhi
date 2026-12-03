//! MongoDB overview and inferred relationships.
//!
//! The overview runs one cheap command per database or collection, a few at a
//! time, and caps how many collections it looks at. Anything needing extra
//! roles (serverStatus, $indexStats, currentOp) is optional.
//!
//! MongoDB has no foreign keys, so the diagram's links are inferred: a field
//! named like `user_id` / `userId` / `userIds` whose name matches a collection
//! is kept only if some sampled values are found as `_id`s there. DBRefs are
//! explicit and always kept.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::time::Duration;

use futures_util::{StreamExt, TryStreamExt, stream};
use mongodb::Client;
use mongodb::bson::{Bson, Document, doc};
use mongodb::results::CollectionType;
use serde_json::{Value as Json, json};

use super::clip;
use super::graph::{GraphColumn, GraphEdge, MAX_TABLES, SchemaGraph};
use super::mongo::{mongo_err, walk};
use super::overview::{fmt_bytes, meter, section, table};
use crate::error::AppResult;

const SYSTEM_DBS: &[&str] = &["admin", "config", "local"];
/// Collections the overview sizes; beyond this the rest are left out.
const MAX_COLLECTIONS: usize = 300;
/// Collections whose indexes are listed (the largest ones).
const INDEXED_COLLECTIONS: usize = 20;
/// Commands in flight at once.
const PARALLEL: usize = 8;
const SAMPLE: i64 = 50;
const TIMEOUT: Duration = Duration::from_secs(10);

fn num(d: &Document, key: &str) -> f64 {
    match d.get(key) {
        Some(Bson::Int32(v)) => f64::from(*v),
        Some(Bson::Int64(v)) => *v as f64,
        Some(Bson::Double(v)) => *v,
        _ => 0.0,
    }
}

/// User databases (system ones excluded); falls back to the configured one
/// when the user may not list databases.
async fn user_databases(c: &Client, configured: Option<&str>) -> AppResult<Vec<String>> {
    match c.list_database_names().await {
        Ok(names) => Ok(names
            .into_iter()
            .filter(|n| !SYSTEM_DBS.contains(&n.as_str()))
            .collect()),
        Err(e) => configured
            .map(|d| vec![d.to_owned()])
            .ok_or_else(|| mongo_err(e)),
    }
}

async fn collections(c: &Client, db: &str) -> AppResult<Vec<String>> {
    let specs: Vec<_> = c
        .database(db)
        .list_collections()
        .await
        .map_err(mongo_err)?
        .try_collect()
        .await
        .map_err(mongo_err)?;
    let mut names: Vec<String> = specs
        .into_iter()
        .filter(|s| {
            matches!(s.collection_type, CollectionType::Collection)
                && !s.name.starts_with("system.")
        })
        .map(|s| s.name)
        .collect();
    names.sort();
    Ok(names)
}

pub async fn overview(c: &Client, configured: Option<&str>) -> AppResult<Json> {
    let dbs = user_databases(c, configured).await.unwrap_or_default();
    let colls = collection_stats(c, &dbs).await;
    let sections = vec![
        section("Server", server(c).await),
        section("Databases", databases(c, &dbs).await),
        section(
            "Largest collections",
            colls.as_ref().map_err(clone).map(|s| largest(s)),
        ),
        section(
            "Indexes",
            match &colls {
                Ok(s) => indexes(c, s).await,
                Err(e) => Err(clone(e)),
            },
        ),
        section("Active operations", activity(c).await),
    ];
    Ok(json!({ "sections": sections }))
}

fn clone(e: &crate::error::AppError) -> crate::error::AppError {
    crate::error::AppError::Connection(e.to_string())
}

async fn server(c: &Client) -> AppResult<Json> {
    let admin = c.database("admin");
    let build = admin
        .run_command(doc! { "buildInfo": 1 })
        .await
        .map_err(mongo_err)?;
    let hello = admin
        .run_command(doc! { "hello": 1 })
        .await
        .map_err(mongo_err)?;
    let role = if hello.get_str("msg") == Ok("isdbgrid") {
        "mongos (sharded)".to_owned()
    } else if let Ok(set) = hello.get_str("setName") {
        let state = if hello.get_bool("isWritablePrimary").unwrap_or(false) {
            "Primary"
        } else {
            "Secondary"
        };
        format!("{state} of {set}")
    } else {
        "Standalone".to_owned()
    };
    let mut facts = vec![
        json!(["Version", build.get_str("version").unwrap_or("?")]),
        json!(["Role", role]),
    ];
    // serverStatus needs clusterMonitor; without it only the basics show.
    if let Ok(st) = admin.run_command(doc! { "serverStatus": 1 }).await {
        let secs = num(&st, "uptime") as u64;
        facts.insert(
            1,
            json!([
                "Uptime",
                format!(
                    "{} days {:02}:{:02}",
                    secs / 86400,
                    secs / 3600 % 24,
                    secs / 60 % 60
                )
            ]),
        );
        if let Ok(conn) = st.get_document("connections") {
            let (cur, avail) = (num(conn, "current"), num(conn, "available"));
            let max = cur + avail;
            let f = if max > 0.0 { cur / max } else { 0.0 };
            facts.push(json!([
                "Connections",
                format!("{cur} / {max}"),
                meter(f, f >= 0.8, f >= 0.95)
            ]));
        }
        if let Ok(cache) = st
            .get_document("wiredTiger")
            .and_then(|w| w.get_document("cache"))
        {
            let (used, max) = (
                num(cache, "bytes currently in the cache"),
                num(cache, "maximum bytes configured"),
            );
            if max > 0.0 {
                let f = used / max;
                facts.push(json!([
                    "Cache used",
                    format!("{} / {}", fmt_bytes(used), fmt_bytes(max)),
                    meter(f, f >= 0.8, f >= 0.95)
                ]));
            }
        }
        if let Ok(engine) = st
            .get_document("storageEngine")
            .and_then(|e| e.get_str("name"))
        {
            facts.push(json!(["Storage engine", engine]));
        }
    }
    Ok(json!({ "facts": facts }))
}

async fn databases(c: &Client, dbs: &[String]) -> AppResult<Json> {
    let stats: Vec<(String, AppResult<Document>)> = stream::iter(dbs.iter().cloned())
        .map(|db| async move {
            let r = c
                .database(&db)
                .run_command(doc! { "dbStats": 1 })
                .await
                .map_err(mongo_err);
            (db, r)
        })
        .buffer_unordered(PARALLEL)
        .collect()
        .await;
    let mut list: Vec<(String, f64, f64, f64, f64)> = stats
        .into_iter()
        .filter_map(|(db, r)| {
            r.ok().map(|d| {
                (
                    db,
                    num(&d, "storageSize"),
                    num(&d, "indexSize"),
                    num(&d, "collections"),
                    num(&d, "objects"),
                )
            })
        })
        .collect();
    list.sort_by(|a, b| (b.1 + b.2).total_cmp(&(a.1 + a.2)));
    let values: Vec<[f64; 2]> = list.iter().map(|r| [r.1, r.2]).collect();
    let rows = list
        .iter()
        .map(|(db, data, idx, colls, docs)| {
            vec![
                Some(db.clone()),
                Some(fmt_bytes(data + idx)),
                Some(fmt_bytes(*data)),
                Some(fmt_bytes(*idx)),
                Some(format!("{colls}")),
                Some(format!("{docs}")),
            ]
        })
        .collect();
    let mut t = table(
        &[
            "Database",
            "Total",
            "Data",
            "Indexes",
            "Collections",
            "Documents",
        ],
        rows,
        Some("Sizes on disk (compressed)."),
    );
    t["chart"] = json!({ "label": [0], "total": 1, "series": ["Data", "Indexes"], "unit": "bytes", "values": values });
    Ok(t)
}

struct CollStats {
    db: String,
    name: String,
    data: f64,
    indexes: f64,
    count: f64,
    index_sizes: HashMap<String, f64>,
}

async fn collection_stats(c: &Client, dbs: &[String]) -> AppResult<Vec<CollStats>> {
    let mut targets = Vec::new();
    for db in dbs {
        for name in collections(c, db).await? {
            targets.push((db.clone(), name));
        }
    }
    targets.truncate(MAX_COLLECTIONS);
    let mut out: Vec<CollStats> = stream::iter(targets)
        .map(|(db, name)| async move {
            let docs: Vec<Document> = c
                .database(&db)
                .collection::<Document>(&name)
                .aggregate([doc! { "$collStats": { "storageStats": {} } }])
                .max_time(TIMEOUT)
                .await
                .ok()?
                .try_collect()
                .await
                .ok()?;
            let s = docs.first()?.get_document("storageStats").ok()?.clone();
            let index_sizes = s
                .get_document("indexSizes")
                .map(|d| d.keys().map(|k| (k.clone(), num(d, k))).collect())
                .unwrap_or_default();
            Some(CollStats {
                data: num(&s, "storageSize"),
                indexes: num(&s, "totalIndexSize"),
                count: num(&s, "count"),
                index_sizes,
                db,
                name,
            })
        })
        .buffer_unordered(PARALLEL)
        .filter_map(|x| async { x })
        .collect()
        .await;
    out.sort_by(|a, b| (b.data + b.indexes).total_cmp(&(a.data + a.indexes)));
    Ok(out)
}

fn largest(stats: &[CollStats]) -> Json {
    let top = &stats[..stats.len().min(10)];
    let rows = top
        .iter()
        .map(|s| {
            vec![
                Some(s.db.clone()),
                Some(s.name.clone()),
                Some(fmt_bytes(s.data + s.indexes)),
                Some(fmt_bytes(s.data)),
                Some(fmt_bytes(s.indexes)),
                Some(format!("{}", s.count)),
            ]
        })
        .collect();
    let values: Vec<[f64; 2]> = top.iter().map(|s| [s.data, s.indexes]).collect();
    let note =
        (stats.len() >= MAX_COLLECTIONS).then_some("Only the first 300 collections were measured.");
    let mut t = table(
        &[
            "Database",
            "Collection",
            "Total",
            "Data",
            "Indexes",
            "Documents",
        ],
        rows,
        note,
    );
    t["chart"] = json!({ "label": [0, 1], "total": 2, "series": ["Data", "Indexes"], "unit": "bytes", "values": values });
    t
}

/// `{a: 1, b: -1}` as `a: 1, b: -1`.
fn key_text(keys: &Document) -> String {
    keys.iter()
        .map(|(k, v)| format!("{k}: {}", Bson::to_string(v)))
        .collect::<Vec<_>>()
        .join(", ")
}

/// Index `a` is redundant if its keys are a strict prefix of another index's.
fn is_prefix(a: &Document, b: &Document) -> bool {
    a.len() < b.len()
        && a.iter()
            .zip(b.iter())
            .all(|((ka, va), (kb, vb))| ka == kb && va == vb)
}

async fn indexes(c: &Client, stats: &[CollStats]) -> AppResult<Json> {
    let top: Vec<&CollStats> = stats.iter().take(INDEXED_COLLECTIONS).collect();
    let per_coll: Vec<_> = stream::iter(top)
        .map(|s| async move {
            let coll = c.database(&s.db).collection::<Document>(&s.name);
            let models: Vec<mongodb::IndexModel> =
                coll.list_indexes().await.ok()?.try_collect().await.ok()?;
            // $indexStats needs the indexStats privilege; usage is optional.
            let usage: Option<HashMap<String, f64>> = match coll
                .aggregate([doc! { "$indexStats": {} }])
                .max_time(TIMEOUT)
                .await
            {
                Ok(cur) => cur.try_collect::<Vec<Document>>().await.ok().map(|docs| {
                    docs.iter()
                        .filter_map(|d| {
                            Some((
                                d.get_str("name").ok()?.to_owned(),
                                d.get_document("accesses")
                                    .map(|a| num(a, "ops"))
                                    .unwrap_or(0.0),
                            ))
                        })
                        .collect()
                }),
                Err(_) => None,
            };
            Some((s, models, usage))
        })
        .buffer_unordered(PARALLEL)
        .filter_map(|x| async { x })
        .collect()
        .await;

    let mut usage_known = false;
    let mut out: Vec<(f64, Vec<Option<String>>)> = Vec::new();
    for (s, models, usage) in &per_coll {
        usage_known |= usage.is_some();
        for m in models {
            let o = m.options.clone().unwrap_or_default();
            let name = o.name.clone().unwrap_or_default();
            let is_id = name == "_id_";
            let unique = o.unique.unwrap_or(false);
            let size = s.index_sizes.get(&name).copied();
            let ops = usage.as_ref().and_then(|u| u.get(&name)).copied();
            let redundant =
                !unique && !is_id && models.iter().any(|other| is_prefix(&m.keys, &other.keys));
            let hint = if redundant {
                Some("redundant")
            } else if ops == Some(0.0) && !unique && !is_id {
                Some("unused")
            } else {
                None
            };
            let kind = if is_id {
                Some("_id")
            } else if o.expire_after.is_some() {
                Some("ttl")
            } else if unique {
                Some("unique")
            } else {
                None
            };
            out.push((
                size.unwrap_or(0.0),
                vec![
                    Some(s.db.clone()),
                    Some(s.name.clone()),
                    Some(name),
                    Some(clip(key_text(&m.keys))),
                    size.map(fmt_bytes),
                    ops.map(|n| format!("{n}")),
                    kind.map(str::to_owned),
                    hint.map(str::to_owned),
                ],
            ));
        }
    }
    out.sort_by(|a, b| b.0.total_cmp(&a.0));
    out.truncate(200);
    let note = if usage_known {
        "Indexes of the 20 largest collections. Ops count since the server started, on this member only: check other members before dropping an index marked unused. Redundant: a prefix of another index on the same collection."
    } else {
        "Indexes of the 20 largest collections. Usage needs the indexStats privilege, so unused indexes cannot be detected. Redundant: a prefix of another index on the same collection."
    };
    let values: Vec<f64> = out.iter().map(|o| o.0).collect();
    let mut t = table(
        &[
            "Database",
            "Collection",
            "Index",
            "Keys",
            "Size",
            "Ops",
            "Kind",
            "Hint",
        ],
        out.into_iter().map(|o| o.1).collect(),
        Some(note),
    );
    t["inlineBar"] = json!({ "column": 4, "values": values });
    t["statusColumn"] = json!(7);
    Ok(t)
}

async fn activity(c: &Client) -> AppResult<Json> {
    let admin = c.database("admin");
    // Without the inprog privilege, fall back to this user's own operations.
    let r = match admin
        .run_command(doc! { "currentOp": 1, "active": true })
        .await
    {
        Ok(r) => r,
        Err(_) => admin
            .run_command(doc! { "currentOp": 1, "active": true, "$ownOps": true })
            .await
            .map_err(mongo_err)?,
    };
    let ops = r.get_array("inprog").cloned().unwrap_or_default();
    let mut rows: Vec<(f64, Vec<Option<String>>)> = ops
        .iter()
        .filter_map(|o| o.as_document())
        // Skip idle internal threads and this very command.
        .filter(|o| {
            o.get_str("op").is_ok_and(|op| op != "none")
                && !o
                    .get_document("command")
                    .is_ok_and(|c| c.contains_key("currentOp"))
        })
        .map(|o| {
            let secs = num(o, "secs_running");
            let command = o
                .get_document("command")
                .map(|c| {
                    clip(
                        Bson::Document(c.clone())
                            .into_relaxed_extjson()
                            .to_string()
                            .chars()
                            .take(300)
                            .collect(),
                    )
                })
                .ok();
            (
                secs,
                vec![
                    o.get("opid").map(|v| v.to_string()),
                    o.get_str("ns").ok().map(str::to_owned),
                    o.get_str("op").ok().map(str::to_owned),
                    Some(format!("{secs}s")),
                    o.get_str("client")
                        .or_else(|_| o.get_str("desc"))
                        .ok()
                        .map(str::to_owned),
                    command,
                ],
            )
        })
        .collect();
    rows.sort_by(|a, b| b.0.total_cmp(&a.0));
    rows.truncate(20);
    Ok(super::overview::killable(
        table(
            &[
                "Op ID",
                "Namespace",
                "Op",
                "Running for",
                "Client",
                "Command",
            ],
            rows.into_iter().map(|r| r.1).collect(),
            Some("Other users' operations are hidden unless you have the inprog privilege."),
        ),
        0,
        false,
    ))
}

/// Stop one operation listed by `currentOp` (`killOp`). Writable sessions only.
pub async fn kill(c: &Client, id: &str) -> AppResult<Json> {
    let op = super::driver::op_id(id)?;
    let op = match op {
        super::driver::OpId::Number(n) => Bson::Int64(n as i64),
        super::driver::OpId::Sharded(s) => Bson::String(s),
    };
    c.database("admin")
        .run_command(doc! { "killOp": 1, "op": op })
        .await
        .map_err(mongo_err)?;
    Ok(json!({ "killed": true }))
}

// ---------- Inferred relationships ----------

fn normalise(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect::<String>()
        .to_ascii_lowercase()
}

/// The collection a reference-looking field points at, if one matches its name.
/// `user_id`, `userId`, `userIds`, `author.user_id` → `users` / `user`.
fn target_for<'a>(field: &str, collections: &'a [String]) -> Option<&'a str> {
    let last = field.rsplit('.').next().unwrap_or(field);
    let base = ["_ids", "Ids", "IDs", "_id", "Id", "ID"]
        .iter()
        .find_map(|suf| last.strip_suffix(suf))?;
    let base = normalise(base);
    if base.is_empty() {
        return None;
    }
    let mut wanted = vec![base.clone(), format!("{base}s"), format!("{base}es")];
    if let Some(stem) = base.strip_suffix('y') {
        wanted.push(format!("{stem}ies"));
    }
    collections
        .iter()
        .find(|c| wanted.contains(&normalise(c)))
        .map(String::as_str)
}

/// Values usable as a reference: ids, short strings, numbers.
fn ref_values(v: &Bson, out: &mut Vec<Bson>) {
    match v {
        Bson::ObjectId(_) | Bson::Int32(_) | Bson::Int64(_) | Bson::Binary(_) => {
            out.push(v.clone())
        }
        Bson::String(s) if s.len() <= 64 => out.push(v.clone()),
        Bson::Array(items) => items.iter().take(5).for_each(|i| ref_values(i, out)),
        _ => {}
    }
}

/// Field paths up to two levels deep, with the values found under each.
fn field_values(d: &Document, prefix: &str, depth: usize, out: &mut BTreeMap<String, Vec<Bson>>) {
    for (k, v) in d {
        let path = if prefix.is_empty() {
            k.clone()
        } else {
            format!("{prefix}.{k}")
        };
        if let Bson::Document(inner) = v {
            if depth < 2 {
                field_values(inner, &path, depth + 1, out);
            }
        } else {
            ref_values(v, out.entry(path).or_default());
        }
    }
}

/// `{ $ref: "users", $id: … }` anywhere in the document: an explicit reference.
fn dbrefs(d: &Document, prefix: &str, out: &mut HashSet<(String, String)>) {
    for (k, v) in d {
        let path = if prefix.is_empty() {
            k.clone()
        } else {
            format!("{prefix}.{k}")
        };
        if let Bson::Document(inner) = v {
            if let Ok(target) = inner.get_str("$ref") {
                out.insert((path, target.to_owned()));
            } else {
                dbrefs(inner, &path, out);
            }
        }
    }
}

pub async fn schema_graph(c: &Client, db: &str) -> AppResult<Json> {
    let mut names = collections(c, db).await?;
    let truncated = names.len() > MAX_TABLES;
    names.truncate(MAX_TABLES.min(100));
    let samples: Vec<(String, Vec<Document>)> = stream::iter(names.clone())
        .map(|name| async move {
            let docs = match c
                .database(db)
                .collection::<Document>(&name)
                .aggregate([doc! { "$sample": { "size": SAMPLE } }])
                .max_time(TIMEOUT)
                .await
            {
                Ok(cur) => cur.try_collect().await.unwrap_or_default(),
                Err(_) => Vec::new(),
            };
            (name, docs)
        })
        .buffered(PARALLEL)
        .collect()
        .await;

    let mut g = SchemaGraph {
        truncated: truncated || names.len() >= 100,
        ..SchemaGraph::default()
    };
    let mut candidates: Vec<(String, String, String, Vec<Bson>)> = Vec::new();
    for (name, docs) in &samples {
        let mut types = BTreeMap::new();
        let mut values = BTreeMap::new();
        let mut refs = HashSet::new();
        for d in docs {
            walk("", d, 0, &mut types);
            field_values(d, "", 0, &mut values);
            dbrefs(d, "", &mut refs);
        }
        let total = docs.len().max(1) as u32;
        let mut fields: Vec<_> = types.into_iter().collect();
        // _id first, then shallow before nested, then by name.
        fields.sort_by_key(|(p, _)| (p != "_id", p.matches('.').count(), p.clone()));
        for (path, ts) in fields {
            let seen: u32 = ts.values().sum();
            let ty = ts
                .iter()
                .max_by_key(|(_, n)| **n)
                .map_or("any", |(t, _)| *t);
            g.push_column(
                db,
                name,
                "table",
                GraphColumn {
                    pk: path == "_id",
                    nullable: seen < total,
                    name: path,
                    ty: ty.into(),
                },
            );
        }
        if docs.is_empty() {
            g.push_column(
                db,
                name,
                "table",
                GraphColumn {
                    name: "_id".into(),
                    ty: "objectId".into(),
                    pk: true,
                    nullable: false,
                },
            );
        }
        for (path, target) in refs {
            g.edges.push(edge(db, name, &path, &target, false));
        }
        for (path, vals) in values {
            if path == "_id" {
                continue;
            }
            if let Some(target) = target_for(&path, &names) {
                let mut vals = vals;
                vals.dedup();
                vals.truncate(5);
                if !vals.is_empty() {
                    candidates.push((name.clone(), path, target.to_owned(), vals));
                }
            }
        }
    }
    // Keep a guessed link only if some sampled value really is an _id there.
    let confirmed: Vec<_> = stream::iter(candidates)
        .map(|(from, path, target, vals)| async move {
            let hit = c
                .database(db)
                .collection::<Document>(&target)
                .find_one(doc! { "_id": { "$in": vals } })
                .projection(doc! { "_id": 1 })
                .max_time(TIMEOUT)
                .await
                .ok()
                .flatten()
                .is_some();
            hit.then_some((from, path, target))
        })
        .buffer_unordered(PARALLEL)
        .filter_map(|x| async { x })
        .collect()
        .await;
    for (from, path, target) in confirmed {
        g.edges.push(edge(db, &from, &path, &target, true));
    }
    g.edges
        .sort_by(|a, b| (&a.from_table, &a.name).cmp(&(&b.from_table, &b.name)));
    super::driver::to_json(g)
}

fn edge(db: &str, from: &str, path: &str, target: &str, inferred: bool) -> GraphEdge {
    GraphEdge {
        name: path.to_owned(),
        from_schema: db.to_owned(),
        from_table: from.to_owned(),
        from_columns: vec![path.to_owned()],
        to_schema: db.to_owned(),
        to_table: target.to_owned(),
        to_columns: vec!["_id".to_owned()],
        inferred,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn reference_fields_match_collection_names() {
        let colls = names(&["users", "order_items", "categories", "Address", "box"]);
        assert_eq!(target_for("user_id", &colls), Some("users"));
        assert_eq!(target_for("userId", &colls), Some("users"));
        assert_eq!(target_for("userIds", &colls), Some("users"));
        assert_eq!(target_for("author.user_id", &colls), Some("users"));
        assert_eq!(target_for("orderItemId", &colls), Some("order_items"));
        assert_eq!(target_for("category_id", &colls), Some("categories"));
        assert_eq!(target_for("addressId", &colls), Some("Address"));
        assert_eq!(target_for("boxId", &colls), Some("box"));
        assert_eq!(target_for("_id", &colls), None);
        assert_eq!(target_for("user", &colls), None);
        assert_eq!(target_for("shop_id", &colls), None);
    }

    #[test]
    fn prefix_indexes_are_redundant() {
        assert!(is_prefix(&doc! { "a": 1 }, &doc! { "a": 1, "b": 1 }));
        assert!(!is_prefix(&doc! { "a": -1 }, &doc! { "a": 1, "b": 1 }));
        assert!(!is_prefix(&doc! { "b": 1 }, &doc! { "a": 1, "b": 1 }));
        assert!(!is_prefix(&doc! { "a": 1 }, &doc! { "a": 1 }));
    }

    #[test]
    fn dbrefs_and_nested_values_are_found() {
        let d = doc! { "a": { "owner": { "$ref": "users", "$id": 1 } }, "meta": { "shopId": "s1", "deep": { "x": { "y": 1 } } } };
        let mut refs = HashSet::new();
        dbrefs(&d, "", &mut refs);
        assert!(refs.contains(&("a.owner".to_owned(), "users".to_owned())));
        let mut vals = BTreeMap::new();
        field_values(&d, "", 0, &mut vals);
        assert_eq!(vals["meta.shopId"], vec![Bson::String("s1".into())]);
        assert!(!vals.contains_key("meta.deep.x.y"), "stops two levels down");
    }
}
