use chrono::{Local, Utc};
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::persistence::backup_sqlite;

/// Metadata for a captured Codex index health snapshot.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CodexSnapshotInfo {
    pub id: String,
    pub created_at: String,
    /// `"auto"` | `"manual"` | `"pre_restore"`
    pub reason: String,
    pub path: String,
    pub files: Vec<String>,
    pub total_bytes: u64,
    pub project_count: usize,
    pub thread_count: usize,
    pub healthy: bool,
    #[serde(default)]
    pub notes: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CodexSnapshotRestoreResult {
    pub snapshot_id: String,
    pub restored_files: Vec<String>,
    pub pre_restore_backup_path: Option<String>,
    pub warnings: Vec<String>,
}

/// Manages consistent SQLite health snapshots and one-click rollback of Codex's
/// critical index files (`state_5.sqlite`, `sqlite/codex.db`, `.codex-global-state.sqlite`,
/// `.codex-global-state.json`, `session_index.jsonl`).
pub struct CodexSnapshotService {
    codex_home: PathBuf,
    snapshots_root: PathBuf,
}

const MAX_AUTO_SNAPSHOTS: usize = 15;
const SNAPSHOT_DIR_NAME: &str = "codex_snapshots";

impl CodexSnapshotService {
    pub fn new(custom_codex_home: Option<&Path>, backup_root: &Path) -> Self {
        let codex_home = if let Some(p) = custom_codex_home {
            p.to_path_buf()
        } else if let Ok(env_home) = std::env::var("CODEX_HOME") {
            let p = PathBuf::from(env_home);
            if p.is_dir() {
                p
            } else {
                dirs::home_dir()
                    .map(|h| h.join(".codex"))
                    .unwrap_or_else(|| PathBuf::from(".codex"))
            }
        } else {
            dirs::home_dir()
                .map(|h| h.join(".codex"))
                .unwrap_or_else(|| PathBuf::from(".codex"))
        };
        Self {
            codex_home,
            snapshots_root: backup_root.join(SNAPSHOT_DIR_NAME),
        }
    }

    pub fn snapshots_root(&self) -> &Path {
        &self.snapshots_root
    }

    /// Creates one healthy automatic snapshot per day on startup so the user always
    /// has a recent known-good rollback point if Codex crashes or corrupts its indexes.
    pub fn create_daily_snapshot_if_needed(&self) -> Result<Option<CodexSnapshotInfo>, String> {
        if !self.has_any_index_file() {
            return Ok(None);
        }
        let today_prefix = format!("snapshot-{}-", Local::now().format("%Y%m%d"));
        let existing = self.list_snapshots().unwrap_or_default();
        if existing
            .iter()
            .any(|s| s.id.starts_with(&today_prefix) && s.healthy)
        {
            return Ok(None);
        }
        self.create_snapshot("auto").map(Some)
    }

