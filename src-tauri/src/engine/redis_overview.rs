//! Redis overview: server facts from INFO, keys per database, and a sampled
//! breakdown of the current database by key prefix, so it is clear what is
//! using memory.
//!
//! Keys are sampled with SCAN (never KEYS) up to `SAMPLE_KEYS`; counts and
//! memory are scaled to the whole database from the sample. MEMORY USAGE may
//! be denied by ACLs, in which case only counts are shown.

use std::collections::HashMap;

use serde_json::{Value as Json, json};

use super::clip;
use super::overview::{fmt_bytes, meter, section, table};
use super::redis::{Conn, Resp, info, ok, slowlog};
use crate::error::AppResult;

const SAMPLE_KEYS: usize = 2000;
const PIPELINE: usize = 200;

pub async fn overview(c: &mut Conn) -> AppResult<Json> {
    let info = info(c).await;
    let sample = sample(c).await;
    let sections = vec![
        section("Server", info.as_ref().map_err(clone).map(server)),
        section("Keyspace", info.as_ref().map_err(clone).map(keyspace)),
        section(
            "Key namespaces",
            sample.as_ref().map_err(clone).map(namespaces),
        ),
        section("Biggest keys", sample.as_ref().map_err(clone).map(biggest)),
        section("Slow commands", slow(c).await),
    ];
    Ok(json!({ "sections": sections }))
}

fn clone(e: &crate::error::AppError) -> crate::error::AppError {
    crate::error::AppError::Connection(e.to_string())
}

fn field<'a>(info: &'a Json, section: &str, key: &str) -> Option<&'a str> {
    info.get(section)?.get(key)?.as_str()
}

fn number(info: &Json, section: &str, key: &str) -> f64 {
    field(info, section, key)
        .and_then(|v| v.parse().ok())
        .unwrap_or(0.0)
}

fn server(info: &Json) -> Json {
    let version = field(info, "server", "redis_version")
        .or_else(|| field(info, "server", "valkey_version"))
        .unwrap_or("?");
    let mode = field(info, "server", "redis_mode").unwrap_or("standalone");
    let role = field(info, "replication", "role").unwrap_or("?");
    let secs = number(info, "server", "uptime_in_seconds") as u64;
    let mut facts = vec![
        json!(["Version", version]),
        json!(["Mode", format!("{mode} · {role}")]),
        json!([
            "Uptime",
            format!(
                "{} days {:02}:{:02}",
                secs / 86400,
                secs / 3600 % 24,
                secs / 60 % 60
            )
        ]),
    ];

    let (used, max) = (
        number(info, "memory", "used_memory"),
        number(info, "memory", "maxmemory"),
    );
    if max > 0.0 {
        let f = used / max;
        facts.push(json!([
            "Memory",
            format!("{} / {}", fmt_bytes(used), fmt_bytes(max)),
            meter(f, f >= 0.8, f >= 0.95)
        ]));
    } else {
        facts.push(json!(["Memory", format!("{} (no limit)", fmt_bytes(used))]));
    }

    let clients = number(info, "clients", "connected_clients");
    let max_clients = number(info, "clients", "maxclients");
    if max_clients > 0.0 {
        let f = clients / max_clients;
        facts.push(json!([
            "Clients",
            format!("{clients} / {max_clients}"),
            meter(f, f >= 0.8, f >= 0.95)
        ]));
    } else {
        facts.push(json!(["Clients", format!("{clients}")]));
    }

    let (hits, misses) = (
        number(info, "stats", "keyspace_hits"),
        number(info, "stats", "keyspace_misses"),
    );
    if hits + misses > 0.0 {
        let r = hits / (hits + misses);
        // A cache missing more than one lookup in five is worth a look.
        facts.push(json!([
            "Hit ratio",
            format!("{:.1}%", r * 100.0),
            meter(r, r < 0.8, r < 0.5)
        ]));
    }
    let frag = number(info, "memory", "mem_fragmentation_ratio");
    if frag > 0.0 {
        facts.push(json!(["Fragmentation", format!("{frag:.2}×")]));
    }
    facts.push(json!([
        "Eviction policy",
        field(info, "memory", "maxmemory_policy").unwrap_or("?")
    ]));
    facts.push(json!([
        "Evicted / expired",
        format!(
            "{} / {}",
            number(info, "stats", "evicted_keys"),
            number(info, "stats", "expired_keys")
        )
    ]));
    facts.push(json!([
        "Ops / sec",
        field(info, "stats", "instantaneous_ops_per_sec").unwrap_or("?")
    ]));
    json!({ "facts": facts })
}

