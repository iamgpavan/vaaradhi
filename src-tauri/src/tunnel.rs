//! SSH tunnels with strict host-key verification.
//!
//! Host keys are checked against `~/.ssh/known_hosts` and Vaaradhi's own
//! encrypted trusted-host store (`trusted_hosts`; rules: [`check_sources`]).
//! Unknown keys are never auto-accepted: the fingerprint is returned to the UI
//! and the user must explicitly trust it. A changed key is refused; the UI
//! shows both fingerprints and the user may replace it only after owner
//! authentication. A replacement overrides only the exact `~/.ssh/known_hosts`
//! key it was approved against, and that file is never written.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use russh::client::{self, Handle};
use russh::keys::{self, HashAlg, PrivateKeyWithHashAlg, PublicKey, PublicKeyOrCertificate};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use zeroize::Zeroizing;

use crate::error::{AppError, AppResult};
use crate::profiles::{SshAuth, SshConfig};
use crate::trusted_hosts::{TrustedHosts, TrustedKey};

/// Where a recorded key came from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum KeySource {
    /// The user's `~/.ssh/known_hosts` (read-only for Vaaradhi).
    User,
    /// Vaaradhi's own trusted-host store.
    App,
}

impl KeySource {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::User => "ssh",
            Self::App => "app",
        }
    }
}

/// Outcome of host-key verification, captured by the handler.
#[derive(Clone, Debug)]
pub enum HostKeyIssue {
    Unknown(PublicKey),
    Changed {
        new: PublicKey,
        old: PublicKey,
        source: KeySource,
    },
    Certificate,
}

pub struct Verifier {
    host: String,
    port: u16,
    user_known_hosts: Option<PathBuf>,
    /// Vaaradhi's trusted keys for this host, loaded before connecting.
    app: Vec<TrustedKey>,
    issue: Arc<Mutex<Option<HostKeyIssue>>>,
}

impl Verifier {
    fn record(&self, issue: HostKeyIssue) -> Result<bool, russh::Error> {
        *self.issue.lock().expect("issue lock") = Some(issue);
        Ok(false)
    }
}

pub fn user_known_hosts() -> Option<PathBuf> {
    home::home_dir().map(|h| h.join(".ssh/known_hosts"))
}

/// Same-algorithm keys recorded for `host:port` in the user's file (handles
/// hashed hosts). Unreadable or malformed files count as "no entries".
fn user_keys(host: &str, port: u16, key: &PublicKey, path: Option<&Path>) -> Vec<PublicKey> {
    let Some(path) = path else { return vec![] };
    keys::known_hosts::known_host_keys_path(host, port, path)
        .unwrap_or_default()
        .into_iter()
        .map(|(_, k)| k)
        .filter(|k| k.algorithm() == key.algorithm())
        .collect()
}

/// Verify `key` for `host:port` against `~/.ssh/known_hosts` (`user`) and
/// Vaaradhi's trusted keys for that host (`app`).
///
/// - A match in `~/.ssh/known_hosts` is accepted.
/// - A match in Vaaradhi's store is accepted only if `~/.ssh/known_hosts` has
///   no conflicting key, or every conflicting key there is one the user
///   explicitly overrode in Vaaradhi. If `~/.ssh/known_hosts` changed since
///   (e.g. the user recorded a rotated key there), it wins and the change is
///   reported.
/// - Otherwise any conflicting key is a change; no entry at all is unknown.
// Cold path, once per SSH handshake; boxing the error buys nothing here.
#[allow(clippy::result_large_err)]
pub(crate) fn check_sources(
    host: &str,
    port: u16,
    key: &PublicKey,
    user: Option<&Path>,
    app: &[TrustedKey],
) -> Result<(), HostKeyIssue> {
    let changed = |old: PublicKey, source| HostKeyIssue::Changed {
        new: key.clone(),
        old,
        source,
    };
    let user_keys = user_keys(host, port, key, user);
    if user_keys.iter().any(|k| k == key) {
        return Ok(());
    }
    let app: Vec<&TrustedKey> = app
        .iter()
        .filter(|(k, _)| k.algorithm() == key.algorithm())
        .collect();
    let conflicts: Vec<PublicKey> = user_keys.into_iter().filter(|k| k != key).collect();
    if let Some((_, overrides)) = app.iter().find(|(k, _)| k == key) {
        return match conflicts
            .into_iter()
            .find(|k| !overrides.contains(&fingerprint(k)))
        {
            None => Ok(()),
            Some(old) => Err(changed(old, KeySource::User)),
        };
    }
    if let Some(old) = conflicts.into_iter().next() {
        return Err(changed(old, KeySource::User));
    }
    if let Some((old, _)) = app.into_iter().next() {
        return Err(changed(old.clone(), KeySource::App));
    }
    Err(HostKeyIssue::Unknown(key.clone()))
}

