//! Row edits from the table grid (update cells, delete rows, insert rows),
//! turned into SQL for any relational engine.
//!
//! Safety rules:
//! - The UI never sends SQL. It sends column names and text values; every column
//!   is checked against the catalog and quoted by the dialect.
//! - Values are bound parameters (cast to the column type where the dialect needs
//!   it); NULL is the only literal written into the statement.
//! - Updates and deletes address a row only by its full primary key, read from the
//!   catalog. Tables without one are refused.
//! - An engine runs a batch in one transaction and requires every update/delete to
//!   touch exactly one row; otherwise the whole batch is rolled back.

use std::collections::BTreeMap;

use serde::Deserialize;

use super::sqlgen::{Column, Dialect};
use crate::error::{AppError, AppResult};

/// Most edits accepted in one save.
pub const MAX_EDITS: usize = 500;

pub type Values = BTreeMap<String, Option<String>>;

#[derive(Deserialize, Debug)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Edit {
    Update { key: Values, set: Values },
    Delete { key: Values },
    Insert { values: Values },
}

#[derive(Debug, PartialEq)]
pub struct Planned {
    pub sql: String,
    pub params: Vec<String>,
    /// Must affect exactly one row (updates and deletes).
    pub one_row: bool,
}

#[derive(Default, serde::Serialize, Debug, PartialEq)]
pub struct Applied {
    pub updated: u64,
    pub deleted: u64,
    pub inserted: u64,
}

impl Applied {
    pub fn count(&mut self, e: &Edit) {
        match e {
            Edit::Update { .. } => self.updated += 1,
            Edit::Delete { .. } => self.deleted += 1,
            Edit::Insert { .. } => self.inserted += 1,
        }
    }
}

pub fn row_changed() -> AppError {
    AppError::Invalid("a row was changed or deleted by someone else; nothing was saved")
}

/// Check the batch size and that the table has a primary key.
pub fn check_batch(edits: &[Edit], pk: &[String]) -> AppResult<()> {
    if edits.is_empty() {
        return Err(AppError::Invalid("nothing to save"));
    }
    if edits.len() > MAX_EDITS {
        return Err(AppError::Invalid("too many changes at once (500 max)"));
    }
    let needs_key = edits.iter().any(|e| !matches!(e, Edit::Insert { .. }));
    if needs_key && pk.is_empty() {
        return Err(AppError::Invalid(
            "this table has no primary key, so rows can't be edited",
        ));
    }
    Ok(())
}

