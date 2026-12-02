//! Point-and-click Redis edits: one key, one atomic change.
//!
//! Safety rules:
//! - Only writable sessions (the driver refuses read-only and locked production ones).
//! - Structured actions only; values go out as bulk strings, never as command text.
//! - Compare-and-set: `WATCH key`, check the value the user saw is still what is
//!   stored (exact bytes), then `MULTI … EXEC`. A concurrent change makes EXEC
//!   return nil and nothing is written. Values the UI could only show shortened or
//!   as lossy text never match, so they can't be overwritten by accident.

use serde::Deserialize;
use serde_json::{Value as Json, json};

use super::redis::{Conn, Resp, get_key, ok};
use crate::error::{AppError, AppResult};

#[derive(Deserialize, Debug)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum Action {
    SetString {
        value: String,
        expect: String,
    },
    HashSet {
        field: String,
        value: String,
        expect: Option<String>,
    },
    HashDel {
        field: String,
        expect: String,
    },
    ListSet {
        index: i64,
        value: String,
        expect: String,
    },
    ListPush {
        value: String,
        #[serde(default)]
        head: bool,
    },
    ListRemove {
        index: i64,
        expect: String,
    },
    SetAdd {
        member: String,
    },
    SetRemove {
        member: String,
    },
    SetReplace {
        from: String,
        to: String,
    },
    ZsetScore {
        member: String,
        score: String,
        expect: String,
    },
    ZsetAdd {
        member: String,
        score: String,
    },
    ZsetRemove {
        member: String,
    },
    StreamAdd {
        fields: Vec<String>,
    },
    /// One entry by id; the UI asks first.
    StreamDel {
        id: String,
    },
    /// `None` removes the expiry.
    Expire {
        #[serde(rename = "ttlMs")]
        ttl_ms: Option<i64>,
    },
    Rename {
        to: String,
    },
    Delete,
    /// New key. `values`: string `[v]`, hash `[f, v, …]`, list `[v, …]`, set `[m, …]`,
    /// zset `[score, m, …]`, stream `[f, v, …]`.
    Create {
        kind: String,
        values: Vec<String>,
    },
}

fn changed() -> AppError {
    AppError::Invalid(
        "the value changed since it was loaded (or was shown shortened); nothing was saved — reload and try again",
    )
}

/// Bulk reply equals `expect` byte for byte (`None` = no value).
fn same(r: Resp, expect: Option<&str>) -> AppResult<()> {
    let got = match ok(r)? {
        Resp::Bulk(b) => b,
        Resp::Simple(s) => Some(s.into_bytes()),
        _ => None,
    };
    if got.as_deref() == expect.map(str::as_bytes) {
        Ok(())
    } else {
        Err(changed())
    }
}

fn int(r: Resp) -> AppResult<i64> {
    match ok(r)? {
        Resp::Int(n) => Ok(n),
        _ => Err(AppError::Invalid("unexpected reply")),
    }
}

fn score(s: &str) -> AppResult<&str> {
    match s.trim().parse::<f64>() {
        Ok(f) if !f.is_nan() => Ok(s.trim()),
        _ => Err(AppError::Invalid("a score must be a number")),
    }
}

/// `MULTI`, queue `cmds`, `EXEC`. Nil = a watched key changed.
async fn tx(c: &mut Conn, cmds: &[Vec<&str>]) -> AppResult<Vec<Resp>> {
    ok(c.call(&["MULTI"]).await?)?;
    for cmd in cmds {
        if let Resp::Error(e) = c.call(cmd).await? {
            let _ = c.call(&["DISCARD"]).await;
            return Err(AppError::Connection(e));
        }
    }
    match c.call(&["EXEC"]).await? {
        Resp::Array(None) | Resp::Bulk(None) => Err(changed()),
        Resp::Array(Some(rs)) => {
            for r in &rs {
                if let Resp::Error(e) = r {
                    return Err(AppError::Connection(e.clone()));
                }
            }
            Ok(rs)
        }
        Resp::Error(e) => Err(AppError::Connection(e)),
        _ => Ok(Vec::new()),
    }
}

