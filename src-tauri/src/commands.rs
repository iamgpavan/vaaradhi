use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use russh::keys::PublicKey;
use serde::Serialize;
use serde_json::Value as Json;
use tauri::State;
use tokio::sync::oneshot;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::engine::Secrets;
use crate::engine::redis_live::{self, LiveEvent, LiveSpec};
use crate::error::{AppError, AppResult};
use crate::history::{self, Entry, NewEntry, Saved};
use crate::probe::{self, ProbeResult};
use crate::profiles::{Engine, Environment, Profile, ProfileStore};
use crate::secrets::{self, SecretKind, SecretsInput};
use crate::session::{self, Op, Request, SessionTx};
use crate::tunnel::{self, SshSecrets, Tunnel};

const MAX_SESSIONS: usize = 16;
/// Live views each hold a server connection; keep them few.
const MAX_LIVE: usize = 8;

pub struct AppState {
    pub profiles: Mutex<ProfileStore>,
    pub known_hosts: PathBuf,
    /// Host keys seen during a failed connect, awaiting explicit user trust.
    pub pending_host_keys: Mutex<HashMap<(String, u16), PublicKey>>,
    pub sessions: Mutex<HashMap<Uuid, SessionEntry>>,
    /// One SSH tunnel per server, shared by its sessions. Weak, so a tunnel
    /// closes when its last session does. Keyed by profile and SSH settings, so
    /// editing a profile's SSH config never reuses a stale tunnel.
    pub tunnels: tokio::sync::Mutex<HashMap<(Uuid, String), Weak<Tunnel>>>,
    pub history: Mutex<history::Store>,
    /// Running live subscriptions (Redis stream tail, Pub/Sub, key watch).
    pub lives: Mutex<HashMap<Uuid, LiveEntry>>,
}

pub struct LiveEntry {
    /// Dropping it stops the subscription and closes its connection.
    stop: oneshot::Sender<()>,
    session_id: Uuid,
}

/// Stop every live view started from `session_id`.
fn stop_lives(state: &AppState, session_id: Uuid) -> AppResult<()> {
    lock(&state.lives)?.retain(|_, l| l.session_id != session_id);
    Ok(())
}

pub struct SessionEntry {
    tx: SessionTx,
    profile_id: Uuid,
}

/// Poisoning only means another thread panicked mid-update; the maps stay
/// structurally valid, so recover instead of failing every later call.
fn lock<T>(m: &Mutex<T>) -> AppResult<std::sync::MutexGuard<'_, T>> {
    Ok(m.lock().unwrap_or_else(std::sync::PoisonError::into_inner))
}

#[tauri::command]
pub fn list_profiles(state: State<AppState>) -> AppResult<Vec<Profile>> {
    lock(&state.profiles)?.list()
}

#[tauri::command]
pub fn save_profile(
    state: State<AppState>,
    profile: Profile,
    secrets: Option<SecretsInput>,
) -> AppResult<Profile> {
    let saved = lock(&state.profiles)?.upsert(profile)?;
    if let (Some(id), Some(input)) = (saved.id, secrets) {
        secrets::store(id, &input)?;
    }
    Ok(saved)
}

#[tauri::command]
pub fn delete_profile(state: State<AppState>, id: Uuid) -> AppResult<()> {
    lock(&state.profiles)?.remove(id)?;
    secrets::delete_all(id)
}

/// Typed-in value wins; otherwise fall back to the Keychain for saved profiles.
fn resolve(
    typed: Option<&str>,
    id: Option<Uuid>,
    kind: SecretKind,
) -> AppResult<Option<Zeroizing<String>>> {
    match (typed, id) {
        (Some(v), _) if !v.is_empty() => Ok(Some(Zeroizing::new(v.to_owned()))),
        (_, Some(id)) => secrets::read(id, kind),
        _ => Ok(None),
    }
}

fn resolve_all(profile: &Profile, input: &SecretsInput) -> AppResult<Secrets> {
    Ok(Secrets {
        db_password: resolve(
            input.db_password.as_deref(),
            profile.id,
            SecretKind::DbPassword,
        )?,
        ssh: SshSecrets {
            password: resolve(
                input.ssh_password.as_deref(),
                profile.id,
                SecretKind::SshPassword,
            )?,
            key_passphrase: resolve(
                input.ssh_key_passphrase.as_deref(),
                profile.id,
                SecretKind::SshKeyPassphrase,
            )?,
        },
    })
}

/// Remember an unknown host key so the user can approve it with `trust_host_key`.
fn remember_host_key(state: &AppState, err: AppError) -> AppError {
    if let AppError::UnknownHostKey {
        host, port, key, ..
    } = &err
        && let Ok(mut pending) = lock(&state.pending_host_keys)
    {
        pending.insert((host.clone(), *port), (**key).clone());
    }
    err
}

