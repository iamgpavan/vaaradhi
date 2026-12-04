//! Device-owner authentication (Touch ID / Windows Hello / polkit)
//! before production secrets are read or production writes are unlocked.
//!
//! The secret store alone only protects secrets at rest: once the computer is
//! unlocked, anyone at the keyboard could open a production connection. This
//! gate asks the person to prove they are the owner first: Touch ID on macOS,
//! Windows Hello on Windows, polkit (the user's password) on Linux. Where none
//! is available, production connections are refused.

use std::time::{Duration, Instant};

use crate::error::{AppError, AppResult};

/// A successful check is reused this long for opening production connections.
/// Unlocking writes never reuses it.
pub const REUSE: Duration = Duration::from_secs(5 * 60);

/// How long the system prompt may stay open before it is dismissed.
#[cfg(any(target_os = "macos", windows, target_os = "linux"))]
const PROMPT_TIMEOUT: Duration = Duration::from_secs(120);

/// Remembers the last successful check.
#[derive(Default)]
pub struct Gate {
    last_ok: Option<Instant>,
}

impl Gate {
    /// True when a check passed within `reuse` before `now`.
    pub fn fresh(&self, now: Instant, reuse: Duration) -> bool {
        self.last_ok.is_some_and(|t| now.duration_since(t) < reuse)
    }

    pub fn passed(&mut self, at: Instant) {
        self.last_ok = Some(at);
    }
}

/// Show the system authentication prompt with `reason` and wait for the answer.
/// Blocking: call it on a blocking thread.
#[cfg(target_os = "macos")]
pub fn authenticate_blocking(reason: &str) -> AppResult<()> {
    use block2::RcBlock;
    use objc2::runtime::Bool;
    use objc2_foundation::{NSError, NSString};
    use objc2_local_authentication::{LAContext, LAPolicy};

    let policy = LAPolicy::DeviceOwnerAuthentication;
    // SAFETY: plain Objective-C object construction and method calls with valid
    // arguments; the context outlives the reply because we wait for it (or
    // invalidate it) before it is dropped.
    let ctx = unsafe { LAContext::new() };
    if unsafe { ctx.canEvaluatePolicy_error(policy) }.is_err() {
        return Err(unavailable());
    }
    let (tx, rx) = std::sync::mpsc::sync_channel::<bool>(1);
    let reply = RcBlock::new(move |ok: Bool, _err: *mut NSError| {
        let _ = tx.try_send(ok.as_bool());
    });
    let reason = NSString::from_str(reason);
    unsafe { ctx.evaluatePolicy_localizedReason_reply(policy, &reason, &reply) };
    match rx.recv_timeout(PROMPT_TIMEOUT) {
        Ok(true) => Ok(()),
        Ok(false) => Err(failed()),
        Err(_) => {
            unsafe { ctx.invalidate() }; // dismiss the prompt
            Err(unanswered())
        }
    }
}

/// True when this Mac can show the device-owner prompt.
#[cfg(target_os = "macos")]
pub fn available() -> bool {
    use objc2_local_authentication::{LAContext, LAPolicy};
    // SAFETY: as above.
    let ctx = unsafe { LAContext::new() };
    unsafe { ctx.canEvaluatePolicy_error(LAPolicy::DeviceOwnerAuthentication) }.is_ok()
}

/// Windows Hello (face, fingerprint or PIN), shown in front of the app window.
#[cfg(windows)]
pub fn authenticate_blocking(reason: &str) -> AppResult<()> {
    use windows::Foundation::{AsyncStatus, IAsyncOperation};
    use windows::Security::Credentials::UI::{UserConsentVerificationResult, UserConsentVerifier};
    use windows::Win32::System::WinRT::IUserConsentVerifierInterop;
    use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
    use windows::core::{HSTRING, factory};

    if !available() {
        return Err(unavailable());
    }
    let start = Instant::now();
    let op: IAsyncOperation<UserConsentVerificationResult> = (|| {
        let interop = factory::<UserConsentVerifier, IUserConsentVerifierInterop>()?;
        // The user just clicked in our window, so it is the foreground one.
        // SAFETY: a valid (or null) window handle and a live HSTRING.
        unsafe {
            interop.RequestVerificationForWindowAsync(GetForegroundWindow(), &HSTRING::from(reason))
        }
    })()
    .map_err(|_| unavailable())?;
    loop {
        match op.Status() {
            Ok(AsyncStatus::Started) if start.elapsed() < PROMPT_TIMEOUT => {
                std::thread::sleep(Duration::from_millis(100));
            }
            Ok(AsyncStatus::Started) => {
                let _ = op.Cancel(); // dismiss the prompt
                return Err(unanswered());
            }
            Ok(AsyncStatus::Completed) => {
                return match op.GetResults() {
                    Ok(UserConsentVerificationResult::Verified) => Ok(()),
                    _ => Err(failed()),
                };
            }
            _ => return Err(failed()),
        }
    }
}

