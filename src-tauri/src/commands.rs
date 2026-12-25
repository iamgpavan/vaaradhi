use std::collections::HashMap;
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
use crate::engine::driver::ImportData;
use crate::engine::redis_live::{self, LiveEvent, LiveSpec};
use crate::error::{AppError, AppResult};
use crate::history::{self, Entry, NewEntry, Saved};
use crate::probe::{self, ProbeResult};
use crate::profiles::{Engine, Environment, Profile, ProfileStore};
use crate::row_writer::{self, Format, InsertTarget, Progress, RowWriter, Sink};
use crate::secrets::{self, SecretKind, SecretsInput};
use crate::session::{self, Op, Request, SessionTx};
use crate::tunnel::{self, SshSecrets, Tunnel};

const MAX_SESSIONS: usize = 16;
/// Live views each hold a server connection; keep them few.
const MAX_LIVE: usize = 8;

pub struct AppState {
    pub profiles: Mutex<ProfileStore>,
    /// Vaaradhi's own trusted SSH host keys (encrypted).
    pub trusted_hosts: Arc<crate::trusted_hosts::TrustedHosts>,
    /// Host keys seen during a failed connect, awaiting explicit user trust.
    /// The flag is true when the key replaces a different recorded one.
    pub pending_host_keys: Mutex<HashMap<(String, u16), (PublicKey, bool)>>,
    pub sessions: Mutex<HashMap<Uuid, SessionEntry>>,
    /// One SSH tunnel per server, shared by its sessions. Weak, so a tunnel
    /// closes when its last session does. Keyed by profile and SSH settings, so
    /// editing a profile's SSH config never reuses a stale tunnel.
    pub tunnels: tokio::sync::Mutex<TunnelPool>,
    pub history: Mutex<history::Store>,
    /// Running live subscriptions (Redis stream tail, Pub/Sub, key watch).
    pub lives: Mutex<HashMap<Uuid, LiveEntry>>,
    /// Throttles `test_connection`, which takes credentials straight from the UI:
    /// a compromised webview must not turn it into a password-guessing engine.
    pub probes: Mutex<RateLimit>,
    /// Last successful Touch ID / password check (production secrets).
    pub auth: Mutex<crate::auth::Gate>,
    /// Held while a production-open prompt is on screen, so concurrent opens
    /// share one prompt instead of each showing their own.
    pub auth_flight: tokio::sync::Mutex<()>,
    /// Throttles `unlock_writes` prompts.
    pub unlocks: Mutex<RateLimit>,
    /// Import files handed over by the UI, waiting for `import_rows` (memory only).
    pub staged: Mutex<HashMap<Uuid, (std::time::Instant, Vec<u8>)>>,
}

/// Production secrets are read only after the device owner authenticates;
/// a pass is reused for [`crate::auth::REUSE`].
async fn require_owner(state: &AppState, prod: bool) -> AppResult<()> {
    let fresh = || -> AppResult<bool> {
        Ok(lock(&state.auth)?.fresh(std::time::Instant::now(), crate::auth::REUSE))
    };
    if !prod || fresh()? {
        return Ok(());
    }
    let _flight = state.auth_flight.lock().await;
    // Another caller may have passed the prompt while this one waited.
    if fresh()? {
        return Ok(());
    }
    crate::auth::authenticate("open a production connection").await?;
    lock(&state.auth)?.passed(std::time::Instant::now());
    Ok(())
}

/// Sliding-window limiter: at most `max` hits per `window`.
pub struct RateLimit {
    max: usize,
    window: Duration,
    hits: std::collections::VecDeque<std::time::Instant>,
}

impl RateLimit {
    pub fn new(max: usize, window: Duration) -> Self {
        Self {
            max,
            window,
            hits: std::collections::VecDeque::new(),
        }
    }

    /// Probes allowed per minute; generous for a person clicking "Test".
    pub fn for_probes() -> Self {
        Self::new(10, Duration::from_secs(60))
    }

    /// Write-unlock prompts allowed per minute.
    pub fn for_unlocks() -> Self {
        Self::new(5, Duration::from_secs(60))
    }

    fn check(&mut self, now: std::time::Instant) -> AppResult<()> {
        while self
            .hits
            .front()
            .is_some_and(|t| now.duration_since(*t) >= self.window)
        {
            self.hits.pop_front();
        }
        if self.hits.len() >= self.max {
            return Err(AppError::Invalid(
                "too many connection tests; wait a minute and try again",
            ));
        }
        self.hits.push_back(now);
        Ok(())
    }
}

pub struct LiveEntry {
    /// Dropping it stops the subscription and closes its connection. `None`
    /// while the view is still connecting: the slot is already reserved, so
    /// the limit holds for concurrent starts and `stop_lives` can cancel it.
    stop: Option<oneshot::Sender<()>>,
    session_id: Uuid,
}

/// Reserve a live slot for `session_id`. Called with the `lives` lock held
/// and `alive` read under it: a session closing at the same time is either
/// seen as gone here, or its `stop_lives` (which needs this lock) removes the
/// reservation afterwards.
fn reserve_live(
    lives: &mut HashMap<Uuid, LiveEntry>,
    session_id: Uuid,
    alive: bool,
) -> AppResult<Uuid> {
    if !alive {
        return Err(AppError::Disconnected("session not found".into()));
    }
    // Subscriptions that ended on their own (error, UI gone) drop their receiver.
    lives.retain(|_, l| l.stop.as_ref().is_none_or(|s| !s.is_closed()));
    if lives.len() >= MAX_LIVE {
        return Err(AppError::Invalid("too many live views; stop one first"));
    }
    let id = Uuid::new_v4();
    lives.insert(
        id,
        LiveEntry {
            stop: None,
            session_id,
        },
    );
    Ok(id)
}

