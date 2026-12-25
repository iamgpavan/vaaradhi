//! The contract every database engine implements. Sessions talk only to
//! `dyn Driver`; nothing outside `engine` needs to know which engine it is.
//!
//! Adding an engine: implement `Driver` in its own module, add a `Profile`
//! engine variant, and register it in `engine::connect`. The shared contract
//! tests (`engine::contract`) must pass for it.

use async_trait::async_trait;
use futures_util::future::LocalBoxFuture;
use serde::de::DeserializeOwned;
use serde_json::Value as Json;

use super::Secrets;
use crate::error::{AppError, AppResult};
pub use crate::row_reader::Data as ImportData;
pub use crate::row_writer::Sink;

/// A live, connected database. Runs inside the session's single-threaded
/// `LocalSet`, so implementations need not be `Send`.
#[async_trait(?Send)]
pub trait Driver {
    /// Human-readable server version, e.g. "PostgreSQL 16.10".
    fn server(&self) -> &str;

    /// Database currently in use, if the engine has that notion.
    fn database(&self) -> Option<String>;

    /// Why `query` is destructive and needs explicit confirmation, if it is.
    /// Only consulted on write-capable connections.
    fn danger(&self, query: &str) -> Option<&'static str>;

    /// How to stop the operation that is about to run.
    fn canceller(&self) -> Canceller;

    /// Handle one engine-specific request (`{"op": "...", ...}`).
    ///
    /// Read-only enforcement for the engine lives here. The session applies the
    /// `danger` guard to `query` requests only, so any other op that runs
    /// free-form user text must check `danger` itself.
    async fn call(&mut self, op: Json) -> AppResult<Json>;

    /// Switch database. `secrets` are fresh from the Keychain for engines that
    /// must reconnect to do so.
    async fn use_database(&mut self, _name: &str, _secrets: Option<Secrets>) -> AppResult<Json> {
        Err(AppError::Invalid("pick a database in the sidebar"))
    }

    /// Stream every row of an export request (`exportQuery`, `exportTable`,
    /// `exportFind`) into `sink`, stopping when it says it is full.
    ///
    /// Exports never write, whatever the profile allows: each engine runs them
    /// read-only (a read-only transaction, a read-only statement, or a find).
    async fn export(&mut self, _op: Json, _sink: &Sink) -> AppResult<()> {
        Err(unsupported())
    }

    /// Write every record of `data` into a table or collection (`importRows`).
    /// Writable sessions only. SQL engines do it in one transaction.
    async fn import(&mut self, _op: Json, _data: &ImportData) -> AppResult<Json> {
        Err(unsupported())
    }
}

/// An operation id from the Overview's active list, validated before it reaches
/// the server: a plain number, or a sharded MongoDB id like `"shard01:1234"`.
#[derive(Debug, PartialEq)]
pub enum OpId {
    Number(u64),
    Sharded(String),
}

pub fn op_id(id: &str) -> AppResult<OpId> {
    let id = id.trim().trim_matches('"');
    if let Ok(n) = id.parse::<u64>() {
        return Ok(OpId::Number(n));
    }
    let valid = id.split_once(':').is_some_and(|(shard, n)| {
        !shard.is_empty()
            && shard.len() <= 128
            && shard
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "_.-".contains(c))
            && !n.is_empty()
            && n.chars().all(|c| c.is_ascii_digit())
    });
    if valid {
        Ok(OpId::Sharded(id.to_owned()))
    } else {
        Err(AppError::Invalid("not an operation id"))
    }
}

/// Stopping other sessions' work changes the server, so read-only sessions refuse it.
pub fn kill_allowed(read_only: bool) -> AppResult<()> {
    if read_only {
        Err(AppError::Invalid(
            "read-only connection: unlock writes to stop queries",
        ))
    } else {
        Ok(())
    }
}

/// Imports change data, so read-only sessions refuse them.
pub fn import_allowed(read_only: bool) -> AppResult<()> {
    if read_only {
        Err(AppError::Invalid(
            "read-only connection: unlock writes to import",
        ))
    } else {
        Ok(())
    }
}

/// Target of an import into a relational table.
#[derive(serde::Deserialize)]
pub struct ImportTable {
    pub schema: String,
    pub table: String,
}

/// Check the mapped columns exist in the table (from the catalog) and are distinct.
pub fn check_import_columns(mapped: &[String], table: &[super::sqlgen::Column]) -> AppResult<()> {
    if mapped.is_empty() {
        return Err(AppError::Invalid("map at least one column"));
    }
    let mut seen = std::collections::HashSet::new();
    for m in mapped {
        if !table.iter().any(|c| &c.name == m) {
            return Err(AppError::Invalid("a mapped column is not in the table"));
        }
        if !seen.insert(m) {
            return Err(AppError::Invalid("a column is mapped twice"));
        }
    }
    Ok(())
}

