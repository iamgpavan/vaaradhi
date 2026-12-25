//! Redis via a minimal RESP2 client, so TLS SNI stays correct through SSH tunnels.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use async_trait::async_trait;
use rustls::pki_types::ServerName;
use serde::{Deserialize, Serialize};
use serde_json::{Value as Json, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use zeroize::Zeroizing;

use super::driver::{Canceller, Driver, parse_op};
use super::{BoxIo, MAX_ROWS, Secrets, TIMEOUT, client_tls, clip, conn_err, raw};
use crate::error::{AppError, AppResult};
use crate::profiles::{Profile, TlsMode};
use crate::tunnel::Tunnel;

#[derive(Debug)]
pub enum Resp {
    Simple(String),
    Error(String),
    Int(i64),
    Bulk(Option<Vec<u8>>),
    Array(Option<Vec<Resp>>),
}

impl Resp {
    pub(super) fn text(&self) -> Option<String> {
        match self {
            Resp::Simple(s) => Some(s.clone()),
            Resp::Bulk(Some(b)) => Some(String::from_utf8_lossy(b).into_owned()),
            Resp::Int(i) => Some(i.to_string()),
            _ => None,
        }
    }

    pub(super) fn into_array(self) -> Vec<Resp> {
        match self {
            Resp::Array(Some(v)) => v,
            _ => Vec::new(),
        }
    }

    fn to_json(&self) -> Json {
        match self {
            Resp::Simple(s) => json!(s),
            Resp::Error(e) => json!({ "error": e }),
            Resp::Int(i) => json!(i),
            Resp::Bulk(None) | Resp::Array(None) => Json::Null,
            Resp::Bulk(Some(b)) => json!(clip(String::from_utf8_lossy(b).into_owned())),
            Resp::Array(Some(v)) => {
                Json::Array(v.iter().take(MAX_ROWS).map(Resp::to_json).collect())
            }
        }
    }
}

pub struct Conn {
    io: BufReader<BoxIo>,
}

/// Largest bulk string accepted: Redis's own `proto-max-bulk-len` default.
const MAX_BULK: u64 = 512 << 20;
/// Deepest array nesting accepted; real replies nest a few levels.
const MAX_DEPTH: usize = 64;
/// Most bytes one reply may hold in total (bulks, lines and per-item overhead),
/// so a hostile server cannot declare a huge array of large bulks.
const MAX_REPLY: u64 = 1 << 30;
/// Longest type line (`+OK`, `-ERR …`, `$5`, …).
const MAX_LINE: u64 = 1 << 20;

pub async fn connect(p: &Profile, s: &Secrets, tunnel: Option<&Tunnel>) -> AppResult<Conn> {
    let stream = raw(p, tunnel).await?;
    let stream: BoxIo = if matches!(p.tls, TlsMode::Disable) {
        stream
    } else {
        let name = ServerName::try_from(p.host.clone())
            .map_err(|_| AppError::Invalid("invalid host name for TLS"))?;
        let connector = tokio_rustls::TlsConnector::from(Arc::new(client_tls(p)?));
        Box::new(
            connector
                .connect(name, stream)
                .await
                .map_err(|e| conn_err("TLS handshake failed", e))?,
        )
    };
    let mut conn = Conn {
        io: BufReader::new(stream),
    };
    if let Some(pw) = &s.db_password {
        let reply = match &p.username {
            Some(u) => conn.call(&["AUTH", u, pw]).await?,
            None => conn.call(&["AUTH", pw]).await?,
        };
        if let Resp::Error(e) = reply {
            return Err(AppError::Connection(format!("Redis: {e}")));
        }
    }
    if let Some(db) = &p.database {
        select(&mut conn, db).await?;
    }
    Ok(conn)
}

pub async fn select(c: &mut Conn, db: &str) -> AppResult<()> {
    let index: u16 = db
        .trim()
        .parse()
        .map_err(|_| AppError::Invalid("Redis database must be a number"))?;
    ok(c.call(&["SELECT", &index.to_string()]).await?)?;
    Ok(())
}

/// Database indexes with key counts. Managed Redis often blocks CONFIG; assume 16 then.
pub async fn databases(c: &mut Conn, current: &str) -> AppResult<Json> {
    let count = match c.call(&["CONFIG", "GET", "databases"]).await? {
        Resp::Array(Some(v)) => v
            .get(1)
            .and_then(Resp::text)
            .and_then(|n| n.parse::<u16>().ok()),
        _ => None,
    }
    .unwrap_or(16);
    // Key counts are optional: restricted users may not run INFO.
    let keyspace = match c.call(&["INFO", "keyspace"]).await? {
        Resp::Error(_) => String::new(),
        r => r.text().unwrap_or_default(),
    };
    let keys_in = |i: u16| {
        keyspace.lines().find_map(|l| {
            let rest = l.strip_prefix(&format!("db{i}:keys="))?;
            rest.split(',').next()?.parse::<u64>().ok()
        })
    };
    let list: Vec<Json> = (0..count)
        .filter_map(|i| {
            let keys = keys_in(i);
            // Show the first 16 always; beyond that only non-empty databases.
            (i < 16 || keys.is_some() || i.to_string() == current).then(|| {
                json!({ "name": i.to_string(), "keys": keys.unwrap_or(0), "current": i.to_string() == current })
            })
        })
        .collect();
    Ok(Json::Array(list))
}

fn io_err(e: std::io::Error) -> AppError {
    AppError::Disconnected(format!("Redis: {e}"))
}

impl Conn {
    async fn send(&mut self, args: &[&str]) -> AppResult<()> {
        let mut out = Zeroizing::new(format!("*{}\r\n", args.len()));
        for a in args {
            out.push_str(&format!("${}\r\n{a}\r\n", a.len()));
        }
        self.io
            .get_mut()
            .write_all(out.as_bytes())
            .await
            .map_err(io_err)
    }

    async fn read(&mut self) -> AppResult<Resp> {
        let mut budget = MAX_REPLY;
        self.read_nested(0, &mut budget).await
    }

    /// Decode one reply. Everything here comes from the server (or whoever sits on
    /// the path), so sizes are bounded: an allocation failure or stack overflow
    /// would abort the whole app, which `panic = "unwind"` cannot contain.
    fn read_nested<'a>(
        &'a mut self,
        depth: usize,
        budget: &'a mut u64,
    ) -> Pin<Box<dyn Future<Output = AppResult<Resp>> + 'a>> {
        Box::pin(async move {
            let bad = || AppError::Connection("Redis: unexpected reply".into());
            let too_large = || AppError::Connection("Redis: reply too large".into());
            if depth > MAX_DEPTH {
                return Err(AppError::Connection(
                    "Redis: reply nested too deeply".into(),
                ));
            }
            let mut line = String::new();
            tokio::time::timeout(
                TIMEOUT * 3,
                (&mut self.io).take(MAX_LINE).read_line(&mut line),
            )
            .await
            .map_err(|_| AppError::Timeout)?
            .map_err(io_err)?;
            if line.is_empty() {
                // EOF: the server (or the link) closed the connection.
                return Err(AppError::Disconnected("Redis: connection closed".into()));
            }
            if line.len() as u64 >= MAX_LINE && !line.ends_with('\n') {
                return Err(AppError::Connection("Redis: reply line too long".into()));
            }
            let cost = line.len() as u64 + std::mem::size_of::<Resp>() as u64;
            *budget = budget.checked_sub(cost).ok_or_else(too_large)?;
            let line = line.trim_end_matches(['\r', '\n']);
            // Split after the first character, not the first byte: a hostile reply
            // may start with a multi-byte character.
            let split = line.chars().next().map_or(0, char::len_utf8);
            let (kind, rest) = line.split_at(split);
            Ok(match kind {
                "+" => Resp::Simple(rest.to_owned()),
                "-" => Resp::Error(rest.to_owned()),
                ":" => Resp::Int(rest.parse().map_err(|_| bad())?),
                "$" => {
                    let len: i64 = rest.parse().map_err(|_| bad())?;
                    if len < 0 {
                        Resp::Bulk(None)
                    } else {
                        let len = len as u64;
                        if len > MAX_BULK {
                            return Err(too_large());
                        }
                        *budget = budget.checked_sub(len).ok_or_else(too_large)?;
                        // Grow with the data actually received, never up front. A
                        // server that stalls mid-body must not hang the session:
                        // allow the usual wait plus one second per MiB.
                        let wait = TIMEOUT * 3 + std::time::Duration::from_secs(len >> 20);
                        let mut buf = Vec::with_capacity(len.min(64 << 10) as usize + 2);
                        tokio::time::timeout(
                            wait,
                            (&mut self.io).take(len + 2).read_to_end(&mut buf),
                        )
                        .await
                        .map_err(|_| AppError::Timeout)?
                        .map_err(io_err)?;
                        if buf.len() as u64 != len + 2 {
                            return Err(AppError::Disconnected("Redis: reply cut short".into()));
                        }
                        buf.truncate(len as usize);
                        Resp::Bulk(Some(buf))
                    }
                }
                "*" => {
                    let len: i64 = rest.parse().map_err(|_| bad())?;
                    if len < 0 {
                        Resp::Array(None)
                    } else {
                        let mut items = Vec::with_capacity(len.min(1024) as usize);
                        for _ in 0..len {
                            items.push(self.read_nested(depth + 1, budget).await?);
                        }
                        Resp::Array(Some(items))
                    }
                }
                _ => return Err(bad()),
            })
        })
    }

    pub async fn call(&mut self, args: &[&str]) -> AppResult<Resp> {
        self.send(args).await?;
        self.io.get_mut().flush().await.map_err(io_err)?;
        self.read().await
    }

    /// Send one command without waiting for its reply (Pub/Sub, pipelined setup).
    pub(super) async fn submit(&mut self, args: &[&str]) -> AppResult<()> {
        self.send(args).await?;
        self.io.get_mut().flush().await.map_err(io_err)
    }

    /// Next reply off the wire, for connections that receive pushed messages.
    pub(super) async fn reply(&mut self) -> AppResult<Resp> {
        self.read().await
    }

    /// Wait up to `wait` for a reply to start arriving. Cancel-safe: nothing is
    /// consumed, so a timeout never leaves the RESP stream mid-message.
    pub(super) async fn readable(&mut self, wait: std::time::Duration) -> AppResult<bool> {
        match tokio::time::timeout(wait, self.io.fill_buf()).await {
            Err(_) => Ok(false),
            Ok(Err(e)) => Err(io_err(e)),
            Ok(Ok([])) => Err(AppError::Disconnected("Redis: connection closed".into())),
            Ok(Ok(_)) => Ok(true),
        }
    }

    /// Send many commands, then read all replies (one round trip).
    pub(super) async fn pipeline(&mut self, cmds: &[Vec<&str>]) -> AppResult<Vec<Resp>> {
        for c in cmds {
            self.send(c).await?;
        }
        self.io.get_mut().flush().await.map_err(io_err)?;
        let mut out = Vec::with_capacity(cmds.len());
        for _ in cmds {
            out.push(self.read().await?);
        }
        Ok(out)
    }
}

