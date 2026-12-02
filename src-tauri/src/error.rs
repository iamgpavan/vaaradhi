use serde::ser::SerializeStruct;
use serde::{Serialize, Serializer};

/// Errors crossing the IPC boundary. Messages must never contain secrets,
/// connection strings, or query results.
#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("profile not found")]
    ProfileNotFound,
    #[error("{0}")]
    Invalid(&'static str),
    #[error("{0}")]
    Ssh(String),
    #[error("{0}")]
    Connection(String),
    #[error("unknown SSH host key for {host}:{port}")]
    UnknownHostKey {
        host: String,
        port: u16,
        fingerprint: String,
        key: Box<russh::keys::PublicKey>,
    },
    #[error(
        "SSH host key has CHANGED. This may be a man-in-the-middle attack. Connection refused."
    )]
    HostKeyChanged {
        host: String,
        port: u16,
        /// Fingerprint the server presents now.
        fingerprint: String,
        /// Fingerprint recorded earlier.
        old_fingerprint: String,
        /// Where the old key was recorded: "ssh" (~/.ssh/known_hosts) or "app".
        key_source: &'static str,
        key: Box<russh::keys::PublicKey>,
    },
    #[error("timed out")]
    Timeout,
    /// The connection is gone; the UI should open a fresh session.
    #[error("connection lost: {0}")]
    Disconnected(String),
    /// The session id is unknown (closed when idle, or by Disconnect). The call
    /// never reached the database, so the UI may reopen and resend it.
    #[error("session expired")]
    Expired,
    #[error("cancelled")]
    Cancelled,
    /// A destructive statement on a write-capable connection; resend with `confirmed`.
    #[error("This statement {0}. Confirm to run it.")]
    NeedsConfirmation(&'static str),
    #[error("keychain error")]
    Keychain(#[from] keyring::Error),
    #[error("storage error")]
    Io(#[from] std::io::Error),
    #[error("storage error")]
    Json(#[from] serde_json::Error),
    #[error("storage error")]
    Path(#[from] tauri::Error),
}

impl AppError {
    fn code(&self) -> &'static str {
        match self {
            Self::ProfileNotFound => "profile_not_found",
            Self::Invalid(_) => "invalid",
            Self::Ssh(_) => "ssh",
            Self::Connection(_) => "connection",
            Self::UnknownHostKey { .. } => "unknown_host_key",
            Self::HostKeyChanged { .. } => "host_key_changed",
            Self::Timeout => "timeout",
            Self::Disconnected(_) => "disconnected",
            Self::Expired => "expired",
            Self::Cancelled => "cancelled",
            Self::NeedsConfirmation(_) => "needs_confirmation",
            Self::Keychain(_) => "keychain",
            Self::Io(_) | Self::Json(_) | Self::Path(_) => "storage",
        }
    }
}

// Serialize a fixed shape so inner error details stay in-process.
impl Serialize for AppError {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut st = s.serialize_struct("AppError", 7)?;
        st.serialize_field("code", self.code())?;
        st.serialize_field("message", &self.to_string())?;
        if let Self::UnknownHostKey {
            host,
            port,
            fingerprint,
            ..
        } = self
        {
            st.serialize_field("host", host)?;
            st.serialize_field("port", port)?;
            st.serialize_field("fingerprint", fingerprint)?;
        }
        if let Self::HostKeyChanged {
            host,
            port,
            fingerprint,
            old_fingerprint,
            key_source,
            ..
        } = self
        {
            st.serialize_field("host", host)?;
            st.serialize_field("port", port)?;
            st.serialize_field("fingerprint", fingerprint)?;
            st.serialize_field("oldFingerprint", old_fingerprint)?;
            st.serialize_field("source", key_source)?;
        }
        st.end()
    }
}

pub type AppResult<T> = Result<T, AppError>;
