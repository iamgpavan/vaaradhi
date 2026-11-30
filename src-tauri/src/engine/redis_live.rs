//! Opt-in live Redis data: stream tail, Pub/Sub and key watch.
//!
//! Each subscription owns a dedicated connection on its own thread (a
//! subscribed connection cannot run other commands), so the session stays
//! free. Only fixed read commands are sent (XREAD, XREVRANGE, SUBSCRIBE,
//! PSUBSCRIBE, CONFIG GET, PING and the key reads of `get_key`); user input is
//! only ever a key or channel argument, never a command name, so read-only
//! connections stay read-only. MONITOR and CONFIG SET are never used.
//!
//! Messages go into a bounded ring (drop-oldest, counted) and are flushed to
//! the UI in batches, so a busy channel cannot flood the webview.

use std::cell::RefCell;
use std::collections::VecDeque;
use std::hash::{Hash, Hasher};
use std::rc::Rc;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{Value as Json, json};
use tokio::sync::oneshot;

use super::redis::{self, Conn, Resp};
use super::{Secrets, clip, scrub};
use crate::error::{AppError, AppResult};
use crate::profiles::Profile;
use crate::tunnel::Tunnel;

/// Messages kept between flushes; older ones are dropped and counted.
pub const RING_CAP: usize = 1000;
const FLUSH_EVERY: Duration = Duration::from_millis(200);
/// XREAD blocks this long per round trip (well under the client read timeout).
const BLOCK_MS: &str = "5000";
const XREAD_COUNT: &str = "200";
const POLL_EVERY: Duration = Duration::from_secs(2);
/// Idle subscribed connections send PING so a dead link is noticed.
const PING_EVERY: Duration = Duration::from_secs(30);
const OPEN_TIMEOUT: Duration = Duration::from_secs(25);
const MAX_TOPICS: usize = 32;
const MAX_NAME: usize = 1024;

/// What to follow. Built by the UI; validated before anything connects.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum LiveSpec {
    /// New entries of a stream. `from` is an entry id; default: only new ones.
    Stream {
        key: String,
        #[serde(default)]
        from: Option<String>,
    },
    PubSub {
        #[serde(default)]
        channels: Vec<String>,
        #[serde(default)]
        patterns: Vec<String>,
    },
    /// Changes to one key: keyspace notifications when the server already
    /// emits them, otherwise polling.
    Watch { key: String },
}

impl LiveSpec {
    pub fn validate(&self) -> AppResult<()> {
        let name_ok = |s: &str| !s.is_empty() && s.len() <= MAX_NAME;
        match self {
            LiveSpec::Stream { key, from } => {
                if !name_ok(key) {
                    return Err(AppError::Invalid("stream key is missing or too long"));
                }
                if let Some(id) = from
                    && !valid_stream_id(id)
                {
                    return Err(AppError::Invalid("not a stream entry id"));
                }
            }
            LiveSpec::PubSub { channels, patterns } => {
                let n = channels.len() + patterns.len();
                if n == 0 {
                    return Err(AppError::Invalid("enter a channel or pattern"));
                }
                if n > MAX_TOPICS {
                    return Err(AppError::Invalid("too many channels (32 at most)"));
                }
                if !channels.iter().chain(patterns).all(|t| name_ok(t)) {
                    return Err(AppError::Invalid("channel name is empty or too long"));
                }
            }
            LiveSpec::Watch { key } => {
                if !name_ok(key) {
                    return Err(AppError::Invalid("key is missing or too long"));
                }
            }
        }
        Ok(())
    }
}

