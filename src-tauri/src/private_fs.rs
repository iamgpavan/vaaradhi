//! Owner-only files and folders on every OS.
//!
//! Unix: mode 0600 for files, 0700 for the data folder. Windows: files are created
//! under the user's profile (`%APPDATA%`, Downloads), whose inherited ACL already
//! limits access to that user, SYSTEM and Administrators; no mode bits to set.

use std::fs::OpenOptions;
use std::io;
use std::path::Path;

/// `OpenOptions` that create the file readable and writable by its owner only.
pub fn owner_only() -> OpenOptions {
    #[allow(unused_mut)]
    let mut o = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(0o600);
    }
    o
}

/// Create `dir` (and parents) and restrict it to its owner.
pub fn create_private_dir(dir: &Path) -> io::Result<()> {
    std::fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

/// Test helper: the permission bits of `path` (unix only).
#[cfg(all(test, unix))]
pub fn mode(path: &Path) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path).unwrap().permissions().mode() & 0o777
}
