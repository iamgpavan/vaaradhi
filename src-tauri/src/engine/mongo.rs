//! MongoDB. Reads (browse, find, write-free aggregation) plus structured document
//! edits on writable sessions (see `mongo_edits`); no free-form commands.

use std::time::Instant;

use async_trait::async_trait;
use futures_util::TryStreamExt;
use mongodb::Client;
use mongodb::bson::{Bson, Document, doc};
use mongodb::options::{ClientOptions, Credential, ServerAddress, Tls, TlsOptions};
use serde::Deserialize;
use serde_json::{Value as Json, json};

use super::driver::{Canceller, Driver, Sink, parse_op, to_json};
use super::{MAX_ROWS, Node, Secrets, TIMEOUT, conn_err};
use crate::error::{AppError, AppResult};
use crate::profiles::{Profile, TlsMode};
use crate::tunnel::{LocalForward, Tunnel};

/// Time allowed to reach a cluster given by connection string.
const REMOTE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(20);

/// The returned forward (if tunneled) must live as long as the client.
pub async fn connect(
    p: &Profile,
    s: &Secrets,
    tunnel: Option<&Tunnel>,
) -> AppResult<(Client, Option<LocalForward>)> {
    if let Some(uri) = p.mongo_uri() {
        if tunnel.is_some() {
            return Err(AppError::Invalid(
                "a MongoDB connection string can't be used through an SSH tunnel",
            ));
        }
        return Ok((connect_uri(uri, p, s).await?, None));
    }
    let tunneled = tunnel.is_some();
    let (host, port, forward) = match tunnel {
        Some(t) => {
            // The driver would dial 127.0.0.1 and could not verify the hostname, so
            // the forwarder runs TLS itself against the real host.
            let tls = match p.tls {
                TlsMode::Disable => None,
                _ => Some(super::client_tls(p)?),
            };
            let (port, fwd) = t.forward_local(&p.host, p.port, tls).await?;
            ("127.0.0.1".to_owned(), port, Some(fwd))
        }
        None => (p.host.clone(), p.port, None),
    };
    let mut opts = ClientOptions::builder()
        .hosts(vec![ServerAddress::Tcp {
            host,
            port: Some(port),
        }])
        .direct_connection(true)
        .app_name("Vaaradhi".to_owned())
        .connect_timeout(TIMEOUT)
        .server_selection_timeout(TIMEOUT)
        .build();
    if let Some(user) = &p.username {
        opts.credential = Some(
            Credential::builder()
                .username(user.clone())
                .password(s.db_password.as_ref().map(|pw| pw.to_string()))
                .source(p.database.clone().unwrap_or_else(|| "admin".into()))
                .build(),
        );
    }
    // Through a tunnel TLS is terminated by the forwarder (above), so the driver's
    // loopback leg stays plaintext inside this process.
    opts.tls = Some(match p.tls {
        TlsMode::Disable => Tls::Disabled,
        _ if tunneled => Tls::Disabled,
        TlsMode::VerifyFull => {
            let mut tls = TlsOptions::default();
            tls.ca_file_path = ca_file(p)?;
            Tls::Enabled(tls)
        }
        TlsMode::Require => Tls::Enabled(
            TlsOptions::builder()
                .allow_invalid_certificates(true)
                .build(),
        ),
    });
    let client = Client::with_options(opts).map_err(|e| conn_err("MongoDB", e))?;
    Ok((client, forward))
}

/// The profile's CA file for the driver, which reads it itself. Checked here
/// first, so a bad file gives a clear message instead of a selection timeout.
fn ca_file(p: &Profile) -> AppResult<Option<std::path::PathBuf>> {
    let Some(path) = p.ca_file.as_deref().map(std::path::Path::new) else {
        return Ok(None);
    };
    crate::tls::read_ca_file(path)?;
    Ok(Some(crate::tunnel::expand_home(path)))
}

