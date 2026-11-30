//! End-to-end SSH tunnel tests against an in-process russh server that forwards
//! to the local Redis. Run with `cargo test -- --ignored`.

use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use russh::Channel;
use russh::keys::{Algorithm, PrivateKey};
use russh::server::{self, Auth, Msg, Session};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;
use uuid::Uuid;

use crate::commands::{AppState, shared_tunnel};
use crate::engine::Secrets;
use crate::error::AppError;
use crate::profiles::{Engine, Environment, Profile, ProfileStore, SshAuth, SshConfig, TlsMode};
use crate::session::{self, Request};
use crate::tunnel::{self, SshSecrets};

#[derive(Clone)]
struct TestSsh {
    connections: Arc<AtomicUsize>,
}

impl server::Handler for TestSsh {
    type Error = russh::Error;

    async fn auth_password(&mut self, user: &str, password: &str) -> Result<Auth, Self::Error> {
        Ok(if user == "tester" && password == "s3cret" {
            Auth::Accept
        } else {
            Auth::reject()
        })
    }

    async fn channel_open_direct_tcpip(
        &mut self,
        channel: Channel<Msg>,
        host: &str,
        port: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: server::ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        let target = (host.to_owned(), port as u16);
        reply.accept().await;
        tokio::spawn(async move {
            if let Ok(mut tcp) = TcpStream::connect(target).await {
                let mut ch = channel.into_stream();
                let _ = tokio::io::copy_bidirectional(&mut tcp, &mut ch).await;
            }
        });
        Ok(())
    }
}

/// Start a server; returns its port, host public key and a connection counter.
async fn start_server() -> (u16, russh::keys::PublicKey, Arc<AtomicUsize>) {
    let key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
    let public = key.public_key().clone();
    let config = Arc::new(server::Config {
        keys: vec![key],
        auth_rejection_time: std::time::Duration::from_millis(10),
        ..Default::default()
    });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let connections = Arc::new(AtomicUsize::new(0));
    let handler = TestSsh {
        connections: connections.clone(),
    };
    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            handler.connections.fetch_add(1, Ordering::SeqCst);
            let (config, handler) = (config.clone(), handler.clone());
            tokio::spawn(async move {
                if let Ok(running) = server::run_stream(config, socket, handler).await {
                    let _ = running.await;
                }
            });
        }
    });
    (port, public, connections)
}

fn state(dir: &std::path::Path) -> AppState {
    AppState {
        profiles: Mutex::new(ProfileStore::new(dir).unwrap()),
        known_hosts: dir.join("known_hosts"),
        pending_host_keys: Mutex::new(HashMap::new()),
        sessions: Mutex::new(HashMap::new()),
        tunnels: tokio::sync::Mutex::new(HashMap::new()),
        history: Mutex::new(crate::history::Store::new(dir)),
        lives: Mutex::new(HashMap::new()),
        probes: Mutex::new(crate::commands::RateLimit::for_probes()),
    }
}

fn redis_via_ssh(ssh_port: u16) -> Profile {
    Profile {
        id: Some(Uuid::new_v4()),
        name: "redis-over-ssh".into(),
        engine: Engine::Redis,
        environment: Environment::Local,
        host: "127.0.0.1".into(),
        port: 6379,
        database: None,
        username: None,
        tls: TlsMode::Disable,
        read_only: true,
        ssh: Some(SshConfig {
            host: "127.0.0.1".into(),
            port: ssh_port,
            username: "tester".into(),
            auth: SshAuth::Password,
        }),
        group: None,
        favorite: false,
        path: None,
    }
}

fn secrets(password: &str) -> Secrets {
    Secrets {
        db_password: None,
        ssh: SshSecrets {
            password: Some(zeroize::Zeroizing::new(password.into())),
            key_passphrase: None,
        },
    }
}

async fn ping(tx: &session::SessionTx) -> serde_json::Value {
    let (reply, rx) = oneshot::channel();
    tx.send(Request {
        op: serde_json::json!({ "op": "query", "text": "PING" }).into(),
        secrets: None,
        reply,
    })
    .unwrap();
    rx.await.unwrap().unwrap()
}

fn tmpdir() -> std::path::PathBuf {
    let d = std::env::temp_dir().join(format!("vaaradhi-ssh-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&d).unwrap();
    d
}

#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn unknown_key_then_trusted_then_shared_and_released() {
    crate::tls::install_default_provider();
    let dir = tmpdir();
    let st = state(&dir);
    let (port, host_key, connections) = start_server().await;
    let p = redis_via_ssh(port);

    // 1. Unknown host key: refused, fingerprint surfaced, nothing persisted.
    let err = shared_tunnel(&st, &p, &secrets("s3cret"))
        .await
        .err()
        .unwrap();
    let AppError::UnknownHostKey { fingerprint, .. } = err else {
        panic!("{err}")
    };
    assert_eq!(fingerprint, tunnel::fingerprint(&host_key));
    assert!(!st.known_hosts.exists());

    // 2. Wrong password is rejected even once the key is trusted.
    tunnel::trust("127.0.0.1", port, &host_key, &st.known_hosts).unwrap();
    let err = shared_tunnel(&st, &p, &secrets("wrong"))
        .await
        .err()
        .unwrap();
    assert!(err.to_string().contains("authentication failed"), "{err}");

    // 3. Trusted + right password: two sessions share one SSH connection.
    let before = connections.load(Ordering::SeqCst);
    let t1 = shared_tunnel(&st, &p, &secrets("s3cret"))
        .await
        .unwrap()
        .unwrap();
    let t2 = shared_tunnel(&st, &p, &secrets("s3cret"))
        .await
        .unwrap()
        .unwrap();
    assert!(Arc::ptr_eq(&t1, &t2));
    assert_eq!(connections.load(Ordering::SeqCst), before + 1);

    let (a, ra) = session::spawn(p.clone(), secrets("s3cret"), Some(t1.clone())).unwrap();
    let (b, rb) = session::spawn(p.clone(), secrets("s3cret"), Some(t2.clone())).unwrap();
    ra.await.unwrap().unwrap();
    rb.await.unwrap().unwrap();
    assert_eq!(ping(&a).await["reply"], "PONG");
    assert_eq!(ping(&b).await["reply"], "PONG");

    // 4. Releasing every user frees the pooled tunnel.
    drop((a, b, t1, t2));
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    let pool = st.tunnels.lock().await;
    assert!(pool.values().all(|w| w.upgrade().is_none()));
}

#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn changed_host_key_is_refused_and_not_trustable() {
    crate::tls::install_default_provider();
    let dir = tmpdir();
    let st = state(&dir);
    let (port, _real_key, _) = start_server().await;
    // Pretend we previously trusted a different key for this host:port.
    let other = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
    tunnel::trust("127.0.0.1", port, other.public_key(), &st.known_hosts).unwrap();

    let err = shared_tunnel(&st, &redis_via_ssh(port), &secrets("s3cret"))
        .await
        .err()
        .unwrap();
    assert!(matches!(err, AppError::HostKeyChanged), "{err}");
    assert!(st.pending_host_keys.lock().unwrap().is_empty());
}
