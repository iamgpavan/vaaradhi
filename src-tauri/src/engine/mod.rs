//! Database engines. Each engine implements `driver::Driver`; `connect` is the
//! only place that maps a profile's engine to its driver. Everything runs inside
//! a single-threaded `LocalSet` owned by a session (see `session`), so futures
//! need not be `Send`.

pub mod danger;
pub mod driver;
pub mod edits;
pub mod graph;
pub mod mongo;
pub mod mongo_edits;
pub mod mongo_meta;
pub mod mysql_db;
pub mod mysql_meta;
pub mod overview;
pub mod params;
pub mod pg;
pub mod pg_overview;
pub mod pg_table;
pub mod redis;
pub mod redis_edits;
pub mod redis_live;
pub mod redis_overview;
pub mod sqlgen;
pub mod sqlite;
pub mod sqlite_overview;

use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpStream;
use zeroize::Zeroizing;

use crate::error::{AppError, AppResult};
use crate::profiles::{Engine, Profile, TlsMode};
use crate::tls;
use crate::tunnel::{SshSecrets, Tunnel};

/// Connect to the profile's database. `tunnel` is the server's shared SSH tunnel.
pub async fn connect(
    p: &Profile,
    s: &Secrets,
    tunnel: Option<Arc<Tunnel>>,
) -> AppResult<Box<dyn driver::Driver>> {
    if p.ssh.is_some() && tunnel.is_none() {
        return Err(AppError::Invalid("SSH tunnel missing"));
    }
    let t = tunnel.as_deref();
    Ok(match p.engine {
        Engine::Postgres => Box::new(pg::PgDriver::connect(p, s, tunnel.clone()).await?),
        Engine::Mysql => Box::new(mysql_db::MysqlDriver::connect(p, s, t).await?),
        Engine::Sqlite => Box::new(sqlite::SqliteDriver::open(p).await?),
        Engine::Redis => Box::new(redis::RedisDriver::connect(p, s, t).await?),
        Engine::Mongo => Box::new(mongo::MongoDriver::connect(p, s, t).await?),
    })
}

pub const TIMEOUT: Duration = Duration::from_secs(10);
/// Hard cap on rows/documents/items returned to the UI per call.
pub const MAX_ROWS: usize = 1000;
/// Most rows a query may ask for ("Load up to 50,000").
pub const MAX_QUERY_ROWS: usize = 50_000;

/// Row limit for a `query` request.
pub fn query_limit(max_rows: Option<u32>) -> usize {
    max_rows.map_or(MAX_ROWS, |n| (n as usize).clamp(1, MAX_QUERY_ROWS))
}
/// Cells longer than this are truncated before crossing IPC.
pub const MAX_CELL: usize = 10_000;

pub trait Io: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Io for T {}
pub type BoxIo = Box<dyn Io>;

pub struct Secrets {
    pub db_password: Option<Zeroizing<String>>,
    pub ssh: SshSecrets,
}

/// A node in the object tree (schema, table, column, database, collection…).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Node {
    pub name: String,
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub leaf: bool,
    /// Planner's row estimate for tables (shown as a hint; may be stale).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rows: Option<i64>,
}

pub fn conn_err(context: &str, e: impl std::fmt::Display) -> AppError {
    AppError::Connection(format!("{context}: {e}"))
}

/// Defence in depth: never let a secret echo back through a driver error. Every
/// message-carrying variant is cleaned, and each secret is also matched in its
/// URL-encoded form (connection strings echo it that way).
pub fn scrub(e: AppError, s: &Secrets) -> AppError {
    let clean = |mut msg: String| {
        for secret in [&s.db_password, &s.ssh.password, &s.ssh.key_passphrase]
            .into_iter()
            .flatten()
            .filter(|secret| !secret.is_empty())
        {
            msg = msg.replace(secret.as_str(), "••••");
            let encoded = url_encode(secret);
            if encoded != secret.as_str() {
                msg = msg.replace(&encoded, "••••");
            }
        }
        msg
    };
    match e {
        AppError::Connection(m) => AppError::Connection(clean(m)),
        AppError::Ssh(m) => AppError::Ssh(clean(m)),
        AppError::Disconnected(m) => AppError::Disconnected(clean(m)),
        e => e,
    }
}

/// Percent-encode everything but RFC 3986 unreserved characters, as URL
/// userinfo encoders do.
fn url_encode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                (b as char).to_string()
            }
            b => format!("%{b:02X}"),
        })
        .collect()
}

pub fn clip(mut s: String) -> String {
    if s.len() > MAX_CELL {
        let mut cut = MAX_CELL;
        while !s.is_char_boundary(cut) {
            cut -= 1;
        }
        s.truncate(cut);
        s.push('…');
    }
    s
}

pub async fn raw(p: &Profile, tunnel: Option<&Tunnel>) -> AppResult<BoxIo> {
    match tunnel {
        Some(t) => Ok(Box::new(t.stream(&p.host, p.port).await?)),
        None => {
            let s = tokio::time::timeout(TIMEOUT, TcpStream::connect((p.host.as_str(), p.port)))
                .await
                .map_err(|_| AppError::Timeout)?
                .map_err(|e| conn_err("could not reach host", e))?;
            Ok(Box::new(s))
        }
    }
}

pub fn client_tls(p: &Profile) -> AppResult<rustls::ClientConfig> {
    Ok(match (p.tls, p.ca_file.as_deref()) {
        (TlsMode::VerifyFull, Some(ca)) => tls::verified_with_ca(ca.as_ref())?,
        (TlsMode::VerifyFull, None) => tls::verified(),
        _ => tls::unverified(),
    })
}

#[cfg(test)]
mod scrub_tests {
    use super::*;
    use zeroize::Zeroizing;

    #[test]
    fn scrubs_every_message_variant_and_url_encoded_secrets() {
        let s = Secrets {
            db_password: Some(Zeroizing::new("p@ss w/rd".into())),
            ssh: crate::tunnel::SshSecrets {
                password: None,
                key_passphrase: None,
            },
        };
        for e in [
            AppError::Connection("auth failed for p@ss w/rd".into()),
            AppError::Ssh("bad p@ss w/rd".into()),
            AppError::Disconnected("mongodb://u:p%40ss%20w%2Frd@h closed".into()),
        ] {
            let msg = scrub(e, &s).to_string();
            assert!(!msg.contains("p@ss") && !msg.contains("p%40ss"), "{msg}");
            assert!(msg.contains("••••"), "{msg}");
        }
    }
}
