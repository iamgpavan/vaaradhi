//! Vaaradhi's own trusted SSH host keys, encrypted at rest (see `vault`).
//!
//! Host names are not readable from disk, and an entry cannot be added or
//! altered without the Keychain key: a tampered file fails to open, and SSH
//! connections are refused until it is fixed. `~/.ssh/known_hosts` is separate
//! and only ever read (see `tunnel`).
//!
//! Earlier versions kept a plain-text `known_hosts` file here; it is migrated
//! into the vault and deleted the first time the store is opened.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use russh::keys::{self, PublicKey};
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::error::{AppError, AppResult};
use crate::vault::{self, Vault};

type KeySource = Box<dyn Fn() -> AppResult<Zeroizing<[u8; 32]>> + Send + Sync>;

const VAULT_FILE: &str = "known_hosts.enc";
const PURPOSE: &[u8] = b"vaaradhi:known_hosts:v1";
const LEGACY_FILE: &str = "known_hosts";
/// Comment marker used by the legacy plain-text file for overridden keys.
const LEGACY_OVERRIDES: &str = "vaaradhi-overrides=";

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct Entry {
    host: String,
    port: u16,
    /// OpenSSH public key text (`ssh-ed25519 AAAA…`).
    key: String,
    /// Fingerprints of the `~/.ssh/known_hosts` keys this entry was approved
    /// to override. Empty for keys trusted on first connection.
    #[serde(default)]
    overrides: Vec<String>,
}

#[derive(Default, Serialize, Deserialize)]
struct Data {
    entries: Vec<Entry>,
}

/// A trusted key and the `~/.ssh` fingerprints it overrides.
pub type TrustedKey = (PublicKey, Vec<String>);

pub struct TrustedHosts {
    dir: PathBuf,
    key_source: KeySource,
    open: Mutex<Option<(Vault, Data)>>,
}

impl TrustedHosts {
    pub fn new(dir: &Path) -> Self {
        Self::with_key_source(dir, Box::new(vault::keychain_key))
    }

    pub fn with_key_source(dir: &Path, key_source: KeySource) -> Self {
        Self {
            dir: dir.to_path_buf(),
            key_source,
            open: Mutex::new(None),
        }
    }

    /// Open the vault lazily, so the Keychain is touched only when SSH is used.
    fn with<R>(&self, f: impl FnOnce(&Vault, &mut Data) -> AppResult<R>) -> AppResult<R> {
        let mut guard = self
            .open
            .lock()
            .map_err(|_| AppError::Invalid("trusted host store is unavailable"))?;
        if guard.is_none() {
            let vault = Vault::new(self.dir.join(VAULT_FILE), PURPOSE, (self.key_source)()?);
            let mut data: Data = vault.load()?;
            self.migrate_legacy(&vault, &mut data)?;
            *guard = Some((vault, data));
        }
        let (vault, data) = guard.as_mut().expect("opened above");
        f(vault, data)
    }

    /// Fold a legacy plain-text file into the vault, then delete it.
    fn migrate_legacy(&self, vault: &Vault, data: &mut Data) -> AppResult<()> {
        let legacy = self.dir.join(LEGACY_FILE);
        let text = match std::fs::read_to_string(&legacy) {
            Ok(t) => t,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e.into()),
        };
        for entry in text.lines().flat_map(parse_legacy_line) {
            if !data.entries.contains(&entry) {
                data.entries.push(entry);
            }
        }
        vault.save(data)?;
        std::fs::remove_file(&legacy)?;
        let _ = std::fs::remove_file(self.dir.join("known_hosts.tmp"));
        Ok(())
    }

    /// Keys trusted for `host:port`. Fails closed: if the store cannot be
    /// opened (Keychain denied, file tampered with) the caller must refuse.
    pub fn lookup(&self, host: &str, port: u16) -> AppResult<Vec<TrustedKey>> {
        self.with(|_, data| {
            Ok(data
                .entries
                .iter()
                .filter(|e| e.host == host && e.port == port)
                .filter_map(|e| {
                    let key = PublicKey::from_openssh(&e.key).ok()?;
                    Some((key, e.overrides.clone()))
                })
                .collect())
        })
    }

    /// Trust a key seen on first connection.
    pub fn trust(&self, host: &str, port: u16, key: &PublicKey) -> AppResult<()> {
        let text = openssh(key)?;
        self.with(|vault, data| {
            if data
                .entries
                .iter()
                .any(|e| e.host == host && e.port == port && e.key == text)
            {
                return Ok(());
            }
            data.entries.push(Entry {
                host: host.to_string(),
                port,
                key: text,
                overrides: Vec::new(),
            });
            vault.save(data)
        })
    }

    /// Replace every trusted key of the same algorithm for `host:port` with
    /// `key`, recording the `~/.ssh` fingerprints it overrides.
    pub fn replace(
        &self,
        host: &str,
        port: u16,
        key: &PublicKey,
        overrides: Vec<String>,
    ) -> AppResult<()> {
        let text = openssh(key)?;
        let algorithm = key.algorithm();
        self.with(|vault, data| {
            data.entries.retain(|e| {
                !(e.host == host
                    && e.port == port
                    && PublicKey::from_openssh(&e.key).is_ok_and(|k| k.algorithm() == algorithm))
            });
            data.entries.push(Entry {
                host: host.to_string(),
                port,
                key: text,
                overrides,
            });
            vault.save(data)
        })
    }
}