pub(super) fn ok(r: Resp) -> AppResult<Resp> {
    match r {
        Resp::Error(e) => Err(AppError::Connection(e)),
        r => Ok(r),
    }
}

/// Restricted ACL users (e.g. managed Redis) are often denied INFO.
fn is_noperm(e: &str) -> bool {
    e.starts_with("NOPERM")
}

pub async fn version(c: &mut Conn) -> AppResult<String> {
    let info = match c.call(&["INFO", "server"]).await? {
        Resp::Error(e) if is_noperm(&e) => {
            // Still prove the session works; PING may itself be restricted, which is fine.
            if let Resp::Error(e) = c.call(&["PING"]).await?
                && !is_noperm(&e)
            {
                return Err(AppError::Connection(format!("Redis: {e}")));
            }
            return Ok("Redis (version hidden by ACL)".into());
        }
        r => ok(r)?.text().unwrap_or_default(),
    };
    let v = info
        .lines()
        .find_map(|l| {
            l.strip_prefix("redis_version:")
                .or_else(|| l.strip_prefix("valkey_version:"))
        })
        .unwrap_or("unknown")
        .trim()
        .to_owned();
    Ok(format!("Redis {v}"))
}

#[derive(Serialize)]
pub struct KeyInfo {
    key: String,
    #[serde(rename = "type")]
    kind: String,
    ttl: i64,
}

