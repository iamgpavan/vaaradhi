//! Document edits from the Mongo views (set/unset fields, delete, insert).
//!
//! Safety rules:
//! - Only writable sessions (the driver refuses read-only and locked production ones).
//! - No free-form commands: the UI sends an `_id`, field paths and extended-JSON
//!   values. Paths are validated (no `$` segments, never `_id`), values parsed as BSON.
//! - Compare-and-set: every changed field must still hold the value it had when the
//!   document was loaded (or still be missing), so a concurrent change matches
//!   nothing and is reported instead of being overwritten.
//! - A batch is one transaction where the server supports it (replica set, Atlas,
//!   sharded). On a standalone server edits run in order and stop at the first
//!   problem; the result says how many were saved.

use mongodb::bson::{Bson, Document, doc};
use mongodb::{Client, ClientSession, Collection};
use serde::Deserialize;
use serde_json::{Map, Value as Json, json};

use super::mongo::mongo_err;
use crate::error::{AppError, AppResult};

pub const MAX_EDITS: usize = 500;

#[derive(Deserialize, Debug)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum MongoEdit {
    Update {
        id: Json,
        #[serde(default)]
        set: Map<String, Json>,
        #[serde(default)]
        unset: Vec<String>,
        /// Values of the changed fields as loaded.
        #[serde(default)]
        expect: Map<String, Json>,
        /// Changed fields that did not exist when loaded.
        #[serde(default)]
        missing: Vec<String>,
    },
    Delete {
        id: Json,
    },
    Insert {
        doc: Json,
    },
}

/// One validated write.
#[derive(Debug, PartialEq)]
pub enum Planned {
    Update { filter: Document, update: Document },
    Delete { filter: Document },
    Insert { doc: Document },
}

fn bson(v: &Json) -> AppResult<Bson> {
    Bson::try_from(v.clone()).map_err(|_| AppError::Invalid("a value is not valid extended JSON"))
}

/// Field path safe to use as a key in `$set`/`$unset`/filters.
fn check_path(p: &str) -> AppResult<()> {
    let bad = p.is_empty()
        || p.len() > 512
        || p == "_id"
        || p.starts_with("_id.")
        || p.split('.').any(|s| s.is_empty() || s.starts_with('$'));
    if bad {
        return Err(AppError::Invalid(
            "invalid field name (empty, $-prefixed, or _id)",
        ));
    }
    Ok(())
}

pub fn plan(edit: &MongoEdit) -> AppResult<Planned> {
    match edit {
        MongoEdit::Update {
            id,
            set,
            unset,
            expect,
            missing,
        } => {
            if set.is_empty() && unset.is_empty() {
                return Err(AppError::Invalid("nothing to update"));
            }
            let mut filter = doc! { "_id": bson(id)? };
            let mut sets = Document::new();
            for (k, v) in set {
                check_path(k)?;
                sets.insert(k, bson(v)?);
            }
            let mut unsets = Document::new();
            for k in unset {
                check_path(k)?;
                if sets.contains_key(k) {
                    return Err(AppError::Invalid("a field is both set and removed"));
                }
                unsets.insert(k, "");
            }
            for (k, v) in expect {
                check_path(k)?;
                filter.insert(k, doc! { "$eq": bson(v)? });
            }
            for k in missing {
                check_path(k)?;
                filter.insert(k, doc! { "$exists": false });
            }
            let mut update = Document::new();
            if !sets.is_empty() {
                update.insert("$set", sets);
            }
            if !unsets.is_empty() {
                update.insert("$unset", unsets);
            }
            Ok(Planned::Update { filter, update })
        }
        MongoEdit::Delete { id } => Ok(Planned::Delete {
            filter: doc! { "_id": bson(id)? },
        }),
        MongoEdit::Insert { doc } => match bson(doc)? {
            Bson::Document(d) => {
                if d.keys().any(|k| k.is_empty() || k.starts_with('$')) {
                    return Err(AppError::Invalid(
                        "invalid field name (empty or $-prefixed)",
                    ));
                }
                Ok(Planned::Insert { doc: d })
            }
            _ => Err(AppError::Invalid("a new document must be an object")),
        },
    }
}

fn changed() -> AppError {
    AppError::Invalid("a document was changed or deleted by someone else since it was loaded")
}

/// Whether the server can run multi-document transactions.
async fn supports_transactions(c: &Client) -> bool {
    match c.database("admin").run_command(doc! { "hello": 1 }).await {
        Ok(h) => h.contains_key("setName") || h.get_str("msg").ok() == Some("isdbgrid"),
        Err(_) => false,
    }
}