/// True when Windows Hello is set up on this PC.
#[cfg(windows)]
pub fn available() -> bool {
    use windows::Foundation::AsyncStatus;
    use windows::Security::Credentials::UI::{
        UserConsentVerifier, UserConsentVerifierAvailability,
    };
    let Ok(op) = UserConsentVerifier::CheckAvailabilityAsync() else {
        return false;
    };
    let start = Instant::now();
    while matches!(op.Status(), Ok(AsyncStatus::Started)) {
        if start.elapsed() > Duration::from_secs(5) {
            let _ = op.Cancel();
            return false;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    op.GetResults()
        .is_ok_and(|a| a == UserConsentVerifierAvailability::Available)
}

/// polkit action shipped in the .deb/.rpm (`linux/com.vaaradhi.app.policy`).
#[cfg(target_os = "linux")]
const POLKIT_ACTION: &str = "com.vaaradhi.app.authenticate";
#[cfg(target_os = "linux")]
const POLKIT_POLICY: &str = "/usr/share/polkit-1/actions/com.vaaradhi.app.policy";
#[cfg(target_os = "linux")]
const PKCHECK: &str = "/usr/bin/pkcheck";

/// polkit asks for the user's own password (`auth_self`) through the desktop's
/// authentication agent.
#[cfg(target_os = "linux")]
pub fn authenticate_blocking(_reason: &str) -> AppResult<()> {
    if !available() {
        return Err(unavailable());
    }
    // pid,start-time,uid: the start time stops a reused pid from matching.
    let pid = std::process::id();
    let stat = std::fs::read_to_string("/proc/self/stat").map_err(|_| unavailable())?;
    // Field 22; the command name (field 2) may hold spaces, so count after ')'.
    let start_time = stat
        .rsplit_once(')')
        .and_then(|(_, rest)| rest.split_whitespace().nth(19))
        .ok_or_else(unavailable)?;
    // SAFETY: getuid has no preconditions and cannot fail.
    let uid = unsafe { libc::getuid() };
    let mut child = std::process::Command::new(PKCHECK)
        .args([
            "--action-id",
            POLKIT_ACTION,
            "--allow-user-interaction",
            "--process",
        ])
        .arg(format!("{pid},{start_time},{uid}"))
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|_| unavailable())?;
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                return match status.code() {
                    Some(0) => Ok(()),
                    // 1 not authorized, 3 dismissed; 2 or 4: no agent / error.
                    Some(1 | 3) => Err(failed()),
                    _ => Err(unavailable()),
                };
            }
            Ok(None) if start.elapsed() < PROMPT_TIMEOUT => {
                std::thread::sleep(Duration::from_millis(100));
            }
            _ => {
                let _ = child.kill(); // dismiss the prompt
                let _ = child.wait();
                return Err(unanswered());
            }
        }
    }
}

/// True when pkcheck and our polkit action are installed (not in the AppImage).
#[cfg(target_os = "linux")]
pub fn available() -> bool {
    std::path::Path::new(PKCHECK).exists() && std::path::Path::new(POLKIT_POLICY).exists()
}

/// No device-owner prompt on other systems: production stays locked.
#[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
pub fn authenticate_blocking(_reason: &str) -> AppResult<()> {
    Err(unavailable())
}

#[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
pub fn available() -> bool {
    false
}

/// Refused, not skipped: production connections need a device-owner check.
fn unavailable() -> AppError {
    AppError::Invalid("device authentication is not available")
}

#[cfg_attr(
    not(any(target_os = "macos", windows, target_os = "linux")),
    allow(dead_code)
)]
fn failed() -> AppError {
    AppError::Invalid("authentication was cancelled or failed")
}

/// Not `Timeout`: the UI retries those, which would show the prompt again.
#[cfg_attr(
    not(any(target_os = "macos", windows, target_os = "linux")),
    allow(dead_code)
)]
fn unanswered() -> AppError {
    AppError::Invalid("authentication prompt was not answered")
}

/// Whether production connections can be opened on this system.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformInfo {
    pub os: &'static str,
    pub auth_available: bool,
}

pub fn platform_info() -> PlatformInfo {
    PlatformInfo {
        os: std::env::consts::OS,
        auth_available: available(),
    }
}

/// Authenticate on a blocking thread so the async runtime is not held.
pub async fn authenticate(reason: &'static str) -> AppResult<()> {
    tauri::async_runtime::spawn_blocking(move || authenticate_blocking(reason))
        .await
        .map_err(|_| AppError::Invalid("authentication task failed"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reuse_window() {
        let mut g = Gate::default();
        let t0 = Instant::now();
        assert!(!g.fresh(t0, REUSE));
        g.passed(t0);
        assert!(g.fresh(t0 + REUSE - Duration::from_secs(1), REUSE));
        assert!(!g.fresh(t0 + REUSE, REUSE));
        // Write unlock passes a zero window: never reused.
        assert!(!g.fresh(t0, Duration::ZERO));
    }
}