const KEY_TYPES: &[&str] = &["string", "list", "set", "zset", "hash", "stream"];

pub async fn scan(
    c: &mut Conn,
    pattern: &str,
    cursor: &str,
    kind: Option<&str>,
) -> AppResult<Json> {
    let pattern = if pattern.is_empty() { "*" } else { pattern };
    let mut args = vec!["SCAN", cursor, "MATCH", pattern, "COUNT", "500"];
    if let Some(k) = kind.filter(|k| !k.is_empty()) {
        if !KEY_TYPES.contains(&k) {
            return Err(AppError::Invalid("unknown Redis type"));
        }
        args.extend(["TYPE", k]); // Redis 6+
    }
    let mut parts = ok(c.call(&args).await?)?.into_array();
    if parts.len() != 2 {
        return Err(AppError::Connection("Redis: bad SCAN reply".into()));
    }
    let keys: Vec<String> = parts
        .pop()
        .unwrap()
        .into_array()
        .iter()
        .filter_map(Resp::text)
        .collect();
    let next = parts.pop().unwrap().text().unwrap_or_else(|| "0".into());

    let cmds: Vec<Vec<&str>> = keys
        .iter()
        .flat_map(|k| [vec!["TYPE", k.as_str()], vec!["PTTL", k.as_str()]])
        .collect();
    let replies = c.pipeline(&cmds).await?;
    let infos: Vec<KeyInfo> = keys
        .into_iter()
        .zip(replies.chunks(2))
        .map(|(key, r)| KeyInfo {
            key,
            kind: r[0].text().unwrap_or_default(),
            ttl: match r[1] {
                Resp::Int(ms) => ms,
                _ => -1,
            },
        })
        .collect();
    Ok(json!({ "cursor": next, "keys": infos }))
}

pub async fn get_key(c: &mut Conn, key: &str) -> AppResult<Json> {
    let kind = ok(c.call(&["TYPE", key]).await?)?
        .text()
        .unwrap_or_default();
    let ttl = match c.call(&["PTTL", key]).await? {
        Resp::Int(ms) => ms,
        _ => -1,
    };
    let mut next_cursor: Option<String> = None;
    let (value, size) = match kind.as_str() {
        "string" => {
            let r = c
                .pipeline(&[vec!["GETRANGE", key, "0", "262143"], vec!["STRLEN", key]])
                .await?;
            (r[0].to_json(), r[1].to_json())
        }
        "hash" | "list" | "set" | "zset" | "stream" => {
            let size_cmd = match kind.as_str() {
                "hash" => "HLEN",
                "list" => "LLEN",
                "set" => "SCARD",
                "zset" => "ZCARD",
                _ => "XLEN",
            };
            let size = c.call(&[size_cmd, key]).await?.to_json();
            let (items, next) = page(c, key, &kind, None).await?;
            let value = if kind == "stream" {
                let groups = match c.call(&["XINFO", "GROUPS", key]).await? {
                    Resp::Array(Some(gs)) => Json::Array(gs.iter().map(flat_map).collect()),
                    _ => Json::Array(vec![]),
                };
                json!({ "entries": items, "groups": groups })
            } else {
                items
            };
            next_cursor = next;
            (value, size)
        }
        "none" => return Err(AppError::Invalid("key no longer exists")),
        _ => (Json::Null, Json::Null),
    };
    // Managed Redis may disable MEMORY; treat it as optional.
    let memory = match c.call(&["MEMORY", "USAGE", key]).await? {
        Resp::Int(n) => Some(n),
        _ => None,
    };
    Ok(
        json!({ "key": key, "type": kind, "ttl": ttl, "size": size, "memory": memory, "value": value, "next": next_cursor }),
    )
}

/// Members per page of a hash, set, sorted set or list; entries per stream page.
const PAGE: usize = 500;
const STREAM_PAGE: usize = 200;