async fn run(c: &mut Conn, key: &str, a: &Action) -> AppResult<()> {
    if key.is_empty() {
        return Err(AppError::Invalid("key name is empty"));
    }
    ok(c.call(&["WATCH", key]).await?)?;
    match a {
        Action::SetString { value, expect } => {
            same(c.call(&["GET", key]).await?, Some(expect))?;
            tx(c, &[vec!["SET", key, value, "KEEPTTL"]]).await?;
        }
        Action::HashSet {
            field,
            value,
            expect,
        } => {
            same(c.call(&["HGET", key, field]).await?, expect.as_deref())?;
            tx(c, &[vec!["HSET", key, field, value]]).await?;
        }
        Action::HashDel { field, expect } => {
            same(c.call(&["HGET", key, field]).await?, Some(expect))?;
            tx(c, &[vec!["HDEL", key, field]]).await?;
        }
        Action::ListSet {
            index,
            value,
            expect,
        } => {
            let i = index.to_string();
            same(c.call(&["LINDEX", key, &i]).await?, Some(expect))?;
            tx(c, &[vec!["LSET", key, &i, value]]).await?;
        }
        Action::ListPush { value, head } => {
            tx(
                c,
                &[vec![if *head { "LPUSH" } else { "RPUSH" }, key, value]],
            )
            .await?;
        }
        Action::ListRemove { index, expect } => {
            let i = index.to_string();
            same(c.call(&["LINDEX", key, &i]).await?, Some(expect))?;
            // LREM removes by value; mark exactly this position first so equal values elsewhere stay.
            let mark = format!("\u{0}vaaradhi-removed-{}", uuid::Uuid::new_v4().simple());
            tx(
                c,
                &[vec!["LSET", key, &i, &mark], vec!["LREM", key, "1", &mark]],
            )
            .await?;
        }
        Action::SetAdd { member } => {
            tx(c, &[vec!["SADD", key, member]]).await?;
        }
        Action::SetRemove { member } => {
            if int(c.call(&["SISMEMBER", key, member]).await?)? != 1 {
                return Err(changed());
            }
            tx(c, &[vec!["SREM", key, member]]).await?;
        }
        Action::SetReplace { from, to } => {
            if int(c.call(&["SISMEMBER", key, from]).await?)? != 1 {
                return Err(changed());
            }
            if int(c.call(&["SISMEMBER", key, to]).await?)? == 1 {
                return Err(AppError::Invalid("that member is already in the set"));
            }
            tx(c, &[vec!["SREM", key, from], vec!["SADD", key, to]]).await?;
        }
        Action::ZsetScore {
            member,
            score: s,
            expect,
        } => {
            let s = score(s)?;
            let cur = ok(c.call(&["ZSCORE", key, member]).await?)?.text();
            let matches = match (cur.as_deref().map(str::parse::<f64>), expect.parse::<f64>()) {
                (Some(Ok(a)), Ok(b)) => a == b,
                _ => false,
            };
            if !matches {
                return Err(changed());
            }
            tx(c, &[vec!["ZADD", key, "XX", s, member]]).await?;
        }
        Action::ZsetAdd { member, score: s } => {
            let s = score(s)?;
            let r = tx(c, &[vec!["ZADD", key, "NX", s, member]]).await?;
            if matches!(r.first(), Some(Resp::Int(0))) {
                return Err(AppError::Invalid(
                    "that member is already in the sorted set",
                ));
            }
        }
        Action::ZsetRemove { member } => {
            if ok(c.call(&["ZSCORE", key, member]).await?)?
                .text()
                .is_none()
            {
                return Err(changed());
            }
            tx(c, &[vec!["ZREM", key, member]]).await?;
        }
        Action::StreamAdd { fields } => {
            if fields.is_empty() || !fields.len().is_multiple_of(2) {
                return Err(AppError::Invalid("a stream entry needs field/value pairs"));
            }
            let mut cmd = vec!["XADD", key, "*"];
            cmd.extend(fields.iter().map(String::as_str));
            tx(c, &[cmd]).await?;
        }
        Action::StreamDel { id } => {
            if id.is_empty() || id.starts_with('-') || id.starts_with('+') {
                return Err(AppError::Invalid("not a stream entry id"));
            }
            let r = tx(c, &[vec!["XDEL", key, id]]).await?;
            if matches!(r.first(), Some(Resp::Int(0))) {
                return Err(changed());
            }
        }
        Action::Expire { ttl_ms } => {
            let ms;
            let cmd = match ttl_ms {
                Some(n) if *n > 0 => {
                    ms = n.to_string();
                    vec!["PEXPIRE", key, &ms]
                }
                Some(_) => {
                    return Err(AppError::Invalid(
                        "TTL must be positive (or remove the expiry)",
                    ));
                }
                None => vec!["PERSIST", key],
            };
            if int(c.call(&["EXISTS", key]).await?)? != 1 {
                return Err(AppError::Invalid("key no longer exists"));
            }
            tx(c, &[cmd]).await?;
        }
        Action::Rename { to } => {
            if to.is_empty() {
                return Err(AppError::Invalid("key name is empty"));
            }
            let r = tx(c, &[vec!["RENAMENX", key, to]]).await?;
            if matches!(r.first(), Some(Resp::Int(0))) {
                return Err(AppError::Invalid("a key with that name already exists"));
            }
        }
        Action::Delete => {
            tx(c, &[vec!["UNLINK", key]]).await?;
        }
        Action::Create { kind, values } => {
            if int(c.call(&["EXISTS", key]).await?)? != 0 {
                return Err(AppError::Invalid("a key with that name already exists"));
            }
            let v: Vec<&str> = values.iter().map(String::as_str).collect();
            let pairs = !v.is_empty() && v.len().is_multiple_of(2);
            let mut cmd = match (kind.as_str(), v.len()) {
                ("string", 1) => vec!["SET", key],
                ("hash", _) if pairs => vec!["HSET", key],
                ("list", n) if n > 0 => vec!["RPUSH", key],
                ("set", n) if n > 0 => vec!["SADD", key],
                ("zset", _) if pairs => {
                    for s in v.iter().step_by(2) {
                        score(s)?;
                    }
                    vec!["ZADD", key]
                }
                ("stream", _) if pairs => vec!["XADD", key, "*"],
                _ => {
                    return Err(AppError::Invalid(
                        "a new key needs a type and a first value",
                    ));
                }
            };
            cmd.extend(v);
            tx(c, &[cmd]).await?;
        }
    }
    Ok(())
}