/// Connect from a connection string (`mongodb://` or `mongodb+srv://`): the
/// driver resolves SRV records and discovers the replica set itself. The
/// profile's user, Keychain password and TLS mode still apply.
async fn connect_uri(uri: &str, p: &Profile, s: &Secrets) -> AppResult<Client> {
    Client::with_options(uri_options(uri, p, s).await?).map_err(mongo_err)
}

async fn uri_options(uri: &str, p: &Profile, s: &Secrets) -> AppResult<ClientOptions> {
    // Validation keeps credentials out of the stored URI. Splice the username
    // back in so the driver pairs it with the URI's authSource/authMechanism.
    let uri = match &p.username {
        Some(user) => with_username(uri, user),
        None => uri.to_owned(),
    };
    let mut opts = tokio::time::timeout(REMOTE_TIMEOUT, ClientOptions::parse(&uri))
        .await
        .map_err(|_| conn_err("MongoDB", "timed out resolving the connection string"))?
        .map_err(mongo_err)?;
    opts.app_name = Some("Vaaradhi".to_owned());
    // Clusters behind a connection string (Atlas) are remote replica sets: every
    // member needs TCP + TLS + auth before one is picked, so allow more time.
    opts.connect_timeout = Some(REMOTE_TIMEOUT);
    opts.server_selection_timeout = Some(REMOTE_TIMEOUT);
    if let Some(cred) = opts.credential.as_mut()
        && cred.username.is_some()
    {
        cred.password = s.db_password.as_ref().map(|pw| pw.to_string());
    }
    // The profile's TLS mode wins (stored passwords are bound to it), but keep
    // URI TLS options such as tlsCAFile when verifying.
    let mut tls = match opts.tls.take() {
        Some(Tls::Enabled(o)) => o,
        _ => TlsOptions::default(),
    };
    opts.tls = Some(match p.tls {
        TlsMode::Disable => Tls::Disabled,
        TlsMode::VerifyFull => {
            tls.allow_invalid_certificates = None;
            if let Some(ca) = ca_file(p)? {
                tls.ca_file_path = Some(ca);
            }
            Tls::Enabled(tls)
        }
        TlsMode::Require => {
            tls.allow_invalid_certificates = Some(true);
            Tls::Enabled(tls)
        }
    });
    Ok(opts)
}

/// `scheme://hosts...` -> `scheme://<percent-encoded user>@hosts...`.
fn with_username(uri: &str, user: &str) -> String {
    let (scheme, rest) = uri.split_once("://").unwrap_or(("mongodb", uri));
    let mut enc = String::with_capacity(user.len());
    for b in user.bytes() {
        if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
            enc.push(b as char);
        } else {
            enc.push_str(&format!("%{b:02X}"));
        }
    }
    format!("{scheme}://{enc}@{rest}")
}

/// Driver errors with a plain-language cause first: connection problems with
/// Atlas usually differ between machines (DNS, IP access list, VPN), and the
/// driver's own message does not say which.
pub(super) fn mongo_err(e: mongodb::error::Error) -> AppError {
    match hint(&e) {
        Some(h) => conn_err("MongoDB", format!("{h}\nDetails: {e}")),
        None => conn_err("MongoDB", e),
    }
}

fn hint(e: &mongodb::error::Error) -> Option<&'static str> {
    use mongodb::error::ErrorKind;
    Some(match e.kind.as_ref() {
        ErrorKind::DnsResolve { .. } => {
            "Couldn't look up the cluster's address (the SRV record of a mongodb+srv:// string). \
             Check the host name and this computer's DNS or VPN; some networks don't answer SRV lookups. \
             If it keeps failing, use the cluster's standard mongodb:// connection string (Atlas: Connect → Drivers, \
             or an older driver version), which lists the hosts directly."
        }
        ErrorKind::Authentication { .. } => {
            "Authentication failed. Check the user name and password; Atlas database users \
             authenticate against the admin database (authSource=admin)."
        }
        ErrorKind::ServerSelection { message, .. } => selection_hint(message),
        _ => return None,
    })
}