/// One page of a collection key, from `cursor` (None = the start). Returns the items
/// in the same shape as `get_key`'s value and the cursor of the next page, if any:
/// a SCAN cursor (hash, set), an offset (list, zset) or the last entry id (stream).
/// A hash or set can end with an empty page (SCAN may return a non-zero cursor
/// after its last element); an empty page never has a next cursor.
/// Read-only commands only.
pub async fn page(
    c: &mut Conn,
    key: &str,
    kind: &str,
    cursor: Option<&str>,
) -> AppResult<(Json, Option<String>)> {
    match kind {
        "hash" | "set" => {
            let cmd = if kind == "hash" { "HSCAN" } else { "SSCAN" };
            let mut cur = cursor.unwrap_or("0").to_owned();
            let mut flat: Vec<Resp> = Vec::new();
            // COUNT is only a hint: keep scanning until a page is full or the scan ends.
            loop {
                let mut parts = ok(c.call(&[cmd, key, &cur, "COUNT", "500"]).await?)?.into_array();
                if parts.len() != 2 {
                    return Err(AppError::Connection("Redis: bad SCAN reply".into()));
                }
                flat.extend(parts.pop().unwrap().into_array());
                cur = parts.pop().unwrap().text().unwrap_or_else(|| "0".into());
                let items = if kind == "set" {
                    flat.len()
                } else {
                    flat.len() / 2
                };
                if cur == "0" || items >= PAGE {
                    break;
                }
            }
            let items = if kind == "set" {
                Json::Array(flat.iter().map(Resp::to_json).collect())
            } else {
                Json::Array(
                    flat.chunks(2)
                        .map(|p| json!([p[0].to_json(), p.get(1).map(Resp::to_json)]))
                        .collect(),
                )
            };
            Ok((items, (cur != "0").then_some(cur)))
        }
        "zset" => {
            // By rank (lowest score first), as before; ZSCAN would lose the order.
            let from: usize = cursor
                .map_or(Ok(0), str::parse)
                .map_err(|_| AppError::Invalid("bad offset"))?;
            let (a, b) = (from.to_string(), (from + PAGE).to_string());
            let flat = ok(c.call(&["ZRANGE", key, &a, &b, "WITHSCORES"]).await?)?.into_array();
            let more = flat.len() / 2 > PAGE;
            let items = Json::Array(
                flat.chunks(2)
                    .take(PAGE)
                    .map(|p| json!([p[0].to_json(), p.get(1).map(Resp::to_json)]))
                    .collect(),
            );
            Ok((items, more.then(|| (from + PAGE).to_string())))
        }
        "list" => {
            let from: usize = cursor
                .map_or(Ok(0), str::parse)
                .map_err(|_| AppError::Invalid("bad list offset"))?;
            let (a, b) = (from.to_string(), (from + PAGE).to_string());
            // One extra item tells whether another page follows.
            let mut items = ok(c.call(&["LRANGE", key, &a, &b]).await?)?.into_array();
            let more = items.len() > PAGE;
            items.truncate(PAGE);
            let items = Json::Array(items.iter().map(Resp::to_json).collect());
            Ok((items, more.then(|| (from + PAGE).to_string())))
        }
        "stream" => {
            // Newest first; the next page starts just before the last id shown (exclusive, Redis 6.2+).
            let end = cursor.map_or_else(|| "+".to_owned(), |id| format!("({id}"));
            let count = (STREAM_PAGE + 1).to_string();
            let mut entries = ok(c
                .call(&["XREVRANGE", key, &end, "-", "COUNT", &count])
                .await?)?
            .into_array();
            let more = entries.len() > STREAM_PAGE;
            entries.truncate(STREAM_PAGE);
            let last = entries.last().and_then(|e| match e {
                Resp::Array(Some(parts)) => parts.first().and_then(Resp::text),
                _ => None,
            });
            let items = Json::Array(entries.iter().map(Resp::to_json).collect());
            Ok((items, if more { last } else { None }))
        }
        _ => Err(AppError::Invalid("this key type has no pages")),
    }
}

/// `[k1, v1, k2, v2…]` reply → JSON object (XINFO, SLOWLOG-style replies).
fn flat_map(r: &Resp) -> Json {
    match r {
        Resp::Array(Some(items)) => {
            let mut m = serde_json::Map::new();
            for pair in items.chunks(2) {
                if let (Some(k), Some(v)) = (pair[0].text(), pair.get(1)) {
                    m.insert(k, v.to_json());
                }
            }
            Json::Object(m)
        }
        other => other.to_json(),
    }
}

/// INFO, parsed into sections.
pub async fn info(c: &mut Conn) -> AppResult<Json> {
    info_sections(c, false).await
}

/// `all` adds sections plain INFO omits (commandstats, latencystats); servers
/// that do not know `INFO all` get the default set.
pub async fn info_sections(c: &mut Conn, all: bool) -> AppResult<Json> {
    let reply = match c
        .call(if all {
            &["INFO", "all"][..]
        } else {
            &["INFO"][..]
        })
        .await?
    {
        Resp::Error(e) if all && !is_noperm(&e) => c.call(&["INFO"]).await?,
        r => r,
    };
    let text = match reply {
        Resp::Error(e) if is_noperm(&e) => {
            return Err(AppError::Connection(
                "This Redis user is not allowed to run INFO, so server details are unavailable."
                    .into(),
            ));
        }
        r => ok(r)?.text().unwrap_or_default(),
    };
    let mut sections = serde_json::Map::new();
    let mut current = String::from("misc");
    for line in text.lines() {
        if let Some(name) = line.strip_prefix("# ") {
            current = name.trim().to_lowercase();
        } else if let Some((k, v)) = line.split_once(':') {
            let entry = sections
                .entry(current.clone())
                .or_insert_with(|| Json::Object(Default::default()));
            if let Json::Object(m) = entry {
                m.insert(k.to_owned(), Json::String(v.trim().to_owned()));
            }
        }
    }
    Ok(Json::Object(sections))
}

/// Value of a `CONFIG GET <name>` reply as a number. `None` when CONFIG is
/// blocked or renamed (common on managed Redis) or the setting is unknown.
fn config_number(reply: &Resp) -> Option<i64> {
    match reply {
        Resp::Array(Some(v)) => v.get(1).and_then(Resp::text)?.trim().parse().ok(),
        _ => None,
    }
}

/// Slow log settings (read-only CONFIG GET). Fields are null when not readable.
pub async fn slowlog_config(c: &mut Conn) -> AppResult<Json> {
    let slower = config_number(
        &c.call(&["CONFIG", "GET", "slowlog-log-slower-than"])
            .await?,
    );
    let max_len = config_number(&c.call(&["CONFIG", "GET", "slowlog-max-len"]).await?);
    Ok(json!({ "slowerThanMicros": slower, "maxLen": max_len }))
}

/// Latest slow commands. Arguments are clipped; they can contain data.
pub async fn slowlog(c: &mut Conn) -> AppResult<Json> {
    let reply = ok(c.call(&["SLOWLOG", "GET", "64"]).await?)?;
    let entries: Vec<Json> = reply
        .into_array()
        .into_iter()
        .map(|e| {
            let f = e.into_array();
            let int = |i: usize| match f.get(i) {
                Some(Resp::Int(n)) => *n,
                _ => 0,
            };
            let args: Vec<String> = match f.get(3) {
                Some(Resp::Array(Some(a))) => {
                    a.iter().filter_map(Resp::text).map(clip).take(16).collect()
                }
                _ => vec![],
            };
            json!({
                "id": int(0),
                "at": int(1),
                "micros": int(2),
                "command": args.join(" "),
                "client": f.get(4).and_then(Resp::text),
            })
        })
        .collect();
    Ok(Json::Array(entries))
}

