//! "Test connection": open the tunnel (if any), connect, read the server version.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use mongodb::bson::doc;
use mongodb::options::{ClientOptions, Credential, ServerAddress, Tls, TlsOptions};
use rustls::pki_types::ServerName;
use serde::Serialize;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio_postgres::config::SslMode;
use tokio_postgres::tls::{MakeTlsConnect, TlsConnect};
use tokio_postgres::{Config as PgConfig, NoTls};
use tokio_postgres_rustls::MakeRustlsConnect;
use zeroize::Zeroizing;

use crate::error::{AppError, AppResult};
use crate::profiles::{Engine, Profile, TlsMode};
use crate::tls;
use crate::tunnel::{SshSecrets, Tunnel};

const TIMEOUT: Duration = Duration::from_secs(10);

pub trait Io: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Io for T {}
type BoxIo = Box<dyn Io>;

pub struct Secrets {
    pub db_password: Option<Zeroizing<String>>,
    pub ssh: SshSecrets,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeResult {
    pub server: String,
    pub latency_ms: u64,
    pub via_ssh: bool,
    pub tls: bool,
}

pub async fn probe(p: &Profile, s: &Secrets, app_known_hosts: PathBuf) -> AppResult<ProbeResult> {
    let started = Instant::now();
    let mut tunnel = match &p.ssh {
        Some(cfg) => Some(Tunnel::open(cfg, &s.ssh, app_known_hosts).await?),
        None => None,
    };
    let server = match p.engine {
        Engine::Postgres => postgres(p, s, tunnel.as_ref()).await,
        Engine::Redis => redis(p, s, tunnel.as_ref()).await,
        Engine::Mongo => mongo(p, s, tunnel.as_mut()).await,
    }
    .map_err(|e| scrub(e, s))?;
    Ok(ProbeResult {
        server,
        latency_ms: started.elapsed().as_millis() as u64,
        via_ssh: tunnel.is_some(),
        tls: !matches!(p.tls, TlsMode::Disable),
    })
}

/// Defence in depth: never let a secret echo back through a driver error.
fn scrub(e: AppError, s: &Secrets) -> AppError {
    let AppError::Connection(mut msg) = e else {
        return e;
    };
    for secret in [&s.db_password, &s.ssh.password, &s.ssh.key_passphrase]
        .into_iter()
        .flatten()
    {
        if !secret.is_empty() {
            msg = msg.replace(secret.as_str(), "••••");
        }
    }
    AppError::Connection(msg)
}

fn conn_err(context: &str, e: impl std::fmt::Display) -> AppError {
    AppError::Connection(format!("{context}: {e}"))
}

async fn raw(p: &Profile, tunnel: Option<&Tunnel>) -> AppResult<BoxIo> {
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

fn client_tls(mode: TlsMode) -> rustls::ClientConfig {
    match mode {
        TlsMode::VerifyFull => tls::verified(),
        _ => tls::unverified(),
    }
}

// ---------- PostgreSQL ----------

async fn postgres(p: &Profile, s: &Secrets, tunnel: Option<&Tunnel>) -> AppResult<String> {
    let mut cfg = PgConfig::new();
    cfg.host(&p.host)
        .port(p.port)
        .application_name("Vaaradhi")
        .connect_timeout(TIMEOUT)
        .user(p.username.as_deref().unwrap_or("postgres"));
    if let Some(db) = &p.database {
        cfg.dbname(db);
    }
    if let Some(pw) = &s.db_password {
        cfg.password(pw.as_bytes());
    }
    if p.read_only {
        cfg.options("-c default_transaction_read_only=on");
    }
    let stream = raw(p, tunnel).await?;
    if matches!(p.tls, TlsMode::Disable) {
        cfg.ssl_mode(SslMode::Disable);
        pg_version(cfg, stream, NoTls).await
    } else {
        cfg.ssl_mode(SslMode::Require);
        let mut make = MakeRustlsConnect::new(client_tls(p.tls));
        let tls =
            <MakeRustlsConnect as MakeTlsConnect<BoxIo>>::make_tls_connect(&mut make, &p.host)
                .map_err(|e| conn_err("TLS setup failed", e))?;
        pg_version(cfg, stream, tls).await
    }
}

async fn pg_version<T>(cfg: PgConfig, stream: BoxIo, tls: T) -> AppResult<String>
where
    T: TlsConnect<BoxIo> + Send,
    T::Stream: Send + 'static,
    T::Future: Send,
{
    let (client, conn) = cfg
        .connect_raw(stream, tls)
        .await
        .map_err(|e| conn_err("PostgreSQL", e))?;
    let task = tokio::spawn(conn);
    let row = client
        .query_one("SHOW server_version", &[])
        .await
        .map_err(|e| conn_err("PostgreSQL", e))?;
    let version: String = row.get(0);
    drop(client);
    task.abort();
    Ok(format!("PostgreSQL {version}"))
}

// ---------- Redis (minimal RESP, so TLS SNI stays correct through tunnels) ----------

async fn redis(p: &Profile, s: &Secrets, tunnel: Option<&Tunnel>) -> AppResult<String> {
    let stream = raw(p, tunnel).await?;
    let stream: BoxIo = if matches!(p.tls, TlsMode::Disable) {
        stream
    } else {
        let name = ServerName::try_from(p.host.clone())
            .map_err(|_| AppError::Invalid("invalid host name for TLS"))?;
        let connector = tokio_rustls::TlsConnector::from(Arc::new(client_tls(p.tls)));
        Box::new(
            connector
                .connect(name, stream)
                .await
                .map_err(|e| conn_err("TLS handshake failed", e))?,
        )
    };
    let mut io = BufReader::new(stream);

    if let Some(pw) = &s.db_password {
        let reply = match &p.username {
            Some(u) => resp(&mut io, &["AUTH", u, pw]).await?,
            None => resp(&mut io, &["AUTH", pw]).await?,
        };
        drop(reply);
    }
    let info = resp(&mut io, &["INFO", "server"]).await?;
    let version = info
        .lines()
        .find_map(|l| {
            l.strip_prefix("redis_version:")
                .or_else(|| l.strip_prefix("valkey_version:"))
        })
        .unwrap_or("unknown")
        .trim()
        .to_owned();
    Ok(format!("Redis {version}"))
}

async fn resp<S: AsyncRead + AsyncWrite + Unpin>(
    io: &mut BufReader<S>,
    args: &[&str],
) -> AppResult<String> {
    let mut out = Zeroizing::new(format!("*{}\r\n", args.len()));
    for a in args {
        out.push_str(&format!("${}\r\n{a}\r\n", a.len()));
    }
    let io_err = |e: std::io::Error| AppError::Connection(format!("Redis: {e}"));
    io.get_mut()
        .write_all(out.as_bytes())
        .await
        .map_err(io_err)?;
    io.get_mut().flush().await.map_err(io_err)?;

    let mut line = String::new();
    tokio::time::timeout(TIMEOUT, io.read_line(&mut line))
        .await
        .map_err(|_| AppError::Timeout)?
        .map_err(io_err)?;
    let line = line.trim_end();
    match line.as_bytes().first() {
        Some(b'+') => Ok(line[1..].to_owned()),
        Some(b'-') => Err(AppError::Connection(format!("Redis: {}", &line[1..]))),
        Some(b'$') => {
            let len: usize = line[1..]
                .parse()
                .map_err(|_| AppError::Connection("Redis: bad reply".into()))?;
            let mut buf = vec![0; len + 2];
            io.read_exact(&mut buf).await.map_err(io_err)?;
            buf.truncate(len);
            Ok(String::from_utf8_lossy(&buf).into_owned())
        }
        _ => Err(AppError::Connection(
            "Redis: unexpected reply (is this a Redis server?)".into(),
        )),
    }
}

// ---------- MongoDB ----------

async fn mongo(p: &Profile, s: &Secrets, tunnel: Option<&mut Tunnel>) -> AppResult<String> {
    let tunneled = tunnel.is_some();
    let (host, port) = match tunnel {
        Some(t) => (
            "127.0.0.1".to_owned(),
            t.forward_local(&p.host, p.port).await?,
        ),
        None => (p.host.clone(), p.port),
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

    let client = mongodb::Client::with_options(opts).map_err(|e| conn_err("MongoDB", e))?;
    let info = client
        .database("admin")
        .run_command(doc! { "buildInfo": 1 })
        .await
        .map_err(|e| conn_err("MongoDB", e))?;
    let version = info.get_str("version").unwrap_or("unknown").to_owned();
    Ok(format!("MongoDB {version}"))
}

/// Live checks against local servers. Run with `cargo test -- --ignored`.
#[cfg(test)]
mod live {
    use super::*;
    use crate::profiles::Environment;

    fn local(engine: Engine, port: u16, user: Option<String>, db: Option<&str>) -> Profile {
        Profile {
            id: None,
            name: "local".into(),
            engine,
            environment: Environment::Local,
            host: "127.0.0.1".into(),
            port,
            database: db.map(Into::into),
            username: user,
            tls: TlsMode::Disable,
            read_only: true,
            ssh: None,
        }
    }

    fn no_secrets() -> Secrets {
        Secrets {
            db_password: None,
            ssh: SshSecrets {
                password: None,
                key_passphrase: None,
            },
        }
    }

    async fn run(p: Profile) -> ProbeResult {
        tls::install_default_provider();
        probe(&p, &no_secrets(), std::env::temp_dir().join("vaaradhi-kh"))
            .await
            .unwrap_or_else(|e| panic!("{e}"))
    }

    #[tokio::test]
    #[ignore]
    async fn postgres_local() {
        let r = run(local(
            Engine::Postgres,
            5432,
            std::env::var("USER").ok(),
            Some("postgres"),
        ))
        .await;
        assert!(r.server.starts_with("PostgreSQL"), "{}", r.server);
    }

    #[tokio::test]
    #[ignore]
    async fn redis_local() {
        let r = run(local(Engine::Redis, 6379, None, None)).await;
        assert!(r.server.starts_with("Redis"), "{}", r.server);
    }

    #[tokio::test]
    #[ignore]
    async fn mongo_local() {
        let r = run(local(Engine::Mongo, 27017, None, None)).await;
        assert!(r.server.starts_with("MongoDB"), "{}", r.server);
    }

    #[tokio::test]
    async fn unreachable_host_is_a_clean_error() {
        tls::install_default_provider();
        let err = probe(
            &local(Engine::Redis, 1, None, None),
            &no_secrets(),
            std::env::temp_dir(),
        )
        .await
        .err()
        .unwrap();
        assert!(matches!(err, AppError::Connection(_)), "{err}");
    }
}
