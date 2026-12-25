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
use crate::trusted_hosts::TrustedHosts;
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

fn trusted(dir: &std::path::Path) -> TrustedHosts {
    TrustedHosts::with_key_source(dir, Box::new(|| Ok(zeroize::Zeroizing::new([4; 32]))))
}

fn state(dir: &std::path::Path) -> AppState {
    AppState {
        profiles: Mutex::new(ProfileStore::new(dir).unwrap()),
        trusted_hosts: Arc::new(trusted(dir)),
        pending_host_keys: Mutex::new(HashMap::new()),
        sessions: Mutex::new(HashMap::new()),
        tunnels: tokio::sync::Mutex::new(HashMap::new()),
        history: Mutex::new(crate::history::Store::new(dir)),
        lives: Mutex::new(HashMap::new()),
        probes: Mutex::new(crate::commands::RateLimit::for_probes()),
        auth: Mutex::new(crate::auth::Gate::default()),
        auth_flight: tokio::sync::Mutex::new(()),
        unlocks: Mutex::new(crate::commands::RateLimit::for_unlocks()),
        staged: Mutex::new(HashMap::new()),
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
        pinned: false,
        path: None,
        ca_file: None,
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
        sink: None,
        source: None,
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
    assert!(
        st.trusted_hosts
            .lookup("127.0.0.1", port)
            .unwrap()
            .is_empty()
    );

    // 2. Wrong password is rejected even once the key is trusted.
    st.trusted_hosts
        .trust("127.0.0.1", port, &host_key)
        .unwrap();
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
    assert!(
        pool.values()
            .all(|s| s.try_lock().is_ok_and(|w| w.upgrade().is_none()))
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn changed_host_key_is_refused_until_replaced() {
    crate::tls::install_default_provider();
    let dir = tmpdir();
    let st = state(&dir);
    let (port, real_key, _) = start_server().await;
    // Pretend we previously trusted a different key for this host:port.
    let other = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
    st.trusted_hosts
        .trust("127.0.0.1", port, other.public_key())
        .unwrap();
    // An unrelated host's entry must survive the replacement.
    st.trusted_hosts
        .trust("10.0.0.9", 2222, other.public_key())
        .unwrap();

    // 1. Refused, with both fingerprints, and held pending as a change.
    let err = shared_tunnel(&st, &redis_via_ssh(port), &secrets("s3cret"))
        .await
        .err()
        .unwrap();
    let AppError::HostKeyChanged {
        fingerprint,
        old_fingerprint,
        key_source,
        ..
    } = &err
    else {
        panic!("{err}")
    };
    assert_eq!(*fingerprint, tunnel::fingerprint(&real_key));
    assert_eq!(*old_fingerprint, tunnel::fingerprint(other.public_key()));
    assert_eq!(*key_source, "app");
    let json = serde_json::to_value(&err).unwrap();
    assert_eq!(json["code"], "host_key_changed");
    assert_eq!(json["oldFingerprint"], *old_fingerprint);
    assert!(json.get("key").is_none());
    {
        let pending = st.pending_host_keys.lock().unwrap();
        let (pk, changed) = pending.get(&("127.0.0.1".into(), port)).unwrap();
        assert!(*changed && *pk == real_key);
    }

    // 2. Replacing leaves exactly the new key for this host, others untouched.
    tunnel::replace("127.0.0.1", port, &real_key, &st.trusted_hosts, None).unwrap();
    assert_eq!(
        st.trusted_hosts.lookup("127.0.0.1", port).unwrap(),
        vec![(real_key.clone(), vec![])]
    );
    assert_eq!(st.trusted_hosts.lookup("10.0.0.9", 2222).unwrap().len(), 1);
    shared_tunnel(&st, &redis_via_ssh(port), &secrets("s3cret"))
        .await
        .unwrap();
}

// ---------- TLS interception (MITM) ----------
//
// An impostor database presenting a self-signed certificate. `verify-full` must
// refuse it, directly and through the SSH forwarder; `require` accepts it, which
// is exactly why the connection form warns about that mode.

/// A TLS echo server with a self-signed certificate for `cert_host`.
async fn impostor_tls_server(cert_host: &str) -> u16 {
    let cert = rcgen::generate_simple_self_signed(vec![cert_host.to_owned()]).unwrap();
    tls_server(cert.cert.der().clone(), &cert.signing_key).await
}

async fn tls_server(cert: rustls::pki_types::CertificateDer<'static>, key: &rcgen::KeyPair) -> u16 {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let key = rustls::pki_types::PrivateKeyDer::Pkcs8(key.serialize_der().into());
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let cfg = rustls::ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![cert], key)
        .unwrap();
    let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(cfg));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((tcp, _)) = listener.accept().await {
            let acceptor = acceptor.clone();
            tokio::spawn(async move {
                if let Ok(mut tls) = acceptor.accept(tcp).await {
                    let mut buf = [0u8; 4];
                    if tls.read_exact(&mut buf).await.is_ok() {
                        let _ = tls.write_all(&buf).await;
                        let _ = tls.flush().await;
                    }
                }
            });
        }
    });
    port
}

