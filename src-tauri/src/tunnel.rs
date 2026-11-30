//! SSH tunnels with strict host-key verification.
//!
//! Host keys are checked against `~/.ssh/known_hosts` first, then Vaaradhi's own
//! known_hosts file. Unknown keys are never auto-accepted: the fingerprint is
//! returned to the UI and the user must explicitly trust it. Changed keys are
//! rejected outright.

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

/// Outcome of host-key verification, captured by the handler.
#[derive(Clone)]
pub enum HostKeyIssue {
    Unknown(PublicKey),
    Changed,
    Certificate,
}

pub struct Verifier {
    host: String,
    port: u16,
    app_known_hosts: PathBuf,
    issue: Arc<Mutex<Option<HostKeyIssue>>>,
}

impl Verifier {
    fn record(&self, issue: HostKeyIssue) -> Result<bool, russh::Error> {
        *self.issue.lock().expect("issue lock") = Some(issue);
        Ok(false)
    }
}

fn user_known_hosts() -> Option<PathBuf> {
    home::home_dir().map(|h| h.join(".ssh/known_hosts"))
}

fn check_file(host: &str, port: u16, key: &PublicKey, path: &Path) -> Result<bool, keys::Error> {
    if !path.exists() {
        return Ok(false);
    }
    keys::check_known_hosts_path(host, port, key, path)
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
        let paths = user_known_hosts()
            .into_iter()
            .chain([self.app_known_hosts.clone()]);
        for path in paths {
            match check_file(&self.host, self.port, key, &path) {
                Ok(true) => return Ok(true),
                Ok(false) => {}
                Err(keys::Error::KeyChanged { .. }) => return self.record(HostKeyIssue::Changed),
                Err(_) => {}
            }
        }
        self.record(HostKeyIssue::Unknown(key.clone()))
    }
}

pub fn fingerprint(key: &PublicKey) -> String {
    key.fingerprint(HashAlg::Sha256).to_string()
}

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
        app_known_hosts: PathBuf,
    ) -> AppResult<Self> {
        let issue = Arc::new(Mutex::new(None));
        let verifier = Verifier {
            host: cfg.host.clone(),
            port: cfg.port,
            app_known_hosts,
            issue: issue.clone(),
        };
        let config = Arc::new(client::Config {
            inactivity_timeout: Some(Duration::from_secs(300)),
            keepalive_interval: Some(Duration::from_secs(30)),
            ..Default::default()
        });

        let mut handle =
            match client::connect(config, (cfg.host.as_str(), cfg.port), verifier).await {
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
                        Some(HostKeyIssue::Changed) => AppError::HostKeyChanged,
                        Some(HostKeyIssue::Certificate) => {
                            AppError::Ssh("SSH host certificates are not supported yet".into())
                        }
                        None => AppError::Ssh(format!("could not reach SSH host: {e}")),
                    });
                }
            };

        authenticate(&mut handle, cfg, secrets).await?;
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

/// Persist a user-approved host key to Vaaradhi's own known_hosts file.
pub fn trust(host: &str, port: u16, key: &PublicKey, app_known_hosts: &Path) -> AppResult<()> {
    keys::known_hosts::learn_known_hosts_path(host, port, key, app_known_hosts)
        .map_err(|_| AppError::Ssh("could not save host key".into()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(app_known_hosts, std::fs::Permissions::from_mode(0o600))?;
    }
    Ok(())
}