impl client::Handler for Verifier {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let PublicKeyOrCertificate::PublicKey { key, .. } = server_key else {
            return self.record(HostKeyIssue::Certificate);
        };
        match check_sources(
            &self.host,
            self.port,
            key,
            self.user_known_hosts.as_deref(),
            &self.app,
        ) {
            Ok(()) => Ok(true),
            Err(issue) => self.record(issue),
        }
    }
}

pub fn fingerprint(key: &PublicKey) -> String {
    key.fingerprint(HashAlg::Sha256).to_string()
}

/// TCP connect plus SSH handshake (host key check included).
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
/// Login, generous because an agent may wait for a hardware-key touch.
const AUTH_TIMEOUT: Duration = Duration::from_secs(60);

/// Secrets needed to authenticate the SSH hop.
pub struct SshSecrets {
    pub password: Option<Zeroizing<String>>,
    pub key_passphrase: Option<Zeroizing<String>>,
}

/// An authenticated SSH connection. Shared (via `Arc`) by every session on the
/// same server; the SSH connection closes when the last user drops it.
pub struct Tunnel {
    handle: Arc<Handle<Verifier>>,
}

impl Tunnel {
    pub async fn open(
        cfg: &SshConfig,
        secrets: &SshSecrets,
        trusted: &TrustedHosts,
    ) -> AppResult<Self> {
        // Fail closed: if the store cannot be read, no key can be verified.
        let app = trusted.lookup(&cfg.host, cfg.port).map_err(|e| {
            AppError::Ssh(format!(
                "could not read Vaaradhi's trusted SSH host keys ({e}). If the Keychain \
                 prompt was denied, try again; if the file is damaged, delete \
                 known_hosts.enc in ~/Library/Application Support/com.vaaradhi.app and \
                 re-approve your hosts"
            ))
        })?;
        let issue = Arc::new(Mutex::new(None));
        let verifier = Verifier {
            host: cfg.host.clone(),
            port: cfg.port,
            user_known_hosts: user_known_hosts(),
            app,
            issue: issue.clone(),
        };
        let config = Arc::new(client::Config {
            inactivity_timeout: Some(Duration::from_secs(300)),
            keepalive_interval: Some(Duration::from_secs(30)),
            ..Default::default()
        });

        let connect = client::connect(config, (cfg.host.as_str(), cfg.port), verifier);
        let mut handle = match tokio::time::timeout(CONNECT_TIMEOUT, connect)
            .await
            .map_err(|_| {
                AppError::Ssh(format!(
                    "SSH host {}:{} did not answer within {} s",
                    cfg.host,
                    cfg.port,
                    CONNECT_TIMEOUT.as_secs()
                ))
            })? {
            Ok(h) => h,
            Err(e) => {
                let recorded = issue.lock().expect("issue lock").clone();
                return Err(match recorded {
                    Some(HostKeyIssue::Unknown(key)) => AppError::UnknownHostKey {
                        host: cfg.host.clone(),
                        port: cfg.port,
                        fingerprint: fingerprint(&key),
                        key: Box::new(key),
                    },
                    Some(HostKeyIssue::Changed { new, old, source }) => AppError::HostKeyChanged {
                        host: cfg.host.clone(),
                        port: cfg.port,
                        fingerprint: fingerprint(&new),
                        old_fingerprint: fingerprint(&old),
                        key_source: source.as_str(),
                        key: Box::new(new),
                    },
                    Some(HostKeyIssue::Certificate) => {
                        AppError::Ssh("SSH host certificates are not supported yet".into())
                    }
                    None => AppError::Ssh(format!("could not reach SSH host: {e}")),
                });
            }
        };

        tokio::time::timeout(AUTH_TIMEOUT, authenticate(&mut handle, cfg, secrets))
            .await
            .map_err(|_| {
                AppError::Ssh(format!(
                    "SSH login did not finish within {} s",
                    AUTH_TIMEOUT.as_secs()
                ))
            })??;
        Ok(Self {
            handle: Arc::new(handle),
        })
    }

