//! MongoDB. Only read operations are exposed (list + find).

use std::time::Instant;

use futures_util::TryStreamExt;
use mongodb::Client;
use mongodb::bson::{Bson, Document, doc};
use mongodb::options::{ClientOptions, Credential, ServerAddress, Tls, TlsOptions};
use serde_json::{Value as Json, json};

use super::{MAX_ROWS, Node, Secrets, TIMEOUT, conn_err};
use crate::error::{AppError, AppResult};
use crate::profiles::{Profile, TlsMode};
use crate::tunnel::{LocalForward, Tunnel};

/// The returned forward (if tunneled) must live as long as the client.
pub async fn connect(
    p: &Profile,
    s: &Secrets,
    tunnel: Option<&Tunnel>,
) -> AppResult<(Client, Option<LocalForward>)> {
    let tunneled = tunnel.is_some();
    let (host, port, forward) = match tunnel {
        Some(t) => {
            let (port, fwd) = t.forward_local(&p.host, p.port).await?;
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
    // Through a tunnel the driver dials 127.0.0.1, so hostname verification cannot pass;
    // the SSH hop is still authenticated and encrypted end to end.
    opts.tls = Some(match p.tls {
        TlsMode::Disable => Tls::Disabled,
        TlsMode::VerifyFull if !tunneled => Tls::Enabled(TlsOptions::default()),
        _ => Tls::Enabled(
            TlsOptions::builder()
                .allow_invalid_certificates(true)
                .build(),
        ),
    });
    let client = Client::with_options(opts).map_err(|e| conn_err("MongoDB", e))?;
    Ok((client, forward))
}

fn mongo_err(e: mongodb::error::Error) -> AppError {
    conn_err("MongoDB", e)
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
) -> AppResult<Json> {
    let filter = parse_doc(filter, "filter must be a JSON object")?.unwrap_or_default();
    let sort = parse_doc(sort, "sort must be a JSON object")?;
    let limit = (limit as usize).clamp(1, MAX_ROWS) as i64;
    let coll = c.database(db).collection::<Document>(collection);

    let started = Instant::now();
    let mut cursor = coll
        .find(filter.clone())
        .limit(limit)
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
    let total = coll
        .count_documents(filter)
        .max_time(std::time::Duration::from_secs(5))
        .await
        .ok();
    Ok(json!({ "documents": docs, "total": total, "elapsedMs": elapsed }))
}
