//! The app identifier names the OS secret-store service. A build with another
//! identifier (for example the demo build, `com.vaaradhi.demo`) gets its own
//! Keychain entries, just as Tauri already gives it its own data directory.

use std::sync::OnceLock;

/// Identifier of release builds; also the fallback before `set` runs.
pub const DEFAULT: &str = "com.vaaradhi.app";

static SERVICE: OnceLock<String> = OnceLock::new();

/// Record the running app's identifier. Called once from setup; later calls
/// are ignored, so the service name cannot change while secrets are in use.
pub fn set(identifier: &str) {
    let _ = SERVICE.set(service_for(identifier).to_owned());
}

/// Service name under which secrets and the vault key are stored.
pub fn keychain_service() -> &'static str {
    SERVICE.get().map(String::as_str).unwrap_or(DEFAULT)
}

fn service_for(identifier: &str) -> &str {
    let id = identifier.trim();
    if id.is_empty() { DEFAULT } else { id }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identifier_names_the_service() {
        assert_eq!(service_for("com.vaaradhi.demo"), "com.vaaradhi.demo");
        assert_eq!(service_for(DEFAULT), DEFAULT);
    }

    #[test]
    fn blank_identifier_falls_back_to_release_service() {
        assert_eq!(service_for(""), DEFAULT);
        assert_eq!(service_for("   "), DEFAULT);
    }
}