    /// Open a direct-tcpip channel to `host:port` as seen from the SSH server.
    pub async fn stream(
        &self,
        host: &str,
        port: u16,
    ) -> AppResult<russh::ChannelStream<client::Msg>> {
        let ch = self
            .handle
            .channel_open_direct_tcpip(host, port.into(), "127.0.0.1", 0)
            .await
            .map_err(|e| {
                if self.handle.is_closed() {
                    AppError::Disconnected("SSH tunnel closed".into())
                } else {
                    AppError::Ssh(format!("tunnel to target failed: {e}"))
                }
            })?;
        Ok(ch.into_stream())
    }

    pub fn is_alive(&self) -> bool {
        !self.handle.is_closed()
    }

    /// Forward an ephemeral loopback port to `host:port`, for drivers that cannot
    /// take a custom stream. Lives as long as the returned guard.
    ///
    /// Only connections from this process are relayed (see [`crate::peer`]), so
    /// other local processes and users cannot ride the tunnel. With `tls`, the
    /// forwarder itself runs TLS to the target using the real host name for SNI and
    /// certificate verification; the driver then speaks plaintext over loopback.
    pub async fn forward_local(
        &self,
        host: &str,
        port: u16,
        tls: Option<rustls::ClientConfig>,
    ) -> AppResult<(u16, LocalForward)> {
        let tls = match tls {
            Some(cfg) => {
                let name = rustls::pki_types::ServerName::try_from(host.to_owned())
                    .map_err(|_| AppError::Invalid("invalid host name for TLS"))?;
                Some((tokio_rustls::TlsConnector::from(Arc::new(cfg)), name))
            }
            None => None,
        };
        // Preflight one handshake so certificate problems surface as a clear error
        // instead of the driver's generic "connection closed".
        if let Some((connector, name)) = &tls {
            let s = self.stream(host, port).await?;
            connector
                .connect(name.clone(), s)
                .await
                .map_err(|e| AppError::Connection(format!("TLS handshake failed: {e}")))?;
        }
        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        let local = listener.local_addr()?;
        let handle = self.handle.clone();
        let host = host.to_owned();
        let task = tokio::spawn(async move {
            while let Ok((mut socket, peer)) = listener.accept().await {
                if !crate::peer::is_own_connection(peer, local) {
                    continue; // dropped: not one of our drivers
                }
                let handle = handle.clone();
                let host = host.clone();
                let tls = tls.clone();
                tokio::spawn(async move {
                    let Ok(ch) = handle
                        .channel_open_direct_tcpip(host, port.into(), "127.0.0.1", 0)
                        .await
                    else {
                        return;
                    };
                    let remote = ch.into_stream();
                    match tls {
                        None => {
                            let mut remote = remote;
                            let _ = tokio::io::copy_bidirectional(&mut socket, &mut remote).await;
                        }
                        // A failed handshake (bad cert, wrong host) drops the socket, so
                        // the driver sees a connection error rather than an insecure link.
                        Some((connector, name)) => {
                            if let Ok(mut remote) = connector.connect(name, remote).await {
                                let _ =
                                    tokio::io::copy_bidirectional(&mut socket, &mut remote).await;
                            }
                        }
                    }
                });
            }
        });
        Ok((local.port(), LocalForward(task)))
    }
}