    pub fn create_snapshot(&self, reason: &str) -> Result<CodexSnapshotInfo, String> {
        if !self.has_any_index_file() {
            return Err(format!(
                "未在 {} 中检测到任何 Codex 索引文件，无法创建快照",
                self.codex_home.display()
            ));
        }

        fs::create_dir_all(&self.snapshots_root)
            .map_err(|e| format!("创建 Codex 快照目录失败: {}", e))?;

        let stamp = Local::now().format("%Y%m%d-%H%M%S-%3f").to_string();
        let short_id = &uuid::Uuid::new_v4().to_string()[..8];
        let id = format!("snapshot-{}-{}", stamp, short_id);
        let target_dir = self.snapshots_root.join(&id);
        fs::create_dir_all(&target_dir)
            .map_err(|e| format!("创建快照子目录失败: {}", e))?;

        let mut files = Vec::new();
        let mut notes = Vec::new();
        let mut healthy = true;

        // SQLite files: capture via SQLite online backup API so WAL transactions stay consistent.
        let sqlite_targets: Vec<(&str, PathBuf)> = {
            let mut list = vec![
                ("state_5.sqlite", self.codex_home.join("state_5.sqlite")),
                (
                    ".codex-global-state.sqlite",
                    self.codex_home.join(".codex-global-state.sqlite"),
                ),
            ];
            let modern_catalog = self.codex_home.join("sqlite").join("codex.db");
            let legacy_catalog = self.codex_home.join("sqlite").join("codex-dev.db");
            if modern_catalog.is_file() {
                list.push(("sqlite/codex.db", modern_catalog));
            } else if legacy_catalog.is_file() {
                list.push(("sqlite/codex-dev.db", legacy_catalog));
            }
            list
        };

        for (rel, src) in sqlite_targets {
            if !src.is_file() {
                continue;
            }
            let dest = target_dir.join(rel);
            if let Some(parent) = dest.parent() {
                let _ = fs::create_dir_all(parent);
            }
            match backup_sqlite(&src, &dest) {
                Ok(()) => {
                    files.push(rel.to_string());
                    if let Err(err) = verify_sqlite_integrity(&dest) {
                        healthy = false;
                        notes.push(format!("{} 完整性检查未通过：{}", rel, err));
                    }
                }
                Err(err) => {
                    healthy = false;
                    // For pre_restore snapshots of an already damaged Codex DB, still
                    // preserve the raw file bytes so nothing is ever lost.
                    if reason == "pre_restore" {
                        if copy_with_sidecars(&src, &dest).is_ok() {
                            files.push(rel.to_string());
                            notes.push(format!("{} 无法以 SQLite 打开，已按原始字节保留（{}）", rel, err));
                            continue;
                        }
                    }
                    notes.push(format!("跳过 {}：{}", rel, err));
                }
            }
        }

        // Plain files
        for rel in [".codex-global-state.json", "session_index.jsonl"] {
            let src = self.codex_home.join(rel);
            if !src.is_file() {
                continue;
            }
            let dest = target_dir.join(rel);
            match fs::copy(&src, &dest) {
                Ok(_) => files.push(rel.to_string()),
                Err(err) => notes.push(format!("备份 {} 失败：{}", rel, err)),
            }
        }

        if files.is_empty() {
            let _ = fs::remove_dir_all(&target_dir);
            return Err(format!(
                "未能捕获任何 Codex 索引文件（{}）",
                notes.join("；")
            ));
        }

        let total_bytes = compute_dir_bytes(&target_dir);
        let project_count = count_snapshot_projects(&target_dir);
        let thread_count = count_snapshot_threads(&target_dir.join("state_5.sqlite"));

        let info = CodexSnapshotInfo {
            id: id.clone(),
            created_at: Utc::now().to_rfc3339(),
            reason: reason.to_string(),
            path: target_dir.to_string_lossy().to_string(),
            files,
            total_bytes,
            project_count,
            thread_count,
            healthy,
            notes,
        };

        let manifest_path = target_dir.join("manifest.json");
        let serialized = serde_json::to_vec_pretty(&info).map_err(|e| e.to_string())?;
        fs::write(&manifest_path, serialized)
            .map_err(|e| format!("写入快照清单失败: {}", e))?;

        if reason == "auto" {
            self.prune_old_auto_snapshots();
        }

        Ok(info)
    }

    pub fn list_snapshots(&self) -> Result<Vec<CodexSnapshotInfo>, String> {
        if !self.snapshots_root.is_dir() {
            return Ok(Vec::new());
        }
        let mut list = Vec::new();
        let entries = fs::read_dir(&self.snapshots_root)
            .map_err(|e| format!("读取快照目录失败: {}", e))?;
        for entry in entries.flatten() {
            let dir = entry.path();
            if !dir.is_dir() {
                continue;
            }
            let manifest_path = dir.join("manifest.json");
            if let Ok(raw) = fs::read_to_string(&manifest_path) {
                if let Ok(mut info) = serde_json::from_str::<CodexSnapshotInfo>(&raw) {
                    info.path = dir.to_string_lossy().to_string();
                    list.push(info);
                }
            }
        }
        list.sort_by(|a, b| b.created_at.cmp(&a.created_at).then(b.id.cmp(&a.id)));
        Ok(list)
    }