/// Commands allowed on read-only connections.
const READ_ONLY: &[&str] = &[
    "BITCOUNT",
    "BITPOS",
    "DBSIZE",
    "DUMP",
    "EXISTS",
    "GEODIST",
    "GEOHASH",
    "GEOPOS",
    "GEOSEARCH",
    "GET",
    "GETBIT",
    "GETRANGE",
    "HEXISTS",
    "HGET",
    "HGETALL",
    "HKEYS",
    "HLEN",
    "HMGET",
    "HRANDFIELD",
    "HSCAN",
    "HSTRLEN",
    "HVALS",
    "INFO",
    "LINDEX",
    "LLEN",
    "LPOS",
    "LRANGE",
    "MGET",
    "OBJECT",
    "PFCOUNT",
    "PING",
    "PTTL",
    "RANDOMKEY",
    "SCAN",
    "SCARD",
    "SDIFF",
    "SINTER",
    "SISMEMBER",
    "SMEMBERS",
    "SMISMEMBER",
    "SRANDMEMBER",
    "SSCAN",
    "STRLEN",
    "SUNION",
    "TIME",
    "TTL",
    "TYPE",
    "XINFO",
    "XLEN",
    "XPENDING",
    "XRANGE",
    "XREVRANGE",
    "ZCARD",
    "ZCOUNT",
    "ZLEXCOUNT",
    "ZMSCORE",
    "ZRANDMEMBER",
    "ZRANGE",
    "ZRANGEBYLEX",
    "ZRANGEBYSCORE",
    "ZRANK",
    "ZREVRANGE",
    "ZREVRANGEBYSCORE",
    "ZREVRANK",
    "ZSCAN",
    "ZSCORE",
    "MEMORY",
    "JSON.GET",
    "JSON.TYPE",
    "JSON.STRLEN",
    "JSON.ARRLEN",
    "JSON.OBJKEYS",
];

/// Never allowed: they block the server or this connection.
const BLOCKED: &[(&str, &str)] = &[
    (
        "KEYS",
        "KEYS blocks the server; use the key browser (SCAN) instead",
    ),
    ("MONITOR", "MONITOR is not supported"),
    ("SUBSCRIBE", "use the Pub/Sub tab to subscribe"),
    ("PSUBSCRIBE", "use the Pub/Sub tab to subscribe"),
    ("SSUBSCRIBE", "sharded Pub/Sub is not supported"),
    ("AUTH", "use the connection settings to authenticate"),
    ("HELLO", "HELLO is not supported"),
    ("SELECT", "use the database picker (⌘K) to switch databases"),
    // Each console line is one request and one reply; these would leave the
    // connection mid-transaction, silent, replicating or closed.
    (
        "MULTI",
        "transactions (MULTI/EXEC) are not supported in the console",
    ),
    (
        "EXEC",
        "transactions (MULTI/EXEC) are not supported in the console",
    ),
    (
        "DISCARD",
        "transactions (MULTI/EXEC) are not supported in the console",
    ),
    ("WATCH", "WATCH is not supported in the console"),
    ("UNWATCH", "WATCH is not supported in the console"),
    ("QUIT", "use Disconnect to close the connection"),
    ("RESET", "RESET is not supported"),
    ("SYNC", "replication commands are not supported"),
    ("PSYNC", "replication commands are not supported"),
    ("WAIT", "WAIT blocks the connection"),
    ("WAITAOF", "WAITAOF blocks the connection"),
];

/// `CLIENT` subcommands that change how this connection exchanges replies.
const BLOCKED_CLIENT: &[&str] = &["REPLY", "TRACKING", "CACHING"];

pub async fn command(c: &mut Conn, text: &str, read_only: bool) -> AppResult<Json> {
    let args = tokenize(text)?;
    let Some(first) = args.first() else {
        return Err(AppError::Invalid("nothing to run"));
    };
    let name = first.to_ascii_uppercase();
    if let Some((_, why)) = BLOCKED.iter().find(|(n, _)| *n == name) {
        return Err(AppError::Connection((*why).into()));
    }
    if name.starts_with('B')
        && [
            "BLPOP",
            "BRPOP",
            "BLMOVE",
            "BZPOPMIN",
            "BZPOPMAX",
            "BLMPOP",
            "BZMPOP",
            "BRPOPLPUSH",
        ]
        .contains(&name.as_str())
    {
        return Err(AppError::Connection(
            "blocking commands are not supported".into(),
        ));
    }
    let sub = args.get(1).map(|a| a.to_ascii_uppercase());
    if name == "CLIENT" && sub.as_deref().is_some_and(|s| BLOCKED_CLIENT.contains(&s)) {
        return Err(AppError::Connection(format!(
            "CLIENT {} is not supported in the console",
            sub.unwrap_or_default()
        )));
    }
    if matches!(name.as_str(), "XREAD" | "XREADGROUP")
        && args.iter().any(|a| a.eq_ignore_ascii_case("BLOCK"))
    {
        return Err(AppError::Connection(
            "blocking reads are not supported; use the stream's Live tail".into(),
        ));
    }
    if read_only && !READ_ONLY.contains(&name.as_str()) {
        return Err(AppError::Connection(format!(
            "{name} is not allowed on a read-only connection"
        )));
    }
    if read_only
        && name == "MEMORY"
        && args
            .get(1)
            .is_some_and(|a| !a.eq_ignore_ascii_case("USAGE"))
    {
        return Err(AppError::Connection(
            "only MEMORY USAGE is allowed on a read-only connection".into(),
        ));
    }
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let reply = c.call(&refs).await?;
    if let Resp::Error(e) = &reply {
        return Err(AppError::Connection(e.clone()));
    }
    Ok(reply.to_json())
}