/// Server selection failures: the per-server errors inside the message tell
/// whether the request ever left this computer.
fn selection_hint(message: &str) -> &'static str {
    let m = message.to_lowercase();
    if m.contains("certificate") || m.contains("tls") || m.contains("handshake") {
        "The TLS connection failed. Keep TLS on \"verify-full\" for Atlas; a proxy or antivirus \
         that inspects TLS on this computer can also cause this. If the server's certificate comes \
         from a private CA, set the connection's CA file."
    } else if m.contains("network is down") || m.contains("network is unreachable") {
        // ENETDOWN / ENETUNREACH: nothing was sent, so the server's access list is not the cause.
        "This computer has no network route to the cluster (\"network is down\"), so the request never \
         left this Mac. Check Wi-Fi or Ethernet, and that your VPN is connected (or that it is not \
         blocking this traffic), then try again."
    } else {
        "Couldn't reach any server of the cluster in time. For Atlas, add this computer's public IP \
         address to the project's Network Access list. Also check VPN, firewall or proxy rules for \
         outgoing port 27017."
    }
}

pub async fn version(c: &Client) -> AppResult<String> {
    let info = c
        .database("admin")
        .run_command(doc! { "buildInfo": 1 })
        .await
        .map_err(mongo_err)?;
    Ok(format!(
        "MongoDB {}",
        info.get_str("version").unwrap_or("unknown")
    ))
}

pub async fn browse(c: &Client, p: &Profile, path: &[String]) -> AppResult<Vec<Node>> {
    let (names, kind, leaf) = match path {
        [] => {
            // Restricted users may not list databases; fall back to the configured one.
            let names = match c.list_database_names().await {
                Ok(n) => n,
                Err(e) => match &p.database {
                    Some(db) => vec![db.clone()],
                    None => return Err(mongo_err(e)),
                },
            };
            (names, "database", false)
        }
        [db] => {
            let mut names = c
                .database(db)
                .list_collection_names()
                .await
                .map_err(mongo_err)?;
            names.sort();
            (names, "collection", true)
        }
        _ => return Ok(Vec::new()),
    };
    Ok(names
        .into_iter()
        .map(|name| Node {
            name,
            kind,
            detail: None,
            leaf,
            rows: None,
        })
        .collect())
}

fn parse_doc(text: &str, what: &'static str) -> AppResult<Option<Document>> {
    let text = text.trim();
    if text.is_empty() {
        return Ok(None);
    }
    let json: Json = serde_json::from_str(text).map_err(|_| AppError::Invalid(what))?;
    match Bson::try_from(json).map_err(|_| AppError::Invalid(what))? {
        Bson::Document(d) => Ok(Some(d)),
        _ => Err(AppError::Invalid(what)),
    }
}

pub async fn find(
    c: &Client,
    db: &str,
    collection: &str,
    filter: &str,
    sort: &str,
    limit: u32,
    skip: u64,
) -> AppResult<Json> {
    let filter = parse_doc(filter, "filter must be a JSON object")?.unwrap_or_default();
    let sort = parse_doc(sort, "sort must be a JSON object")?;
    let limit = (limit as usize).clamp(1, MAX_ROWS) as i64;
    let coll = c.database(db).collection::<Document>(collection);

    let started = Instant::now();
    let mut cursor = coll
        .find(filter.clone())
        .limit(limit)
        .skip(skip)
        .max_time(std::time::Duration::from_secs(120));
    if let Some(sort) = sort {
        cursor = cursor.sort(sort);
    }
    let docs: Vec<Json> = cursor
        .await
        .map_err(mongo_err)?
        .try_collect::<Vec<Document>>()
        .await
        .map_err(mongo_err)?
        .into_iter()
        .map(|d| Bson::Document(d).into_relaxed_extjson())
        .collect();
    let elapsed = started.elapsed().as_millis() as u64;
    // No filter: the collection's metadata count, instead of scanning every document.
    let estimated = filter.is_empty();
    let total = if estimated {
        coll.estimated_document_count()
            .max_time(std::time::Duration::from_secs(5))
            .await
            .ok()
            .map(|n| n as i64)
    } else {
        coll.count_documents(filter)
            .max_time(std::time::Duration::from_secs(5))
            .await
            .ok()
            .map(|n| n as i64)
    };
    Ok(json!({ "documents": docs, "total": total, "estimated": estimated, "elapsedMs": elapsed }))
}