fn keyspace(info: &Json) -> Json {
    let mut dbs: Vec<(String, f64, f64)> = info
        .get("keyspace")
        .and_then(Json::as_object)
        .map(|m| {
            m.iter()
                .map(|(db, v)| {
                    let f: HashMap<&str, f64> = v
                        .as_str()
                        .unwrap_or_default()
                        .split(',')
                        .filter_map(|p| p.split_once('='))
                        .map(|(k, v)| (k, v.parse().unwrap_or(0.0)))
                        .collect();
                    (
                        db.clone(),
                        f.get("keys").copied().unwrap_or(0.0),
                        f.get("expires").copied().unwrap_or(0.0),
                    )
                })
                .collect()
        })
        .unwrap_or_default();
    dbs.sort_by(|a, b| b.1.total_cmp(&a.1));
    let values: Vec<[f64; 2]> = dbs.iter().map(|(_, k, e)| [*e, (k - e).max(0.0)]).collect();
    let rows = dbs
        .iter()
        .map(|(db, k, e)| vec![Some(db.clone()), Some(format!("{k}")), Some(format!("{e}"))])
        .collect();
    let mut t = table(&["Database", "Keys", "With expiry"], rows, None);
    t["chart"] = json!({ "label": [0], "total": 1, "series": ["With expiry", "No expiry"], "values": values });
    t
}

struct Sample {
    keys: Vec<(String, String, Option<f64>, i64)>,
    /// Keys in the current database (DBSIZE).
    total: f64,
    memory_known: bool,
}

async fn sample(c: &mut Conn) -> AppResult<Sample> {
    let total = match ok(c.call(&["DBSIZE"]).await?)? {
        Resp::Int(n) => n as f64,
        _ => 0.0,
    };
    let mut names: Vec<String> = Vec::new();
    let mut cursor = "0".to_owned();
    // Bounded even when matches are sparse in a huge keyspace.
    for _ in 0..40 {
        let mut parts = ok(c.call(&["SCAN", &cursor, "COUNT", "500"]).await?)?.into_array();
        if parts.len() != 2 {
            break;
        }
        names.extend(
            parts
                .pop()
                .unwrap()
                .into_array()
                .iter()
                .filter_map(Resp::text),
        );
        cursor = parts.pop().unwrap().text().unwrap_or_else(|| "0".into());
        if cursor == "0" || names.len() >= SAMPLE_KEYS {
            break;
        }
    }
    names.truncate(SAMPLE_KEYS);
    let mut keys = Vec::with_capacity(names.len());
    let mut memory_known = false;
    for chunk in names.chunks(PIPELINE) {
        let cmds: Vec<Vec<&str>> = chunk
            .iter()
            .flat_map(|k| {
                [
                    vec!["TYPE", k.as_str()],
                    vec!["MEMORY", "USAGE", k.as_str(), "SAMPLES", "5"],
                    vec!["PTTL", k.as_str()],
                ]
            })
            .collect();
        let replies = c.pipeline(&cmds).await?;
        for (k, r) in chunk.iter().zip(replies.chunks(3)) {
            let mem = match r[1] {
                Resp::Int(n) => {
                    memory_known = true;
                    Some(n as f64)
                }
                _ => None,
            };
            let ttl = match r[2] {
                Resp::Int(ms) => ms,
                _ => -1,
            };
            keys.push((k.clone(), r[0].text().unwrap_or_default(), mem, ttl));
        }
    }
    Ok(Sample {
        keys,
        total,
        memory_known,
    })
}

/// `user:42:profile` → `user:*`; keys without a separator share one bucket.
fn prefix(key: &str) -> String {
    key.split_once(':')
        .map_or_else(|| "(no prefix)".to_owned(), |(p, _)| format!("{p}:*"))
}