/// Split a command line like redis-cli: whitespace-separated, with "double" and 'single' quotes.
pub fn tokenize(s: &str) -> AppResult<Vec<String>> {
    let mut out = Vec::new();
    let mut chars = s.trim().chars().peekable();
    while let Some(&c) = chars.peek() {
        if c.is_whitespace() {
            chars.next();
            continue;
        }
        let mut cur = String::new();
        if c == '"' || c == '\'' {
            chars.next();
            let mut closed = false;
            while let Some(ch) = chars.next() {
                match ch {
                    '\\' if c == '"' => match chars.next() {
                        Some('n') => cur.push('\n'),
                        Some('t') => cur.push('\t'),
                        Some(o) => cur.push(o),
                        None => break,
                    },
                    ch if ch == c => {
                        closed = true;
                        break;
                    }
                    ch => cur.push(ch),
                }
            }
            if !closed {
                return Err(AppError::Invalid("unbalanced quotes"));
            }
        } else {
            while let Some(&ch) = chars.peek() {
                if ch.is_whitespace() {
                    break;
                }
                cur.push(ch);
                chars.next();
            }
        }
        out.push(cur);
    }
    Ok(out)
}

pub struct RedisDriver {
    conn: Conn,
    read_only: bool,
    server: String,
    db: String,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
enum RedisOp {
    Scan {
        pattern: String,
        cursor: String,
        #[serde(default)]
        kind: Option<String>,
    },
    GetKey {
        key: String,
    },
    /// The next page of a collection key (see [`page`]).
    KeyPage {
        key: String,
        kind: String,
        cursor: String,
    },
    Query {
        text: String,
    },
    Databases,
    RedisInfo {
        #[serde(default)]
        all: bool,
    },
    RedisSlowlog,
    RedisSlowlogConfig,
    Overview,
    /// One structured change to one key (see `redis_edits`).
    RedisEdit {
        key: String,
        #[serde(flatten)]
        action: super::redis_edits::Action,
    },
}

impl RedisDriver {
    pub async fn connect(p: &Profile, s: &Secrets, tunnel: Option<&Tunnel>) -> AppResult<Self> {
        let mut conn = connect(p, s, tunnel).await?;
        let server = version(&mut conn).await?;
        Ok(Self {
            conn,
            read_only: p.read_only,
            server,
            db: p.database.clone().unwrap_or_else(|| "0".into()),
        })
    }
}

#[async_trait(?Send)]
impl Driver for RedisDriver {
    fn server(&self) -> &str {
        &self.server
    }

    fn database(&self) -> Option<String> {
        Some(self.db.clone())
    }

    fn danger(&self, query: &str) -> Option<&'static str> {
        let cmd = tokenize(query).ok()?.first()?.to_ascii_uppercase();
        super::danger::redis_danger(&cmd)
    }

    /// An aborted reply leaves the RESP stream mid-message.
    fn canceller(&self) -> Canceller {
        Canceller::Abort {
            breaks_session: true,
        }
    }

    async fn call(&mut self, op: Json) -> AppResult<Json> {
        let c = &mut self.conn;
        match parse_op(op)? {
            RedisOp::Scan {
                pattern,
                cursor,
                kind,
            } => scan(c, &pattern, &cursor, kind.as_deref()).await,
            RedisOp::GetKey { key } => get_key(c, &key).await,
            RedisOp::KeyPage { key, kind, cursor } => {
                let (items, next) = page(c, &key, &kind, Some(&cursor)).await?;
                Ok(json!({ "items": items, "next": next }))
            }
            RedisOp::Query { text } => {
                Ok(json!({ "reply": command(c, &text, self.read_only).await? }))
            }
            RedisOp::Databases => databases(c, &self.db).await,
            RedisOp::RedisInfo { all } => info_sections(c, all).await,
            RedisOp::RedisSlowlog => slowlog(c).await,
            RedisOp::RedisSlowlogConfig => slowlog_config(c).await,
            RedisOp::Overview => super::redis_overview::overview(c).await,
            RedisOp::RedisEdit { key, action } => {
                super::redis_edits::apply(c, self.read_only, &key, &action).await
            }
        }
    }

    async fn use_database(&mut self, name: &str, _: Option<Secrets>) -> AppResult<Json> {
        select(&mut self.conn, name).await?;
        self.db = name.to_owned();
        Ok(json!({ "database": name }))
    }
}

#[cfg(test)]
mod hostile_reply_tests {
    //! Replies a malicious server (or an attacker on a `require`-mode link) could
    //! send. Each must end in an error, never an abort, hang or huge allocation.
    use super::*;

    async fn decode(bytes: Vec<u8>) -> AppResult<Resp> {
        let (mut server, client) = tokio::io::duplex(1 << 16);
        let mut c = Conn {
            io: BufReader::new(Box::new(client)),
        };
        tokio::spawn(async move {
            let _ = server.write_all(&bytes).await;
            let _ = server.shutdown().await;
        });
        c.read().await
    }

    fn msg(r: AppResult<Resp>) -> String {
        r.expect_err("must be refused").to_string()
    }

    #[tokio::test]
    async fn huge_bulk_length_is_refused_without_allocating() {
        assert!(msg(decode(b"$99999999999\r\n".to_vec()).await).contains("too large"));
    }

    #[tokio::test]
    async fn deep_nesting_is_refused() {
        let deep = b"*1\r\n".repeat(100_000);
        assert!(msg(decode(deep).await).contains("nested too deeply"));
    }

    #[tokio::test]
    async fn endless_line_is_refused() {
        let mut long = vec![b'+'];
        long.extend(std::iter::repeat_n(b'a', 2 << 20));
        assert!(msg(decode(long).await).contains("line too long"));
    }

    #[tokio::test]
    async fn multibyte_first_character_is_an_error_not_a_panic() {
        assert!(msg(decode("é1\r\n".as_bytes().to_vec()).await).contains("unexpected reply"));
    }