/// Export every document matching `filter` (in `sort` order) as relaxed extended JSON.
pub async fn export_find(
    c: &Client,
    db: &str,
    collection: &str,
    filter: &str,
    sort: &str,
    sink: &Sink,
) -> AppResult<()> {
    use crate::row_writer::{self, Format};
    if row_writer::lock(sink).format() != Format::Json {
        return Err(AppError::Invalid("documents export as JSON only"));
    }
    let filter = parse_doc(filter, "filter must be a JSON object")?.unwrap_or_default();
    let sort = parse_doc(sort, "sort must be a JSON object")?;
    let coll = c.database(db).collection::<Document>(collection);
    let mut find = coll
        .find(filter)
        .limit(row_writer::MAX_ROWS as i64 + 1)
        .batch_size(1000);
    if let Some(sort) = sort {
        find = find.sort(sort);
    }
    let mut cursor = find.await.map_err(mongo_err)?;
    while let Some(d) = cursor.try_next().await.map_err(mongo_err)? {
        if !row_writer::lock(sink).doc(&Bson::Document(d).into_relaxed_extjson())? {
            break;
        }
    }
    Ok(())
}

/// Insert documents in ordered batches of 1,000. Not one transaction (large imports
/// would exceed MongoDB's transaction time and size limits): on failure, the
/// documents before it stay, and the reply says how many.
pub async fn import(
    c: &Client,
    db: &str,
    collection: &str,
    data: &crate::row_reader::Import,
) -> AppResult<Json> {
    let coll = c.database(db).collection::<Document>(collection);
    let mut batch = Vec::with_capacity(1000);
    let mut done = 0u64;
    let flush = async |batch: &mut Vec<Document>, done: &mut u64| -> Result<(), String> {
        if batch.is_empty() {
            return Ok(());
        }
        let size = batch.len() as u64;
        match coll.insert_many(std::mem::take(batch)).ordered(true).await {
            Ok(_) => {
                *done += size;
                Ok(())
            }
            Err(e) => {
                // Ordered inserts stop at the first failure; count what went in.
                if let mongodb::error::ErrorKind::InsertMany(f) = e.kind.as_ref()
                    && let Some(first) = f
                        .write_errors
                        .as_ref()
                        .and_then(|w| w.iter().map(|x| x.index).min())
                {
                    *done += first as u64;
                }
                Err(mongo_err(e).to_string())
            }
        }
    };
    let mut failure = None;
    for (i, d) in data.documents()?.enumerate() {
        let doc = d.and_then(|j| match Bson::try_from(j) {
            Ok(Bson::Document(d)) => Ok(d),
            _ => Err(AppError::Invalid("every record must be a JSON object")),
        });
        match doc {
            Ok(d) => batch.push(d),
            Err(e) => {
                failure = Some(format!("record {}: {e}", i + 1));
                break;
            }
        }
        if batch.len() == 1000 {
            if let Err(e) = flush(&mut batch, &mut done).await {
                failure = Some(e);
                break;
            }
            data.progress(done, false);
        }
    }
    if failure.is_none()
        && let Err(e) = flush(&mut batch, &mut done).await
    {
        failure = Some(e);
    }
    data.progress(done, true);
    match failure {
        None => Ok(json!({ "inserted": done })),
        Some(e) if done == 0 => Err(AppError::Connection(e)),
        Some(e) => Ok(json!({ "inserted": done, "error": e, "atomic": false })),
    }
}

