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
    /// `~/.ssh/known_hosts` marks the presented key `@revoked`.
    Revoked,
    /// `~/.ssh/known_hosts` has an entry for this host that cannot be read, so
    /// a recorded key might be missed: refuse instead of calling the host new.
    Unreadable(String),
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

/// Keys `~/.ssh/known_hosts` records for one host.
#[derive(Debug, Default)]
pub(crate) struct UserKeys {
    keys: Vec<PublicKey>,
    revoked: Vec<PublicKey>,
}

/// Read the entries for `host:port` from an OpenSSH `known_hosts` file: plain,
/// hashed (`|1|salt|hash`), wildcard (`*`, `?`) and negated (`!`) patterns,
/// host names compared without case, any whitespace between fields, and
/// `@revoked` markers. `@cert-authority` lines are skipped (host certificates
/// are refused anyway). A missing file has no entries; an entry that matches
/// this host but cannot be parsed is an error, so a recorded key is never
/// silently ignored.
pub(crate) fn user_keys(host: &str, port: u16, path: Option<&Path>) -> Result<UserKeys, String> {
    let Some(path) = path else {
        return Ok(UserKeys::default());
    };
    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(UserKeys::default()),
        Err(e) => return Err(format!("could not read {}: {e}", path.display())),
    };
    let host = host.to_ascii_lowercase();
    let name = if port == 22 {
        host.clone()
    } else {
        format!("[{host}]:{port}")
    };
    let mut out = UserKeys::default();
    for (n, raw) in bytes.split(|&b| b == b'\n').enumerate() {
        let line = String::from_utf8_lossy(raw);
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut fields = line.split_whitespace();
        let mut first = fields.next().unwrap_or_default();
        let marker = first.strip_prefix('@');
        if marker.is_some() {
            first = fields.next().unwrap_or_default();
        }
        if !hosts_match(first, &name) {
            continue;
        }
        let bad = || format!("{} line {} cannot be read", path.display(), n + 1);
        let (Some(kind), Some(data)) = (fields.next(), fields.next()) else {
            return Err(bad());
        };
        match marker {
            Some("cert-authority") => continue,
            Some("revoked") | None => {}
            Some(_) => return Err(bad()),
        }
        let key = PublicKey::from_openssh(&format!("{kind} {data}")).map_err(|_| bad())?;
        if marker.is_some() {
            out.revoked.push(key);
        } else {
            out.keys.push(key);
        }
    }
    Ok(out)
}

/// Whether a comma-separated `known_hosts` pattern list names `name`. A matching
/// negated pattern (`!pattern`) excludes the line even if another one matches.
fn hosts_match(patterns: &str, name: &str) -> bool {
    let mut hit = false;
    for p in patterns.split(',') {
        if let Some(neg) = p.strip_prefix('!') {
            if glob(&neg.to_ascii_lowercase(), name) {
                return false;
            }
        } else if p.starts_with("|1|") {
            hit |= hashed_match(p, name);
        } else {
            hit |= glob(&p.to_ascii_lowercase(), name);
        }
    }
    hit
}

fn hashed_match(entry: &str, name: &str) -> bool {
    use data_encoding::BASE64;
    use hmac::{KeyInit, Mac};
    let mut parts = entry.splitn(4, '|').skip(2);
    let (Some(salt), Some(hash)) = (parts.next(), parts.next()) else {
        return false;
    };
    let (Ok(salt), Ok(hash)) = (
        BASE64.decode(salt.as_bytes()),
        BASE64.decode(hash.as_bytes()),
    ) else {
        return false;
    };
    let Ok(mac) = hmac::Hmac::<sha1::Sha1>::new_from_slice(&salt) else {
        return false;
    };
    mac.chain_update(name.as_bytes())
        .verify_slice(&hash)
        .is_ok()
}

/// OpenSSH host pattern: `*` any run, `?` one character.
fn glob(pattern: &str, name: &str) -> bool {
    let (p, n): (Vec<char>, Vec<char>) = (pattern.chars().collect(), name.chars().collect());
    let (mut pi, mut ni, mut star, mut mark) = (0, 0, None, 0);
    while ni < n.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == n[ni]) {
            pi += 1;
            ni += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = Some(pi);
            mark = ni;
            pi += 1;
        } else if let Some(s) = star {
            pi = s + 1;
            mark += 1;
            ni = mark;
        } else {
            return false;
        }
    }
    p[pi..].iter().all(|&c| c == '*')
}