fn namespaces(s: &Sample) -> Json {
    let scale = if s.keys.is_empty() {
        1.0
    } else {
        (s.total / s.keys.len() as f64).max(1.0)
    };
    let mut groups: HashMap<String, (f64, f64, HashMap<String, u32>)> = HashMap::new();
    for (k, ty, mem, _) in &s.keys {
        let g = groups.entry(prefix(k)).or_default();
        g.0 += 1.0;
        g.1 += mem.unwrap_or(0.0);
        *g.2.entry(ty.clone()).or_default() += 1;
    }
    let mut list: Vec<_> = groups.into_iter().collect();
    list.sort_by(|a, b| {
        if s.memory_known {
            b.1.1.total_cmp(&a.1.1)
        } else {
            b.1.0.total_cmp(&a.1.0)
        }
    });
    list.truncate(15);
    let rows = list
        .iter()
        .map(|(p, (n, mem, types))| {
            let mut ts: Vec<_> = types.iter().collect();
            ts.sort_by(|a, b| b.1.cmp(a.1));
            vec![
                Some(p.clone()),
                Some(format!("{}", (n * scale).round())),
                s.memory_known.then(|| fmt_bytes(mem * scale)),
                s.memory_known.then(|| fmt_bytes(mem / n)),
                Some(
                    ts.iter()
                        .map(|(t, _)| t.as_str())
                        .collect::<Vec<_>>()
                        .join(", "),
                ),
            ]
        })
        .collect();
    let note = if s.keys.len() as f64 >= s.total {
        "Every key in this database was measured.".to_owned()
    } else {
        format!(
            "Sampled {} of {} keys with SCAN; counts and memory are scaled to the whole database.",
            s.keys.len(),
            s.total
        )
    };
    let note = if s.memory_known {
        note
    } else {
        format!("{note} Memory needs MEMORY USAGE, which this user may not run.")
    };
    let mut t = table(
        &[
            "Prefix",
            "Keys (est.)",
            "Memory (est.)",
            "Avg per key",
            "Types",
        ],
        rows,
        Some(&note),
    );
    if s.memory_known {
        let values: Vec<[f64; 1]> = list.iter().map(|(_, (_, mem, _))| [mem * scale]).collect();
        t["chart"] = json!({ "label": [0], "total": 2, "series": ["Memory"], "unit": "bytes", "values": values });
    }
    t
}

fn biggest(s: &Sample) -> Json {
    let mut keys: Vec<_> = s.keys.iter().filter(|k| k.2.is_some()).collect();
    keys.sort_by(|a, b| b.2.unwrap_or(0.0).total_cmp(&a.2.unwrap_or(0.0)));
    keys.truncate(15);
    let values: Vec<f64> = keys.iter().map(|k| k.2.unwrap_or(0.0)).collect();
    let rows = keys
        .iter()
        .map(|(k, ty, mem, ttl)| {
            vec![
                Some(clip(k.chars().take(200).collect())),
                Some(ty.clone()),
                mem.map(fmt_bytes),
                Some(if *ttl < 0 {
                    "none".to_owned()
                } else {
                    format!("{}s", ttl / 1000)
                }),
            ]
        })
        .collect();
    let mut t = table(
        &["Key", "Type", "Memory", "TTL"],
        rows,
        Some("From the same sample of keys."),
    );
    t["inlineBar"] = json!({ "column": 2, "values": values });
    t
}

async fn slow(c: &mut Conn) -> AppResult<Json> {
    let entries = slowlog(c).await?;
    let mut list: Vec<Json> = entries.as_array().cloned().unwrap_or_default();
    list.sort_by_key(|e| std::cmp::Reverse(e["micros"].as_i64().unwrap_or(0)));
    list.truncate(10);
    let rows = list
        .iter()
        .map(|e| {
            vec![
                Some(format!(
                    "{:.1} ms",
                    e["micros"].as_f64().unwrap_or(0.0) / 1000.0
                )),
                e["command"].as_str().map(|s| s.chars().take(300).collect()),
                e["client"].as_str().map(str::to_owned),
            ]
        })
        .collect();
    Ok(table(
        &["Duration", "Command", "Client"],
        rows,
        Some("The slowest of the latest 64 entries. The Slowlog tab has them all."),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_group_by_first_segment() {
        assert_eq!(prefix("user:42:profile"), "user:*");
        assert_eq!(prefix("session:abc"), "session:*");
        assert_eq!(prefix("plain"), "(no prefix)");
    }

    #[test]
    fn keyspace_splits_expiring_keys() {
        let info = json!({ "keyspace": { "db0": "keys=10,expires=4,avg_ttl=0", "db3": "keys=2,expires=0" } });
        let t = keyspace(&info);
        assert_eq!(t["rows"][0], json!(["db0", "10", "4"]));
        assert_eq!(t["chart"]["values"][0], json!([4.0, 6.0]));
    }

    #[test]
    fn namespaces_scale_a_partial_sample() {
        let s = Sample {
            keys: vec![
                ("user:1".into(), "hash".into(), Some(100.0), -1),
                ("user:2".into(), "hash".into(), Some(100.0), -1),
                ("job".into(), "list".into(), Some(50.0), 5000),
            ],
            total: 30.0,
            memory_known: true,
        };
        let t = namespaces(&s);
        assert_eq!(
            t["rows"][0],
            json!(["user:*", "20", "2.0 KB", "100 B", "hash"])
        );
        assert!(t["note"].as_str().unwrap().contains("Sampled 3 of 30"));
        assert_eq!(biggest(&s)["rows"][0][3], "none");
    }
}