fn openssh(key: &PublicKey) -> AppResult<String> {
    key.to_openssh()
        .map(|s| s.trim_end().to_string())
        .map_err(|_| AppError::Ssh("could not save host key".into()))
}

/// `host alg base64 [vaaradhi-overrides=fp,fp]` → entries (one per host in a
/// comma list). Vaaradhi never wrote hashed hosts; anything unparseable is
/// dropped.
fn parse_legacy_line(line: &str) -> Vec<Entry> {
    let mut f = line.split_whitespace();
    let (Some(hosts), Some(alg), Some(b64)) = (f.next(), f.next(), f.next()) else {
        return vec![];
    };
    if keys::parse_public_key_base64(b64).is_err() {
        return vec![];
    }
    let overrides: Vec<String> = f
        .find_map(|c| c.strip_prefix(LEGACY_OVERRIDES))
        .map(|list| list.split(',').map(str::to_string).collect())
        .unwrap_or_default();
    hosts
        .split(',')
        .filter_map(|h| {
            let (host, port) = match h.strip_prefix('[') {
                Some(rest) => {
                    let (host, port) = rest.split_once("]:")?;
                    (host, port.parse().ok()?)
                }
                None => (h, 22),
            };
            Some(Entry {
                host: host.to_string(),
                port,
                key: format!("{alg} {b64}"),
                overrides: overrides.clone(),
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use russh::keys::{Algorithm, PrivateKey};

    fn key() -> PublicKey {
        PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519)
            .unwrap()
            .public_key()
            .clone()
    }

    fn dir() -> PathBuf {
        let d = std::env::temp_dir().join(format!("vaaradhi-th-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn store(dir: &Path) -> TrustedHosts {
        TrustedHosts::with_key_source(dir, Box::new(|| Ok(Zeroizing::new([5; 32]))))
    }

    #[test]
    fn encrypted_on_disk_and_reloads() {
        let d = dir();
        let k = key();
        store(&d).trust("db.internal.example", 2222, &k).unwrap();
        let raw = std::fs::read(d.join(VAULT_FILE)).unwrap();
        assert!(!String::from_utf8_lossy(&raw).contains("db.internal.example"));
        let back = store(&d).lookup("db.internal.example", 2222).unwrap();
        assert_eq!(back, vec![(k, vec![])]);
        assert!(
            store(&d)
                .lookup("db.internal.example", 22)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn tampered_or_wrong_key_fails_closed() {
        let d = dir();
        store(&d).trust("h", 22, &key()).unwrap();
        let path = d.join(VAULT_FILE);
        let mut raw = std::fs::read(&path).unwrap();
        let last = raw.len() - 1;
        raw[last] ^= 1;
        std::fs::write(&path, raw).unwrap();
        assert!(store(&d).lookup("h", 22).is_err());

        let d = dir();
        store(&d).trust("h", 22, &key()).unwrap();
        let other = TrustedHosts::with_key_source(&d, Box::new(|| Ok(Zeroizing::new([6; 32]))));
        assert!(other.lookup("h", 22).is_err());
    }

    #[test]
    fn replace_drops_same_algorithm_only_for_that_host() {
        let d = dir();
        let s = store(&d);
        let (old, new, elsewhere) = (key(), key(), key());
        s.trust("h", 22, &old).unwrap();
        s.trust("other", 22, &elsewhere).unwrap();
        s.replace("h", 22, &new, vec!["SHA256:x".into()]).unwrap();
        assert_eq!(
            s.lookup("h", 22).unwrap(),
            vec![(new, vec!["SHA256:x".into()])]
        );
        assert_eq!(s.lookup("other", 22).unwrap(), vec![(elsewhere, vec![])]);
    }

    #[test]
    fn migrates_and_deletes_legacy_plain_text_file() {
        let d = dir();
        let (a, b) = (key(), key());
        let line = |host: &str, k: &PublicKey, extra: &str| {
            format!("{host} {}{extra}\n", k.to_openssh().unwrap().trim_end())
        };
        let legacy = format!(
            "{}{}garbage line\n",
            line("plain.example", &a, ""),
            line(
                "[ported.example]:2200",
                &b,
                " vaaradhi-overrides=SHA256:o1,SHA256:o2"
            ),
        );
        std::fs::write(d.join(LEGACY_FILE), legacy).unwrap();

        let s = store(&d);
        assert_eq!(s.lookup("plain.example", 22).unwrap(), vec![(a, vec![])]);
        assert_eq!(
            s.lookup("ported.example", 2200).unwrap(),
            vec![(b, vec!["SHA256:o1".into(), "SHA256:o2".into()])]
        );
        assert!(!d.join(LEGACY_FILE).exists());
        assert!(d.join(VAULT_FILE).exists());
    }
}
