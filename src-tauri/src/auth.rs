//! Device-owner authentication (Touch ID, falling back to the login password)
//! before production secrets are read or production writes are unlocked.
//!
//! The Keychain alone only protects secrets at rest: once the Mac is unlocked,
//! anyone at the keyboard could open a production connection. This gate asks the
//! person to prove they are the owner first.

use std::time::{Duration, Instant};

use crate::error::{AppError, AppResult};

/// A successful check is reused this long for opening production connections.
/// Unlocking writes never reuses it.
pub const REUSE: Duration = Duration::from_secs(5 * 60);

/// How long the system prompt may stay open before it is dismissed.
#[cfg(target_os = "macos")]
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
        return Err(AppError::Invalid("device authentication is not available"));
    }
    let (tx, rx) = std::sync::mpsc::sync_channel::<bool>(1);
    let reply = RcBlock::new(move |ok: Bool, _err: *mut NSError| {
        let _ = tx.try_send(ok.as_bool());
    });
    let reason = NSString::from_str(reason);
    unsafe { ctx.evaluatePolicy_localizedReason_reply(policy, &reason, &reply) };
    match rx.recv_timeout(PROMPT_TIMEOUT) {
        Ok(true) => Ok(()),
        Ok(false) => Err(AppError::Invalid("authentication was cancelled or failed")),
        Err(_) => {
            unsafe { ctx.invalidate() }; // dismiss the prompt
            // Not `Timeout`: the UI retries those, which would show the prompt again.
            Err(AppError::Invalid("authentication prompt was not answered"))
        }
    }
}

/// Other platforms have no device-owner prompt yet (macOS is the only target).
#[cfg(not(target_os = "macos"))]
pub fn authenticate_blocking(_reason: &str) -> AppResult<()> {
    Ok(())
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