    pub fn delete_snapshot(&self, snapshot_id: &str) -> Result<bool, String> {
        let dir = self.resolve_snapshot_dir(snapshot_id)?;
        if !dir.is_dir() {
            return Ok(false);
        }
        fs::remove_dir_all(&dir).map_err(|e| format!("删除快照失败: {}", e))?;
        Ok(true)
    }

    /// Restores a previously captured snapshot back into `codex_home`.
    /// Callers must stop a running Codex client first so files are not locked.
    pub fn restore_snapshot(&self, snapshot_id: &str) -> Result<CodexSnapshotRestoreResult, String> {
        let dir = self.resolve_snapshot_dir(snapshot_id)?;
        if !dir.is_dir() {
            return Err(format!("未找到指定的 Codex 快照：{}", snapshot_id));
        }

        let manifest_path = dir.join("manifest.json");
        let manifest: CodexSnapshotInfo = fs::read_to_string(&manifest_path)
            .map_err(|e| format!("无法读取快照清单: {}", e))
            .and_then(|raw| {
                serde_json::from_str(&raw).map_err(|e| format!("快照清单格式无效: {}", e))
            })?;

        if manifest.files.is_empty() {
            return Err("该快照不包含任何可还原的文件".to_string());
        }

        // Verify all referenced files exist in snapshot before mutating `~/.codex`.
        for rel in &manifest.files {
            if !is_allowed_snapshot_file(rel) {
                return Err(format!("快照包含不允许还原的路径：{}", rel));
            }
            let src = dir.join(rel);
            if !src.is_file() {
                return Err(format!("快照文件缺失：{}", rel));
            }
        }

        let mut warnings = Vec::new();
        let pre_restore_backup_path = if self.has_any_index_file() {
            match self.create_snapshot("pre_restore") {
                Ok(pre) => Some(pre.path),
                Err(e) => {
                    warnings.push(format!("还原前未能完整备份当前索引：{}", e));
                    None
                }
            }
        } else {
            None
        };

        fs::create_dir_all(&self.codex_home)
            .map_err(|e| format!("创建 Codex 目录失败: {}", e))?;

        let mut restored_files = Vec::new();
        for rel in &manifest.files {
            let src = dir.join(rel);
            let dest = self.codex_home.join(rel);
            if let Some(parent) = dest.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("创建目录失败 {}: {}", parent.display(), e))?;
            }
            // Remove stale WAL/SHM sidecars before replacing a SQLite DB, otherwise
            // SQLite may replay incompatible WAL frames onto the restored snapshot!
            if is_sqlite_rel_path(rel) {
                remove_sqlite_sidecars(&dest);
            }
            fs::copy(&src, &dest)
                .map_err(|e| format!("还原 {} 失败（请确认 Codex 已完全关闭）：{}", rel, e))?;
            restored_files.push(rel.clone());
        }

        Ok(CodexSnapshotRestoreResult {
            snapshot_id: snapshot_id.to_string(),
            restored_files,
            pre_restore_backup_path,
            warnings,
        })
    }

    fn has_any_index_file(&self) -> bool {
        [
            self.codex_home.join("state_5.sqlite"),
            self.codex_home.join("sqlite").join("codex.db"),
            self.codex_home.join("sqlite").join("codex-dev.db"),
            self.codex_home.join(".codex-global-state.sqlite"),
            self.codex_home.join(".codex-global-state.json"),
        ]
        .iter()
        .any(|p| p.is_file())
    }

    fn resolve_snapshot_dir(&self, snapshot_id: &str) -> Result<PathBuf, String> {
        let trimmed = snapshot_id.trim();
        if trimmed.is_empty()
            || trimmed.len() > 96
            || !trimmed
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return Err("无效的快照 ID".to_string());
        }
        Ok(self.snapshots_root.join(trimmed))
    }

    fn prune_old_auto_snapshots(&self) {
        let Ok(list) = self.list_snapshots() else {
            return;
        };
        let autos: Vec<_> = list.into_iter().filter(|s| s.reason == "auto").collect();
        if autos.len() <= MAX_AUTO_SNAPSHOTS {
            return;
        }
        for old in autos.into_iter().skip(MAX_AUTO_SNAPSHOTS) {
            let _ = fs::remove_dir_all(PathBuf::from(old.path));
        }
    }
}