#[tauri::command]
pub async fn test_connection(
    state: State<'_, AppState>,
    profile: Profile,
    secrets: Option<SecretsInput>,
) -> AppResult<ProbeResult> {
    let profile = profile.validated()?;
    let resolved = resolve_all(&profile, &secrets.unwrap_or_default())?;
    let known_hosts = state.known_hosts.clone();

    // Dedicated single-thread runtime + LocalSet: drivers need not be Send.
    let run = tauri::async_runtime::spawn_blocking(move || {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        let local = tokio::task::LocalSet::new();
        let probe = probe::probe(&profile, &resolved, known_hosts);
        Ok::<_, AppError>(local.block_on(&rt, tokio::time::timeout(Duration::from_secs(25), probe)))
    });
    match run
        .await
        .map_err(|_| AppError::Invalid("connection task failed"))??
    {
        Err(_) => Err(AppError::Timeout),
        Ok(res) => res.map_err(|e| remember_host_key(&state, e)),
    }
}

/// Trust a host key previously surfaced by a connect attempt. The fingerprint the
/// user approved must match the key actually seen, so the UI cannot inject keys.
#[tauri::command]
pub fn trust_host_key(
    state: State<AppState>,
    host: String,
    port: u16,
    fingerprint: String,
) -> AppResult<()> {
    let key = lock(&state.pending_host_keys)?
        .remove(&(host.clone(), port))
        .ok_or(AppError::Invalid("no pending host key for this host"))?;
    if tunnel::fingerprint(&key) != fingerprint {
        return Err(AppError::Invalid("fingerprint mismatch"));
    }
    tunnel::trust(&host, port, &key, &state.known_hosts)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    session_id: Uuid,
    engine: Engine,
    server: String,
    database: Option<String>,
    read_only: bool,
}

fn find_profile(state: &AppState, id: Uuid) -> AppResult<Profile> {
    lock(&state.profiles)?
        .list()?
        .into_iter()
        .find(|p| p.id == Some(id))
        .ok_or(AppError::ProfileNotFound)
}

pub(crate) async fn shared_tunnel(
    state: &AppState,
    profile: &Profile,
    secrets: &Secrets,
) -> AppResult<Option<Arc<Tunnel>>> {
    let (Some(id), Some(cfg)) = (profile.id, &profile.ssh) else {
        return Ok(None);
    };
    let key = (id, serde_json::to_string(cfg)?);
    let mut pool = state.tunnels.lock().await;
    pool.retain(|_, t| t.strong_count() > 0);
    if let Some(t) = pool.get(&key).and_then(Weak::upgrade)
        && t.is_alive()
    {
        return Ok(Some(t));
    }
    let t = Arc::new(
        Tunnel::open(cfg, &secrets.ssh, state.known_hosts.clone())
            .await
            .map_err(|e| remember_host_key(state, e))?,
    );
    pool.insert(key, Arc::downgrade(&t));
    Ok(Some(t))
}

/// Open a live session for a saved profile. Secrets come only from the Keychain.
#[tauri::command]
pub async fn open_session(
    state: State<'_, AppState>,
    id: Uuid,
    database: Option<String>,
) -> AppResult<SessionInfo> {
    if lock(&state.sessions)?.len() >= MAX_SESSIONS {
        return Err(AppError::Invalid("too many open connections"));
    }
    let mut profile = find_profile(&state, id)?;
    // Reconnects restore the database the user had switched to.
    if let Some(db) = database.filter(|d| !d.is_empty())
        && profile.engine != Engine::Mongo
    {
        profile.database = Some(db);
    }
    let secrets = resolve_all(&profile, &SecretsInput::default())?;
    let (engine, read_only) = (profile.engine, profile.read_only);

    let tunnel = shared_tunnel(&state, &profile, &secrets).await?;
    let (tx, ready) = session::spawn(profile, secrets, tunnel)?;
    let ready = ready
        .await
        .map_err(|_| AppError::Invalid("connection task failed"))?
        .map_err(|e| remember_host_key(&state, e))?;

    let session_id = Uuid::new_v4();
    lock(&state.sessions)?.insert(session_id, SessionEntry { tx, profile_id: id });
    Ok(SessionInfo {
        session_id,
        engine,
        server: ready.server,
        database: ready.database,
        read_only,
    })
}

#[tauri::command]
pub async fn session_call(state: State<'_, AppState>, session_id: Uuid, op: Op) -> AppResult<Json> {
    let (tx, profile_id) = lock(&state.sessions)?
        .get(&session_id)
        .map(|e| (e.tx.clone(), e.profile_id))
        // Unknown id = session already gone; "disconnected" makes the client reopen it.
        .ok_or_else(|| AppError::Disconnected("session not found".into()))?;
    // Reconnecting ops get secrets straight from the Keychain; the session never keeps them.
    let secrets = if op.reconnects() {
        let profile = find_profile(&state, profile_id)?;
        Some(resolve_all(&profile, &SecretsInput::default())?)
    } else {
        None
    };
    let (reply, rx) = oneshot::channel();
    let lost = || AppError::Disconnected("session ended".into());
    let res = match tx.send(Request { op, secrets, reply }) {
        Err(_) => Err(lost()),
        // A dropped reply means the session thread or task died (e.g. a panic).
        Ok(()) => rx.await.unwrap_or_else(|_| Err(lost())),
    };
    if matches!(res, Err(AppError::Disconnected(_))) {
        lock(&state.sessions)?.remove(&session_id);
        stop_lives(&state, session_id)?;
    }
    res
}