    #[tokio::test]
    async fn closed_connection_is_reported_as_disconnected() {
        assert!(matches!(
            decode(Vec::new()).await,
            Err(AppError::Disconnected(_))
        ));
    }

    #[tokio::test]
    async fn truncated_bulk_is_an_error() {
        assert!(decode(b"$10\r\nabc".to_vec()).await.is_err());
    }

    #[tokio::test]
    async fn total_reply_size_is_bounded_across_items() {
        let (mut server, client) = tokio::io::duplex(1 << 16);
        let mut c = Conn {
            io: BufReader::new(Box::new(client)),
        };
        server.write_all(b"*3\r\n$100\r\n").await.unwrap();
        server.write_all(&[b'x'; 102]).await.unwrap();
        server.write_all(b"$100\r\n").await.unwrap();
        // Room for the array header and one bulk, not a second one.
        let mut budget = 200;
        let r = c.read_nested(0, &mut budget).await;
        assert!(msg(r).contains("too large"));
    }

    #[tokio::test(start_paused = true)]
    async fn stalled_bulk_body_times_out() {
        let (mut server, client) = tokio::io::duplex(1 << 16);
        let mut c = Conn {
            io: BufReader::new(Box::new(client)),
        };
        server.write_all(b"$100\r\nabc").await.unwrap();
        // `server` stays open: the body never completes.
        assert!(matches!(c.read().await, Err(AppError::Timeout)));
        drop(server);
    }

    #[tokio::test]
    async fn normal_nested_reply_still_decodes() {
        let r = decode(b"*2\r\n$3\r\nfoo\r\n*1\r\n:42\r\n".to_vec())
            .await
            .unwrap();
        let Resp::Array(Some(items)) = r else {
            panic!("array expected")
        };
        assert_eq!(items.len(), 2);
    }