async fn run_one(
    coll: &Collection<Document>,
    p: &Planned,
    session: Option<&mut ClientSession>,
) -> AppResult<()> {
    let ok = match (p, session) {
        (Planned::Update { filter, update }, Some(s)) => {
            coll.update_one(filter.clone(), update.clone())
                .session(s)
                .await
                .map_err(mongo_err)?
                .matched_count
                == 1
        }
        (Planned::Update { filter, update }, None) => {
            coll.update_one(filter.clone(), update.clone())
                .await
                .map_err(mongo_err)?
                .matched_count
                == 1
        }
        (Planned::Delete { filter }, Some(s)) => {
            coll.delete_one(filter.clone())
                .session(s)
                .await
                .map_err(mongo_err)?
                .deleted_count
                == 1
        }
        (Planned::Delete { filter }, None) => {
            coll.delete_one(filter.clone())
                .await
                .map_err(mongo_err)?
                .deleted_count
                == 1
        }
        (Planned::Insert { doc }, Some(s)) => {
            coll.insert_one(doc.clone())
                .session(s)
                .await
                .map_err(mongo_err)?;
            true
        }
        (Planned::Insert { doc }, None) => {
            coll.insert_one(doc.clone()).await.map_err(mongo_err)?;
            true
        }
    };
    if ok { Ok(()) } else { Err(changed()) }
}

fn counts(edits: &[MongoEdit]) -> (u64, u64, u64) {
    let mut c = (0, 0, 0);
    for e in edits {
        match e {
            MongoEdit::Update { .. } => c.0 += 1,
            MongoEdit::Delete { .. } => c.1 += 1,
            MongoEdit::Insert { .. } => c.2 += 1,
        }
    }
    c
}

pub async fn apply(
    c: &Client,
    read_only: bool,
    db: &str,
    collection: &str,
    edits: &[MongoEdit],
) -> AppResult<Json> {
    if read_only {
        return Err(AppError::Invalid("read-only connection"));
    }
    if edits.is_empty() {
        return Err(AppError::Invalid("nothing to save"));
    }
    if edits.len() > MAX_EDITS {
        return Err(AppError::Invalid("too many changes at once (500 max)"));
    }
    let plans = edits.iter().map(plan).collect::<AppResult<Vec<_>>>()?;
    let coll = c.database(db).collection::<Document>(collection);

    if supports_transactions(c).await {
        let mut s = c.start_session().await.map_err(mongo_err)?;
        s.start_transaction().await.map_err(mongo_err)?;
        for p in &plans {
            if let Err(e) = run_one(&coll, p, Some(&mut s)).await {
                let _ = s.abort_transaction().await;
                return Err(e);
            }
        }
        s.commit_transaction().await.map_err(mongo_err)?;
        let (u, d, i) = counts(edits);
        return Ok(json!({ "updated": u, "deleted": d, "inserted": i, "atomic": true }));
    }

    // Standalone: in order, stop at the first failure and say what was saved.
    for (n, p) in plans.iter().enumerate() {
        if let Err(e) = run_one(&coll, p, None).await {
            if n == 0 {
                return Err(e);
            }
            let (u, d, i) = counts(&edits[..n]);
            return Ok(
                json!({ "updated": u, "deleted": d, "inserted": i, "atomic": false, "saved": n, "error": e.to_string() }),
            );
        }
    }
    let (u, d, i) = counts(edits);
    Ok(json!({ "updated": u, "deleted": d, "inserted": i, "atomic": false, "saved": edits.len() }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn e(v: Json) -> MongoEdit {
        serde_json::from_value(v).unwrap()
    }

    #[test]
    fn update_filter_checks_loaded_values() {
        let p = plan(&e(json!({
            "kind": "update", "id": { "$oid": "5f8702f9c1723edc6ce280f0" },
            "set": { "employer_id": 127, "a.b": "x" }, "unset": ["old"],
            "expect": { "employer_id": 126, "old": "v" }, "missing": ["a.b"],
        })))
        .unwrap();
        let Planned::Update { filter, update } = p else {
            panic!()
        };
        assert_eq!(
            filter.get_object_id("_id").unwrap().to_hex(),
            "5f8702f9c1723edc6ce280f0"
        );
        assert_eq!(
            filter.get_document("employer_id").unwrap(),
            &doc! { "$eq": 126 }
        );
        assert_eq!(
            filter.get_document("a.b").unwrap(),
            &doc! { "$exists": false }
        );
        assert_eq!(
            update,
            doc! { "$set": { "employer_id": 127, "a.b": "x" }, "$unset": { "old": "" } }
        );
    }

    #[test]
    fn refuses_bad_paths_ids_and_shapes() {
        for bad in [
            json!({ "kind": "update", "id": 1, "set": { "_id": 2 } }),
            json!({ "kind": "update", "id": 1, "set": { "$where": "1" } }),
            json!({ "kind": "update", "id": 1, "set": { "a.$x": 1 } }),
            json!({ "kind": "update", "id": 1, "set": { "a..b": 1 } }),
            json!({ "kind": "update", "id": 1, "unset": ["_id.x"] }),
            json!({ "kind": "update", "id": 1, "set": { "a": 1 }, "unset": ["a"] }),
            json!({ "kind": "update", "id": 1 }),
            json!({ "kind": "update", "id": 1, "set": { "a": 1 }, "expect": { "$or": [] } }),
            json!({ "kind": "insert", "doc": [1] }),
            json!({ "kind": "insert", "doc": { "$set": { "a": 1 } } }),
        ] {
            assert!(plan(&e(bad.clone())).is_err(), "{bad}");
        }
        assert!(
            plan(&e(
                json!({ "kind": "insert", "doc": { "a": { "$date": "2024-01-02T00:00:00Z" } } })
            ))
            .is_ok()
        );
    }
}
