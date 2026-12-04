//! Secret storage in the OS store: macOS Keychain, Windows Credential Manager,
//! or the Secret Service (GNOME Keyring / KWallet) on Linux.
//!
//! Secrets are write-only from the UI: there is deliberately no IPC command
//! that returns a secret. Only backend connection code reads them.

use keyring::Entry;
use serde::Deserialize;
use uuid::Uuid;
use zeroize::{Zeroize, ZeroizeOnDrop};

use crate::error::AppResult;

const SERVICE: &str = "com.vaaradhi.app";

#[derive(Clone, Copy)]
pub enum SecretKind {
    DbPassword,
    SshPassword,
    SshKeyPassphrase,
}

impl SecretKind {
    const ALL: [SecretKind; 3] = [Self::DbPassword, Self::SshPassword, Self::SshKeyPassphrase];

    fn label(self) -> &'static str {
        match self {
            Self::DbPassword => "db-password",
            Self::SshPassword => "ssh-password",
            Self::SshKeyPassphrase => "ssh-key-passphrase",
        }
    }
}

/// Secrets submitted with a profile save. `None` leaves the stored value
/// untouched; an empty string clears it.
#[derive(Default, Deserialize, Zeroize, ZeroizeOnDrop)]
#[serde(rename_all = "camelCase")]
pub struct SecretsInput {
    pub db_password: Option<String>,
    pub ssh_password: Option<String>,
    pub ssh_key_passphrase: Option<String>,
}

fn entry(profile: Uuid, kind: SecretKind) -> AppResult<Entry> {
    Ok(Entry::new(SERVICE, &format!("{profile}:{}", kind.label()))?)
}

fn put(profile: Uuid, kind: SecretKind, value: &Option<String>) -> AppResult<()> {
    match value.as_deref() {
        None => Ok(()),
        Some("") => delete(profile, kind),
        Some(v) => Ok(entry(profile, kind)?.set_password(v)?),
    }
}

fn delete(profile: Uuid, kind: SecretKind) -> AppResult<()> {
    match entry(profile, kind)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.into()),
    }
}

pub fn store(profile: Uuid, input: &SecretsInput) -> AppResult<()> {
    put(profile, SecretKind::DbPassword, &input.db_password)?;
    put(profile, SecretKind::SshPassword, &input.ssh_password)?;
    put(
        profile,
        SecretKind::SshKeyPassphrase,
        &input.ssh_key_passphrase,
    )
}

pub fn delete_all(profile: Uuid) -> AppResult<()> {
    SecretKind::ALL
        .into_iter()
        .try_for_each(|k| delete(profile, k))
}

/// Delete only the given kinds (stored secrets an edited profile no longer matches).
pub fn delete_kinds(profile: Uuid, kinds: &[SecretKind]) -> AppResult<()> {
    kinds.iter().try_for_each(|&k| delete(profile, k))
}

/// Backend-only read, used by connection adapters.
pub fn read(profile: Uuid, kind: SecretKind) -> AppResult<Option<zeroize::Zeroizing<String>>> {
    match entry(profile, kind)?.get_password() {
        Ok(v) => Ok(Some(zeroize::Zeroizing::new(v))),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.into()),
    }
}