    /// Seeded random streams stitched from RESP fragments: decoding must always
    /// finish with a value or an error. Change SEED to explore; failures reproduce.
    #[tokio::test]
    async fn random_streams_never_panic_or_hang() {
        const SEED: u64 = 0x005E_ED0F_5AFE;
        const PARTS: &[&[u8]] = &[
            b"*",
            b"$",
            b"+",
            b"-",
            b":",
            b"\r\n",
            b"-1",
            b"0",
            b"3",
            b"99999999999999",
            b"-99999",
            b"abc",
            b"\xff\xfe",
            b"*1\r\n",
            b"$3\r\nfoo\r\n",
            b"\n",
            b"\r",
        ];
        let mut x = SEED;
        let mut next = move || {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            x
        };
        for _ in 0..5_000 {
            let n = (next() % 24) as usize;
            let bytes: Vec<u8> = (0..n)
                .flat_map(|_| PARTS[(next() as usize) % PARTS.len()].iter().copied())
                .collect();
            let done = tokio::time::timeout(std::time::Duration::from_secs(5), decode(bytes)).await;
            assert!(done.is_ok(), "decoder hung");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Resp, config_number, tokenize};

    #[test]
    fn reads_config_numbers_and_tolerates_blocked_config() {
        let bulk = |s: &str| Resp::Bulk(Some(s.as_bytes().to_vec()));
        let reply = Resp::Array(Some(vec![bulk("slowlog-log-slower-than"), bulk("10000")]));
        assert_eq!(config_number(&reply), Some(10000));
        // Renamed/blocked CONFIG on managed Redis, or an unknown setting.
        assert_eq!(
            config_number(&Resp::Error("ERR unknown command 'CONFIG'".into())),
            None
        );
        assert_eq!(config_number(&Resp::Array(Some(vec![]))), None);
        assert_eq!(config_number(&Resp::Array(None)), None);
    }

    #[tokio::test]
    async fn console_refuses_commands_that_break_the_connection() {
        let (_server, client) = tokio::io::duplex(64);
        let mut c = super::Conn {
            io: tokio::io::BufReader::new(Box::new(client)),
        };
        for cmd in [
            "MULTI",
            "exec",
            "QUIT",
            "RESET",
            "PSYNC ? -1",
            "WAIT 0 0",
            "CLIENT REPLY OFF",
            "client tracking on",
            "XREAD BLOCK 0 STREAMS s $",
            "XREADGROUP GROUP g c block 0 STREAMS s >",
        ] {
            assert!(super::command(&mut c, cmd, false).await.is_err(), "{cmd}");
        }
    }

    #[test]
    fn tokenizes_like_redis_cli() {
        assert_eq!(tokenize("GET a").unwrap(), ["GET", "a"]);
        assert_eq!(
            tokenize(r#"SET k "hello world""#).unwrap(),
            ["SET", "k", "hello world"]
        );
        assert_eq!(
            tokenize("HGET 'my key' f").unwrap(),
            ["HGET", "my key", "f"]
        );
        assert_eq!(tokenize(r#"SET k "a\"b""#).unwrap(), ["SET", "k", "a\"b"]);
        assert!(tokenize(r#"GET "oops"#).is_err());
    }
}

#[cfg(test)]
mod paging_tests {
    //! `page()` against scripted SCAN replies, so the cursor edge cases run
    //! without a live Redis.
    use super::*;
    use tokio::io::DuplexStream;

    fn bulk(s: &str) -> String {
        format!("${}\r\n{s}\r\n", s.len())
    }

    /// A SCAN reply: next cursor and a flat list of elements.
    fn scan_reply(cursor: &str, elems: &[String]) -> String {
        let mut out = format!("*2\r\n{}*{}\r\n", bulk(cursor), elems.len());
        for e in elems {
            out.push_str(&bulk(e));
        }
        out
    }

    fn pairs(n: usize) -> Vec<String> {
        (0..n)
            .flat_map(|i| [format!("f{i}"), format!("v{i}")])
            .collect()
    }

    /// A connection whose server side already holds `replies`, in order.
    async fn scripted(replies: &[String]) -> (Conn, DuplexStream) {
        let (mut server, client) = tokio::io::duplex(1 << 20);
        for r in replies {
            server.write_all(r.as_bytes()).await.unwrap();
        }
        let c = Conn {
            io: BufReader::new(Box::new(client)),
        };
        (c, server)
    }

    /// Commands the client sent, as RESP text.
    async fn sent(c: Conn, mut server: DuplexStream) -> String {
        drop(c);
        let mut buf = String::new();
        server.read_to_string(&mut buf).await.unwrap();
        buf
    }

    #[tokio::test]
    async fn a_full_page_can_be_followed_by_an_empty_last_page() {
        let (mut c, server) =
            scripted(&[scan_reply("7", &pairs(PAGE)), scan_reply("0", &[])]).await;

        let (items, next) = page(&mut c, "h", "hash", None).await.unwrap();
        assert_eq!(items.as_array().unwrap().len(), PAGE);
        assert_eq!(items[0], json!(["f0", "v0"]));
        assert_eq!(next.as_deref(), Some("7"));

        let (items, next) = page(&mut c, "h", "hash", Some("7")).await.unwrap();
        assert!(items.as_array().unwrap().is_empty());
        assert_eq!(next, None, "an empty page must be the last one");

        let wire = sent(c, server).await;
        assert!(wire.contains(&format!("{}{}{}", bulk("h"), bulk("7"), bulk("COUNT"))));
    }

    #[tokio::test]
    async fn empty_replies_mid_scan_are_skipped_not_returned_as_pages() {
        let (mut c, server) = scripted(&[
            scan_reply("3", &[]),
            scan_reply("9", &[]),
            scan_reply("0", &pairs(2)),
        ])
        .await;
        let (items, next) = page(&mut c, "h", "hash", None).await.unwrap();
        assert_eq!(items, json!([["f0", "v0"], ["f1", "v1"]]));
        assert_eq!(next, None);
        assert_eq!(sent(c, server).await.matches("HSCAN").count(), 3);
    }

    #[tokio::test]
    async fn a_set_keeps_scanning_until_the_page_is_full() {
        let first: Vec<String> = (0..300).map(|i| format!("m{i}")).collect();
        let second: Vec<String> = (300..600).map(|i| format!("m{i}")).collect();
        let (mut c, server) = scripted(&[scan_reply("5", &first), scan_reply("8", &second)]).await;
        let (items, next) = page(&mut c, "s", "set", None).await.unwrap();
        assert_eq!(items.as_array().unwrap().len(), 600);
        assert_eq!(next.as_deref(), Some("8"));
        assert_eq!(sent(c, server).await.matches("SSCAN").count(), 2);
    }
}

#[cfg(test)]
mod paging_live_tests {
    // Live: a local Redis on 6379 (`cargo test -- --ignored`).
    use super::{Conn, connect, page};
    use crate::probe::live::{local, no_secrets};
    use crate::profiles::Engine;

    async fn conn() -> Conn {
        crate::tls::install_default_provider();
        connect(&local(Engine::Redis, 6379, None, None), &no_secrets(), None)
            .await
            .unwrap()
    }

    /// Follow `next` until the end; returns every item.
    ///
    /// The last page may be empty: HSCAN / SSCAN can return a non-zero cursor after
    /// the final element, and only the next call (no items, cursor 0) ends the scan.
    /// An empty page that still points at another one would be a bug.
    async fn all(c: &mut Conn, key: &str, kind: &str) -> Vec<serde_json::Value> {
        let (first, mut next) = page(c, key, kind, None).await.unwrap();
        let mut items = first.as_array().unwrap().clone();
        while let Some(cur) = next {
            let (more, n) = page(c, key, kind, Some(&cur)).await.unwrap();
            assert!(
                n.is_none() || !more.as_array().unwrap().is_empty(),
                "empty {kind} page that is not the last"
            );
            items.extend(more.as_array().unwrap().iter().cloned());
            next = n;
        }
        items
    }

    #[tokio::test]
    #[ignore]
    async fn big_collections_page_to_the_end() {
        let mut c = conn().await;
        let p = format!("vaaradhi:page:{}", uuid::Uuid::new_v4());
        let (h, l, z, x) = (
            format!("{p}:h"),
            format!("{p}:l"),
            format!("{p}:z"),
            format!("{p}:x"),
        );

        let fields: Vec<String> = (0..3000)
            .flat_map(|i| [format!("f{i}"), format!("v{i}")])
            .collect();
        let mut args = vec!["HSET", h.as_str()];
        args.extend(fields.iter().map(String::as_str));
        c.call(&args).await.unwrap();
        let items: Vec<String> = (0..1200).map(|i| i.to_string()).collect();
        let mut args = vec!["RPUSH", l.as_str()];
        args.extend(items.iter().map(String::as_str));
        c.call(&args).await.unwrap();
        let mut args = vec!["ZADD", z.as_str()];
        args.extend(items.iter().flat_map(|i| [i.as_str(), i.as_str()]));
        c.call(&args).await.unwrap();
        for i in 0..450 {
            c.call(&["XADD", &x, "*", "n", &i.to_string()])
                .await
                .unwrap();
        }

        let hash = all(&mut c, &h, "hash").await;
        let mut names: Vec<String> = hash
            .iter()
            .map(|p| p[0].as_str().unwrap().to_owned())
            .collect();
        names.sort();
        names.dedup();
        assert_eq!(names.len(), 3000);

        let list = all(&mut c, &l, "list").await;
        assert_eq!(list.len(), 1200);
        assert_eq!(list[1199], "1199");

        let zset = all(&mut c, &z, "zset").await;
        assert_eq!(zset.len(), 1200);
        assert_eq!(zset[0][0], "0"); // by rank, lowest score first
        assert_eq!(zset[1199][0], "1199");

        let stream = all(&mut c, &x, "stream").await;
        assert_eq!(stream.len(), 450);

        c.call(&["DEL", &h, &l, &z, &x]).await.unwrap();
    }
}