/// `$`, `ms` or `ms-seq`.
fn valid_stream_id(id: &str) -> bool {
    if id == "$" {
        return true;
    }
    let mut parts = id.splitn(2, '-');
    let digits = |s: &str| !s.is_empty() && s.len() <= 20 && s.bytes().all(|b| b.is_ascii_digit());
    parts.next().is_some_and(digits) && parts.next().is_none_or(digits)
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveMsg {
    /// Receive time, Unix milliseconds.
    pub at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pattern: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub event: Option<String>,
    pub payload: Json,
}

impl LiveMsg {
    fn new(payload: Json) -> Self {
        Self {
            at: now_ms(),
            id: None,
            channel: None,
            pattern: None,
            event: None,
            payload,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum LiveEvent {
    /// `mode`: "stream", "pubsub", "push" (keyspace events) or "poll".
    /// `from`: for a stream, the entry id it tails after, so the UI can
    /// resume from there even if no entry arrived before a pause.
    Started {
        mode: &'static str,
        #[serde(skip_serializing_if = "Option::is_none")]
        from: Option<String>,
    },
    /// `dropped`: messages discarded since the previous batch.
    Batch {
        messages: Vec<LiveMsg>,
        dropped: u64,
    },
    /// The subscription ended because of this error.
    Error { message: String },
}

/// Bounded buffer between the reader and the UI: drop-oldest, counted.
pub struct Ring {
    buf: VecDeque<LiveMsg>,
    cap: usize,
    dropped: u64,
}

impl Ring {
    pub fn new(cap: usize) -> Self {
        Self {
            buf: VecDeque::with_capacity(cap.min(64)),
            cap: cap.max(1),
            dropped: 0,
        }
    }

    pub fn push(&mut self, m: LiveMsg) {
        if self.buf.len() == self.cap {
            self.buf.pop_front();
            self.dropped += 1;
        }
        self.buf.push_back(m);
    }

    /// Everything buffered since the last call, or `None` when there is nothing to send.
    pub fn take(&mut self) -> Option<LiveEvent> {
        if self.buf.is_empty() && self.dropped == 0 {
            return None;
        }
        Some(LiveEvent::Batch {
            messages: self.buf.drain(..).collect(),
            dropped: std::mem::take(&mut self.dropped),
        })
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn text(r: &Resp) -> Option<String> {
    r.text()
}

fn clipped(r: &Resp) -> Json {
    match r.text() {
        Some(s) => Json::String(clip(s)),
        None => Json::Null,
    }
}

/// Whether `notify-keyspace-events` flags already cover changes to a key of `kind`.
///
/// Besides the type's own flag this needs `g` (DEL, RENAME, EXPIRE…) and `x`
/// (expiry), or the view would miss the key disappearing. A key that does not
/// exist yet can be created as any type, so it needs every type flag.
pub fn keyspace_covers(flags: &str, kind: &str) -> bool {
    if !flags.contains('K') {
        return false;
    }
    let has = |c: char| flags.contains(c) || (flags.contains('A') && "g$lshzxet".contains(c));
    let own = match kind {
        "string" => has('$'),
        "list" => has('l'),
        "set" => has('s'),
        "hash" => has('h'),
        "zset" => has('z'),
        "stream" => has('t'),
        _ => "$lshzt".chars().all(has),
    };
    own && has('g') && has('x')
}

/// `XREAD` reply → messages, and the id to continue from.
pub fn parse_xread(reply: Resp) -> AppResult<(Vec<LiveMsg>, Option<String>)> {
    let streams = match reply {
        Resp::Error(e) => return Err(AppError::Connection(format!("Redis: {e}"))),
        Resp::Array(Some(s)) => s,
        _ => return Ok((vec![], None)), // BLOCK timed out
    };
    let mut out = Vec::new();
    let mut last = None;
    for stream in streams {
        let mut parts = stream.into_array().into_iter();
        let entries = parts.nth(1).map(Resp::into_array).unwrap_or_default();
        for entry in entries {
            let mut e = entry.into_array().into_iter();
            let Some(id) = e.next().as_ref().and_then(text) else {
                continue;
            };
            // Flat `[field, value, …]`, like XRANGE: field names may repeat.
            let fields: Vec<Json> = e
                .next()
                .map(Resp::into_array)
                .unwrap_or_default()
                .iter()
                .map(clipped)
                .collect();
            let mut m = LiveMsg::new(Json::Array(fields));
            m.id = Some(id.clone());
            out.push(m);
            last = Some(id);
        }
    }
    Ok((out, last))
}

/// A pushed Pub/Sub frame → message. Confirmations and PONGs yield `None`.
pub fn parse_push(reply: Resp) -> AppResult<Option<LiveMsg>> {
    let parts = match reply {
        Resp::Error(e) => return Err(AppError::Connection(format!("Redis: {e}"))),
        r => r.into_array(),
    };
    let kind = parts.first().and_then(text).unwrap_or_default();
    Ok(match kind.as_str() {
        "message" if parts.len() >= 3 => {
            let mut m = LiveMsg::new(clipped(&parts[2]));
            m.channel = text(&parts[1]);
            Some(m)
        }
        "pmessage" if parts.len() >= 4 => {
            let mut m = LiveMsg::new(clipped(&parts[3]));
            m.pattern = text(&parts[1]);
            m.channel = text(&parts[2]);
            Some(m)
        }
        _ => None,
    })
}

/// Commands that start a Pub/Sub subscription. Topics are arguments only.
pub fn subscribe_cmds<'a>(channels: &'a [String], patterns: &'a [String]) -> Vec<Vec<&'a str>> {
    let mut cmds = Vec::new();
    if !channels.is_empty() {
        let mut c = vec!["SUBSCRIBE"];
        c.extend(channels.iter().map(String::as_str));
        cmds.push(c);
    }
    if !patterns.is_empty() {
        let mut c = vec!["PSUBSCRIBE"];
        c.extend(patterns.iter().map(String::as_str));
        cmds.push(c);
    }
    cmds
}

/// A frame read while waiting for subscribe confirmations.
#[derive(Debug)]
pub enum SubFrame {
    Confirm,
    /// A message published between two confirmations (busy channel): kept.
    Msg(LiveMsg),
}

pub fn sub_frame(reply: Resp) -> AppResult<SubFrame> {
    if let Resp::Error(e) = reply {
        return Err(AppError::Connection(format!("Redis: {e}")));
    }
    let parts = reply.into_array();
    match parts.first().and_then(text).as_deref() {
        Some("subscribe" | "psubscribe") => Ok(SubFrame::Confirm),
        Some("message" | "pmessage") => parse_push(Resp::Array(Some(parts)))?
            .map(SubFrame::Msg)
            .ok_or_else(|| AppError::Connection("Redis: malformed message".into())),
        _ => Err(AppError::Connection(
            "Redis: unexpected subscribe reply".into(),
        )),
    }
}

/// Send subscribe commands and wait for every confirmation, so permission
/// errors surface when starting instead of silently later. Messages that
/// arrive in between go into `early` instead of failing the start.
async fn subscribe(
    c: &mut Conn,
    channels: &[String],
    patterns: &[String],
    early: &mut Ring,
) -> AppResult<()> {
    for cmd in subscribe_cmds(channels, patterns) {
        c.submit(&cmd).await?;
    }
    let mut confirmed = 0;
    while confirmed < channels.len() + patterns.len() {
        match sub_frame(c.reply().await?)? {
            SubFrame::Confirm => confirmed += 1,
            SubFrame::Msg(m) => early.push(m),
        }
    }
    Ok(())
}

enum Source {
    Stream {
        key: String,
        last: String,
    },
    PubSub,
    /// Keyspace notifications for one key.
    Push,
    Poll {
        key: String,
        prev: Option<u64>,
    },
}

impl Source {
    fn started(&self) -> LiveEvent {
        LiveEvent::Started {
            mode: self.mode(),
            from: match self {
                Source::Stream { last, .. } => Some(last.clone()),
                _ => None,
            },
        }
    }

    fn mode(&self) -> &'static str {
        match self {
            Source::Stream { .. } => "stream",
            Source::PubSub => "pubsub",
            Source::Push => "push",
            Source::Poll { .. } => "poll",
        }
    }
}

async fn key_type(c: &mut Conn, key: &str) -> AppResult<String> {
    match c.call(&["TYPE", key]).await? {
        Resp::Error(e) => Err(AppError::Connection(format!("Redis: {e}"))),
        r => Ok(r.text().unwrap_or_default()),
    }
}

async fn prepare(c: &mut Conn, spec: LiveSpec, db: &str, early: &mut Ring) -> AppResult<Source> {
    Ok(match spec {
        LiveSpec::Stream { key, from } => {
            let kind = key_type(c, &key).await?;
            if kind != "stream" && kind != "none" {
                return Err(AppError::Invalid("that key is not a stream"));
            }
            // Start after the newest entry seen now, not "$" on every call,
            // so entries added between two XREADs are never missed.
            let last = match from.filter(|f| f != "$") {
                Some(id) => id,
                None => match c.call(&["XREVRANGE", &key, "+", "-", "COUNT", "1"]).await? {
                    Resp::Error(e) => return Err(AppError::Connection(format!("Redis: {e}"))),
                    r => r
                        .into_array()
                        .into_iter()
                        .next()
                        .and_then(|e| e.into_array().first().and_then(text))
                        .unwrap_or_else(|| "0-0".into()),
                },
            };
            Source::Stream { key, last }
        }
        LiveSpec::PubSub { channels, patterns } => {
            subscribe(c, &channels, &patterns, early).await?;
            Source::PubSub
        }
        LiveSpec::Watch { key } => {
            // Read-only CONFIG GET; managed Redis often blocks it, then poll.
            let flags = match c.call(&["CONFIG", "GET", "notify-keyspace-events"]).await? {
                Resp::Array(Some(v)) => v.get(1).and_then(text).unwrap_or_default(),
                _ => String::new(),
            };
            let kind = key_type(c, &key).await?;
            if keyspace_covers(&flags, &kind) {
                let channel = format!("__keyspace@{db}__:{key}");
                let mut raw = Ring::new(RING_CAP);
                subscribe(c, &[channel], &[], &mut raw).await?;
                raw.buf
                    .into_iter()
                    .for_each(|m| early.push(keyspace_event(m)));
                Source::Push
            } else {
                let prev = fingerprint(c, &key).await?;
                Source::Poll { key, prev }
            }
        }
    })
}

/// Cheap change detector for polling: type, size, value and whether it expires.
async fn fingerprint(c: &mut Conn, key: &str) -> AppResult<Option<u64>> {
    let snap = match redis::get_key(c, key).await {
        Ok(s) => s,
        Err(AppError::Invalid(_)) => return Ok(None), // key does not exist
        Err(e) => return Err(e),
    };
    let mut h = std::collections::hash_map::DefaultHasher::new();
    snap["type"].to_string().hash(&mut h);
    snap["size"].to_string().hash(&mut h);
    snap["value"].to_string().hash(&mut h);
    (snap["ttl"].as_i64().unwrap_or(-1) >= 0).hash(&mut h);
    Ok(Some(h.finish()))
}

/// Poll change → event name, or `None` when nothing changed.
pub fn poll_event(prev: Option<u64>, now: Option<u64>) -> Option<&'static str> {
    match (prev, now) {
        (a, b) if a == b => None,
        (None, Some(_)) => Some("created"),
        (Some(_), None) => Some("deleted"),
        _ => Some("changed"),
    }
}

/// Keyspace payload is the event name (set, hset, del, expired…).
fn keyspace_event(m: LiveMsg) -> LiveMsg {
    let mut e = LiveMsg::new(Json::Null);
    e.at = m.at;
    e.event = m.payload.as_str().map(str::to_owned);
    e
}

/// Idle check for subscribed connections: after a quiet period a PING is
/// sent; if the next quiet period passes with nothing received (not even the
/// PONG), the link is dead. A half-open socket accepts writes, so a write
/// succeeding proves nothing.
#[derive(Debug, Default)]
pub struct Liveness {
    awaiting_pong: bool,
}

impl Liveness {
    /// Nothing arrived for `PING_EVERY`. `Ok` means: send a PING now.
    pub fn idle(&mut self) -> AppResult<()> {
        if self.awaiting_pong {
            return Err(AppError::Disconnected(
                "Redis: no reply to PING, connection lost".into(),
            ));
        }
        self.awaiting_pong = true;
        Ok(())
    }

    /// Any frame proves the link is alive.
    pub fn heard(&mut self) {
        self.awaiting_pong = false;
    }
}

/// Read pushed frames, pinging when idle so a dead link is noticed.
async fn next_push(c: &mut Conn, live: &mut Liveness) -> AppResult<Resp> {
    loop {
        if c.readable(PING_EVERY).await? {
            live.heard();
            return c.reply().await;
        }
        live.idle()?;
        c.submit(&["PING"]).await?;
    }
}

async fn pump(mut c: Conn, mut src: Source, ring: Rc<RefCell<Ring>>) -> AppResult<()> {
    let mut live = Liveness::default();
    loop {
        match &mut src {
            Source::Stream { key, last } => {
                let reply = c
                    .call(&[
                        "XREAD",
                        "COUNT",
                        XREAD_COUNT,
                        "BLOCK",
                        BLOCK_MS,
                        "STREAMS",
                        key,
                        last,
                    ])
                    .await?;
                let (msgs, next) = parse_xread(reply)?;
                if let Some(id) = next {
                    *last = id;
                }
                let mut r = ring.borrow_mut();
                msgs.into_iter().for_each(|m| r.push(m));
            }
            Source::PubSub => {
                if let Some(m) = parse_push(next_push(&mut c, &mut live).await?)? {
                    ring.borrow_mut().push(m);
                }
            }
            Source::Push => {
                if let Some(m) = parse_push(next_push(&mut c, &mut live).await?)? {
                    ring.borrow_mut().push(keyspace_event(m));
                }
            }
            Source::Poll { key, prev } => {
                tokio::time::sleep(POLL_EVERY).await;
                let now = fingerprint(&mut c, key).await?;
                if let Some(ev) = poll_event(*prev, now) {
                    let mut e = LiveMsg::new(json!(null));
                    e.event = Some(ev.into());
                    ring.borrow_mut().push(e);
                }
                *prev = now;
            }
        }
    }
}

/// Start a subscription on its own thread. Resolves once connected and
/// subscribed. Dropping (or sending on) the returned stop handle ends it and
/// closes its connection. `sink` returns false once the UI is gone.
pub fn spawn<F>(
    profile: Profile,
    secrets: Secrets,
    tunnel: Option<Arc<Tunnel>>,
    spec: LiveSpec,
    mut sink: F,
) -> AppResult<(oneshot::Sender<()>, oneshot::Receiver<AppResult<()>>)>
where
    F: FnMut(LiveEvent) -> bool + Send + 'static,
{
    spec.validate()?;
    let (stop_tx, mut stop_rx) = oneshot::channel::<()>();
    let (ready_tx, ready_rx) = oneshot::channel();
    std::thread::Builder::new()
        .name("vaaradhi-live".into())
        .spawn(move || {
            let rt = match tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            {
                Ok(rt) => rt,
                Err(e) => {
                    let _ = ready_tx.send(Err(e.into()));
                    return;
                }
            };
            let local = tokio::task::LocalSet::new();
            local.block_on(&rt, async move {
                let db = profile.database.clone().unwrap_or_else(|| "0".into());
                let mut early = Ring::new(RING_CAP);
                let opened = tokio::time::timeout(OPEN_TIMEOUT, async {
                    let mut c = redis::connect(&profile, &secrets, tunnel.as_deref()).await?;
                    let src = prepare(&mut c, spec, &db, &mut early).await?;
                    Ok::<_, AppError>((c, src))
                })
                .await
                .unwrap_or(Err(AppError::Timeout))
                .map_err(|e| scrub(e, &secrets));
                drop(secrets);
                let (conn, src) = match opened {
                    Ok(v) => v,
                    Err(e) => {
                        let _ = ready_tx.send(Err(e));
                        return;
                    }
                };
                let _ = ready_tx.send(Ok(()));
                if !sink(src.started()) {
                    return;
                }
                // Messages that arrived while subscribing go out with the first batch.
                let ring = Rc::new(RefCell::new(early));
                let mut reader = tokio::task::spawn_local(pump(conn, src, ring.clone()));
                let mut tick = tokio::time::interval(FLUSH_EVERY);
                tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                loop {
                    tokio::select! {
                        _ = &mut stop_rx => break,
                        _ = tick.tick() => {
                            let batch = ring.borrow_mut().take();
                            if let Some(b) = batch && !sink(b) {
                                break;
                            }
                        }
                        done = &mut reader => {
                            if let Some(b) = ring.borrow_mut().take() {
                                sink(b);
                            }
                            let message = match done {
                                Ok(Err(e)) => e.to_string(),
                                Ok(Ok(())) => "live view ended".into(),
                                Err(_) => "live view crashed".into(),
                            };
                            sink(LiveEvent::Error { message });
                            break;
                        }
                    }
                }
                reader.abort();
                // Holding the tunnel until here keeps its stream open while reading.
                drop(tunnel);
            });
        })?;
    Ok((stop_tx, ready_rx))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bulk(s: &str) -> Resp {
        Resp::Bulk(Some(s.as_bytes().to_vec()))
    }
    fn arr(v: Vec<Resp>) -> Resp {
        Resp::Array(Some(v))
    }
    fn msg(n: i64) -> LiveMsg {
        LiveMsg::new(json!(n))
    }

    #[test]
    fn ring_drops_oldest_and_counts_until_taken() {
        let mut r = Ring::new(3);
        assert!(r.take().is_none(), "nothing to send");
        for i in 0..5 {
            r.push(msg(i));
        }
        let Some(LiveEvent::Batch { messages, dropped }) = r.take() else {
            panic!("expected a batch");
        };
        assert_eq!(dropped, 2);
        let kept: Vec<_> = messages.iter().map(|m| m.payload.clone()).collect();
        assert_eq!(kept, [json!(2), json!(3), json!(4)]);
        assert!(r.take().is_none(), "drained and counter reset");
        r.push(msg(9));
        assert!(matches!(
            r.take(),
            Some(LiveEvent::Batch { dropped: 0, .. })
        ));
    }

    #[test]
    fn validates_specs_before_connecting() {
        let stream = |from: Option<&str>| LiveSpec::Stream {
            key: "s".into(),
            from: from.map(str::to_owned),
        };
        assert!(stream(None).validate().is_ok());
        assert!(stream(Some("$")).validate().is_ok());
        assert!(stream(Some("1700000000000-3")).validate().is_ok());
        assert!(stream(Some("1700000000000")).validate().is_ok());
        assert!(stream(Some("abc")).validate().is_err());
        assert!(stream(Some("1-")).validate().is_err());
        let ps = |c: Vec<&str>, p: Vec<&str>| LiveSpec::PubSub {
            channels: c.into_iter().map(str::to_owned).collect(),
            patterns: p.into_iter().map(str::to_owned).collect(),
        };
        assert!(ps(vec![], vec![]).validate().is_err());
        assert!(ps(vec![""], vec![]).validate().is_err());
        assert!(ps(vec!["orders"], vec!["events.*"]).validate().is_ok());
        assert!(ps(vec!["x"; 33], vec![]).validate().is_err());
        assert!(LiveSpec::Watch { key: String::new() }.validate().is_err());
    }

    #[test]
    fn spec_json_shape_matches_ui() {
        let s: LiveSpec =
            serde_json::from_value(json!({ "kind": "pubSub", "channels": ["a"] })).unwrap();
        assert!(matches!(s, LiveSpec::PubSub { ref patterns, .. } if patterns.is_empty()));
        let s: LiveSpec = serde_json::from_value(json!({ "kind": "watch", "key": "k" })).unwrap();
        assert!(matches!(s, LiveSpec::Watch { .. }));
    }

    #[test]
    fn subscribe_commands_only_take_topics_as_arguments() {
        let ch = vec!["a".to_string(), "FLUSHALL".to_string()];
        let pat = vec!["ev.*".to_string()];
        let cmds = subscribe_cmds(&ch, &pat);
        assert_eq!(
            cmds,
            [
                vec!["SUBSCRIBE", "a", "FLUSHALL"],
                vec!["PSUBSCRIBE", "ev.*"]
            ]
        );
        assert_eq!(subscribe_cmds(&[], &pat).len(), 1);
    }

    #[test]
    fn keyspace_flags_decide_push_or_poll() {
        assert!(keyspace_covers("KEA", "hash"));
        assert!(keyspace_covers("KA", "hash"));
        assert!(keyspace_covers("Khgx", "hash"));
        // Without g (DEL, RENAME, EXPIRE) or x (expired) deletion would be missed.
        assert!(
            !keyspace_covers("Kh", "hash"),
            "type flag alone is not enough"
        );
        assert!(!keyspace_covers("Khg", "hash"), "expiry not reported");
        assert!(!keyspace_covers("Khx", "hash"), "DEL not reported");
        assert!(!keyspace_covers("Kgx", "string"));
        assert!(
            !keyspace_covers("EA", "hash"),
            "keyevent only is not enough"
        );
        assert!(!keyspace_covers("", "string"), "disabled (default)");
        assert!(keyspace_covers("K$gx", "string"));
        assert!(keyspace_covers("Ktgx", "stream"));
        // A missing key may be created as any type.
        assert!(keyspace_covers("KA", "none"));
        assert!(!keyspace_covers("K$gx", "none"));
        assert!(keyspace_covers("K$lshztgx", "none"));
    }

    #[test]
    fn messages_between_subscribe_confirmations_are_kept_not_errors() {
        assert!(matches!(
            sub_frame(arr(vec![bulk("subscribe"), bulk("a"), Resp::Int(1)])).unwrap(),
            SubFrame::Confirm
        ));
        assert!(matches!(
            sub_frame(arr(vec![bulk("psubscribe"), bulk("e.*"), Resp::Int(2)])).unwrap(),
            SubFrame::Confirm
        ));
        let SubFrame::Msg(m) =
            sub_frame(arr(vec![bulk("message"), bulk("a"), bulk("busy")])).unwrap()
        else {
            panic!("a published message is kept");
        };
        assert_eq!(m.payload, json!("busy"));
        assert!(matches!(
            sub_frame(arr(vec![
                bulk("pmessage"),
                bulk("e.*"),
                bulk("e.x"),
                bulk("p")
            ]))
            .unwrap(),
            SubFrame::Msg(_)
        ));
        assert!(sub_frame(Resp::Error("NOPERM".into())).is_err());
        assert!(sub_frame(arr(vec![bulk("pong"), bulk("")])).is_err());
    }

    #[test]
    fn unanswered_ping_means_the_link_is_dead() {
        let mut l = Liveness::default();
        assert!(l.idle().is_ok(), "first quiet period: send PING");
        assert!(
            matches!(l.idle(), Err(AppError::Disconnected(_))),
            "second quiet period without any frame: dead"
        );
        let mut l = Liveness::default();
        l.idle().unwrap();
        l.heard(); // PONG (or any message) arrived
        assert!(l.idle().is_ok(), "alive again, next PING allowed");
    }

    #[test]
    fn stream_start_reports_where_it_tails_from() {
        let src = Source::Stream {
            key: "s".into(),
            last: "5-0".into(),
        };
        let v = serde_json::to_value(src.started()).unwrap();
        assert_eq!(
            v,
            json!({ "type": "started", "mode": "stream", "from": "5-0" })
        );
        let v = serde_json::to_value(Source::PubSub.started()).unwrap();
        assert_eq!(v, json!({ "type": "started", "mode": "pubsub" }));
    }

    #[test]
    fn parses_xread_and_tracks_last_id() {
        let reply = arr(vec![arr(vec![
            bulk("s"),
            arr(vec![
                arr(vec![bulk("1-0"), arr(vec![bulk("f"), bulk("v")])]),
                arr(vec![bulk("2-0"), arr(vec![bulk("g"), bulk("w")])]),
            ]),
        ])]);
        let (msgs, last) = parse_xread(reply).unwrap();
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[0].id.as_deref(), Some("1-0"));
        assert_eq!(msgs[1].payload, json!(["g", "w"]));
        assert_eq!(last.as_deref(), Some("2-0"));
        let (msgs, last) = parse_xread(Resp::Array(None)).unwrap();
        assert!(msgs.is_empty() && last.is_none(), "BLOCK timeout");
        assert!(parse_xread(Resp::Error("NOPERM".into())).is_err());
    }

    #[test]
    fn parses_pushed_messages_and_skips_confirmations() {
        let m = parse_push(arr(vec![
            bulk("message"),
            bulk("orders"),
            bulk("{\"id\":1}"),
        ]))
        .unwrap()
        .unwrap();
        assert_eq!(m.channel.as_deref(), Some("orders"));
        assert_eq!(m.payload, json!("{\"id\":1}"));
        let p = parse_push(arr(vec![
            bulk("pmessage"),
            bulk("ev.*"),
            bulk("ev.a"),
            bulk("x"),
        ]))
        .unwrap()
        .unwrap();
        assert_eq!(
            (p.pattern.as_deref(), p.channel.as_deref()),
            (Some("ev.*"), Some("ev.a"))
        );
        assert!(
            parse_push(arr(vec![bulk("subscribe"), bulk("a"), Resp::Int(1)]))
                .unwrap()
                .is_none()
        );
        assert!(
            parse_push(arr(vec![bulk("pong"), bulk("")]))
                .unwrap()
                .is_none()
        );
        let big = "x".repeat(super::super::MAX_CELL + 10);
        let m = parse_push(arr(vec![bulk("message"), bulk("c"), bulk(&big)]))
            .unwrap()
            .unwrap();
        assert!(
            m.payload.as_str().unwrap().len() <= super::super::MAX_CELL + 3,
            "clipped"
        );
    }

    #[test]
    fn poll_reports_create_change_delete_only_on_difference() {
        assert_eq!(poll_event(Some(1), Some(1)), None);
        assert_eq!(poll_event(None, None), None);
        assert_eq!(poll_event(None, Some(1)), Some("created"));
        assert_eq!(poll_event(Some(1), None), Some("deleted"));
        assert_eq!(poll_event(Some(1), Some(2)), Some("changed"));
    }

    // ---- Live tests against a local Redis on 6379 (`cargo test -- --ignored`). ----

    use crate::probe::live::{local, no_secrets};
    use crate::profiles::Engine;
    use std::sync::mpsc;

    fn start(spec: LiveSpec) -> (oneshot::Sender<()>, mpsc::Receiver<LiveEvent>) {
        crate::tls::install_default_provider();
        let mut p = local(Engine::Redis, 6379, None, None);
        p.read_only = true;
        let (tx, rx) = mpsc::channel();
        let (stop, ready) =
            spawn(p, no_secrets(), None, spec, move |e| tx.send(e).is_ok()).unwrap();
        ready.blocking_recv().unwrap().unwrap();
        (stop, rx)
    }

    async fn writer() -> Conn {
        redis::connect(&local(Engine::Redis, 6379, None, None), &no_secrets(), None)
            .await
            .unwrap()
    }

    fn wait_for(rx: &mpsc::Receiver<LiveEvent>, want: impl Fn(&LiveMsg) -> bool) -> bool {
        let deadline = std::time::Instant::now() + Duration::from_secs(8);
        while let Some(left) = deadline.checked_duration_since(std::time::Instant::now()) {
            match rx.recv_timeout(left) {
                Ok(LiveEvent::Batch { messages, .. }) if messages.iter().any(&want) => return true,
                Ok(LiveEvent::Error { message }) => panic!("{message}"),
                Ok(_) => {}
                Err(_) => return false,
            }
        }
        false
    }

    #[test]
    #[ignore]
    fn pubsub_receives_and_stop_closes_the_subscription() {
        let (stop, rx) = start(LiveSpec::PubSub {
            channels: vec!["vaaradhi:live:test".into()],
            patterns: vec!["vaaradhi:livep:*".into()],
        });
        assert!(matches!(
            rx.recv().unwrap(),
            LiveEvent::Started { mode: "pubsub", .. }
        ));
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let mut w = writer().await;
            w.call(&["PUBLISH", "vaaradhi:live:test", "hello"])
                .await
                .unwrap();
            w.call(&["PUBLISH", "vaaradhi:livep:x", "pat"])
                .await
                .unwrap();
        });
        assert!(wait_for(&rx, |m| m.payload == json!("hello")));
        drop(stop);
        // The thread exits and drops the sink, closing the channel.
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        loop {
            match rx.recv_timeout(Duration::from_millis(100)) {
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
                _ if std::time::Instant::now() > deadline => panic!("subscription still running"),
                _ => {}
            }
        }
    }

    #[test]
    #[ignore]
    fn stream_tail_sees_new_entries_only() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let mut w = writer().await;
            w.call(&["DEL", "vaaradhi:live:stream"]).await.unwrap();
            w.call(&["XADD", "vaaradhi:live:stream", "*", "old", "1"])
                .await
                .unwrap();
        });
        let (_stop, rx) = start(LiveSpec::Stream {
            key: "vaaradhi:live:stream".into(),
            from: None,
        });
        rt.block_on(async {
            let mut w = writer().await;
            w.call(&["XADD", "vaaradhi:live:stream", "*", "new", "2"])
                .await
                .unwrap();
        });
        assert!(wait_for(&rx, |m| m.payload.get(0) == Some(&json!("new"))));
    }

    #[test]
    #[ignore]
    fn watch_reports_changes_by_push_or_poll() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            writer()
                .await
                .call(&["SET", "vaaradhi:live:key", "a"])
                .await
                .unwrap();
        });
        let (_stop, rx) = start(LiveSpec::Watch {
            key: "vaaradhi:live:key".into(),
        });
        assert!(matches!(rx.recv().unwrap(), LiveEvent::Started { .. }));
        rt.block_on(async {
            writer()
                .await
                .call(&["SET", "vaaradhi:live:key", "b"])
                .await
                .unwrap();
        });
        assert!(wait_for(&rx, |m| m.event.is_some()));
    }
}
