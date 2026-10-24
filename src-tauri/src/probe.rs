//! "Test connection": open the tunnel (if any), connect, read the server version.

use std::path::PathBuf;
use std::time::Instant;

use serde::Serialize;

use crate::engine::{self, Secrets, scrub};
use crate::error::AppResult;
use crate::profiles::{Engine, Profile, TlsMode};
use crate::tunnel::Tunnel;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeResult {
    pub server: String,
    pub latency_ms: u64,
    pub via_ssh: bool,
    pub tls: bool,
}

/// Must run inside a `LocalSet`.
pub async fn probe(p: &Profile, s: &Secrets, app_known_hosts: PathBuf) -> AppResult<ProbeResult> {
    let started = Instant::now();
    let tunnel = match &p.ssh {
        Some(cfg) => Some(Tunnel::open(cfg, &s.ssh, app_known_hosts).await?),
        None => None,
    };
    let server = async {
        match p.engine {
            Engine::Postgres => {
                engine::pg::version(&engine::pg::connect(p, s, tunnel.as_ref()).await?).await
            }
            Engine::Redis => {
                engine::redis::version(&mut engine::redis::connect(p, s, tunnel.as_ref()).await?)
                    .await
            }
            Engine::Mongo => {
                let (client, _forward) = engine::mongo::connect(p, s, tunnel.as_ref()).await?;
                engine::mongo::version(&client).await
            }
            Engine::Mysql => {
                let (mut c, _forward) = engine::mysql_db::connect(p, s, tunnel.as_ref()).await?;
                let v = engine::mysql_db::version(&mut c).await;
                let _ = c.disconnect().await;
                v
            }
            Engine::Sqlite => engine::sqlite::version(&engine::sqlite::open(p)?).await,
        }
    }
    .await
    .map_err(|e| scrub(e, s))?;
    Ok(ProbeResult {
        server,
        latency_ms: started.elapsed().as_millis() as u64,
        via_ssh: tunnel.is_some(),
        tls: !matches!(p.tls, TlsMode::Disable),
    })
}

/// Live checks against local servers. Run with `cargo test -- --ignored`.
#[cfg(test)]
pub(crate) mod live {
    use super::*;
    use crate::error::AppError;
    use crate::profiles::Environment;
    use crate::tls;
    use crate::tunnel::SshSecrets;

    pub fn local(engine: Engine, port: u16, user: Option<String>, db: Option<&str>) -> Profile {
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
            group: None,
            favorite: false,
            path: None,
        }
    }

    pub fn no_secrets() -> Secrets {
        Secrets {
            db_password: None,
            ssh: SshSecrets {
                password: None,
                key_passphrase: None,
            },
        }
    }

    async fn run(p: Profile) -> AppResult<ProbeResult> {
        tls::install_default_provider();
        let local = tokio::task::LocalSet::new();
        local
            .run_until(async move {
                probe(&p, &no_secrets(), std::env::temp_dir().join("vaaradhi-kh")).await
            })
            .await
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
        .await
        .unwrap();
        assert!(r.server.starts_with("PostgreSQL"), "{}", r.server);
    }

    #[tokio::test]
    #[ignore]
    async fn redis_local() {
        let r = run(local(Engine::Redis, 6379, None, None)).await.unwrap();
        assert!(r.server.starts_with("Redis"), "{}", r.server);
    }

    #[tokio::test]
    #[ignore]
    async fn mongo_local() {
        let r = run(local(Engine::Mongo, 27017, None, None)).await.unwrap();
        assert!(r.server.starts_with("MongoDB"), "{}", r.server);
    }

    #[tokio::test]
    async fn unreachable_host_is_a_clean_error() {
        let err = run(local(Engine::Redis, 1, None, None))
            .await
            .err()
            .unwrap();
        assert!(matches!(err, AppError::Connection(_)), "{err}");
    }
}
