//! Query history and saved queries, encrypted at rest (see `vault`).
//!
//! Production history is never written to disk: it lives in memory for the
//! current app run only. The backend enforces this from the profile, not the UI.

use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::error::AppResult;
use crate::vault::{self, Vault};

const RETENTION_MS: u64 = 30 * 24 * 60 * 60 * 1000;
const MAX_PER_PROFILE: usize = 1000;
const MAX_SQL: usize = 20_000;

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub id: Uuid,
    pub profile_id: Uuid,
    pub database: Option<String>,
    pub sql: String,
    pub at: u64,
    pub elapsed_ms: u64,
    pub ok: bool,
    pub rows: Option<u64>,
    pub error: Option<String>,
    /// True when kept in memory only (production).
    #[serde(default)]
    pub ephemeral: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewEntry {
    pub profile_id: Uuid,
    pub database: Option<String>,
    pub sql: String,
    pub elapsed_ms: u64,
    pub ok: bool,
    pub rows: Option<u64>,
    pub error: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Saved {
    #[serde(default = "Uuid::new_v4")]
    pub id: Uuid,
    /// None = available on every connection.
    pub profile_id: Option<Uuid>,
    pub name: String,
    pub sql: String,
    /// Folder shown in the Saved panel; None = top level.
    #[serde(default)]
    pub folder: Option<String>,
    #[serde(default)]
    pub updated_at: u64,
}

/// A folder name as stored: trimmed, at most 60 characters, no `/`; empty = none.
pub fn folder_name(f: Option<String>) -> AppResult<Option<String>> {
    let Some(f) = f else { return Ok(None) };
    let f = f.trim();
    if f.is_empty() {
        return Ok(None);
    }
    if f.contains('/') || f.chars().any(char::is_control) {
        return Err(crate::error::AppError::Invalid(
            "folder names cannot contain / or control characters",
        ));
    }
    Ok(Some(
        f.chars().take(60).collect::<String>().trim_end().to_owned(),
    ))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn clip(mut s: String, max: usize) -> String {
    if s.len() > max {
        let mut cut = max;
        while !s.is_char_boundary(cut) {
            cut -= 1;
        }
        s.truncate(cut);
    }
    s
}

type KeySource = Box<dyn Fn() -> AppResult<Zeroizing<[u8; 32]>> + Send>;

pub struct Store {
    dir: PathBuf,
    key_source: KeySource,
    vaults: Option<(Vault, Vault)>,
    history: Vec<Entry>,
    ephemeral: Vec<Entry>,
    saved: Vec<Saved>,
}

impl Store {
    pub fn new(dir: &Path) -> Self {
        Self::with_key_source(dir, Box::new(vault::keychain_key))
    }

    pub fn with_key_source(dir: &Path, key_source: KeySource) -> Self {
        Self {
            dir: dir.to_path_buf(),
            key_source,
            vaults: None,
            history: Vec::new(),
            ephemeral: Vec::new(),
            saved: Vec::new(),
        }
    }

    /// Open the vaults lazily, so the Keychain is touched only when history is used.
    fn ensure(&mut self) -> AppResult<()> {
        if self.vaults.is_some() {
            return Ok(());
        }
        let key = (self.key_source)()?;
        let history = Vault::new(
            self.dir.join("history.enc"),
            b"vaaradhi:history:v1",
            key.clone(),
        );
        let saved = Vault::new(self.dir.join("saved.enc"), b"vaaradhi:saved:v1", key);
        self.history = history.load()?;
        self.saved = saved.load()?;
        self.vaults = Some((history, saved));
        self.prune();
        Ok(())
    }

    fn prune(&mut self) {
        let cutoff = now_ms().saturating_sub(RETENTION_MS);
        self.history.retain(|e| e.at >= cutoff);
        self.history.sort_by_key(|e| std::cmp::Reverse(e.at));
        let mut counts = std::collections::HashMap::new();
        self.history.retain(|e| {
            let n = counts.entry(e.profile_id).or_insert(0usize);
            *n += 1;
            *n <= MAX_PER_PROFILE
        });
    }

    fn persist_history(&self) -> AppResult<()> {
        if let Some((h, _)) = &self.vaults {
            h.save(&self.history)?;
        }
        Ok(())
    }

    fn persist_saved(&self) -> AppResult<()> {
        if let Some((_, s)) = &self.vaults {
            s.save(&self.saved)?;
        }
        Ok(())
    }

    pub fn add(&mut self, new: NewEntry, persist: bool) -> AppResult<Entry> {
        let entry = Entry {
            id: Uuid::new_v4(),
            profile_id: new.profile_id,
            database: new.database,
            sql: clip(new.sql, MAX_SQL),
            at: now_ms(),
            elapsed_ms: new.elapsed_ms,
            ok: new.ok,
            rows: new.rows,
            error: new.error.map(|e| clip(e, 500)),
            ephemeral: !persist,
        };
        if persist {
            self.ensure()?;
            self.history.insert(0, entry.clone());
            self.prune();
            self.persist_history()?;
        } else {
            self.ephemeral.insert(0, entry.clone());
            self.ephemeral.truncate(MAX_PER_PROFILE);
        }
        Ok(entry)
    }

    pub fn list(
        &mut self,
        profile: Uuid,
        search: Option<&str>,
        limit: usize,
    ) -> AppResult<Vec<Entry>> {
        self.ensure()?;
        let q = search.map(str::to_lowercase).filter(|q| !q.is_empty());
        let mut out: Vec<Entry> = self
            .ephemeral
            .iter()
            .chain(self.history.iter())
            .filter(|e| e.profile_id == profile)
            .filter(|e| q.as_ref().is_none_or(|q| e.sql.to_lowercase().contains(q)))
            .cloned()
            .collect();
        out.sort_by_key(|e| std::cmp::Reverse(e.at));
        out.truncate(limit.min(MAX_PER_PROFILE));
        Ok(out)
    }

    pub fn clear(&mut self, profile: Uuid) -> AppResult<()> {
        self.ensure()?;
        self.ephemeral.retain(|e| e.profile_id != profile);
        self.history.retain(|e| e.profile_id != profile);
        self.persist_history()
    }

    pub fn saved(&mut self, profile: Uuid) -> AppResult<Vec<Saved>> {
        self.ensure()?;
        let mut out: Vec<Saved> = self
            .saved
            .iter()
            .filter(|s| s.profile_id.is_none_or(|p| p == profile))
            .cloned()
            .collect();
        out.sort_by_key(|s| s.name.to_lowercase());
        Ok(out)
    }

    pub fn save_query(&mut self, mut q: Saved) -> AppResult<Saved> {
        self.ensure()?;
        q.name = clip(q.name.trim().to_owned(), 120);
        q.sql = clip(q.sql, MAX_SQL);
        q.folder = folder_name(q.folder)?;
        q.updated_at = now_ms();
        match self.saved.iter_mut().find(|s| s.id == q.id) {
            Some(slot) => *slot = q.clone(),
            None => self.saved.push(q.clone()),
        }
        self.persist_saved()?;
        Ok(q)
    }

    pub fn delete_saved(&mut self, id: Uuid) -> AppResult<()> {
        self.ensure()?;
        self.saved.retain(|s| s.id != id);
        self.persist_saved()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store(dir: &Path) -> Store {
        Store::with_key_source(dir, Box::new(|| Ok(Zeroizing::new([3; 32]))))
    }

    fn tmpdir() -> PathBuf {
        let d = std::env::temp_dir().join(format!("vaaradhi-history-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn saved_queries_without_a_folder_still_load_and_folders_are_checked() {
        let old: Saved = serde_json::from_str(
            r#"{"id":"6f9619ff-8b86-4011-b42d-00cf4fc964ff","profileId":null,"name":"n","sql":"select 1","updatedAt":5}"#,
        )
        .unwrap();
        assert_eq!(old.folder, None);
        assert_eq!(
            folder_name(Some("  Reports ".into())).unwrap().as_deref(),
            Some("Reports")
        );
        assert_eq!(folder_name(Some("   ".into())).unwrap(), None);
        assert_eq!(
            folder_name(Some("x".repeat(80))).unwrap().unwrap().len(),
            60
        );
        assert!(folder_name(Some("a/b".into())).is_err());
        assert!(folder_name(Some("a\nb".into())).is_err());

        let dir = tmpdir();
        let mut s = store(&dir);
        let q = s
            .save_query(Saved {
                id: Uuid::new_v4(),
                profile_id: None,
                name: "q".into(),
                sql: "select 1".into(),
                folder: Some(" Ops ".into()),
                updated_at: 0,
            })
            .unwrap();
        assert_eq!(q.folder.as_deref(), Some("Ops"));
        let mut again = store(&dir);
        assert_eq!(
            again.saved(Uuid::new_v4()).unwrap()[0].folder.as_deref(),
            Some("Ops")
        );
    }

    fn entry(profile: Uuid, sql: &str) -> NewEntry {
        NewEntry {
            profile_id: profile,
            database: Some("app".into()),
            sql: sql.into(),
            elapsed_ms: 3,
            ok: true,
            rows: Some(1),
            error: None,
        }
    }

    #[test]
    fn persists_encrypted_and_reloads() {
        let dir = tmpdir();
        let p = Uuid::new_v4();
        store(&dir)
            .add(entry(p, "select marker_abc"), true)
            .unwrap();
        let raw = std::fs::read(dir.join("history.enc")).unwrap();
        assert!(!String::from_utf8_lossy(&raw).contains("marker_abc"));
        let got = store(&dir).list(p, None, 10).unwrap();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].sql, "select marker_abc");
    }

    #[test]
    fn production_history_never_touches_disk() {
        let dir = tmpdir();
        let p = Uuid::new_v4();
        let mut s = store(&dir);
        s.add(entry(p, "select prod_marker"), false).unwrap();
        assert!(!dir.join("history.enc").exists());
        // Visible during this run…
        assert_eq!(s.list(p, None, 10).unwrap()[0].sql, "select prod_marker");
        // …and gone after a restart.
        assert!(store(&dir).list(p, None, 10).unwrap().is_empty());
    }

    #[test]
    fn search_scopes_and_clear() {
        let dir = tmpdir();
        let (a, b) = (Uuid::new_v4(), Uuid::new_v4());
        let mut s = store(&dir);
        s.add(entry(a, "select * from users"), true).unwrap();
        s.add(entry(a, "select * from orders"), true).unwrap();
        s.add(entry(b, "select * from users"), true).unwrap();
        assert_eq!(s.list(a, Some("USERS"), 10).unwrap().len(), 1);
        assert_eq!(s.list(a, None, 10).unwrap()[0].sql, "select * from orders");
        s.clear(a).unwrap();
        assert!(s.list(a, None, 10).unwrap().is_empty());
        assert_eq!(store(&dir).list(b, None, 10).unwrap().len(), 1);
    }

    #[test]
    fn saved_queries_scope_to_profile_or_global() {
        let dir = tmpdir();
        let (a, b) = (Uuid::new_v4(), Uuid::new_v4());
        let mut s = store(&dir);
        let mine = s
            .save_query(Saved {
                id: Uuid::new_v4(),
                profile_id: Some(a),
                name: " Active users ".into(),
                sql: "select 1".into(),
                folder: None,
                updated_at: 0,
            })
            .unwrap();
        s.save_query(Saved {
            id: Uuid::new_v4(),
            profile_id: None,
            name: "Everywhere".into(),
            sql: "select 2".into(),
            folder: None,
            updated_at: 0,
        })
        .unwrap();
        assert_eq!(mine.name, "Active users");
        assert_eq!(s.saved(a).unwrap().len(), 2);
        assert_eq!(s.saved(b).unwrap().len(), 1);
        s.delete_saved(mine.id).unwrap();
        assert_eq!(store(&dir).saved(a).unwrap().len(), 1);
    }
}