#[tauri::command]
pub fn close_session(state: State<AppState>, session_id: Uuid) -> AppResult<()> {
    // Dropping the sender ends the session thread, closing driver and tunnel.
    lock(&state.sessions)?.remove(&session_id);
    stop_lives(&state, session_id)
}

// ---------- Live data (Redis) ----------

/// Start an opt-in live view on its own connection to the session's server.
/// Events arrive on `on_event` in batches; returns the id for `live_stop`.
#[tauri::command]
pub async fn live_start(
    state: State<'_, AppState>,
    session_id: Uuid,
    database: Option<String>,
    spec: LiveSpec,
    on_event: tauri::ipc::Channel<LiveEvent>,
) -> AppResult<Uuid> {
    spec.validate()?;
    let profile_id = lock(&state.sessions)?
        .get(&session_id)
        .map(|e| e.profile_id)
        .ok_or_else(|| AppError::Disconnected("session not found".into()))?;
    let mut profile = find_profile(&state, profile_id)?;
    if profile.engine != Engine::Redis {
        return Err(AppError::Invalid("live views are only available for Redis"));
    }
    {
        let mut lives = lock(&state.lives)?;
        // Subscriptions that ended on their own (error, UI gone) drop their receiver.
        lives.retain(|_, l| !l.stop.is_closed());
        if lives.len() >= MAX_LIVE {
            return Err(AppError::Invalid("too many live views; stop one first"));
        }
    }
    if let Some(db) = database.filter(|d| !d.is_empty()) {
        if db.parse::<u16>().is_err() {
            return Err(AppError::Invalid("Redis database must be a number"));
        }
        profile.database = Some(db);
    }
    let secrets = resolve_all(&profile, &SecretsInput::default())?;
    let tunnel = shared_tunnel(&state, &profile, &secrets).await?;
    let (stop, ready) = redis_live::spawn(profile, secrets, tunnel, spec, move |e| {
        on_event.send(e).is_ok()
    })?;
    ready
        .await
        .map_err(|_| AppError::Invalid("live view failed to start"))??;
    // The session may have closed while this was connecting; then stop at once.
    if !lock(&state.sessions)?.contains_key(&session_id) {
        return Err(AppError::Disconnected("session ended".into()));
    }
    let id = Uuid::new_v4();
    lock(&state.lives)?.insert(id, LiveEntry { stop, session_id });
    Ok(id)
}

#[tauri::command]
pub fn live_stop(state: State<AppState>, id: Uuid) -> AppResult<()> {
    lock(&state.lives)?.remove(&id);
    Ok(())
}

// ---------- History & saved queries ----------

/// Production history stays in memory only; decided here from the profile, not by the UI.
#[tauri::command]
pub fn history_add(state: State<AppState>, entry: NewEntry) -> AppResult<Entry> {
    let persist = find_profile(&state, entry.profile_id)?.environment != Environment::Prod;
    lock(&state.history)?.add(entry, persist)
}

#[tauri::command]
pub fn history_list(
    state: State<AppState>,
    profile_id: Uuid,
    search: Option<String>,
    limit: Option<usize>,
) -> AppResult<Vec<Entry>> {
    lock(&state.history)?.list(profile_id, search.as_deref(), limit.unwrap_or(200))
}

#[tauri::command]
pub fn history_clear(state: State<AppState>, profile_id: Uuid) -> AppResult<()> {
    lock(&state.history)?.clear(profile_id)
}

#[tauri::command]
pub fn saved_list(state: State<AppState>, profile_id: Uuid) -> AppResult<Vec<Saved>> {
    lock(&state.history)?.saved(profile_id)
}

#[tauri::command]
pub fn saved_upsert(state: State<AppState>, query: Saved) -> AppResult<Saved> {
    if query.name.trim().is_empty() || query.sql.trim().is_empty() {
        return Err(AppError::Invalid("saved query needs a name and SQL"));
    }
    lock(&state.history)?.save_query(query)
}

#[tauri::command]
pub fn saved_delete(state: State<AppState>, id: Uuid) -> AppResult<()> {
    lock(&state.history)?.delete_saved(id)
}

/// Save an exported image (raw body) to ~/Downloads. The `x-file-name` header
/// is only a suggestion: `export::save` sanitises it and never overwrites.
#[tauri::command]
pub fn export_file(request: tauri::ipc::Request<'_>) -> AppResult<String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err(AppError::Invalid("expected file bytes"));
    };
    let name = request
        .headers()
        .get("x-file-name")
        .and_then(|v| v.to_str().ok())
        .ok_or(AppError::Invalid("file name missing"))?;
    let path = crate::export::save(&crate::export::downloads_dir()?, name, bytes)?;
    Ok(path.display().to_string())
}