fn is_allowed_snapshot_file(rel: &str) -> bool {
    matches!(
        rel,
        "state_5.sqlite"
            | "sqlite/codex.db"
            | "sqlite/codex-dev.db"
            | ".codex-global-state.sqlite"
            | ".codex-global-state.json"
            | "session_index.jsonl"
    )
}

fn is_sqlite_rel_path(rel: &str) -> bool {
    rel.ends_with(".sqlite") || rel.ends_with(".db")
}

fn remove_sqlite_sidecars(db_path: &Path) {
    for suffix in ["-wal", "-shm", "-journal"] {
        let mut os = db_path.as_os_str().to_os_string();
        os.push(suffix);
        let sidecar = PathBuf::from(os);
        if sidecar.exists() {
            let _ = fs::remove_file(sidecar);
        }
    }
}

fn copy_with_sidecars(src: &Path, dest: &Path) -> std::io::Result<()> {
    fs::copy(src, dest)?;
    for suffix in ["-wal", "-shm"] {
        let mut s_os = src.as_os_str().to_os_string();
        s_os.push(suffix);
        let s_path = PathBuf::from(s_os);
        if s_path.is_file() {
            let mut d_os = dest.as_os_str().to_os_string();
            d_os.push(suffix);
            let _ = fs::copy(s_path, PathBuf::from(d_os));
        }
    }
    Ok(())
}

fn verify_sqlite_integrity(path: &Path) -> Result<(), String> {
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| e.to_string())?;
    let _ = conn.busy_timeout(Duration::from_secs(5));
    let mut stmt = conn
        .prepare("PRAGMA quick_check")
        .map_err(|e| e.to_string())?;
    let rows: Vec<String> = stmt
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(|e| e.to_string())?
        .filter_map(|r| r.ok())
        .collect();
    if rows.len() == 1 && rows[0].eq_ignore_ascii_case("ok") {
        Ok(())
    } else {
        Err(rows.join("; "))
    }
}

fn count_snapshot_projects(snapshot_dir: &Path) -> usize {
    let sqlite_path = snapshot_dir.join(".codex-global-state.sqlite");
    if sqlite_path.is_file() {
        if let Ok(conn) = Connection::open_with_flags(&sqlite_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        {
            if let Ok(raw) = conn.query_row(
                "SELECT value FROM settings WHERE scope = 'global' AND key = 'local-projects'",
                [],
                |r| r.get::<_, String>(0),
            ) {
                if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
                    if let Some(obj) = val.as_object() {
                        return obj.len();
                    }
                }
            }
        }
    }
    let json_path = snapshot_dir.join(".codex-global-state.json");
    if let Ok(raw) = fs::read_to_string(json_path) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(obj) = val.get("local-projects").and_then(|v| v.as_object()) {
                return obj.len();
            }
        }
    }
    0
}

fn count_snapshot_threads(state_path: &Path) -> usize {
    if !state_path.is_file() {
        return 0;
    }
    let Ok(conn) = Connection::open_with_flags(state_path, OpenFlags::SQLITE_OPEN_READ_ONLY) else {
        return 0;
    };
    let mut cols = HashSet::new();
    if let Ok(mut info) = conn.prepare("PRAGMA table_info(threads)") {
        if let Ok(rows) = info.query_map([], |r| r.get::<_, String>(1)) {
            for c in rows.flatten() {
                cols.insert(c);
            }
        }
    }
    if cols.is_empty() {
        return 0;
    }
    let mut conds = Vec::new();
    if cols.contains("thread_source") {
        conds.push("COALESCE(thread_source, '') <> 'subagent'");
    }
    if cols.contains("source") {
        conds.push("COALESCE(source, '') NOT LIKE '{\"subagent\"%'");
    }
    let sql = if conds.is_empty() {
        "SELECT COUNT(*) FROM threads".to_string()
    } else {
        format!("SELECT COUNT(*) FROM threads WHERE {}", conds.join(" AND "))
    };
    conn.query_row(&sql, [], |r| r.get::<_, i64>(0))
        .map(|n| n.max(0) as usize)
        .unwrap_or(0)
}