/// Stops a local port forward when dropped.
pub struct LocalForward(JoinHandle<()>);

impl Drop for LocalForward {
    fn drop(&mut self) {
        self.0.abort();
    }
}

async fn authenticate(
    handle: &mut Handle<Verifier>,
    cfg: &SshConfig,
    secrets: &SshSecrets,
) -> AppResult<()> {
    let user = cfg.username.as_str();
    let rsa_hash = handle
        .best_supported_rsa_hash()
        .await
        .ok()
        .flatten()
        .flatten();
    let ok = match &cfg.auth {
        SshAuth::Password => {
            let pw = secrets
                .password
                .as_ref()
                .ok_or(AppError::Invalid("SSH password is required"))?;
            handle
                .authenticate_password(user, pw.as_str())
                .await
                .map_err(ssh_err)?
                .success()
        }
        SshAuth::Key { path } => {
            let path = expand_home(path);
            let key =
                keys::load_secret_key(&path, secrets.key_passphrase.as_ref().map(|p| p.as_str()))
                    .map_err(|e| match e {
                    keys::Error::KeyIsEncrypted => {
                        AppError::Ssh("private key is encrypted: passphrase required".into())
                    }
                    _ => AppError::Ssh(
                        "could not read private key (wrong passphrase or unsupported format)"
                            .into(),
                    ),
                })?;
            let key = PrivateKeyWithHashAlg::new(Arc::new(key), rsa_hash);
            handle
                .authenticate_publickey(user, key)
                .await
                .map_err(ssh_err)?
                .success()
        }
        SshAuth::Agent => {
            let mut agent = keys::agent::client::AgentClient::connect_env()
                .await
                .map_err(|_| {
                    AppError::Ssh("SSH agent not available (is SSH_AUTH_SOCK set?)".into())
                })?;
            let identities = agent
                .request_identities()
                .await
                .map_err(|_| AppError::Ssh("SSH agent error".into()))?;
            let mut ok = false;
            for id in identities {
                if let keys::agent::AgentIdentity::PublicKey { key, .. } = id {
                    let res = handle
                        .authenticate_publickey_with(user, key, rsa_hash, &mut agent)
                        .await;
                    if matches!(res, Ok(r) if r.success()) {
                        ok = true;
                        break;
                    }
                }
            }
            ok
        }
    };
    if ok {
        Ok(())
    } else {
        Err(AppError::Ssh("SSH authentication failed".into()))
    }
}

fn ssh_err(e: russh::Error) -> AppError {
    AppError::Ssh(format!("SSH error: {e}"))
}

pub fn expand_home(path: &Path) -> PathBuf {
    match (path.strip_prefix("~"), home::home_dir()) {
        (Ok(rest), Some(home)) => home.join(rest),
        _ => path.to_path_buf(),
    }
}

/// Replace the key Vaaradhi trusts for `host:port` with a user-approved one.
/// Keys in `user_known_hosts` that conflict right now are recorded as
/// overridden, so only those exact keys are overridden; any later change to
/// that file takes precedence again. `user_known_hosts` is never written.
pub fn replace(
    host: &str,
    port: u16,
    key: &PublicKey,
    trusted: &TrustedHosts,
    user_known_hosts: Option<&Path>,
) -> AppResult<()> {
    let mut overridden: Vec<String> = user_keys(host, port, key, user_known_hosts)
        .iter()
        .filter(|k| *k != key)
        .map(fingerprint)
        .collect();
    overridden.sort();
    overridden.dedup();
    trusted.replace(host, port, key, overridden)
}

#[cfg(test)]
mod host_key_tests {
    use super::*;
    use russh::keys::{Algorithm, PrivateKey};