/// Put the key algorithms already recorded for this host first, as OpenSSH
/// does, so the server presents a key we know instead of a new type.
fn prefer_known(defaults: &[keys::Algorithm], known: &[keys::Algorithm]) -> Vec<keys::Algorithm> {
    let family = |a: &keys::Algorithm, b: &keys::Algorithm| {
        matches!(
            (a, b),
            (keys::Algorithm::Rsa { .. }, keys::Algorithm::Rsa { .. })
        ) || a == b
    };
    let (mut first, rest): (Vec<_>, Vec<_>) = defaults
        .iter()
        .cloned()
        .partition(|d| known.iter().any(|k| family(d, k)));
    first.extend(rest);
    first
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
    let UserKeys {
        keys: user_keys,
        revoked,
    } = user_keys(host, port, user).map_err(HostKeyIssue::Unreadable)?;
    if revoked.iter().any(|k| k == key) {
        return Err(HostKeyIssue::Revoked);
    }
    if user_keys.iter().any(|k| k == key) {
        return Ok(());
    }
    // Keys of every algorithm count: a host known by one key type that now
    // presents another is a change (as in OpenSSH), not a new host.
    let app: Vec<&TrustedKey> = app.iter().collect();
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
        let known: Vec<keys::Algorithm> =
            user_keys(&cfg.host, cfg.port, verifier.user_known_hosts.as_deref())
                .map(|u| u.keys)
                .unwrap_or_default()
                .iter()
                .chain(verifier.app.iter().map(|(k, _)| k))
                .map(PublicKey::algorithm)
                .collect();
        let mut preferred = russh::Preferred::default();
        preferred.key = prefer_known(&preferred.key, &known).into();
        let config = Arc::new(client::Config {
            preferred,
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
                    Some(HostKeyIssue::Revoked) => AppError::Ssh(
                        "the SSH host presented a key marked @revoked in ~/.ssh/known_hosts".into(),
                    ),
                    Some(HostKeyIssue::Unreadable(why)) => AppError::Ssh(format!(
                        "{why}; fix that entry so the host key can be checked"
                    )),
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
            let mut agent = connect_agent().await?;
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

type Agent = keys::agent::client::AgentClient<
    Box<dyn keys::agent::client::AgentStream + Send + Unpin + 'static>,
>;

/// The user's SSH agent: `SSH_AUTH_SOCK` on Unix.
#[cfg(unix)]
async fn connect_agent() -> Result<Agent, AppError> {
    keys::agent::client::AgentClient::connect_env()
        .await
        .map(|a| a.dynamic())
        .map_err(|_| AppError::Ssh("SSH agent not available (is SSH_AUTH_SOCK set?)".into()))
}

/// The user's SSH agent on Windows: the pipe named by `SSH_AUTH_SOCK`, else the
/// Windows OpenSSH agent pipe, else Pageant.
#[cfg(windows)]
async fn connect_agent() -> Result<Agent, AppError> {
    use keys::agent::client::AgentClient;
    let pipe =
        std::env::var_os("SSH_AUTH_SOCK").unwrap_or_else(|| r"\\.\pipe\openssh-ssh-agent".into());
    if let Ok(a) = AgentClient::connect_named_pipe(&pipe).await {
        return Ok(a.dynamic());
    }
    AgentClient::connect_pageant()
        .await
        .map(|a| a.dynamic())
        .map_err(|_| {
            AppError::Ssh(
                "SSH agent not available (start the OpenSSH Authentication Agent service or Pageant)"
                    .into(),
            )
        })
}

#[cfg(not(any(unix, windows)))]
async fn connect_agent() -> Result<Agent, AppError> {
    Err(AppError::Ssh(
        "SSH agent not supported on this system".into(),
    ))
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
    let mut overridden: Vec<String> = user_keys(host, port, user_known_hosts)
        .map(|u| u.keys)
        .unwrap_or_default()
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

    fn ecdsa() -> PublicKey {
        PrivateKey::random(
            &mut rand::rng(),
            Algorithm::Ecdsa {
                curve: russh::keys::EcdsaCurve::NistP256,
            },
        )
        .unwrap()
        .public_key()
        .clone()
    }

    fn openssh(k: &PublicKey) -> String {
        k.to_openssh().unwrap()
    }

    #[test]
    fn unknown_when_no_entry() {
        let d = dir();
        let (user, app) = (d.join("user"), store(&d));
        assert!(matches!(
            check("h", 22, &key(), &user, &app),
            Err(HostKeyIssue::Unknown(_))
        ));
    }

    #[test]
    fn key_of_another_algorithm_is_a_change_not_a_new_host() {
        let d = dir();
        let (user, app) = (d.join("user"), store(&d));
        let known = ecdsa();
        app.trust("h", 22, &known).unwrap();
        let (old, source) = changed_from(check("h", 22, &key(), &user, &app));
        assert_eq!((old, source), (known.clone(), KeySource::App));

        let user_only = store(&dir());
        learn(&user, "h2", 22, &known);
        let (old, source) = changed_from(check("h2", 22, &key(), &user, &user_only));
        assert_eq!((old, source), (known, KeySource::User));
    }

    #[test]
    fn known_hosts_patterns_case_tabs_and_hashes() {
        let d = dir();
        let user = d.join("user");
        let (a, b, c, e) = (key(), key(), key(), key());
        // Hashed entry for db.example:2200, as `ssh-keygen -H` writes it.
        let hashed = {
            use data_encoding::BASE64;
            use hmac::{KeyInit, Mac};
            let salt = [7u8; 20];
            let mac = hmac::Hmac::<sha1::Sha1>::new_from_slice(&salt)
                .unwrap()
                .chain_update(b"[db.example]:2200")
                .finalize()
                .into_bytes();
            format!(
                "|1|{}|{} {}\n",
                BASE64.encode(&salt),
                BASE64.encode(&mac),
                openssh(&e)
            )
        };
        std::fs::write(
            &user,
            format!(
                "# comment\n\n*.Example.COM\t{}\nweb?.example.org,!web9.example.org {}\n[jump.example]:2222 {}\n{hashed}",
                openssh(&a),
                openssh(&b),
                openssh(&c),
            ),
        )
        .unwrap();
        let keys = |h: &str, p| user_keys(h, p, Some(&user)).unwrap().keys;
        assert_eq!(keys("db.example.com", 22), vec![a.clone()]);
        assert_eq!(keys("DB.EXAMPLE.COM", 22), vec![a]);
        assert_eq!(keys("web1.example.org", 22), vec![b]);
        assert!(keys("web9.example.org", 22).is_empty());
        assert!(keys("web10.example.org", 22).is_empty());
        assert_eq!(keys("jump.example", 2222), vec![c]);
        assert!(keys("jump.example", 22).is_empty());
        assert_eq!(keys("db.example", 2200), vec![e]);
    }

    #[test]
    fn revoked_key_is_refused() {
        let d = dir();
        let (user, app) = (d.join("user"), store(&d));
        let bad = key();
        std::fs::write(&user, format!("@revoked h {}\n", openssh(&bad))).unwrap();
        app.trust("h", 22, &bad).unwrap();
        assert!(matches!(
            check("h", 22, &bad, &user, &app),
            Err(HostKeyIssue::Revoked)
        ));
    }

    #[test]
    fn unreadable_entry_for_this_host_fails_closed() {
        let d = dir();
        let (user, app) = (d.join("user"), store(&d));
        std::fs::write(
            &user,
            "h ssh-ed25519 not-base64!!\nother ssh-ed25519 junk\n",
        )
        .unwrap();
        assert!(matches!(
            check("h", 22, &key(), &user, &app),
            Err(HostKeyIssue::Unreadable(_))
        ));
        // A broken line for some other host does not block this one.
        assert!(matches!(
            check("fine", 22, &key(), &user, &app),
            Err(HostKeyIssue::Unknown(_))
        ));
        // Non-UTF-8 bytes elsewhere do not hide entries either.
        let k = key();
        let mut bytes = b"\xff\xfe junk\n".to_vec();
        bytes.extend(format!("g {}\n", openssh(&k)).bytes());
        std::fs::write(&user, bytes).unwrap();
        assert!(check("g", 22, &k, &user, &app).is_ok());
    }

    #[test]
    fn known_algorithms_are_offered_first() {
        use russh::keys::Algorithm as A;
        let defaults = russh::Preferred::default().key.to_vec();
        let known = [ecdsa().algorithm()];
        let ordered = prefer_known(&defaults, &known);
        assert_eq!(ordered[0], known[0]);
        assert_eq!(ordered.len(), defaults.len());
        let rsa = prefer_known(&defaults, &[A::Rsa { hash: None }]);
        assert!(matches!(rsa[0], A::Rsa { .. }));
    }
}