fn compute_dir_bytes(dir: &Path) -> u64 {
    let mut total = 0;
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                total += compute_dir_bytes(&p);
            } else if let Ok(meta) = entry.metadata() {
                total += meta.len();
            }
        }
    }
    total
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_mock_codex_home(root: &Path) -> PathBuf {
        let home = root.join("codex");
        fs::create_dir_all(home.join("sqlite")).unwrap();

        let state = Connection::open(home.join("state_5.sqlite")).unwrap();
        state
            .execute_batch(
                "CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, source TEXT, thread_source TEXT);
                 INSERT INTO threads VALUES ('t1', 'Main Chat', 'vscode', 'user');
                 INSERT INTO threads VALUES ('sub1', 'Sub', '{\"subagent\":{}}', 'subagent');",
            )
            .unwrap();

        let catalog = Connection::open(home.join("sqlite/codex.db")).unwrap();
        catalog
            .execute_batch(
                "CREATE TABLE local_thread_catalog (host_id TEXT, thread_id TEXT, display_title TEXT);
                 INSERT INTO local_thread_catalog VALUES ('local', 't1', 'Main Chat');",
            )
            .unwrap();

        let gs = Connection::open(home.join(".codex-global-state.sqlite")).unwrap();
        gs.execute_batch(
            "CREATE TABLE settings (scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (scope, key)) WITHOUT ROWID;
             INSERT INTO settings VALUES ('global', 'local-projects', '{\"p1\":{\"id\":\"p1\",\"name\":\"Demo\",\"rootPaths\":[\"D:\\\\demo\"]}}');",
        )
        .unwrap();

        fs::write(home.join("session_index.jsonl"), "{\"id\":\"t1\",\"thread_name\":\"Main Chat\"}\n")
            .unwrap();
        home
    }

    #[test]
    fn codex_snapshot_captures_verifies_and_restores_after_corruption() {
        let root = std::env::temp_dir().join(format!("cv-snap-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let home = make_mock_codex_home(&root);
        let backups = root.join("backups");

        let svc = CodexSnapshotService::new(Some(&home), &backups);
        let snap = svc.create_snapshot("manual").unwrap();
        assert!(snap.healthy);
        assert_eq!(snap.project_count, 1);
        assert_eq!(snap.thread_count, 1);
        assert!(snap.files.contains(&"state_5.sqlite".to_string()));
        assert!(snap.files.contains(&"sqlite/codex.db".to_string()));
        assert!(snap.files.contains(&".codex-global-state.sqlite".to_string()));

        // Daily snapshot sees today's healthy snapshot and skips duplicating.
        assert!(svc.create_daily_snapshot_if_needed().unwrap().is_none());

        // Simulate Codex crashing & corrupting state_5.sqlite + leaving a stale WAL file.
        fs::write(home.join("state_5.sqlite"), b"corrupted garbage").unwrap();
        fs::write(home.join("state_5.sqlite-wal"), b"stale wal bytes").unwrap();
        fs::remove_file(home.join(".codex-global-state.sqlite")).unwrap();

        let restored = svc.restore_snapshot(&snap.id).unwrap();
        assert!(restored.restored_files.contains(&"state_5.sqlite".to_string()));
        assert!(restored.restored_files.contains(&".codex-global-state.sqlite".to_string()));
        assert!(restored.pre_restore_backup_path.is_some());
        assert!(!home.join("state_5.sqlite-wal").exists());

        // Verify restored SQLite DBs are healthy and hold original data.
        verify_sqlite_integrity(&home.join("state_5.sqlite")).unwrap();
        assert_eq!(count_snapshot_threads(&home.join("state_5.sqlite")), 1);
        assert_eq!(count_snapshot_projects(&home), 1);

        // Path traversal in snapshot IDs must be rejected.
        assert!(svc.delete_snapshot("../escape").is_err());
        assert!(svc.restore_snapshot("..\\escape").is_err());

        let _ = fs::remove_dir_all(&root);
    }
}