pub async fn apply(c: &mut Conn, read_only: bool, key: &str, a: &Action) -> AppResult<Json> {
    if read_only {
        return Err(AppError::Invalid("read-only connection"));
    }
    if let Err(e) = run(c, key, a).await {
        let _ = c.call(&["UNWATCH"]).await;
        return Err(e);
    }
    match a {
        Action::Delete => Ok(json!({ "deleted": key })),
        Action::Rename { to } => get_key(c, to).await,
        _ => match get_key(c, key).await {
            // Removing the last member deletes the key.
            Err(AppError::Invalid("key no longer exists")) => Ok(json!({ "deleted": key })),
            r => r,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn actions_parse_from_the_ui_shape() {
        let a: Action = serde_json::from_value(
            json!({ "action": "hashSet", "field": "f", "value": "v", "expect": null }),
        )
        .unwrap();
        assert!(matches!(a, Action::HashSet { expect: None, .. }));
        let a: Action =
            serde_json::from_value(json!({ "action": "expire", "ttlMs": 5000 })).unwrap();
        assert!(matches!(a, Action::Expire { ttl_ms: Some(5000) }));
        assert!(serde_json::from_value::<Action>(json!({ "action": "flushall" })).is_err());
        assert!(score("1.5").is_ok() && score("nan").is_err() && score("x").is_err());
    }
}
