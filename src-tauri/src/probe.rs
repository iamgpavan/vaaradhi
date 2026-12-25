//! "Test connection": open the tunnel (if any), connect, read the server version.

use std::sync::Arc;
use std::time::Instant;

use serde::Serialize;

use crate::engine::{self, Secrets, scrub};
use crate::error::AppResult;
use crate::profiles::{Profile, TlsMode};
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
pub async fn probe(
    p: &Profile,
    s: &Secrets,
    trusted: &crate::trusted_hosts::TrustedHosts,
) -> AppResult<ProbeResult> {
    let started = Instant::now();
    let tunnel = match &p.ssh {
        Some(cfg) => Some(Arc::new(Tunnel::open(cfg, &s.ssh, trusted).await?)),
        None => None,
    };
    let server = engine::connect(p, s, tunnel.clone())
        .await
        .map_err(|e| scrub(e, s))?
        .server()
        .to_owned();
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
    use crate::profiles::{Engine, Environment};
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
            pinned: false,
            path: None,
            ca_file: None,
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
                probe(
                    &p,
                    &no_secrets(),
                    &crate::trusted_hosts::TrustedHosts::with_key_source(
                        &std::env::temp_dir().join("vaaradhi-kh"),
                        Box::new(|| Ok(zeroize::Zeroizing::new([2; 32]))),
                    ),
                )
                .await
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