/// Export requests shared by the relational engines. No row limit applies.
#[derive(serde::Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum SqlExport {
    ExportQuery {
        text: String,
        #[serde(default)]
        params: Option<Vec<super::params::Param>>,
    },
    ExportTable {
        #[serde(flatten)]
        query: super::sqlgen::RowsQuery,
    },
}

pub type StopOnServer = Box<dyn FnOnce() -> LocalBoxFuture<'static, AppResult<()>>>;

/// Cancellation strategy for one in-flight operation.
pub enum Canceller {
    /// Ask the server to stop; the running call then returns its own error.
    Server(StopOnServer),
    /// Interrupt locally; the connection stays usable.
    Interrupt(Box<dyn FnOnce()>),
    /// Drop the running future. `breaks_session` when the wire protocol may be
    /// left mid-reply, so the connection can no longer be trusted.
    Abort { breaks_session: bool },
}

pub fn unsupported() -> AppError {
    AppError::Invalid("operation not supported for this database")
}

/// Parse a request into the engine's own operation type.
pub fn parse_op<T: DeserializeOwned>(op: Json) -> AppResult<T> {
    serde_json::from_value(op).map_err(|e| {
        if e.to_string().starts_with("unknown variant") {
            unsupported()
        } else {
            AppError::Invalid("malformed request")
        }
    })
}

pub fn to_json<T: serde::Serialize>(v: T) -> AppResult<Json> {
    Ok(serde_json::to_value(v)?)
}

/// Requests shared by the relational engines.
#[derive(serde::Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum SqlOp {
    Browse {
        path: Vec<String>,
    },
    Query {
        text: String,
        /// Rows to return, up to [`super::MAX_QUERY_ROWS`]; default [`super::MAX_ROWS`].
        #[serde(default, rename = "maxRows")]
        max_rows: Option<u32>,
        /// Values for `:name` / `$1` / `?` placeholders; one statement only when set.
        #[serde(default)]
        params: Option<Vec<super::params::Param>>,
    },
    TableRows {
        #[serde(flatten)]
        query: super::sqlgen::RowsQuery,
    },
    TableStructure {
        schema: String,
        table: String,
    },
    Completions,
    Databases,
    /// Server and database snapshot, as display-ready sections.
    Overview,
    /// Tables, columns and foreign keys of one schema, for the ER diagram.
    SchemaGraph {
        schema: String,
    },
    /// Staged grid changes (update cells, delete and insert rows), saved in one transaction.
    ApplyEdits {
        schema: String,
        table: String,
        edits: Vec<super::edits::Edit>,
    },
    /// Effective schema search order for unqualified names (Postgres).
    SearchPath,
    /// Set the session's schema search order; each schema must exist (Postgres).
    SetSearchPath {
        schemas: Vec<String>,
    },
    /// Stop a query listed in the Overview (`terminate`: close its connection too).
    KillOperation {
        id: String,
        #[serde(default)]
        terminate: bool,
    },
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn operation_ids_are_numbers_or_sharded_ids_only() {
        assert_eq!(op_id("123").unwrap(), OpId::Number(123));
        assert_eq!(op_id("\"7\"").unwrap(), OpId::Number(7));
        assert_eq!(
            op_id("\"shard-01:42\"").unwrap(),
            OpId::Sharded("shard-01:42".into())
        );
        for bad in [
            "",
            "1; drop table t",
            "-1",
            "1 or 1=1",
            "a:b",
            ":1",
            "x:1;",
            "1.5",
        ] {
            assert!(op_id(bad).is_err(), "{bad}");
        }
        assert!(kill_allowed(true).is_err());
        assert!(kill_allowed(false).is_ok());
    }

    #[test]
    fn unknown_ops_are_unsupported_and_bad_fields_are_malformed() {
        let err = parse_op::<SqlOp>(json!({ "op": "redisInfo" }))
            .err()
            .unwrap();
        assert!(err.to_string().contains("not supported"), "{err}");
        let err = parse_op::<SqlOp>(json!({ "op": "browse", "path": 5 }))
            .err()
            .unwrap();
        assert_eq!(err.to_string(), "malformed request");
        assert!(matches!(
            parse_op::<SqlOp>(json!({ "op": "browse", "path": ["main"] })),
            Ok(SqlOp::Browse { .. })
        ));
    }
}