async fn handshake(cfg: rustls::ClientConfig, port: u16) -> Result<(), std::io::Error> {
    let tcp = TcpStream::connect(("127.0.0.1", port)).await?;
    let name = rustls::pki_types::ServerName::try_from("localhost").unwrap();
    tokio_rustls::TlsConnector::from(Arc::new(cfg))
        .connect(name, tcp)
        .await
        .map(drop)
}

#[tokio::test]
async fn verify_full_refuses_an_impostor_certificate() {
    crate::tls::install_default_provider();
    let port = impostor_tls_server("localhost").await;
    assert!(handshake(crate::tls::verified(), port).await.is_err());
}

/// A private CA: its PEM file, and a server with a certificate it issued.
async fn private_ca_server(cert_host: &str) -> (std::path::PathBuf, u16) {
    let mut params = rcgen::CertificateParams::new(Vec::new()).unwrap();
    params.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
    let ca_key = rcgen::KeyPair::generate().unwrap();
    let ca = params.self_signed(&ca_key).unwrap();
    let file = tmpdir().join("ca.pem");
    std::fs::write(&file, ca.pem()).unwrap();
    let key = rcgen::KeyPair::generate().unwrap();
    let cert = rcgen::CertificateParams::new(vec![cert_host.to_owned()])
        .unwrap()
        .signed_by(&key, &rcgen::Issuer::new(params, ca_key))
        .unwrap();
    (file, tls_server(cert.der().clone(), &key).await)
}

#[tokio::test]
async fn ca_file_verifies_only_servers_it_issued() {
    crate::tls::install_default_provider();
    let (ca, port) = private_ca_server("localhost").await;
    let with_ca = |f: &std::path::Path| crate::tls::verified_with_ca(f).unwrap();
    assert!(handshake(with_ca(&ca), port).await.is_ok());
    // Unknown to the system roots, and to another private CA.
    assert!(handshake(crate::tls::verified(), port).await.is_err());
    let (other_ca, wrong_host) = private_ca_server("other.internal").await;
    assert!(handshake(with_ca(&other_ca), port).await.is_err());
    // The right CA does not excuse the wrong host name.
    assert!(handshake(with_ca(&other_ca), wrong_host).await.is_err());
}

#[tokio::test]
async fn require_mode_accepts_an_impostor_certificate() {
    crate::tls::install_default_provider();
    let port = impostor_tls_server("localhost").await;
    assert!(handshake(crate::tls::unverified(), port).await.is_ok());
}

/// An authenticated tunnel to the in-process SSH server.
async fn open_tunnel() -> tunnel::Tunnel {
    crate::tls::install_default_provider();
    let dir = tmpdir();
    let (port, key, _) = start_server().await;
    let trusted = trusted(&dir);
    trusted.trust("127.0.0.1", port, &key).unwrap();
    let cfg = redis_via_ssh(port).ssh.unwrap();
    tunnel::Tunnel::open(&cfg, &secrets("s3cret").ssh, &trusted)
        .await
        .unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn tunneled_verify_full_refuses_an_impostor() {
    let t = open_tunnel().await;
    let db = impostor_tls_server("localhost").await;
    let err = t
        .forward_local("localhost", db, Some(crate::tls::verified()))
        .await
        .err()
        .expect("impostor must be refused");
    assert!(err.to_string().contains("TLS handshake failed"), "{err}");
}

#[tokio::test(flavor = "multi_thread")]
async fn forwarder_tls_relays_end_to_end() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let t = open_tunnel().await;
    let db = impostor_tls_server("localhost").await;
    let (local, _guard) = t
        .forward_local("localhost", db, Some(crate::tls::unverified()))
        .await
        .unwrap();
    // The driver side is plaintext over loopback; the forwarder adds TLS upstream.
    let mut s = TcpStream::connect(("127.0.0.1", local)).await.unwrap();
    s.write_all(b"ping").await.unwrap();
    let mut buf = [0u8; 4];
    s.read_exact(&mut buf).await.unwrap();
    assert_eq!(&buf, b"ping");
}