/// Stages that write. Rejected anywhere in a pipeline, so aggregation stays read-only.
const WRITE_STAGES: &[&str] = &["$out", "$merge"];

fn contains_write_stage(b: &Bson) -> bool {
    match b {
        Bson::Document(d) => d
            .iter()
            .any(|(k, v)| WRITE_STAGES.contains(&k.as_str()) || contains_write_stage(v)),
        Bson::Array(a) => a.iter().any(contains_write_stage),
        _ => false,
    }
}

pub fn parse_pipeline(text: &str) -> AppResult<Vec<Document>> {
    let bad = || AppError::Invalid("pipeline must be a JSON array of stage objects");
    let json: Json = serde_json::from_str(text.trim()).map_err(|_| bad())?;
    let Bson::Array(stages) = Bson::try_from(json).map_err(|_| bad())? else {
        return Err(bad());
    };
    let mut out = Vec::with_capacity(stages.len());
    for stage in stages {
        if contains_write_stage(&stage) {
            return Err(AppError::Invalid("$out and $merge are not allowed"));
        }
        match stage {
            Bson::Document(d) if d.len() == 1 && d.keys().all(|k| k.starts_with('$')) => {
                out.push(d)
            }
            _ => {
                return Err(AppError::Invalid(
                    "each stage must be one {\"$stage\": …} object",
                ));
            }
        }
    }
    Ok(out)
}

pub async fn aggregate(
    c: &Client,
    db: &str,
    collection: &str,
    pipeline: &str,
    limit: u32,
) -> AppResult<Json> {
    let mut stages = parse_pipeline(pipeline)?;
    let limit = (limit as usize).clamp(1, MAX_ROWS) as i64;
    stages.push(doc! { "$limit": limit });
    let started = Instant::now();
    let docs: Vec<Json> = c
        .database(db)
        .collection::<Document>(collection)
        .aggregate(stages)
        .max_time(std::time::Duration::from_secs(120))
        .await
        .map_err(mongo_err)?
        .try_collect::<Vec<Document>>()
        .await
        .map_err(mongo_err)?
        .into_iter()
        .map(|d| Bson::Document(d).into_relaxed_extjson())
        .collect();
    Ok(json!({ "documents": docs, "elapsedMs": started.elapsed().as_millis() as u64 }))
}

fn type_name(b: &Bson) -> &'static str {
    match b {
        Bson::Double(_) | Bson::Int32(_) | Bson::Int64(_) | Bson::Decimal128(_) => "number",
        Bson::String(_) => "string",
        Bson::Boolean(_) => "bool",
        Bson::ObjectId(_) => "objectId",
        Bson::DateTime(_) | Bson::Timestamp(_) => "date",
        Bson::Document(_) => "object",
        Bson::Array(_) => "array",
        Bson::Null | Bson::Undefined => "null",
        Bson::Binary(_) => "binary",
        _ => "other",
    }
}

pub(super) fn walk(
    prefix: &str,
    d: &Document,
    depth: usize,
    out: &mut std::collections::BTreeMap<String, std::collections::BTreeMap<&'static str, u32>>,
) {
    for (k, v) in d {
        let path = if prefix.is_empty() {
            k.clone()
        } else {
            format!("{prefix}.{k}")
        };
        *out.entry(path.clone())
            .or_default()
            .entry(type_name(v))
            .or_default() += 1;
        if let Bson::Document(inner) = v
            && depth < 3
        {
            walk(&path, inner, depth + 1, out);
        }
    }
}