    fn key() -> PublicKey {
        PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519)
            .unwrap()
            .public_key()
            .clone()
    }

    fn dir() -> PathBuf {
        let d = std::env::temp_dir().join(format!("vaaradhi-kh-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn store(dir: &Path) -> TrustedHosts {
        TrustedHosts::with_key_source(dir, Box::new(|| Ok(Zeroizing::new([9; 32]))))
    }

    /// Write an entry to a fake `~/.ssh/known_hosts`, as `ssh` would.
    fn learn(path: &Path, host: &str, port: u16, key: &PublicKey) {
        keys::known_hosts::learn_known_hosts_path(host, port, key, path).unwrap();
    }

    #[allow(clippy::result_large_err)]
    fn check(
        host: &str,
        port: u16,
        key: &PublicKey,
        user: &Path,
        app: &TrustedHosts,
    ) -> Result<(), HostKeyIssue> {
        check_sources(
            host,
            port,
            key,
            Some(user),
            &app.lookup(host, port).unwrap(),
        )
    }

    fn changed_from(r: Result<(), HostKeyIssue>) -> (PublicKey, KeySource) {
        match r {
            Err(HostKeyIssue::Changed { old, source, .. }) => (old, source),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn user_match_is_accepted() {
        let d = dir();
        let (user, app) = (d.join("user"), store(&d));
        let k = key();
        learn(&user, "h", 22, &k);
        app.trust("h", 22, &key()).unwrap();
        assert!(check("h", 22, &k, &user, &app).is_ok());
    }

    #[test]
    fn plain_app_trust_does_not_override_conflicting_user_key() {
        let d = dir();
        let (user, app) = (d.join("user"), store(&d));
        let (stale, real) = (key(), key());
        learn(&user, "h", 22, &stale);
        app.trust("h", 22, &real).unwrap();
        let (old, source) = changed_from(check("h", 22, &real, &user, &app));
        assert_eq!((old, source), (stale, KeySource::User));
    }

    #[test]
    fn replace_overrides_only_the_stale_user_key_it_saw() {
        let d = dir();
        let (user, app) = (d.join("user"), store(&d));
        let (stale, real) = (key(), key());
        learn(&user, "db.example", 2200, &stale);
        let before = std::fs::read(&user).unwrap();
        let (old, source) = changed_from(check("db.example", 2200, &real, &user, &app));
        assert_eq!((old, source), (stale.clone(), KeySource::User));

        // Replacing never writes ~/.ssh, and is enough to connect.
        replace("db.example", 2200, &real, &app, Some(&user)).unwrap();
        assert_eq!(std::fs::read(&user).unwrap(), before);
        assert!(check("db.example", 2200, &real, &user, &app).is_ok());

        // The user later records a rotated key in ~/.ssh: it wins again.
        let rotated = key();
        learn(&user, "db.example", 2200, &rotated);
        let (old, source) = changed_from(check("db.example", 2200, &real, &user, &app));
        assert_eq!((old, source), (rotated.clone(), KeySource::User));
        assert!(check("db.example", 2200, &rotated, &user, &app).is_ok());
    }

    #[test]
    fn app_conflict_without_user_entry_is_a_change_from_app() {
        let d = dir();
        let (user, app) = (d.join("user"), store(&d));
        let (old_key, new_key) = (key(), key());
        app.trust("h", 22, &old_key).unwrap();
        let (old, source) = changed_from(check("h", 22, &new_key, &user, &app));
        assert_eq!((old, source), (old_key, KeySource::App));
        replace("h", 22, &new_key, &app, Some(&user)).unwrap();
        assert!(check("h", 22, &new_key, &user, &app).is_ok());
        assert_eq!(app.lookup("h", 22).unwrap(), vec![(new_key, vec![])]);
    }

    #[test]
    fn unknown_when_no_entry_and_other_algorithms_ignored() {
        let d = dir();
        let (user, app) = (d.join("user"), store(&d));
        let ecdsa = PrivateKey::random(
            &mut rand::rng(),
            Algorithm::Ecdsa {
                curve: russh::keys::EcdsaCurve::NistP256,
            },
        )
        .unwrap();
        app.trust("h", 22, ecdsa.public_key()).unwrap();
        assert!(matches!(
            check("h", 22, &key(), &user, &app),
            Err(HostKeyIssue::Unknown(_))
        ));
    }
}