/// SQL for one edit on `table` (already qualified and quoted by the caller).
/// `insert_defaults` is the dialect's "insert a row of defaults" tail, e.g. `DEFAULT VALUES`.
pub fn plan(
    table: &str,
    cols: &[Column],
    pk: &[String],
    edit: &Edit,
    d: &dyn Dialect,
    insert_defaults: &str,
) -> AppResult<Planned> {
    let find = |name: &str| {
        cols.iter()
            .find(|c| c.name == name)
            .ok_or(AppError::Invalid("unknown column"))
    };
    let mut params: Vec<String> = Vec::new();
    let mut value = |col: &Column, v: &Option<String>| match v {
        None => "NULL".to_owned(),
        Some(v) => {
            params.push(v.clone());
            d.typed(&d.placeholder(params.len()), &col.ty)
        }
    };

    // Exactly the primary-key columns, none NULL.
    let key_sql = |key: &Values, value: &mut dyn FnMut(&Column, &Option<String>) -> String| {
        if key.len() != pk.len() || !pk.iter().all(|k| key.contains_key(k)) {
            return Err(AppError::Invalid(
                "rows are addressed by their full primary key",
            ));
        }
        let mut conds = Vec::new();
        for k in pk {
            let v = &key[k];
            if v.is_none() {
                return Err(AppError::Invalid("primary key value missing"));
            }
            let col = find(k)?;
            conds.push(format!("{} = {}", d.quote(&col.name), value(col, v)));
        }
        Ok(conds.join(" AND "))
    };

    let planned = match edit {
        Edit::Update { key, set } => {
            if set.is_empty() {
                return Err(AppError::Invalid("nothing to update"));
            }
            let mut sets = Vec::new();
            for (name, v) in set {
                let col = find(name)?;
                sets.push(format!("{} = {}", d.quote(&col.name), value(col, v)));
            }
            let sets = sets.join(", ");
            let cond = key_sql(key, &mut value)?;
            (format!("UPDATE {table} SET {sets} WHERE {cond}"), true)
        }
        Edit::Delete { key } => {
            let cond = key_sql(key, &mut value)?;
            (format!("DELETE FROM {table} WHERE {cond}"), true)
        }
        Edit::Insert { values } => {
            if values.is_empty() {
                (format!("INSERT INTO {table} {insert_defaults}"), false)
            } else {
                let mut names = Vec::new();
                let mut vals = Vec::new();
                for (name, v) in values {
                    let col = find(name)?;
                    names.push(d.quote(&col.name));
                    vals.push(value(col, v));
                }
                (
                    format!(
                        "INSERT INTO {table} ({}) VALUES ({})",
                        names.join(", "),
                        vals.join(", ")
                    ),
                    false,
                )
            }
        }
    };
    Ok(Planned {
        sql: planned.0,
        params,
        one_row: planned.1,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct Pg;
    impl Dialect for Pg {
        fn quote(&self, i: &str) -> String {
            format!("\"{}\"", i.replace('"', "\"\""))
        }
        fn placeholder(&self, n: usize) -> String {
            format!("${n}")
        }
        fn typed(&self, p: &str, ty: &str) -> String {
            format!("{p}::text::{ty}")
        }
        fn as_text(&self, i: &str) -> String {
            i.into()
        }
        fn contains(&self, _: &str, _: &str) -> String {
            String::new()
        }
    }

    fn cols() -> Vec<Column> {
        [("id", "integer"), ("name", "text"), ("note", "text")]
            .into_iter()
            .map(|(n, t)| Column {
                name: n.into(),
                ty: t.into(),
            })
            .collect()
    }
    fn edit(v: serde_json::Value) -> Edit {
        serde_json::from_value(v).unwrap()
    }
    fn run(v: serde_json::Value) -> AppResult<Planned> {
        plan(
            "\"public\".\"t\"",
            &cols(),
            &["id".into()],
            &edit(v),
            &Pg,
            "DEFAULT VALUES",
        )
    }

    #[test]
    fn update_binds_values_and_writes_null_as_literal() {
        let p = run(json!({ "kind": "update", "key": { "id": "7" }, "set": { "name": "x'); drop table t; --", "note": null } })).unwrap();
        assert_eq!(
            p.sql,
            "UPDATE \"public\".\"t\" SET \"name\" = $1::text::text, \"note\" = NULL WHERE \"id\" = $2::text::integer"
        );
        assert_eq!(
            p.params,
            vec!["x'); drop table t; --".to_owned(), "7".to_owned()]
        );
        assert!(p.one_row);
    }

    #[test]
    fn delete_and_insert() {
        let p = run(json!({ "kind": "delete", "key": { "id": "1" } })).unwrap();
        assert_eq!(
            p.sql,
            "DELETE FROM \"public\".\"t\" WHERE \"id\" = $1::text::integer"
        );
        let p = run(json!({ "kind": "insert", "values": { "name": "a", "note": null } })).unwrap();
        assert_eq!(
            p.sql,
            "INSERT INTO \"public\".\"t\" (\"name\", \"note\") VALUES ($1::text::text, NULL)"
        );
        assert!(!p.one_row);
        let p = run(json!({ "kind": "insert", "values": {} })).unwrap();
        assert_eq!(p.sql, "INSERT INTO \"public\".\"t\" DEFAULT VALUES");
    }

    #[test]
    fn rejects_unknown_columns_and_partial_or_wrong_keys() {
        for bad in [
            json!({ "kind": "update", "key": { "id": "1" }, "set": { "nope": "x" } }),
            json!({ "kind": "update", "key": { "id": "1" }, "set": { "name\" = 1; --": "x" } }),
            json!({ "kind": "update", "key": { "name": "a" }, "set": { "note": "x" } }),
            json!({ "kind": "update", "key": { "id": "1", "name": "a" }, "set": { "note": "x" } }),
            json!({ "kind": "update", "key": {}, "set": { "note": "x" } }),
            json!({ "kind": "update", "key": { "id": null }, "set": { "note": "x" } }),
            json!({ "kind": "update", "key": { "id": "1" }, "set": {} }),
            json!({ "kind": "delete", "key": { "name": "a" } }),
            json!({ "kind": "insert", "values": { "nope": "x" } }),
        ] {
            assert!(run(bad.clone()).is_err(), "{bad}");
        }
    }

    #[test]
    fn batch_rules() {
        let del = || edit(json!({ "kind": "delete", "key": { "id": "1" } }));
        let ins = || edit(json!({ "kind": "insert", "values": {} }));
        assert!(check_batch(&[], &["id".into()]).is_err());
        assert!(check_batch(&[del()], &[]).is_err(), "no primary key");
        assert!(check_batch(&[ins()], &[]).is_ok(), "inserts need no key");
        let many: Vec<Edit> = (0..=MAX_EDITS).map(|_| ins()).collect();
        assert!(check_batch(&many, &["id".into()]).is_err());
    }
}