/// Infer fields and types from a random sample (powers the filter builder).
pub async fn sample_schema(c: &Client, db: &str, collection: &str) -> AppResult<Json> {
    let docs: Vec<Document> = c
        .database(db)
        .collection::<Document>(collection)
        .aggregate([doc! { "$sample": { "size": 200 } }])
        .max_time(std::time::Duration::from_secs(20))
        .await
        .map_err(mongo_err)?
        .try_collect()
        .await
        .map_err(mongo_err)?;
    let mut fields = std::collections::BTreeMap::new();
    for d in &docs {
        walk("", d, 0, &mut fields);
    }
    let total = docs.len().max(1) as f64;
    let mut list: Vec<Json> = fields
        .into_iter()
        .map(|(path, types)| {
            let seen: u32 = types.values().sum();
            let mut ts: Vec<_> = types.into_iter().collect();
            ts.sort_by_key(|(_, n)| std::cmp::Reverse(*n));
            json!({
                "path": path,
                "types": ts.iter().map(|(t, _)| *t).collect::<Vec<_>>(),
                "frequency": (seen as f64 / total * 100.0).round() / 100.0,
            })
        })
        .collect();
    list.sort_by(|a, b| {
        let fa = a["frequency"].as_f64().unwrap_or(0.0);
        let fb = b["frequency"].as_f64().unwrap_or(0.0);
        let id_first = |v: &Json| v["path"] != "_id";
        id_first(a).cmp(&id_first(b)).then(fb.total_cmp(&fa))
    });
    Ok(json!({ "sampled": docs.len(), "fields": list }))
}

pub async fn indexes(c: &Client, db: &str, collection: &str) -> AppResult<Json> {
    let list: Vec<mongodb::IndexModel> = c
        .database(db)
        .collection::<Document>(collection)
        .list_indexes()
        .await
        .map_err(mongo_err)?
        .try_collect()
        .await
        .map_err(mongo_err)?;
    Ok(Json::Array(
        list.into_iter()
            .map(|ix| {
                let o = ix.options.unwrap_or_default();
                json!({
                    "name": o.name,
                    "keys": Bson::Document(ix.keys).into_relaxed_extjson(),
                    "unique": o.unique.unwrap_or(false),
                    "sparse": o.sparse.unwrap_or(false),
                    "ttlSeconds": o.expire_after.map(|d| d.as_secs()),
                })
            })
            .collect(),
    ))
}

pub struct MongoDriver {
    client: Client,
    profile: Profile,
    server: String,
    /// Held only to keep the tunneled port open.
    _forward: Option<LocalForward>,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
enum MongoOp {
    Browse {
        path: Vec<String>,
    },
    Find {
        db: String,
        collection: String,
        filter: String,
        sort: String,
        limit: u32,
        /// Documents to skip (paging).
        #[serde(default)]
        skip: u64,
    },
    Aggregate {
        db: String,
        collection: String,
        pipeline: String,
        limit: u32,
    },
    SampleSchema {
        db: String,
        collection: String,
    },
    Indexes {
        db: String,
        collection: String,
    },
    Overview,
    /// `schema` is a database: the diagram's picker lists databases as schemas.
    SchemaGraph {
        schema: String,
    },
    /// Stop an operation listed in the Overview (`killOp`).
    KillOperation {
        id: String,
    },
    /// Staged document edits, saved together (see `mongo_edits`).
    ApplyEdits {
        db: String,
        collection: String,
        edits: Vec<super::mongo_edits::MongoEdit>,
    },
}

impl MongoDriver {
    pub async fn connect(p: &Profile, s: &Secrets, tunnel: Option<&Tunnel>) -> AppResult<Self> {
        let (client, forward) = connect(p, s, tunnel).await?;
        let server = version(&client).await?;
        Ok(Self {
            client,
            profile: p.clone(),
            server,
            _forward: forward,
        })
    }
}

#[async_trait(?Send)]
impl Driver for MongoDriver {
    fn server(&self) -> &str {
        &self.server
    }

    fn database(&self) -> Option<String> {
        self.profile.database.clone()
    }