/// Attach a started subscription to its reservation. If the reservation was
/// removed meanwhile (its session closed), `stop` is dropped here, which ends
/// the subscription at once.
fn fill_live(
    lives: &mut HashMap<Uuid, LiveEntry>,
    id: Uuid,
    stop: oneshot::Sender<()>,
) -> AppResult<()> {
    match lives.get_mut(&id) {
        Some(e) => {
            e.stop = Some(stop);
            Ok(())
        }
        None => Err(AppError::Disconnected("session ended".into())),
    }
}

/// Stop every live view started from `session_id`.
fn stop_lives(state: &AppState, session_id: Uuid) -> AppResult<()> {
    lock(&state.lives)?.retain(|_, l| l.session_id != session_id);
    Ok(())
}

pub struct SessionEntry {
    tx: SessionTx,
    profile_id: Uuid,
    /// Production sessions are closed by [`reap_idle`] when unused.
    prod: bool,
    last_used: std::time::Instant,
    /// Writable production session (see `unlock_writes`): no new ops after this
    /// instant, and closed once nothing is running.
    write_until: Option<std::time::Instant>,
    /// Calls currently running. A session with one in flight is never reaped,
    /// so the running op can still be cancelled.
    in_flight: usize,
}

/// Counts one running `session_call`; on drop, marks the session used now.
struct InFlight<'a> {
    state: &'a AppState,
    id: Uuid,
}

impl Drop for InFlight<'_> {
    fn drop(&mut self) {
        if let Ok(mut sessions) = lock(&self.state.sessions)
            && let Some(e) = sessions.get_mut(&self.id)
        {
            e.in_flight = e.in_flight.saturating_sub(1);
            e.last_used = std::time::Instant::now();
        }
    }
}

/// Production sessions unused this long are closed by the backend, whatever the UI
/// does, so an unattended Mac never sits on an open production connection.
pub const PROD_IDLE: Duration = Duration::from_secs(15 * 60);
/// Other sessions unused this long are closed too, unless a live view uses them,
/// so forgotten tabs don't pile up toward [`MAX_SESSIONS`]. The UI reopens on next use.
pub const DEV_IDLE: Duration = Duration::from_secs(30 * 60);

