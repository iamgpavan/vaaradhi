use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;

use russh::keys::PublicKey;
use tauri::State;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::error::{AppError, AppResult};
use crate::probe::{self, ProbeResult};
use crate::profiles::{Profile, ProfileStore};
use crate::secrets::{self, SecretKind, SecretsInput};
use crate::tunnel::{self, SshSecrets};

pub struct AppState {
    pub profiles: Mutex<ProfileStore>,
    pub known_hosts: PathBuf,
    /// Host keys seen during a failed connect, awaiting explicit user trust.
    pub pending_host_keys: Mutex<HashMap<(String, u16), PublicKey>>,
}

fn with_store<T>(
    state: &State<AppState>,
    f: impl FnOnce(&ProfileStore) -> AppResult<T>,
) -> AppResult<T> {
    let store = state
        .profiles
        .lock()
        .map_err(|_| AppError::Invalid("store unavailable"))?;
    f(&store)
}

#[tauri::command]
pub fn list_profiles(state: State<AppState>) -> AppResult<Vec<Profile>> {
    with_store(&state, |s| s.list())
}

#[tauri::command]
pub fn save_profile(
    state: State<AppState>,
    profile: Profile,
    secrets: Option<SecretsInput>,
) -> AppResult<Profile> {
    let saved = with_store(&state, |s| s.upsert(profile))?;
    if let (Some(id), Some(input)) = (saved.id, secrets) {
        secrets::store(id, &input)?;
    }
    Ok(saved)
}

#[tauri::command]
pub fn delete_profile(state: State<AppState>, id: Uuid) -> AppResult<()> {
    with_store(&state, |s| s.remove(id))?;
    secrets::delete_all(id)
}

/// Typed-in value wins; otherwise fall back to the Keychain for saved profiles.
fn resolve(
    typed: &Option<String>,
    id: Option<Uuid>,
    kind: SecretKind,
) -> AppResult<Option<Zeroizing<String>>> {
    match (typed.as_deref(), id) {
        (Some(v), _) if !v.is_empty() => Ok(Some(Zeroizing::new(v.to_owned()))),
        (_, Some(id)) => secrets::read(id, kind),
        _ => Ok(None),
    }
}

#[tauri::command]
pub async fn test_connection(
    state: State<'_, AppState>,
    profile: Profile,
    secrets: Option<SecretsInput>,
) -> AppResult<ProbeResult> {
    let profile = profile.validated()?;
    let input = secrets.unwrap_or_default();
    let resolved = probe::Secrets {
        db_password: resolve(&input.db_password, profile.id, SecretKind::DbPassword)?,
        ssh: SshSecrets {
            password: resolve(&input.ssh_password, profile.id, SecretKind::SshPassword)?,
            key_passphrase: resolve(
                &input.ssh_key_passphrase,
                profile.id,
                SecretKind::SshKeyPassphrase,
            )?,
        },
    };
    drop(input);

    let known_hosts = state.known_hosts.clone();
    // Dedicated single-thread runtime: isolates the probe and sidesteps a rustc
    // higher-ranked Send limitation in tokio-postgres futures.
    let run = tauri::async_runtime::spawn_blocking(move || {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        let probe = probe::probe(&profile, &resolved, known_hosts);
        Ok::<_, AppError>(rt.block_on(tokio::time::timeout(Duration::from_secs(25), probe)))
    });
    match run
        .await
        .map_err(|_| AppError::Invalid("connection task failed"))??
    {
        Err(_) => Err(AppError::Timeout),
        Ok(Err(AppError::UnknownHostKey {
            host,
            port,
            fingerprint,
            key,
        })) => {
            state
                .pending_host_keys
                .lock()
                .map_err(|_| AppError::Invalid("state unavailable"))?
                .insert((host.clone(), port), (*key).clone());
            Err(AppError::UnknownHostKey {
                host,
                port,
                fingerprint,
                key,
            })
        }
        Ok(other) => other,
    }
}

/// Trust a host key previously surfaced by `test_connection`. The fingerprint the
/// user approved must match the key actually seen, so the UI cannot inject keys.
#[tauri::command]
pub fn trust_host_key(
    state: State<AppState>,
    host: String,
    port: u16,
    fingerprint: String,
) -> AppResult<()> {
    let key = state
        .pending_host_keys
        .lock()
        .map_err(|_| AppError::Invalid("state unavailable"))?
        .remove(&(host.clone(), port))
        .ok_or(AppError::Invalid("no pending host key for this host"))?;
    if tunnel::fingerprint(&key) != fingerprint {
        return Err(AppError::Invalid("fingerprint mismatch"));
    }
    tunnel::trust(&host, port, &key, &state.known_hosts)
}