    /// No free-form statements: reads, write-free pipelines and structured edits only.
    fn danger(&self, _: &str) -> Option<&'static str> {
        None
    }

    fn canceller(&self) -> Canceller {
        Canceller::Abort {
            breaks_session: false,
        }
    }

    async fn import(&mut self, op: Json, data: &super::driver::ImportData) -> AppResult<Json> {
        super::driver::import_allowed(self.profile.read_only)?;
        #[derive(Deserialize)]
        struct Target {
            db: String,
            collection: String,
        }
        let t: Target = parse_op(op)?;
        import(&self.client, &t.db, &t.collection, data).await
    }

    async fn export(&mut self, op: Json, sink: &Sink) -> AppResult<()> {
        #[derive(Deserialize)]
        #[serde(tag = "op", rename_all = "camelCase")]
        enum Export {
            ExportFind {
                db: String,
                collection: String,
                #[serde(default)]
                filter: String,
                #[serde(default)]
                sort: String,
            },
        }
        let Export::ExportFind {
            db,
            collection,
            filter,
            sort,
        } = parse_op(op)?;
        export_find(&self.client, &db, &collection, &filter, &sort, sink).await
    }

    async fn call(&mut self, op: Json) -> AppResult<Json> {
        let c = &self.client;
        match parse_op(op)? {
            MongoOp::Browse { path } => to_json(browse(c, &self.profile, &path).await?),
            MongoOp::Find {
                db,
                collection,
                filter,
                sort,
                limit,
                skip,
            } => find(c, &db, &collection, &filter, &sort, limit, skip).await,
            MongoOp::Aggregate {
                db,
                collection,
                pipeline,
                limit,
            } => aggregate(c, &db, &collection, &pipeline, limit).await,
            MongoOp::ApplyEdits {
                db,
                collection,
                edits,
            } => {
                super::mongo_edits::apply(c, self.profile.read_only, &db, &collection, &edits).await
            }
            MongoOp::SampleSchema { db, collection } => sample_schema(c, &db, &collection).await,
            MongoOp::Indexes { db, collection } => indexes(c, &db, &collection).await,
            MongoOp::Overview => {
                super::mongo_meta::overview(c, self.profile.database.as_deref()).await
            }
            MongoOp::SchemaGraph { schema } => super::mongo_meta::schema_graph(c, &schema).await,
            MongoOp::KillOperation { id } => {
                super::driver::kill_allowed(self.profile.read_only)?;
                super::mongo_meta::kill(c, &id).await
            }
        }
    }
}

#[cfg(test)]
mod tests {

    #[tokio::test]
    async fn unreachable_cluster_explains_access_list_and_network() {
        let opts = mongodb::options::ClientOptions::builder()
            .hosts(vec![mongodb::options::ServerAddress::Tcp {
                host: "127.0.0.1".into(),
                port: Some(1),
            }])
            .server_selection_timeout(std::time::Duration::from_millis(300))
            .build();
        let c = mongodb::Client::with_options(opts).unwrap();
        let msg = super::version(&c).await.unwrap_err().to_string();
        assert!(msg.contains("Network Access list"), "{msg}");
        assert!(msg.contains("Details:"), "{msg}");
    }

    #[test]
    fn network_down_does_not_blame_the_access_list() {
        let m = "Kind: Server selection timeout: No available servers. Topology: { Servers: [ { Address: \
                 a.mongodb.net:27017, Error: Kind: I/O error: Network is down (os error 50) } ] }";
        let h = super::selection_hint(m);
        assert!(h.contains("network is down"), "{h}");
        assert!(!h.contains("Network Access list"), "{h}");
        assert!(super::selection_hint("Network is unreachable (os error 51)").contains("VPN"));
        assert!(super::selection_hint("connection refused").contains("Network Access list"));
    }

