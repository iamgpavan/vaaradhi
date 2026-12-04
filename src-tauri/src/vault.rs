//! Encrypted-at-rest JSON files (AES-256-GCM). The key lives only in the macOS
//! Keychain; each file is bound to its purpose via associated data, so files
//! cannot be swapped for one another.

use std::fs;
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::PathBuf;

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use serde::Serialize;
use serde::de::DeserializeOwned;
use zeroize::Zeroizing;

use crate::error::{AppError, AppResult};

const SERVICE: &str = "com.vaaradhi.app";
const KEY_ACCOUNT: &str = "vault-key";
const NONCE_LEN: usize = 12;

pub struct Vault {
    path: PathBuf,
    purpose: &'static [u8],
    key: Zeroizing<[u8; 32]>,
}

/// Fetch the vault key from the Keychain, creating it on first use.
pub fn keychain_key() -> AppResult<Zeroizing<[u8; 32]>> {
    let entry = keyring::Entry::new(SERVICE, KEY_ACCOUNT)?;
    let hex = match entry.get_password() {
        Ok(h) => Zeroizing::new(h),
        Err(keyring::Error::NoEntry) => {
            let mut key = Zeroizing::new([0u8; 32]);
            getrandom::fill(&mut key[..])
                .map_err(|_| AppError::Invalid("OS random generator failed"))?;
            let hex = Zeroizing::new(key.iter().map(|b| format!("{b:02x}")).collect::<String>());
            entry.set_password(&hex)?;
            hex
        }
        Err(e) => return Err(e.into()),
    };
    let mut out = Zeroizing::new([0u8; 32]);
    if hex.len() != 64 {
        return Err(AppError::Invalid("vault key in Keychain is malformed"));
    }
    for (i, byte) in out.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16)
            .map_err(|_| AppError::Invalid("vault key in Keychain is malformed"))?;
    }
    Ok(out)
}

impl Vault {
    pub fn new(path: PathBuf, purpose: &'static [u8], key: Zeroizing<[u8; 32]>) -> Self {
        Self { path, purpose, key }
    }

    fn cipher(&self) -> Aes256Gcm {
        Aes256Gcm::new_from_slice(self.key.as_ref()).expect("vault key is 32 bytes")
    }

    pub fn load<T: DeserializeOwned + Default>(&self) -> AppResult<T> {
        let bytes = match fs::read(&self.path) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(T::default()),
            Err(e) => return Err(e.into()),
        };
        let tampered = || AppError::Invalid("encrypted file is corrupted or was tampered with");
        if bytes.len() < NONCE_LEN {
            return Err(tampered());
        }
        let (nonce, ct) = bytes.split_at(NONCE_LEN);
        let plain = Zeroizing::new(
            self.cipher()
                .decrypt(
                    &Nonce::try_from(nonce).map_err(|_| tampered())?,
                    Payload {
                        msg: ct,
                        aad: self.purpose,
                    },
                )
                .map_err(|_| tampered())?,
        );
        Ok(serde_json::from_slice(&plain)?)
    }

    pub fn save<T: Serialize>(&self, value: &T) -> AppResult<()> {
        let plain = Zeroizing::new(serde_json::to_vec(value)?);
        let mut nonce_bytes = [0u8; NONCE_LEN];
        getrandom::fill(&mut nonce_bytes)
            .map_err(|_| AppError::Invalid("OS random generator failed"))?;
        let nonce = Nonce::from(nonce_bytes);
        let ct = self
            .cipher()
            .encrypt(
                &nonce,
                Payload {
                    msg: &plain,
                    aad: self.purpose,
                },
            )
            .map_err(|_| AppError::Invalid("encryption failed"))?;
        let tmp = self.path.with_extension("tmp");
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)?;
        f.write_all(&nonce)?;
        f.write_all(&ct)?;
        f.sync_all()?;
        fs::rename(&tmp, &self.path)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!("vaaradhi-vault-{}-{name}", uuid::Uuid::new_v4()))
    }

    #[test]
    fn round_trips_and_hides_plaintext() {
        let path = tmp("a");
        let v = Vault::new(path.clone(), b"test:v1", Zeroizing::new([7; 32]));
        v.save(&vec!["select secret_column from t".to_string()])
            .unwrap();
        let raw = fs::read(&path).unwrap();
        assert!(!String::from_utf8_lossy(&raw).contains("secret_column"));
        let back: Vec<String> = v.load().unwrap();
        assert_eq!(back, ["select secret_column from t"]);
        let mode =
            std::os::unix::fs::PermissionsExt::mode(&fs::metadata(&path).unwrap().permissions())
                & 0o777;
        assert_eq!(mode, 0o600);
    }

    #[test]
    fn detects_tampering_wrong_key_and_wrong_purpose() {
        let path = tmp("b");
        let v = Vault::new(path.clone(), b"test:v1", Zeroizing::new([7; 32]));
        v.save(&vec![1, 2, 3]).unwrap();

        let wrong_key = Vault::new(path.clone(), b"test:v1", Zeroizing::new([8; 32]));
        assert!(wrong_key.load::<Vec<i32>>().is_err());
        let wrong_purpose = Vault::new(path.clone(), b"other:v1", Zeroizing::new([7; 32]));
        assert!(wrong_purpose.load::<Vec<i32>>().is_err());

        let mut raw = fs::read(&path).unwrap();
        let last = raw.len() - 1;
        raw[last] ^= 1;
        fs::write(&path, raw).unwrap();
        assert!(v.load::<Vec<i32>>().is_err());
    }

    #[test]
    fn missing_file_is_empty() {
        let v = Vault::new(tmp("c"), b"test:v1", Zeroizing::new([1; 32]));
        assert!(v.load::<Vec<i32>>().unwrap().is_empty());
    }
}
