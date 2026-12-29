//! Saving exports (schema diagram images, result data) to the user's Downloads folder.
//!
//! The UI chooses only a file name; the folder is fixed, the name is reduced
//! to safe characters, only known export extensions are accepted, and existing files
//! are never overwritten.

use std::fs::File;
use std::io::Write;
use std::path::{Path, PathBuf};

use crate::error::{AppError, AppResult};

const MAX_BYTES: usize = 64 << 20;
const EXTENSIONS: &[&str] = &["svg", "png", "csv", "json", "md", "sql"];

/// `name` reduced to letters, digits, `.`, `-` and `_`, with an allowed extension.
fn safe_name(name: &str) -> AppResult<(String, &'static str)> {
    let (stem, ext) = name
        .rsplit_once('.')
        .ok_or(AppError::Invalid("file name needs an extension"))?;
    let ext = EXTENSIONS
        .iter()
        .find(|e| e.eq_ignore_ascii_case(ext))
        .ok_or(AppError::Invalid(
            "only .svg, .png, .csv, .json and .md can be exported",
        ))?;
    let stem: String = stem
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || "._-".contains(c) {
                c
            } else {
                '-'
            }
        })
        .take(80)
        .collect();
    let stem = stem.trim_matches(['.', '-']);
    Ok((
        if stem.is_empty() {
            "export".to_owned()
        } else {
            stem.to_owned()
        },
        ext,
    ))
}

/// Create a new file in `dir` named `name`, adding " (2)", " (3)"… instead of overwriting.
pub fn create(dir: &Path, name: &str) -> AppResult<(File, PathBuf)> {
    let (stem, ext) = safe_name(name)?;
    create_unique(dir, &stem, ext)
}

/// [`create`] for a name already checked by the caller (an update installer).
pub fn create_unique(dir: &Path, stem: &str, ext: &str) -> AppResult<(File, PathBuf)> {
    for n in 1..1000 {
        let file = if n == 1 {
            format!("{stem}.{ext}")
        } else {
            format!("{stem} ({n}).{ext}")
        };
        let path = dir.join(file);
        // Owner-only: exports may hold production data.
        match crate::private_fs::owner_only()
            .write(true)
            .create_new(true)
            .open(&path)
        {
            Ok(f) => return Ok((f, path)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e.into()),
        }
    }
    Err(AppError::Invalid("too many files with that name"))
}

/// Write `bytes` into `dir` as `name` without overwriting anything.
pub fn save(dir: &Path, name: &str, bytes: &[u8]) -> AppResult<PathBuf> {
    if bytes.len() > MAX_BYTES {
        return Err(AppError::Invalid("export is too large"));
    }
    let (mut f, path) = create(dir, name)?;
    f.write_all(bytes)?;
    Ok(path)
}

pub fn downloads_dir() -> AppResult<PathBuf> {
    home::home_dir()
        .map(|h| h.join("Downloads"))
        .filter(|d| d.is_dir())
        .ok_or(AppError::Invalid("Downloads folder not found"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_sanitised_and_limited_to_images() {
        assert_eq!(
            safe_name("public schema.svg").unwrap(),
            ("public-schema".to_owned(), "svg")
        );
        assert_eq!(safe_name("../../etc/passwd.png").unwrap().0, "etc-passwd");
        assert_eq!(safe_name("...png").unwrap().0, "export");
        assert_eq!(
            safe_name("users rows.CSV").unwrap(),
            ("users-rows".to_owned(), "csv")
        );
        assert!(safe_name("x.sh").is_err());
        assert!(safe_name("noext").is_err());
    }

    #[test]
    fn never_overwrites() {
        let dir = std::env::temp_dir().join(format!("vaaradhi-export-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let a = save(&dir, "d.svg", b"one").unwrap();
        #[cfg(unix)]
        assert_eq!(crate::private_fs::mode(&a), 0o600);
        let b = save(&dir, "d.svg", b"two").unwrap();
        assert_eq!(a.file_name().unwrap(), "d.svg");
        assert_eq!(b.file_name().unwrap(), "d (2).svg");
        assert_eq!(std::fs::read(&a).unwrap(), b"one");
        assert!(save(&dir, "big.png", &vec![0; MAX_BYTES + 1]).is_err());
        let (_, c) = create(&dir, "d.svg").unwrap();
        assert_eq!(c.file_name().unwrap(), "d (3).svg");
        assert_eq!(std::fs::read(&a).unwrap(), b"one");
        std::fs::remove_dir_all(dir).unwrap();
    }
}