/// Close production sessions (and their live views) idle for at least `max_idle`.
/// Returns the closed ids. The UI reopens a session on next use ("disconnected").
pub fn reap_idle(
    state: &AppState,
    now: std::time::Instant,
    max_idle: Duration,
) -> AppResult<Vec<Uuid>> {
    let mut closed = Vec::new();
    let watched: std::collections::HashSet<Uuid> =
        lock(&state.lives)?.values().map(|l| l.session_id).collect();
    lock(&state.sessions)?.retain(|id, e| {
        let unused = now.duration_since(e.last_used);
        let idle = e.in_flight == 0
            && (e.prod && unused >= max_idle
                || !e.prod && unused >= DEV_IDLE && !watched.contains(id)
                || e.write_until.is_some_and(|t| now >= t));
        if idle {
            closed.push(*id);
        }
        !idle
    });
    for id in &closed {
        stop_lives(state, *id)?;
    }
    Ok(closed)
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

/// Save a profile. Editing a production profile needs the device owner, since
/// it could otherwise be turned into a dev one and opened without a prompt.
/// When the endpoint changes, the stored secrets it no longer matches are
/// deleted, so they can never follow the profile to a new host.
#[tauri::command]
pub async fn save_profile(
    state: State<'_, AppState>,
    profile: Profile,
    secrets: Option<SecretsInput>,
) -> AppResult<Profile> {
    let old = profile.id.and_then(|id| find_profile(&state, id).ok());
    require_owner(
        &state,
        old.as_ref()
            .is_some_and(|o| o.environment == Environment::Prod),
    )
    .await?;
    let saved = lock(&state.profiles)?.upsert(profile)?;
    if let Some(id) = saved.id {
        if old.is_some() {
            let (db_ok, ssh_ok) = reusable_secret_ids(old.as_ref(), &saved);
            let mut stale = Vec::new();
            if db_ok.is_none() {
                stale.push(SecretKind::DbPassword);
            }
            if ssh_ok.is_none() {
                stale.extend([SecretKind::SshPassword, SecretKind::SshKeyPassphrase]);
            }
            secrets::delete_kinds(id, &stale)?;
        }
        if let Some(input) = secrets {
            secrets::store(id, &input)?;
        }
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
    resolve_for(profile.id, profile.id, input)
}

/// Resolve secrets, falling back to the Keychain entries of `db_id` / `ssh_id`.
fn resolve_for(
    db_id: Option<Uuid>,
    ssh_id: Option<Uuid>,
    input: &SecretsInput,
) -> AppResult<Secrets> {
    Ok(Secrets {
        db_password: resolve(input.db_password.as_deref(), db_id, SecretKind::DbPassword)?,
        ssh: SshSecrets {
            password: resolve(
                input.ssh_password.as_deref(),
                ssh_id,
                SecretKind::SshPassword,
            )?,
            key_passphrase: resolve(
                input.ssh_key_passphrase.as_deref(),
                ssh_id,
                SecretKind::SshKeyPassphrase,
            )?,
        },
    })
}

fn ssh_endpoint(p: &Profile) -> Option<(&str, u16, &str)> {
    p.ssh
        .as_ref()
        .map(|s| (s.host.as_str(), s.port, s.username.as_str()))
}

/// Which saved profile's Keychain secrets an unsaved (edited) profile may reuse.
///
/// `test_connection` receives the whole profile from the UI. Stored secrets must
/// only ever go where they were saved for: otherwise a compromised webview could
/// send a saved profile's id with its own host and receive the password. The DB
/// password is reused only if the engine, host, port, user, TLS mode, CA file and
/// SSH hop are unchanged; SSH secrets only if the SSH host, port and user are unchanged.
fn reusable_secret_ids(saved: Option<&Profile>, p: &Profile) -> (Option<Uuid>, Option<Uuid>) {
    let Some(saved) = saved else {
        return (None, None);
    };
    let same_ssh = ssh_endpoint(saved) == ssh_endpoint(p);
    let same_db = same_ssh
        && saved.engine == p.engine
        && saved.host == p.host
        && saved.port == p.port
        && saved.username == p.username
        && std::mem::discriminant(&saved.tls) == std::mem::discriminant(&p.tls)
        && saved.ca_file == p.ca_file;
    (
        same_db.then_some(saved.id).flatten(),
        (same_ssh && p.ssh.is_some()).then_some(saved.id).flatten(),
    )
}

/// Remember an unknown or changed host key so the user can approve it with
/// `trust_host_key`.
fn remember_host_key(state: &AppState, err: AppError) -> AppError {
    let pending = match &err {
        AppError::UnknownHostKey {
            host, port, key, ..
        } => Some((host, *port, key, false)),
        AppError::HostKeyChanged {
            host, port, key, ..
        } => Some((host, *port, key, true)),
        _ => None,
    };
    if let Some((host, port, key, changed)) = pending
        && let Ok(mut map) = lock(&state.pending_host_keys)
    {
        map.insert((host.clone(), port), ((**key).clone(), changed));
    }
    err
}

#[tauri::command]
pub async fn test_connection(
    state: State<'_, AppState>,
    profile: Profile,
    secrets: Option<SecretsInput>,
) -> AppResult<ProbeResult> {
    lock(&state.probes)?.check(std::time::Instant::now())?;
    let profile = profile.validated()?;
    let saved = match profile.id {
        Some(id) => find_profile(&state, id).ok(),
        None => None,
    };
    let (db_id, ssh_id) = reusable_secret_ids(saved.as_ref(), &profile);
    let reads_prod_secrets = (db_id.is_some() || ssh_id.is_some())
        && saved
            .as_ref()
            .is_some_and(|s| s.environment == Environment::Prod);
    require_owner(&state, reads_prod_secrets).await?;
    let resolved = resolve_for(db_id, ssh_id, &secrets.unwrap_or_default())?;
    let trusted_hosts = state.trusted_hosts.clone();

    // Dedicated single-thread runtime + LocalSet: drivers need not be Send.
    let run = tauri::async_runtime::spawn_blocking(move || {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        let local = tokio::task::LocalSet::new();
        let probe = probe::probe(&profile, &resolved, &trusted_hosts);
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
/// Replacing a changed key also requires owner authentication.
#[tauri::command]
pub async fn trust_host_key(
    state: State<'_, AppState>,
    host: String,
    port: u16,
    fingerprint: String,
) -> AppResult<()> {
    let slot = (host.clone(), port);
    let (key, changed) = lock(&state.pending_host_keys)?
        .get(&slot)
        .cloned()
        .ok_or(AppError::Invalid("no pending host key for this host"))?;
    if tunnel::fingerprint(&key) != fingerprint {
        lock(&state.pending_host_keys)?.remove(&slot);
        return Err(AppError::Invalid("fingerprint mismatch"));
    }
    if changed {
        // Always prompt: a changed key is the man-in-the-middle case. A
        // cancelled prompt leaves the key pending so the user can retry.
        crate::auth::authenticate("replace a changed SSH host key").await?;
    }
    // Only the key that was checked (and authenticated for) may be saved.
    match lock(&state.pending_host_keys)?.remove(&slot) {
        Some((k, c)) if k == key && c == changed => {}
        _ => {
            return Err(AppError::Invalid(
                "host key changed while confirming; reconnect",
            ));
        }
    }
    if changed {
        let user = tunnel::user_known_hosts();
        tunnel::replace(&host, port, &key, &state.trusted_hosts, user.as_deref())
    } else {
        state.trusted_hosts.trust(&host, port, &key)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    session_id: Uuid,
    engine: Engine,
    server: String,
    database: Option<String>,
    read_only: bool,
    /// Production profile: read-only unless writes are unlocked for this session.
    prod: bool,
    /// Milliseconds until an unlocked (writable) production session relocks.
    write_ms_left: Option<u64>,
}

fn find_profile(state: &AppState, id: Uuid) -> AppResult<Profile> {
    lock(&state.profiles)?
        .list()?
        .into_iter()
        .find(|p| p.id == Some(id))
        .ok_or(AppError::ProfileNotFound)
}

/// One slot per (profile, SSH settings). The pool lock is held only to find the
/// slot; opening a tunnel holds just that slot's lock, so one unreachable SSH
/// host cannot stall sessions to every other server.
pub type TunnelPool = HashMap<(Uuid, String), Arc<tokio::sync::Mutex<Weak<Tunnel>>>>;

pub(crate) async fn shared_tunnel(
    state: &AppState,
    profile: &Profile,
    secrets: &Secrets,
) -> AppResult<Option<Arc<Tunnel>>> {
    let (Some(id), Some(cfg)) = (profile.id, &profile.ssh) else {
        return Ok(None);
    };
    let key = (id, serde_json::to_string(cfg)?);
    let slot = {
        let mut pool = state.tunnels.lock().await;
        // Drop slots nobody is opening and whose tunnel has closed.
        pool.retain(|_, s| {
            Arc::strong_count(s) > 1 || s.try_lock().map_or(true, |w| w.strong_count() > 0)
        });
        pool.entry(key).or_default().clone()
    };
    let mut current = slot.lock().await;
    if let Some(t) = current.upgrade()
        && t.is_alive()
    {
        return Ok(Some(t));
    }
    let t = Arc::new(
        Tunnel::open(cfg, &secrets.ssh, &state.trusted_hosts)
            .await
            .map_err(|e| remember_host_key(state, e))?,
    );
    *current = Arc::downgrade(&t);
    Ok(Some(t))
}

/// Open a live session for a saved profile. Secrets come only from the Keychain.
#[tauri::command]
pub async fn open_session(
    state: State<'_, AppState>,
    id: Uuid,
    database: Option<String>,
) -> AppResult<SessionInfo> {
    let profile = find_profile(&state, id)?;
    let prod = profile.environment == Environment::Prod;
    require_owner(&state, prod).await?;
    open(&state, profile, database, None, false).await
}

/// Production sessions are read-only. This opens a separate *writable* session for
/// the same profile and database after a fresh Touch ID / password check (never a
/// reused one). It closes itself after [`WRITE_UNLOCK`]; the UI then reconnects
/// read-only. The destructive-statement guard still applies.
#[tauri::command]
pub async fn unlock_writes(
    state: State<'_, AppState>,
    session_id: Uuid,
    database: Option<String>,
) -> AppResult<SessionInfo> {
    let (profile_id, prod) = lock(&state.sessions)?
        .get(&session_id)
        .map(|e| (e.profile_id, e.prod))
        .ok_or_else(|| AppError::Disconnected("session not found".into()))?;
    if !prod {
        return Err(AppError::Invalid("only production sessions are locked"));
    }
    lock(&state.unlocks)?.check(std::time::Instant::now())?;
    crate::auth::authenticate("unlock writes on a production connection").await?;
    lock(&state.auth)?.passed(std::time::Instant::now());
    let mut profile = find_profile(&state, profile_id)?;
    profile.read_only = false;
    let info = open(
        &state,
        profile,
        database,
        Some(std::time::Instant::now() + WRITE_UNLOCK),
        true,
    )
    .await?;
    // The read-only session is replaced; the UI switches to the writable one.
    lock(&state.sessions)?.remove(&session_id);
    stop_lives(&state, session_id)?;
    Ok(info)
}

/// How long production writes stay unlocked.
pub const WRITE_UNLOCK: Duration = Duration::from_secs(15 * 60);

/// Connect a session for `profile` (already authorised by the caller).
/// `replaces`: the caller closes one existing session right after, so the new
/// one does not count against the limit.
async fn open(
    state: &AppState,
    mut profile: Profile,
    database: Option<String>,
    write_until: Option<std::time::Instant>,
    replaces: bool,
) -> AppResult<SessionInfo> {
    if lock(&state.sessions)?.len() >= MAX_SESSIONS + usize::from(replaces) {
        return Err(AppError::Invalid(
            "Too many open sessions (16). Each tab and expanded database uses one; \
             disconnect a connection you are not using, or close some tabs.",
        ));
    }
    let id = profile.id.ok_or(AppError::ProfileNotFound)?;
    // Reconnects restore the database the user had switched to.
    if let Some(db) = database.filter(|d| !d.is_empty())
        && profile.engine != Engine::Mongo
    {
        profile.database = Some(db);
    }
    let prod = profile.environment == Environment::Prod;
    let secrets = resolve_all(&profile, &SecretsInput::default())?;
    let (engine, read_only) = (profile.engine, profile.read_only);

    let tunnel = shared_tunnel(state, &profile, &secrets).await?;
    let (tx, ready) = session::spawn(profile, secrets, tunnel)?;
    let ready = ready
        .await
        .map_err(|_| AppError::Invalid("connection task failed"))?
        .map_err(|e| remember_host_key(state, e))?;

    let session_id = Uuid::new_v4();
    let now = std::time::Instant::now();
    lock(&state.sessions)?.insert(
        session_id,
        SessionEntry {
            tx,
            profile_id: id,
            prod,
            last_used: now,
            write_until,
            in_flight: 0,
        },
    );
    Ok(SessionInfo {
        session_id,
        engine,
        server: ready.server,
        database: ready.database,
        read_only,
        prod,
        write_ms_left: write_until.map(|t| t.saturating_duration_since(now).as_millis() as u64),
    })
}

#[tauri::command]
pub async fn session_call(state: State<'_, AppState>, session_id: Uuid, op: Op) -> AppResult<Json> {
    call_session(&state, session_id, op, None, None).await
}

/// Send one op to a session and wait for its reply. `sink` receives an export's rows.
async fn call_session(
    state: &AppState,
    session_id: Uuid,
    op: Op,
    sink: Option<Sink>,
    source: Option<ImportData>,
) -> AppResult<Json> {
    let (tx, profile_id) = {
        let mut sessions = lock(&state.sessions)?;
        // Unknown id = session already gone; "expired" makes the client reopen it
        // and resend, which is safe because nothing reached the database.
        let e = sessions.get_mut(&session_id).ok_or(AppError::Expired)?;
        let now = std::time::Instant::now();
        // Past the write-unlock deadline only a cancel still gets through; the
        // reaper closes the session once the running op is done.
        if e.write_until.is_some_and(|t| now >= t) && !op.is_cancel() {
            return Err(AppError::Disconnected("write unlock expired".into()));
        }
        e.last_used = now;
        e.in_flight += 1;
        (e.tx.clone(), e.profile_id)
    };
    let _in_flight = InFlight {
        state,
        id: session_id,
    };
    // Reconnecting ops get secrets straight from the Keychain; the session never keeps them.
    let secrets = if op.reconnects() {
        let profile = find_profile(state, profile_id)?;
        require_owner(state, profile.environment == Environment::Prod).await?;
        Some(resolve_all(&profile, &SecretsInput::default())?)
    } else {
        None
    };
    let (reply, rx) = oneshot::channel();
    let lost = || AppError::Disconnected("session ended".into());
    let res = match tx.send(Request {
        op,
        secrets,
        sink,
        source,
        reply,
    }) {
        Err(_) => Err(lost()),
        // A dropped reply means the session thread or task died (e.g. a panic).
        Ok(()) => rx.await.unwrap_or_else(|_| Err(lost())),
    };
    if matches!(res, Err(AppError::Disconnected(_))) {
        lock(&state.sessions)?.remove(&session_id);
        stop_lives(state, session_id)?;
    }
    res
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Exported {
    path: String,
    rows: u64,
    bytes: u64,
    /// Stopped at the row or size limit.
    truncated: bool,
}

/// Stream a whole query result, table or collection into a new file in Downloads.
/// `op` is `exportQuery`, `exportTable` or `exportFind`; the engine runs it read-only.
/// Progress arrives on `on_progress` about every 250 ms. Cancel with the session's
/// usual `cancel` op; a failed or cancelled export leaves no file behind.
#[tauri::command]
pub async fn export_rows(
    state: State<'_, AppState>,
    session_id: Uuid,
    op: Op,
    format: Format,
    name: String,
    insert: Option<InsertTarget>,
    on_progress: tauri::ipc::Channel<Progress>,
) -> AppResult<Exported> {
    if !op.is_export() {
        return Err(AppError::Invalid("not an export"));
    }
    // Checked before the file exists, so a refused export leaves nothing behind.
    if format == Format::Sql && insert.as_ref().is_none_or(|t| t.table.is_empty()) {
        return Err(AppError::Invalid("a SQL export needs a table name"));
    }
    let prod = lock(&state.sessions)?
        .get(&session_id)
        .map(|e| e.prod)
        .ok_or(AppError::Expired)?;
    if prod {
        // Bulk copies of production data to disk always need the owner, now.
        let _flight = state.auth_flight.lock().await;
        crate::auth::authenticate("export production data").await?;
        lock(&state.auth)?.passed(std::time::Instant::now());
    }
    let stem = name.rsplit_once('.').map_or(name.as_str(), |(s, _)| s);
    let (file, path) = crate::export::create(
        &crate::export::downloads_dir()?,
        &format!("{stem}.{}", format.extension()),
    )?;
    let sink = RowWriter::new(Box::new(file), format)
        .insert_into(insert)?
        .on_progress(move |p| {
            let _ = on_progress.send(p);
        })
        .into_sink();
    let res = call_session(&state, session_id, op, Some(sink.clone()), None)
        .await
        .and_then(|_| row_writer::lock(&sink).finish());
    match res {
        Ok(p) => Ok(Exported {
            path: path.display().to_string(),
            rows: p.rows,
            bytes: p.bytes,
            truncated: p.truncated,
        }),
        Err(e) => {
            drop(sink);
            let _ = std::fs::remove_file(&path);
            Err(e)
        }
    }
}

#[tauri::command]
pub fn close_session(state: State<AppState>, session_id: Uuid) -> AppResult<()> {
    // Dropping the sender ends the session thread, closing driver and tunnel.
    lock(&state.sessions)?.remove(&session_id);
    stop_lives(&state, session_id)
}

/// Disconnect: close every session of one profile, including any the UI lost
/// track of (e.g. one that finished opening after its view went away).
#[tauri::command]
pub fn close_profile_sessions(state: State<AppState>, profile_id: Uuid) -> AppResult<usize> {
    close_profile(&state, profile_id)
}

fn close_profile(state: &AppState, profile_id: Uuid) -> AppResult<usize> {
    let mut closed = Vec::new();
    lock(&state.sessions)?.retain(|id, e| {
        let keep = e.profile_id != profile_id;
        if !keep {
            closed.push(*id);
        }
        keep
    });
    for id in &closed {
        stop_lives(state, *id)?;
    }
    Ok(closed.len())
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
    let profile = find_profile(&state, profile_id)?;
    if profile.engine != Engine::Redis {
        return Err(AppError::Invalid("live views are only available for Redis"));
    }
    // Reserve the slot before connecting, so concurrent starts cannot exceed
    // the limit, and a session closing meanwhile cancels the reservation.
    let id = {
        let mut lives = lock(&state.lives)?;
        let alive = lock(&state.sessions)?.contains_key(&session_id);
        reserve_live(&mut lives, session_id, alive)?
    };
    let started = start_live(&state, profile, database, spec, on_event).await;
    let mut lives = lock(&state.lives)?;
    match started {
        Ok(stop) => fill_live(&mut lives, id, stop).map(|()| id),
        Err(e) => {
            lives.remove(&id);
            Err(e)
        }
    }
}

async fn start_live(
    state: &AppState,
    mut profile: Profile,
    database: Option<String>,
    spec: LiveSpec,
    on_event: tauri::ipc::Channel<LiveEvent>,
) -> AppResult<oneshot::Sender<()>> {
    if let Some(db) = database.filter(|d| !d.is_empty()) {
        if db.parse::<u16>().is_err() {
            return Err(AppError::Invalid("Redis database must be a number"));
        }
        profile.database = Some(db);
    }
    require_owner(state, profile.environment == Environment::Prod).await?;
    let secrets = resolve_all(&profile, &SecretsInput::default())?;
    let tunnel = shared_tunnel(state, &profile, &secrets).await?;
    let (stop, ready) = redis_live::spawn(profile, secrets, tunnel, spec, move |e| {
        on_event.send(e).is_ok()
    })?;
    ready
        .await
        .map_err(|_| AppError::Invalid("live view failed to start"))??;
    Ok(stop)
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
/// Staged import files expire after this long, and may total at most this much.
const STAGE_TTL: Duration = Duration::from_secs(10 * 60);
const STAGE_MAX_TOTAL: usize = 512 << 20;

/// Hand over an import file (raw body). Returns an id for `import_rows`. The
/// backend never opens a path the UI names; the bytes come from the file picker.
#[tauri::command]
pub fn import_stage(state: State<AppState>, request: tauri::ipc::Request<'_>) -> AppResult<Uuid> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err(AppError::Invalid("expected file bytes"));
    };
    if bytes.len() > crate::row_reader::MAX_BYTES {
        return Err(AppError::Invalid("import files are limited to 256 MB"));
    }
    let now = std::time::Instant::now();
    let mut staged = lock(&state.staged)?;
    staged.retain(|_, (at, _)| now.duration_since(*at) < STAGE_TTL);
    if staged.values().map(|(_, b)| b.len()).sum::<usize>() + bytes.len() > STAGE_MAX_TOTAL {
        return Err(AppError::Invalid(
            "too many imports waiting; finish or cancel one first",
        ));
    }
    let id = Uuid::new_v4();
    staged.insert(id, (now, bytes.clone()));
    Ok(id)
}

/// Write a staged file into a table or collection (`op` is `importRows` with its
/// target). Writable sessions only; SQL engines do it all in one transaction.
/// Progress arrives on `on_progress`; cancel with the session's `cancel` op.
#[tauri::command]
pub async fn import_rows(
    state: State<'_, AppState>,
    session_id: Uuid,
    staged: Uuid,
    op: Op,
    spec: crate::row_reader::Spec,
    on_progress: tauri::ipc::Channel<crate::row_reader::Progress>,
) -> AppResult<Json> {
    if !op.is_import() {
        return Err(AppError::Invalid("not an import"));
    }
    let bytes = lock(&state.staged)?
        .remove(&staged)
        .map(|(_, b)| b)
        .ok_or(AppError::Invalid("the import file is gone; pick it again"))?;
    let data = crate::row_reader::Import::new(bytes, spec)?.on_progress(move |p| {
        let _ = on_progress.send(p);
    });
    call_session(
        &state,
        session_id,
        op,
        None,
        Some(std::sync::Arc::new(data)),
    )
    .await
}

#[tauri::command]
pub fn app_version() -> &'static str {
    crate::update::CURRENT
}

/// Newest release in the public downloads repo. The UI calls this only when the
/// user turned update checks on (or pressed "Check now").
#[tauri::command]
pub async fn check_update() -> AppResult<crate::update::Check> {
    crate::update::check().await
}

/// Download, verify (against the release's SHA256SUMS) and open the installer
/// for `version`, a newer release. Only on the user's click; progress about
/// every 200 ms.
#[tauri::command]
pub async fn download_update(
    version: String,
    on_progress: tauri::ipc::Channel<crate::update_download::DownloadProgress>,
) -> AppResult<crate::update_download::Downloaded> {
    crate::update_download::download(&version, move |p| {
        let _ = on_progress.send(p);
    })
    .await
}

/// Which secret store and owner check this system uses, and whether the check
/// can run (production connections are refused when it cannot).
#[tauri::command]
pub async fn platform_info() -> AppResult<crate::auth::PlatformInfo> {
    tauri::async_runtime::spawn_blocking(crate::auth::platform_info)
        .await
        .map_err(|_| AppError::Invalid("platform check failed"))
}

/// Open a release page in the browser. Only pages in the downloads repo.
#[tauri::command]
pub fn open_release(url: String) -> AppResult<()> {
    if !crate::update::is_release_url(&url) {
        return Err(AppError::Invalid("not a Vaaradhi release page"));
    }
    // `url` is a checked https release link, so it cannot be read as a flag or path.
    #[cfg(target_os = "macos")]
    let mut cmd = std::process::Command::new("/usr/bin/open");
    #[cfg(windows)]
    let mut cmd = {
        let mut c = std::process::Command::new("rundll32.exe");
        c.arg("url.dll,FileProtocolHandler");
        c
    };
    #[cfg(not(any(target_os = "macos", windows)))]
    let mut cmd = std::process::Command::new("xdg-open");
    cmd.arg(&url)
        .status()
        .map_err(|e| AppError::Connection(format!("could not open the browser: {e}")))?;
    Ok(())
}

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

#[cfg(test)]
mod rate_limit_tests {
    use super::*;
    use std::time::Instant;

    #[test]
    fn blocks_past_the_limit_and_recovers_after_the_window() {
        let mut rl = RateLimit::new(3, Duration::from_secs(60));
        let t0 = Instant::now();
        for _ in 0..3 {
            rl.check(t0).unwrap();
        }
        assert!(rl.check(t0 + Duration::from_secs(59)).is_err());
        rl.check(t0 + Duration::from_secs(60)).unwrap();
    }
}

#[cfg(test)]
mod secret_reuse_tests {
    use super::*;
    use crate::profiles::{SshAuth, SshConfig, TlsMode};

    fn saved() -> Profile {
        let mut p =
            crate::probe::live::local(Engine::Postgres, 5432, Some("app".into()), Some("orders"));
        p.id = Some(Uuid::new_v4());
        p.host = "db.internal".into();
        p.tls = TlsMode::VerifyFull;
        p.ssh = Some(SshConfig {
            host: "bastion.example.com".into(),
            port: 22,
            username: "ops".into(),
            auth: SshAuth::Password,
        });
        p
    }

    #[test]
    fn unchanged_endpoint_reuses_stored_secrets() {
        let s = saved();
        let mut edited = s.clone();
        edited.name = "renamed".into();
        edited.database = Some("other_db".into());
        assert_eq!(reusable_secret_ids(Some(&s), &edited), (s.id, s.id));
    }

    #[test]
    fn redirected_host_gets_no_db_password() {
        let s = saved();
        let mut evil = s.clone();
        evil.host = "attacker.example".into();
        assert_eq!(reusable_secret_ids(Some(&s), &evil), (None, s.id));
    }

    #[test]
    fn redirected_ssh_hop_gets_no_secrets_at_all() {
        let s = saved();
        let mut evil = s.clone();
        evil.ssh.as_mut().unwrap().host = "attacker.example".into();
        assert_eq!(reusable_secret_ids(Some(&s), &evil), (None, None));
    }

    #[test]
    fn tls_downgrade_gets_no_db_password() {
        let s = saved();
        let mut evil = s.clone();
        evil.tls = TlsMode::Disable;
        assert_eq!(reusable_secret_ids(Some(&s), &evil).0, None);
    }

    #[test]
    fn another_ca_file_gets_no_db_password() {
        let s = saved();
        let mut evil = s.clone();
        evil.ca_file = Some("/tmp/attacker-ca.pem".into());
        assert_eq!(reusable_secret_ids(Some(&s), &evil), (None, s.id));
    }

    #[test]
    fn unknown_profile_id_gets_nothing() {
        assert_eq!(reusable_secret_ids(None, &saved()), (None, None));
    }
}

#[cfg(test)]
mod idle_tests {
    use super::*;
    use std::time::Instant;

    fn state() -> AppState {
        let dir = std::env::temp_dir().join(format!("vaaradhi-idle-{}", Uuid::new_v4()));
        AppState {
            profiles: Mutex::new(ProfileStore::new(&dir).unwrap()),
            trusted_hosts: Arc::new(crate::trusted_hosts::TrustedHosts::with_key_source(
                &dir,
                Box::new(|| Ok(zeroize::Zeroizing::new([1; 32]))),
            )),
            pending_host_keys: Mutex::new(HashMap::new()),
            sessions: Mutex::new(HashMap::new()),
            tunnels: tokio::sync::Mutex::new(HashMap::new()),
            history: Mutex::new(history::Store::new(&dir)),
            lives: Mutex::new(HashMap::new()),
            probes: Mutex::new(RateLimit::for_probes()),
            auth: Mutex::new(crate::auth::Gate::default()),
            auth_flight: tokio::sync::Mutex::new(()),
            unlocks: Mutex::new(RateLimit::for_unlocks()),
            staged: Mutex::new(HashMap::new()),
        }
    }

    #[tokio::test]
    async fn non_production_needs_no_owner_check() {
        let state = state();
        require_owner(&state, false).await.unwrap();
        // Nothing was checked, so nothing is remembered as passed.
        assert!(
            !lock(&state.auth)
                .unwrap()
                .fresh(Instant::now(), crate::auth::REUSE)
        );
    }

    /// Windows and Linux CI have no Windows Hello / polkit policy: production must
    /// be refused, and the refusal must not count as a pass for later calls.
    #[cfg(any(windows, target_os = "linux"))]
    #[tokio::test]
    async fn production_refused_without_owner_check() {
        if crate::auth::available() {
            eprintln!("owner check available here: skipping the refusal test");
            return;
        }
        let state = state();
        for _ in 0..2 {
            let err = require_owner(&state, true).await.unwrap_err();
            assert!(err.to_string().contains("not available"), "{err}");
        }
        assert!(
            !lock(&state.auth)
                .unwrap()
                .fresh(Instant::now(), crate::auth::REUSE)
        );
    }

    /// Only a pass recorded within the reuse window skips the prompt.
    #[tokio::test]
    async fn recent_pass_is_reused_for_production() {
        let state = state();
        lock(&state.auth).unwrap().passed(Instant::now());
        require_owner(&state, true).await.unwrap();
    }

    fn add(state: &AppState, prod: bool, last_used: Instant) -> Uuid {
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let id = Uuid::new_v4();
        lock(&state.sessions).unwrap().insert(
            id,
            SessionEntry {
                tx,
                profile_id: Uuid::new_v4(),
                prod,
                last_used,
                write_until: None,
                in_flight: 0,
            },
        );
        id
    }

    #[test]
    fn disconnect_closes_every_session_of_the_profile_only() {
        let s = state();
        let now = Instant::now();
        let other = add(&s, false, now);
        let mine = Uuid::new_v4();
        let ids: Vec<Uuid> = (0..3).map(|_| add(&s, false, now)).collect();
        for id in &ids {
            lock(&s.sessions).unwrap().get_mut(id).unwrap().profile_id = mine;
        }
        let live = reserve_live(&mut lock(&s.lives).unwrap(), ids[0], true).unwrap();

        assert_eq!(close_profile(&s, mine).unwrap(), 3);
        let sessions = lock(&s.sessions).unwrap();
        assert_eq!(sessions.len(), 1);
        assert!(sessions.contains_key(&other));
        assert!(!lock(&s.lives).unwrap().contains_key(&live));
    }

    #[test]
    fn idle_prod_sessions_and_their_lives_are_closed_others_kept() {
        let s = state();
        let t0 = Instant::now();
        let later = t0 + PROD_IDLE;
        let idle_prod = add(&s, true, t0);
        let busy_prod = add(&s, true, later - Duration::from_secs(1));
        let idle_dev = add(&s, false, t0);
        let live = reserve_live(&mut lock(&s.lives).unwrap(), idle_prod, true).unwrap();

        assert_eq!(reap_idle(&s, later, PROD_IDLE).unwrap(), vec![idle_prod]);
        let sessions = lock(&s.sessions).unwrap();
        assert!(!sessions.contains_key(&idle_prod));
        assert!(sessions.contains_key(&busy_prod));
        assert!(sessions.contains_key(&idle_dev));
        assert!(!lock(&s.lives).unwrap().contains_key(&live));
    }

    #[test]
    fn idle_dev_sessions_close_after_half_an_hour_unless_watched() {
        let s = state();
        let t0 = Instant::now();
        let idle = add(&s, false, t0);
        let watched = add(&s, false, t0);
        let recent = add(&s, false, t0 + DEV_IDLE - Duration::from_secs(60));
        reserve_live(&mut lock(&s.lives).unwrap(), watched, true).unwrap();

        assert!(
            reap_idle(&s, t0 + DEV_IDLE - Duration::from_secs(1), PROD_IDLE)
                .unwrap()
                .is_empty()
        );
        assert_eq!(reap_idle(&s, t0 + DEV_IDLE, PROD_IDLE).unwrap(), vec![idle]);
        let sessions = lock(&s.sessions).unwrap();
        assert!(sessions.contains_key(&watched));
        assert!(sessions.contains_key(&recent));
    }

    #[test]
    fn unlocked_write_session_closes_at_its_deadline_even_when_busy() {
        let s = state();
        let t0 = Instant::now();
        let id = add(&s, true, t0);
        lock(&s.sessions).unwrap().get_mut(&id).unwrap().write_until = Some(t0 + WRITE_UNLOCK);
        // Used a second ago, so not idle, but the unlock window is over.
        let at = t0 + WRITE_UNLOCK;
        lock(&s.sessions).unwrap().get_mut(&id).unwrap().last_used = at - Duration::from_secs(1);
        assert!(
            reap_idle(&s, at - Duration::from_secs(1), PROD_IDLE)
                .unwrap()
                .is_empty()
        );
        assert_eq!(reap_idle(&s, at, PROD_IDLE).unwrap(), vec![id]);
    }

    #[test]
    fn a_session_with_a_running_call_is_never_reaped() {
        let s = state();
        let t0 = Instant::now();
        let id = add(&s, true, t0);
        {
            let mut sessions = lock(&s.sessions).unwrap();
            let e = sessions.get_mut(&id).unwrap();
            e.write_until = Some(t0 + WRITE_UNLOCK);
            e.in_flight = 1;
        }
        let late = t0 + PROD_IDLE + WRITE_UNLOCK;
        assert!(reap_idle(&s, late, PROD_IDLE).unwrap().is_empty());
        // The call finishes: the guard releases it and marks it used.
        drop(InFlight { state: &s, id });
        assert_eq!(lock(&s.sessions).unwrap()[&id].in_flight, 0);
        // Still past the write deadline, so the next sweep closes it.
        assert_eq!(reap_idle(&s, late, PROD_IDLE).unwrap(), vec![id]);
    }
}

#[cfg(test)]
mod live_slot_tests {
    use super::*;

    #[test]
    fn concurrent_reservations_cannot_exceed_the_limit() {
        let mut lives = HashMap::new();
        let s = Uuid::new_v4();
        // Starts still connecting hold their slot, so the limit counts them.
        for _ in 0..MAX_LIVE {
            reserve_live(&mut lives, s, true).unwrap();
        }
        assert!(matches!(
            reserve_live(&mut lives, s, true),
            Err(AppError::Invalid(_))
        ));
    }

    #[test]
    fn a_dead_session_cannot_reserve() {
        let mut lives = HashMap::new();
        assert!(reserve_live(&mut lives, Uuid::new_v4(), false).is_err());
        assert!(lives.is_empty());
    }

    #[test]
    fn closing_the_session_mid_start_stops_the_late_subscription() {
        let mut lives = HashMap::new();
        let s = Uuid::new_v4();
        let id = reserve_live(&mut lives, s, true).unwrap();
        // close_session → stop_lives runs while the view is still connecting.
        lives.retain(|_, l: &mut LiveEntry| l.session_id != s);
        let (stop, rx) = oneshot::channel::<()>();
        assert!(fill_live(&mut lives, id, stop).is_err());
        assert!(lives.is_empty(), "not inserted after the session closed");
        // The sender was dropped, which is what ends the subscription thread.
        let mut rx = rx;
        assert!(matches!(
            rx.try_recv(),
            Err(oneshot::error::TryRecvError::Closed)
        ));
    }

    #[test]
    fn filled_slot_is_kept_and_ended_ones_are_reclaimed() {
        let mut lives = HashMap::new();
        let s = Uuid::new_v4();
        let id = reserve_live(&mut lives, s, true).unwrap();
        let (stop, rx) = oneshot::channel::<()>();
        fill_live(&mut lives, id, stop).unwrap();
        assert!(lives[&id].stop.is_some());
        // The subscription ended on its own (receiver dropped): its slot frees up.
        drop(rx);
        for _ in 0..MAX_LIVE {
            reserve_live(&mut lives, s, true).unwrap();
        }
        assert!(!lives.contains_key(&id));
    }
}
