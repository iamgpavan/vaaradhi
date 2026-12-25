//! Connection profiles: non-secret metadata only, persisted as JSON in the
//! app data directory with owner-only permissions. Secrets live in the
//! Keychain (see `secrets`).

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::error::{AppError, AppResult};

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Engine {
    Postgres,
    Mysql,
    Sqlite,
    Redis,
    Mongo,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Environment {
    Local,
    Dev,
    Uat,
    Stage,
    Prod,
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TlsMode {
    Disable,
    #[default]
    Require,
    VerifyFull,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "method", rename_all = "lowercase")]
pub enum SshAuth {
    Agent,
    Password,
    Key { path: PathBuf },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SshConfig {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth: SshAuth,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    #[serde(default)]
    pub id: Option<Uuid>,
    pub name: String,
    pub engine: Engine,
    pub environment: Environment,
    pub host: String,
    pub port: u16,
    #[serde(default)]
    pub database: Option<String>,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub tls: TlsMode,
    /// PEM file with the only CAs trusted for this server (`verify-full` only).
    #[serde(default)]
    pub ca_file: Option<String>,
    #[serde(default)]
    pub read_only: bool,
    #[serde(default)]
    pub ssh: Option<SshConfig>,
    /// Database file (SQLite only).
    #[serde(default)]
    pub path: Option<String>,
    /// Free-form folder on the home screen, e.g. "Analytics".
    #[serde(default)]
    pub group: Option<String>,
    #[serde(default)]
    pub favorite: bool,
    /// Kept in the left rail even when not connected.
    #[serde(default)]
    pub pinned: bool,
}

impl Profile {
    /// A MongoDB connection string typed into the host field, e.g.
    /// `mongodb+srv://cluster0.example.net/?retryWrites=true`.
    pub fn mongo_uri(&self) -> Option<&str> {
        (self.engine == Engine::Mongo
            && (self.host.starts_with("mongodb://") || self.host.starts_with("mongodb+srv://")))
        .then_some(self.host.as_str())
    }

    pub fn validated(mut self) -> AppResult<Self> {
        self.validate()?;
        Ok(self)
    }

    fn validate(&mut self) -> AppResult<()> {
        self.name = self.name.trim().to_owned();
        self.group = self
            .group
            .take()
            .map(|g| g.trim().to_owned())
            .filter(|g| !g.is_empty());
        if self.group.as_ref().is_some_and(|g| g.len() > 40) {
            return Err(AppError::Invalid("group must be at most 40 characters"));
        }
        self.host = self.host.trim().to_owned();
        if self.name.is_empty() || self.name.len() > 64 {
            return Err(AppError::Invalid("name must be 1-64 characters"));
        }
        if self.engine == Engine::Sqlite {
            // Local file: no network, no tunnel, no TLS.
            let path = self.path.as_deref().map(str::trim).unwrap_or_default();
            if path.is_empty() {
                return Err(AppError::Invalid("SQLite needs a database file"));
            }
            self.path = Some(path.to_owned());
            self.ssh = None;
            self.tls = TlsMode::Disable;
        } else if self.host.is_empty() || self.port == 0 {
            return Err(AppError::Invalid("host and port are required"));
        }
        // Without verification the file would do nothing; don't keep one that
        // suggests the server is being checked.
        self.ca_file = self
            .ca_file
            .take()
            .map(|f| f.trim().to_owned())
            .filter(|f| !f.is_empty() && matches!(self.tls, TlsMode::VerifyFull));
        if let Some(ssh) = &self.ssh
            && (ssh.host.trim().is_empty() || ssh.username.trim().is_empty() || ssh.port == 0)
        {
            return Err(AppError::Invalid("SSH host, port and user are required"));
        }
        if let Some(uri) = self.mongo_uri() {
            let rest = uri.split_once("://").map_or("", |(_, r)| r);
            let authority = rest.split(['/', '?']).next().unwrap_or_default();
            // Credentials belong in the User field and the Keychain, never in
            // the profile JSON.
            if authority.contains('@') {
                return Err(AppError::Invalid(
                    "put the user and password in their own fields, not in the connection string",
                ));
            }
            if authority.is_empty() {
                return Err(AppError::Invalid("connection string has no host"));
            }
            // SRV and replica-set discovery dial many hosts; one tunnel forward can't carry them.
            if self.ssh.is_some() {
                return Err(AppError::Invalid(
                    "a MongoDB connection string can't be used through an SSH tunnel; enter one host instead",
                ));
            }
        }
        if self.engine == Engine::Redis
            && let Some(db) = &self.database
            && db.trim().parse::<u16>().is_err()
        {
            return Err(AppError::Invalid("Redis DB index must be a number"));
        }
        // Production is always read-only; write access will need an explicit per-session unlock.
        if self.environment == Environment::Prod {
            self.read_only = true;
        }
        Ok(())
    }
}

pub struct ProfileStore {
    path: PathBuf,
}

impl ProfileStore {
    pub fn new(data_dir: &Path) -> AppResult<Self> {
        crate::private_fs::create_private_dir(data_dir)?;
        Ok(Self {
            path: data_dir.join("profiles.json"),
        })
    }

    pub fn list(&self) -> AppResult<Vec<Profile>> {
        match fs::read(&self.path) {
            Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
            Err(e) => Err(e.into()),
        }
    }

    pub fn upsert(&self, mut profile: Profile) -> AppResult<Profile> {
        profile.validate()?;
        let mut all = self.list()?;
        match profile.id {
            Some(id) => {
                let slot = all
                    .iter_mut()
                    .find(|p| p.id == Some(id))
                    .ok_or(AppError::ProfileNotFound)?;
                *slot = profile.clone();
            }
            None => {
                profile.id = Some(Uuid::new_v4());
                all.push(profile.clone());
            }
        }
        self.write(&all)?;
        Ok(profile)
    }

    pub fn remove(&self, id: Uuid) -> AppResult<()> {
        let mut all = self.list()?;
        let before = all.len();
        all.retain(|p| p.id != Some(id));
        if all.len() == before {
            return Err(AppError::ProfileNotFound);
        }
        self.write(&all)
    }

    // Atomic write: owner-only temp file, fsync, rename over the original.
    fn write(&self, all: &[Profile]) -> AppResult<()> {
        let tmp = self.path.with_extension("json.tmp");
        let mut f = crate::private_fs::owner_only()
            .write(true)
            .create(true)
            .truncate(true)
            .open(&tmp)?;
        f.write_all(&serde_json::to_vec_pretty(all)?)?;
        f.sync_all()?;
        fs::rename(&tmp, &self.path)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(env: Environment) -> Profile {
        Profile {
            id: None,
            name: " local pg ".into(),
            engine: Engine::Postgres,
            environment: env,
            host: "localhost".into(),
            port: 5432,
            database: None,
            username: None,
            tls: TlsMode::default(),
            read_only: false,
            ssh: None,
            group: None,
            favorite: false,
            pinned: false,
            path: None,
            ca_file: None,
        }
    }

    fn store() -> (ProfileStore, PathBuf) {
        let dir = std::env::temp_dir().join(format!("vaaradhi-test-{}", Uuid::new_v4()));
        (ProfileStore::new(&dir).unwrap(), dir)
    }

    #[test]
    fn prod_is_forced_read_only() {
        let (s, dir) = store();
        let saved = s.upsert(sample(Environment::Prod)).unwrap();
        assert!(saved.read_only);
        assert_eq!(saved.name, "local pg");
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn files_are_owner_only() {
        use crate::private_fs::mode;
        let (s, dir) = store();
        s.upsert(sample(Environment::Dev)).unwrap();
        assert_eq!(mode(&dir), 0o700);
        assert_eq!(mode(&dir.join("profiles.json")), 0o600);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn sqlite_needs_a_file_and_never_tunnels() {
        let (s, dir) = store();
        let mut p = sample(Environment::Dev);
        p.engine = Engine::Sqlite;
        p.host = String::new();
        p.port = 0;
        assert!(s.upsert(p.clone()).is_err(), "path required");
        p.path = Some("  ~/data/app.db ".into());
        p.ssh = Some(SshConfig {
            host: "bastion".into(),
            port: 22,
            username: "u".into(),
            auth: SshAuth::Agent,
        });
        p.tls = TlsMode::Require;
        let saved = s.upsert(p).unwrap();
        assert_eq!(saved.path.as_deref(), Some("~/data/app.db"));
        assert!(saved.ssh.is_none());
        assert!(matches!(saved.tls, TlsMode::Disable));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn ca_file_is_kept_only_when_certificates_are_verified() {
        let mut p = sample(Environment::Dev);
        p.ca_file = Some(" ~/certs/ca.pem ".into());
        p.tls = TlsMode::VerifyFull;
        let kept = p.clone().validated().unwrap();
        assert_eq!(kept.ca_file.as_deref(), Some("~/certs/ca.pem"));
        p.tls = TlsMode::Require;
        assert_eq!(p.clone().validated().unwrap().ca_file, None);
        p.tls = TlsMode::VerifyFull;
        p.ca_file = Some("  ".into());
        assert_eq!(p.validated().unwrap().ca_file, None);
    }

    #[test]
    fn mongo_uri_host_is_accepted_without_credentials_or_tunnel() {
        let (s, dir) = store();
        let mut p = sample(Environment::Dev);
        p.engine = Engine::Mongo;
        p.host = " mongodb+srv://dev.example.mongodb.net/?retryWrites=true ".into();
        let saved = s.upsert(p.clone()).unwrap();
        assert_eq!(
            saved.mongo_uri(),
            Some("mongodb+srv://dev.example.mongodb.net/?retryWrites=true")
        );

        p.host = "mongodb+srv://svc:secret@dev.example.mongodb.net".into();
        assert!(s.upsert(p.clone()).is_err(), "credentials in URI");
        p.host = "mongodb://svc@h1:27017,h2:27017/app".into();
        assert!(s.upsert(p.clone()).is_err(), "username in URI");
        p.host = "mongodb+srv:///app".into();
        assert!(s.upsert(p.clone()).is_err(), "no host");

        p.host = "mongodb://h1:27017,h2:27017/?authSource=admin&x=a@b".into();
        assert!(
            s.upsert(p.clone()).is_ok(),
            "@ outside the authority is fine"
        );
        p.ssh = Some(SshConfig {
            host: "bastion".into(),
            port: 22,
            username: "u".into(),
            auth: SshAuth::Agent,
        });
        assert!(s.upsert(p).is_err(), "URI through tunnel");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn rejects_blank_host_and_unknown_update() {
        let (s, dir) = store();
        let mut p = sample(Environment::Dev);
        p.host = "  ".into();
        assert!(s.upsert(p).is_err());
        let mut p = sample(Environment::Dev);
        p.id = Some(Uuid::new_v4());
        assert!(matches!(s.upsert(p), Err(AppError::ProfileNotFound)));
        fs::remove_dir_all(dir).unwrap();
    }
}