    #[tokio::test]
    #[ignore]
    async fn unresolvable_srv_explains_dns() {
        let e = mongodb::options::ClientOptions::parse("mongodb+srv://no-such-cluster.invalid")
            .await
            .unwrap_err();
        let msg = super::mongo_err(e).to_string();
        assert!(msg.contains("SRV record"), "{msg}");
    }
    use super::{parse_pipeline, with_username};

    #[test]
    fn username_is_spliced_in_percent_encoded() {
        assert_eq!(
            with_username(
                "mongodb+srv://dev.example.net/?authSource=admin",
                "svc@a:b/c"
            ),
            "mongodb+srv://svc%40a%3Ab%2Fc@dev.example.net/?authSource=admin"
        );
        assert_eq!(
            with_username("mongodb://h1:27017,h2:27017", "athena-svc_1"),
            "mongodb://athena-svc_1@h1:27017,h2:27017"
        );
    }

    #[tokio::test]
    async fn uri_options_keep_auth_source_and_take_the_password() {
        use super::super::{Secrets, SshSecrets};
        use crate::profiles::{Engine, Environment, Profile, TlsMode};
        let p = Profile {
            id: None,
            name: "atlas".into(),
            engine: Engine::Mongo,
            environment: Environment::Dev,
            host: "mongodb://h1:27017,h2:27017/app?replicaSet=rs0&authSource=admin".into(),
            port: 27017,
            database: None,
            username: Some("svc".into()),
            tls: TlsMode::VerifyFull,
            read_only: true,
            ssh: None,
            path: None,
            ca_file: None,
            group: None,
            favorite: false,
            pinned: false,
        };
        let s = Secrets {
            db_password: Some(zeroize::Zeroizing::new("pw".into())),
            ssh: SshSecrets {
                password: None,
                key_passphrase: None,
            },
        };
        let o = super::uri_options(p.mongo_uri().unwrap(), &p, &s)
            .await
            .unwrap();
        assert_eq!(o.hosts.len(), 2);
        assert_eq!(o.repl_set_name.as_deref(), Some("rs0"));
        assert_eq!(o.default_database.as_deref(), Some("app"));
        let cred = o.credential.unwrap();
        assert_eq!(cred.username.as_deref(), Some("svc"));
        assert_eq!(cred.password.as_deref(), Some("pw"));
        assert_eq!(cred.source.as_deref(), Some("admin"));
        assert!(matches!(o.tls, Some(mongodb::options::Tls::Enabled(_))));
        assert_eq!(o.app_name.as_deref(), Some("Vaaradhi"));
    }

    #[test]
    fn pipeline_rejects_writes_anywhere() {
        assert!(parse_pipeline(r#"[{"$match": {}}, {"$out": "x"}]"#).is_err());
        assert!(parse_pipeline(r#"[{"$merge": {"into": "x"}}]"#).is_err());
        assert!(parse_pipeline(r#"[{"$facet": {"a": [{"$out": "x"}]}}]"#).is_err());
        assert!(
            parse_pipeline(
                r#"[{"$lookup": {"from": "y", "pipeline": [{"$merge": "z"}], "as": "j"}}]"#
            )
            .is_err()
        );
    }

    #[test]
    fn pipeline_shape_is_validated() {
        assert!(parse_pipeline(r#"{"$match": {}}"#).is_err());
        assert!(parse_pipeline(r#"[{"$match": {}, "$limit": 1}]"#).is_err());
        assert!(parse_pipeline(r#"[{"match": {}}]"#).is_err());
        assert_eq!(
            parse_pipeline(r#"[{"$match": {"a": 1}}, {"$count": "n"}]"#)
                .unwrap()
                .len(),
            2
        );
    }

    #[test]
    fn pipeline_accepts_extended_json() {
        let p = parse_pipeline(r#"[{"$match": {"_id": {"$oid": "65f0c0ffee0000000000abcd"}}}]"#)
            .unwrap();
        assert!(
            p[0].get_document("$match")
                .unwrap()
                .get_object_id("_id")
                .is_ok()
        );
    }
}
