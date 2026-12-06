use chrono::{DateTime, Utc};
use regex::Regex;
use rusqlite::types::Value;
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};

use crate::persistence::{Database, ImportedMessagePayload, Repository};
use crate::util::{first_non_empty, normalize_timestamp, text_from_value, timestamp_from_value};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CodexProject {
    pub project_id: String,
    pub name: String,
    pub root_paths: Vec<String>,
}

impl CodexProject {
    pub fn primary_path(&self) -> &str {
        self.root_paths.first().map(|s| s.as_str()).unwrap_or("")
    }
}

/// Where the Codex desktop sidebar lists a thread.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodexScope {
    /// Under one of the sidebar's projects.
    Project,
    /// Among the chats that belong to no project.
    Chat,
    /// Only kept in Codex's databases; the sidebar does not list it.
    Hidden,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CodexPlacement {
    pub scope: CodexScope,
    /// The local project for `CodexScope::Project`.
    pub project_id: Option<String>,
}

/// What the Codex sidebar lists, so the Codex tab can be grouped the same way.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CodexVisibility {
    /// False when Codex keeps no project state; the tab then groups by folder.
    pub available: bool,
    /// The sidebar's projects, in sidebar order.
    pub projects: Vec<CodexProject>,
    /// Vault conversation ID → placement, for the conversations Codex lists.
    /// Conversations left out are hidden in Codex.
    pub conversations: HashMap<String, CodexPlacement>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CodexThreadCandidate {
    pub thread_id: String,
    pub title: String,
    pub rollout_path: String,
    pub project_path: Option<String>,
    pub exists_locally: bool,
    #[serde(default)]
    pub has_updates: bool,
    pub model: Option<String>,
    pub observed_providers: Vec<String>,
    pub updated_at: String,
    pub archived: bool,
    pub source_indexes: Vec<String>,
    /// The rollout file is gone; messages come from `thread_history_N.sqlite`, whose
    /// path is then stored in `rollout_path`.
    #[serde(default)]
    pub history_only: bool,
    /// Where the Codex sidebar lists the thread; `None` when Codex keeps no project state.
    #[serde(default)]
    pub codex_scope: Option<CodexScope>,
    #[serde(default)]
    pub codex_project_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CodexRecoveryReport {
    pub candidates: Vec<CodexThreadCandidate>,
    pub index_count: usize,
    pub missing_rollouts: usize,
    pub excluded_count: usize,
    pub warnings: Vec<String>,
    /// The Codex sidebar's projects, in sidebar order; `None` when Codex keeps no
    /// project state.
    #[serde(default)]
    pub sidebar_projects: Option<Vec<CodexProject>>,
    /// Which global-state file provided sidebar project assignments
    /// (`.codex-global-state.sqlite`, `.codex-global-state.json`, or `None`).
    #[serde(default)]
    pub sidebar_state_source: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CodexRecoveryResult {
    pub conversation_count: usize,
    pub new_conversation_count: usize,
    pub message_count: usize,
    pub title_update_count: usize,
    pub skipped_count: usize,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CodexAutoSyncResult {
    pub scanned_count: usize,
    pub visible_count: usize,
    pub synced_conversation_count: usize,
    pub new_conversation_count: usize,
    pub message_count: usize,
    pub title_update_count: usize,
    #[serde(default)]
    pub archive_state_change_count: usize,
    pub warnings: Vec<String>,
    pub synced_at: String,
}

pub struct CodexRecoveryService<'a> {
    db: &'a Database,
    codex_home: PathBuf,
}

impl<'a> CodexRecoveryService<'a> {
    pub const SOURCE_TYPE: &'static str = "codex_rollout";

    pub fn new(db: &'a Database, custom_codex_home: Option<&Path>) -> Self {
        let home = if let Some(p) = custom_codex_home {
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
            db,
            codex_home: home,
        }
    }

    pub fn current_projects(&self) -> Vec<CodexProject> {
        self.read_sidebar_state().projects
    }

    /// Where Codex currently lists each conversation imported from it.
    pub fn visibility(&self) -> Result<CodexVisibility, String> {
        let sidebar = self.read_sidebar_state();
        if !sidebar.available {
            return Ok(CodexVisibility {
                available: false,
                projects: Vec::new(),
                conversations: HashMap::new(),
            });
        }
        let archived = self.archived_thread_ids();
        let threads = Repository::new(self.db)
            .source_ids_by_conversation(Self::SOURCE_TYPE)
            .map_err(|e| e.to_string())?;
        let conversations = threads
            .into_iter()
            .filter_map(|(conversation_id, thread_id)| {
                let placement = sidebar.placement(&thread_id, &archived);
                (placement.scope != CodexScope::Hidden).then_some((conversation_id, placement))
            })
            .collect();
        Ok(CodexVisibility {
            available: true,
            projects: sidebar.projects,
            conversations,
        })
    }

    pub fn scan(&self) -> CodexRecoveryReport {
        let repo = Repository::new(self.db);
        let mut warnings = Vec::new();
        let sidebar = self.read_sidebar_state_with_warnings(&mut warnings);
        let session_titles = self.read_session_titles();
        let archived_ids = self.archived_thread_ids();
        let rollout_by_id = self.rollout_index();
        let mut merged: HashMap<String, MergedCandidate> = HashMap::new();

        let mut sources: Vec<(String, PathBuf)> = Vec::new();
        let catalog_paths: Vec<PathBuf> = ["codex.db", "codex-dev.db"]
            .into_iter()
            .map(|name| self.codex_home.join("sqlite").join(name))
            .filter(|p| p.is_file())
            .collect();
        // The catalog caches every thread Codex has seen, not just the ones its
        // sidebar lists. Newer Codex releases name it `codex.db`; older ones `codex-dev.db`.
        for p in &catalog_paths {
            sources.push(("Codex 线程缓存".to_string(), p.clone()));
        }
        for (lbl, p) in self.state_index_paths() {
            sources.push((lbl, p));
        }

        for (label, path) in &sources {
            let rows_res = if catalog_paths.contains(path) {
                Self::read_catalog_index(path)
            } else {
                Self::read_thread_index(path, false)
            };

            match rows_res {
                Ok(rows) => {
                    for row in rows {
                        let thread_id = row.id.clone();
                        let row_title = clean_title(&row.title, &thread_id);
                        let project_path =
                            resolve_project_path(&thread_id, row.cwd.as_deref(), &sidebar);

                        let entry = merged.entry(thread_id.clone()).or_insert_with(|| MergedCandidate {
                            thread_id: thread_id.clone(),
                            title: row_title.clone(),
                            rollout_path: None,
                            project_path: project_path.clone(),
                            model: row.model.clone(),
                            providers: HashSet::new(),
                            updated_at: normalize_recency(&row.updated_at),
                            archived: row.archived,
                            sources: HashSet::new(),
                        });

                        entry.sources.insert(label.clone());
                        if let Some(ref prov) = row.model_provider {
                            entry.providers.insert(prov.clone());
                        }
                        if entry.model.is_none() && row.model.is_some() {
                            entry.model = row.model.clone();
                        }
                        if row_title != "Codex 会话" && (entry.title == "Codex 会话"
                            || (row.title_is_name && *path == self.codex_home.join("state_5.sqlite"))) {
                            entry.title = row_title;
                        }
                        if entry.project_path.is_none() && project_path.is_some() {
                            entry.project_path = project_path;
                        }
                        if entry.rollout_path.is_none() {
                            if let Some(ref cand_path) = row.rollout_path {
                                let normalized = crate::util::normalize_windows_path(cand_path);
                                let norm_path = PathBuf::from(&normalized);
                                if is_plain_rollout_jsonl(&norm_path) {
                                    entry.rollout_path = Some(norm_path);
                                } else {
                                    let raw_path = PathBuf::from(cand_path);
                                    if is_plain_rollout_jsonl(&raw_path) {
                                        entry.rollout_path = Some(raw_path);
                                    }
                                }
                            }
                            if entry.rollout_path.is_none() {
                                if let Some(p) = rollout_by_id.get(&thread_id) {
                                    entry.rollout_path = Some(p.clone());
                                }
                            }
                        }
                    }
                }
                Err(e) => {
                    warnings.push(format!("无法读取 {}：{}", label, e));
                }
            }
        }

        // Rollout fallback
        for (thread_id, rollout_path) in &rollout_by_id {
            if merged.contains_key(thread_id) {
                continue;
            }
            if let Some(meta) = read_rollout_metadata(rollout_path, thread_id) {
                let project_path = resolve_project_path(thread_id, meta.cwd.as_deref(), &sidebar);
                let mut provs = HashSet::new();
                if let Some(p) = meta.model_provider {
                    provs.insert(p);
                }
                let mut srcs = HashSet::new();
                srcs.insert("rollout 文件兜底".to_string());

                merged.insert(
                    thread_id.clone(),
                    MergedCandidate {
                        thread_id: thread_id.clone(),
                        title: meta.title,
                        rollout_path: Some(rollout_path.clone()),
                        project_path,
                        model: meta.model,
                        providers: provs,
                        updated_at: meta.updated_at,
                        archived: meta.archived,
                        sources: srcs,
                    },
                );
            }
        }

        let excluded_ids = repo.excluded_source_ids(Self::SOURCE_TYPE).unwrap_or_default();
        let imported_snapshots = repo
            .imported_source_snapshots(Self::SOURCE_TYPE)
            .unwrap_or_default();

        let history_path = self.history_db_path();
        let history = history_path.as_ref().and_then(|p| {
            let conn = Connection::open_with_flags(p, OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
            let _ = conn.busy_timeout(std::time::Duration::from_secs(5));
            Some(conn)
        });

        let mut candidates = Vec::new();
        let mut missing = 0;
        let mut excluded = 0;

        for mut item in merged.into_values() {
            if item.title == "Codex 会话" || !item.sources.contains("当前 Codex") {
                if let Some(title) = session_titles.get(&item.thread_id) {
                    item.title = title.clone();
                }
            }
            if item.title == "Codex 会话" {
                if let Some(meta) = item.rollout_path.as_deref()
                    .and_then(|path| read_rollout_metadata(path, &item.thread_id)) {
                    item.title = meta.title;
                }
            }
            if excluded_ids.contains(&item.thread_id) {
                excluded += 1;
                continue;
            }
            let r_path = item
                .rollout_path
                .or_else(|| rollout_by_id.get(&item.thread_id).cloned())
                .filter(|p| is_plain_rollout_jsonl(p));
            let (rollout_path_buf, history_only) = match (r_path, &history, &history_path) {
                (Some(p), _, _) => (p, false),
                (None, Some(conn), Some(db_path))
                    if has_history_messages(conn, &item.thread_id) =>
                {
                    (db_path.clone(), true)
                }
                _ => {
                    missing += 1;
                    continue;
                }
            };

            let mut sorted_provs: Vec<String> = item.providers.into_iter().collect();
            sorted_provs.sort();
            let mut sorted_srcs: Vec<String> = item.sources.into_iter().collect();
            sorted_srcs.sort();
            let placement = sidebar
                .available
                .then(|| sidebar.placement(&item.thread_id, &archived_ids));

            let exists_locally = imported_snapshots.contains_key(&item.thread_id);
            let has_updates = imported_snapshots
                .get(&item.thread_id)
                .map(|snap| {
                    if history_only {
                        let from_history = repo
                            .has_source_message_prefix(
                                Self::SOURCE_TYPE,
                                &item.thread_id,
                                HISTORY_ID_PREFIX,
                            )
                            .unwrap_or(false);
                        if !from_history {
                            return false;
                        }
                        let parsed = Self::parse_history(&rollout_path_buf, &item.thread_id);
                        snap.has_message_or_path_updates(
                            Self::SOURCE_TYPE,
                            &item.thread_id,
                            &parsed,
                            item.project_path.as_deref(),
                        )
                    } else {
                        let parsed = Self::parse_rollout(&rollout_path_buf);
                        snap.has_message_or_path_updates(
                            Self::SOURCE_TYPE,
                            &item.thread_id,
                            &parsed,
                            item.project_path.as_deref(),
                        )
                    }
                })
                .unwrap_or(false);

            let is_archived = item.archived || archived_ids.contains(&item.thread_id);
            candidates.push(CodexThreadCandidate {
                thread_id: item.thread_id.clone(),
                title: if item.title.trim().is_empty() {
                    "Codex 会话".to_string()
                } else {
                    item.title
                },
                rollout_path: rollout_path_buf.to_string_lossy().to_string(),
                project_path: item.project_path,
                exists_locally,
                has_updates,
                model: item.model,
                observed_providers: sorted_provs,
                updated_at: item.updated_at,
                archived: is_archived,
                source_indexes: sorted_srcs,
                history_only,
                codex_scope: placement.as_ref().map(|p| p.scope),
                codex_project_id: placement.and_then(|p| p.project_id),
            });
        }

        candidates.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));

        if !sidebar.available && !candidates.is_empty() && sidebar.source_label.is_none() {
            let sqlite_exists = self.codex_home.join(".codex-global-state.sqlite").is_file();
            let json_exists = self.codex_home.join(".codex-global-state.json").is_file();
            if sqlite_exists || json_exists {
                warnings.push(
                    "未能从 Codex 状态文件读取侧边栏项目归属（可能因 Codex 升级改版或文件损坏），已自动回退为按项目目录分组。"
                        .to_string(),
                );
            }
        }

        CodexRecoveryReport {
            candidates,
            index_count: sources.len(),
            missing_rollouts: missing,
            excluded_count: excluded,
            warnings,
            sidebar_projects: sidebar.available.then_some(sidebar.projects),
            sidebar_state_source: sidebar.source_label,
        }
    }

    /// Synchronizes Codex archived thread status (`state_5.sqlite` `archived = 1`)
    /// into the local Vault database without overriding manual PrismStudio archives.
    pub fn sync_archived_states(&self, candidates: &[CodexThreadCandidate]) -> (usize, usize) {
        let repo = Repository::new(self.db);
        let mut states: HashMap<String, bool> = HashMap::new();
        for c in candidates {
            states.insert(c.thread_id.clone(), c.archived);
        }
        for tid in self.archived_thread_ids() {
            states.insert(tid, true);
        }
        repo.sync_client_archive_states(Self::SOURCE_TYPE, &states)
            .unwrap_or((0, 0))
    }

    /// Lightweight startup sync of Codex archive flags without scanning every rollout.
    pub fn sync_existing_archive_states_fast(&self) -> (usize, usize) {
        let repo = Repository::new(self.db);
        let imported = repo
            .imported_source_ids(Self::SOURCE_TYPE)
            .unwrap_or_default();
        if imported.is_empty() {
            return (0, 0);
        }
        let archived_ids = self.archived_thread_ids();
        let states: HashMap<String, bool> = imported
            .into_iter()
            .map(|tid| {
                let is_arch = archived_ids.contains(&tid);
                (tid, is_arch)
            })
            .collect();
        repo.sync_client_archive_states(Self::SOURCE_TYPE, &states)
            .unwrap_or((0, 0))
    }

    /// Read-only background incremental sync: scans Codex and automatically imports
    /// any new or updated visible threads (or non-archived threads when sidebar state
    /// is unavailable) without touching `~/.codex`.
    /// Archived Codex threads are synced with `archived = 1` so they stay hidden from the UI
    /// and are exported cleanly into the dedicated archived conversations folder.
    pub fn auto_sync_visible(&self) -> CodexAutoSyncResult {
        let report = self.scan();
        let mut warnings = report.warnings.clone();
        let (newly_archived, newly_unarchived) = self.sync_archived_states(&report.candidates);
        let title_synced = self.sync_existing_titles(&report.candidates);

        let has_sidebar = report.sidebar_projects.is_some();
        let visible_candidates: Vec<CodexThreadCandidate> = report
            .candidates
            .iter()
            .filter(|c| {
                if c.archived {
                    return false;
                }
                if has_sidebar {
                    c.codex_scope != Some(CodexScope::Hidden)
                } else {
                    true
                }
            })
            .cloned()
            .collect();

        let to_sync: Vec<CodexThreadCandidate> = visible_candidates
            .iter()
            .filter(|c| !c.exists_locally || c.has_updates)
            .cloned()
            .collect();

        let archived_to_sync: Vec<CodexThreadCandidate> = report
            .candidates
            .iter()
            .filter(|c| c.archived && (!c.exists_locally || c.has_updates))
            .cloned()
            .collect();

        let (synced_convs, new_convs, messages, rec_title_updates) = if to_sync.is_empty() {
            (0, 0, 0, 0)
        } else {
            let res = self.recover(&to_sync);
            warnings.extend(res.warnings);
            (
                res.conversation_count,
                res.new_conversation_count,
                res.message_count,
                res.title_update_count,
            )
        };

        let archived_imported = if archived_to_sync.is_empty() {
            0
        } else {
            let res = self.recover(&archived_to_sync);
            res.conversation_count
        };

        CodexAutoSyncResult {
            scanned_count: report.candidates.iter().filter(|c| !c.archived).count(),
            visible_count: visible_candidates.len(),
            synced_conversation_count: synced_convs,
            new_conversation_count: new_convs,
            message_count: messages,
            title_update_count: title_synced + rec_title_updates,
            archive_state_change_count: newly_archived + newly_unarchived + archived_imported,
            warnings,
            synced_at: Utc::now().to_rfc3339(),
        }
    }

    pub fn sync_existing_titles(&self, candidates: &[CodexThreadCandidate]) -> usize {
        let repo = Repository::new(self.db);
        let mut titles = HashMap::new();
        for c in candidates {
            if c.exists_locally {
                titles.insert(c.thread_id.clone(), c.title.clone());
            }
        }
        repo.sync_import_titles(Self::SOURCE_TYPE, &titles).unwrap_or(0)
    }

    /// Repair titles on startup without reimporting messages or scanning every rollout.
    /// Codex files are opened read-only; only the vault's imported titles are updated.
    pub fn refresh_existing_titles(&self) -> Result<usize, String> {
        let repo = Repository::new(self.db);
        let imported = repo.imported_source_ids(Self::SOURCE_TYPE).map_err(|e| e.to_string())?;
        if imported.is_empty() {
            return Ok(0);
        }
        let mut titles = HashMap::new();
        let state_path = self.codex_home.join("state_5.sqlite");
        if let Ok(rows) = Self::read_thread_index(&state_path, false) {
            for row in rows {
                let title = clean_title(&row.title, &row.id);
                if imported.contains(&row.id) && title != "Codex 会话" {
                    titles.insert(row.id, title);
                }
            }
        }
        for (id, title) in self.read_session_titles() {
            if imported.contains(&id) {
                titles.entry(id).or_insert(title);
            }
        }
        for name in ["codex.db", "codex-dev.db"] {
            let catalog_path = self.codex_home.join("sqlite").join(name);
            if let Ok(rows) = Self::read_catalog_index(&catalog_path) {
                for row in rows {
                    let title = clean_title(&row.title, &row.id);
                    if imported.contains(&row.id) && title != "Codex 会话" {
                        titles.entry(row.id).or_insert(title);
                    }
                }
            }
        }
        repo.sync_import_titles(Self::SOURCE_TYPE, &titles).map_err(|e| e.to_string())
    }

    fn read_session_titles(&self) -> HashMap<String, String> {
        let mut titles = HashMap::new();
        let Ok(file) = File::open(self.codex_home.join("session_index.jsonl")) else {
            return titles;
        };
        // This index is append-only: later records contain the latest rename.
        for line in BufReader::new(file).lines().map_while(Result::ok) {
            let Ok(record) = serde_json::from_str::<serde_json::Value>(&line) else { continue };
            let Some(id) = record.get("id").and_then(|v| v.as_str()) else { continue };
            let Some(name) = record.get("thread_name").and_then(|v| v.as_str()) else { continue };
            let title = clean_title(name, id);
            if !id.is_empty() && title != "Codex 会话" {
                titles.insert(id.to_string(), title);
            }
        }
        titles
    }

    pub fn recover(
        &self,
        candidates: &[CodexThreadCandidate],
    ) -> CodexRecoveryResult {
        let repo = Repository::new(self.db);
        let excluded_ids = repo.excluded_source_ids(Self::SOURCE_TYPE).unwrap_or_default();

        let mut conversations = 0;
        let mut new_conversations = 0;
        let mut messages = 0;
        let mut title_updates = 0;
        let mut skipped = 0;
        let mut warnings = Vec::new();

        for candidate in candidates {
            if excluded_ids.contains(&candidate.thread_id) {
                skipped += 1;
                warnings.push(format!("“{}”已被用户删除，恢复已跳过", candidate.title));
                continue;
            }

            let path = Path::new(&candidate.rollout_path);
            let imported_messages = if candidate.history_only {
                // Message IDs differ between rollouts and the history database, so a
                // conversation recovered from a since-deleted rollout is left as is.
                if candidate.exists_locally
                    && !repo
                        .has_source_message_prefix(
                            Self::SOURCE_TYPE,
                            &candidate.thread_id,
                            HISTORY_ID_PREFIX,
                        )
                        .unwrap_or(false)
                {
                    skipped += 1;
                    warnings.push(format!(
                        "“{}”的 rollout 文件已不存在，保留已恢复的内容",
                        candidate.title
                    ));
                    continue;
                }
                Self::parse_history(path, &candidate.thread_id)
            } else {
                Self::parse_rollout(path)
            };
            if imported_messages.is_empty() {
                skipped += 1;
                warnings.push(format!("“{}”没有可恢复的用户/助手文本", candidate.title));
                continue;
            }

            let active_ext_id = imported_messages.last().map(|m| m.external_id.as_str());

            match repo.sync_import_conversation(
                &candidate.title,
                Self::SOURCE_TYPE,
                &candidate.thread_id,
                &imported_messages,
                active_ext_id,
                candidate.project_path.as_deref(),
                "codex_main",
            ) {
                Ok((conv_id, inserted, created, title_updated)) => {
                    let _ = repo.set_client_archived(&conv_id, candidate.archived);
                    conversations += 1;
                    if created {
                        new_conversations += 1;
                    }
                    messages += inserted;
                    if title_updated {
                        title_updates += 1;
                    }
                    if !created && inserted == 0 && !title_updated {
                        skipped += 1;
                    }
                }
                Err(e) => {
                    skipped += 1;
                    warnings.push(format!("“{}”恢复失败：{}", candidate.title, e));
                }
            }
        }

        CodexRecoveryResult {
            conversation_count: conversations,
            new_conversation_count: new_conversations,
            message_count: messages,
            title_update_count: title_updates,
            skipped_count: skipped,
            warnings,
        }
    }

    pub fn parse_rollout(path: &Path) -> Vec<ImportedMessagePayload> {
        let file = match File::open(path) {
            Ok(f) => f,
            Err(_) => return Vec::new(),
        };

        let mut event_rows: Vec<EventRow> = Vec::new();
        let mut response_messages: Vec<ImportedMessagePayload> = Vec::new();
        let mut response_parent: Option<String> = None;
        let mut has_final_event = false;

        // One reused buffer; message IDs use line numbers, so every line is counted.
        let mut reader = BufReader::with_capacity(1 << 20, file);
        let mut line = Vec::new();
        let mut line_num = 0;
        loop {
            line.clear();
            match reader.read_until(b'\n', &mut line) {
                Ok(0) => break,
                Ok(_) => line_num += 1,
                Err(_) => break,
            }
            if !rollout_line_may_hold_message(&line) {
                continue;
            }

            let item: serde_json::Value = match serde_json::from_slice(&line) {
                Ok(v) => v,
                Err(_) => continue,
            };

            let payload = match item.get("payload") {
                Some(p) if p.is_object() => p,
                _ => continue,
            };

            let timestamp = item.get("timestamp").and_then(|t| t.as_str()).map(|s| s.to_string());
            let item_type = item.get("type").and_then(|t| t.as_str()).unwrap_or("");

            if item_type == "event_msg" {
                let event_type = payload.get("type").and_then(|t| t.as_str()).unwrap_or("");
                if event_type == "user_message" || event_type == "agent_message" {
                    let role = if event_type == "user_message" {
                        "user"
                    } else {
                        let phase = payload.get("phase").and_then(|p| p.as_str()).unwrap_or("");
                        if phase.is_empty() || phase == "final_answer" {
                            has_final_event = true;
                        }
                        "assistant"
                    };

                    let content = payload
                        .get("message")
                        .and_then(|m| m.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    if content.is_empty() {
                        continue;
                    }

                    let ext_id = payload
                        .get("client_id")
                        .and_then(|c| c.as_str())
                        .map(|s| s.to_string())
                        .unwrap_or_else(|| format!("event:{}", line_num));

                    event_rows.push(EventRow {
                        role: role.to_string(),
                        content,
                        external_id: ext_id,
                        created_at: timestamp,
                    });
                } else if event_type == "item_completed" {
                    // Newer Codex builds (26.1120+) emit dialogue via `item_completed`
                    // with `item.type` = `UserMessage` | `AgentMessage` instead of legacy
                    // `user_message` / `agent_message` events.
                    let Some(completed) = payload.get("item").and_then(|v| v.as_object()) else {
                        continue;
                    };
                    let completed_type = completed
                        .get("type")
                        .and_then(|t| t.as_str())
                        .unwrap_or("");
                    let (role, content) = if completed_type == "UserMessage" {
                        ("user", extract_user_content_text(completed.get("content")))
                    } else if completed_type == "AgentMessage" {
                        let phase = completed
                            .get("phase")
                            .and_then(|p| p.as_str())
                            .unwrap_or("");
                        if phase.is_empty() || phase == "final_answer" {
                            has_final_event = true;
                        }
                        let text = extract_response_text(completed.get("content"))
                            .trim()
                            .to_string();
                        let fallback = if text.is_empty() {
                            completed
                                .get("text")
                                .and_then(|t| t.as_str())
                                .unwrap_or("")
                                .trim()
                                .to_string()
                        } else {
                            text
                        };
                        ("assistant", fallback)
                    } else {
                        continue;
                    };

                    if content.is_empty() {
                        continue;
                    }

                    let ext_id = first_non_empty([
                        completed
                            .get("id")
                            .and_then(|v| v.as_str())
                            .map(str::to_string),
                        completed
                            .get("client_id")
                            .and_then(|v| v.as_str())
                            .map(str::to_string),
                    ])
                    .unwrap_or_else(|| format!("event:{}", line_num));

                    event_rows.push(EventRow {
                        role: role.to_string(),
                        content,
                        external_id: ext_id,
                        created_at: timestamp,
                    });
                }
            } else if item_type == "response_item" && payload.get("type").and_then(|t| t.as_str()) == Some("message") {
                let role = payload.get("role").and_then(|r| r.as_str()).unwrap_or("");
                if role != "user" && role != "assistant" {
                    continue;
                }
                let content = if role == "user" {
                    extract_user_content_text(payload.get("content"))
                } else {
                    extract_response_text(payload.get("content")).trim().to_string()
                };
                if content.is_empty() {
                    continue;
                }
                let ext_id = payload.get("id")
                    .and_then(|i| i.as_str())
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| format!("response:{}", line_num));

                response_messages.push(ImportedMessagePayload {
                    role: role.to_string(),
                    content,
                    external_id: ext_id.clone(),
                    parent_external_id: response_parent,
                    created_at: timestamp,
                });
                response_parent = Some(ext_id);
            }
        }

        let visible_events = select_visible_events(event_rows);
        if !response_messages.is_empty()
            && !has_final_event
            && response_messages.iter().any(|m| m.role == "assistant")
        {
            return response_messages;
        }

        if !visible_events.is_empty() {
            visible_events
        } else {
            response_messages
        }
    }

    /// Newer Codex builds keep paginated thread history in `thread_history_<N>.sqlite`.
    fn history_db_path(&self) -> Option<PathBuf> {
        fs::read_dir(&self.codex_home)
            .ok()?
            .flatten()
            .filter_map(|entry| {
                let name = entry.file_name().to_string_lossy().to_string();
                let version: u32 = name
                    .strip_prefix("thread_history_")?
                    .strip_suffix(".sqlite")?
                    .parse()
                    .ok()?;
                Some((version, entry.path()))
            })
            .max_by_key(|(version, _)| *version)
            .map(|(_, path)| path)
    }

    /// Reads user and agent messages of one thread from the history database.
    pub fn parse_history(path: &Path, thread_id: &str) -> Vec<ImportedMessagePayload> {
        let Ok(conn) = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY) else {
            return Vec::new();
        };
        let _ = conn.busy_timeout(std::time::Duration::from_secs(5));
        let Ok(mut stmt) = conn.prepare(
            "SELECT item_type, item_json, created_at_ms FROM thread_items
             WHERE thread_id = ?1 AND item_type IN ('userMessage', 'agentMessage')
             ORDER BY rollout_ordinal",
        ) else {
            return Vec::new();
        };
        let rows = match stmt.query_map([thread_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<i64>>(2)?,
            ))
        }) {
            Ok(rows) => rows,
            Err(_) => return Vec::new(),
        };

        let mut messages = Vec::new();
        let mut parent: Option<String> = None;
        for (item_type, json, created_ms) in rows.flatten() {
            let Ok(item) = serde_json::from_str::<serde_json::Value>(&json) else {
                continue;
            };
            let id = item.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let (role, content) = if item_type == "userMessage" {
                let parts: Vec<String> = item
                    .get("content")
                    .and_then(|c| c.as_array())
                    .map(|blocks| {
                        blocks
                            .iter()
                            .filter_map(|b| b.get("text").and_then(|t| t.as_str()))
                            .filter_map(user_request_text)
                            .collect()
                    })
                    .unwrap_or_default();
                ("user", parts.join("\n\n"))
            } else {
                let text = item.get("text").and_then(|t| t.as_str()).unwrap_or("");
                ("assistant", text.trim().to_string())
            };
            if id.is_empty() || content.is_empty() {
                continue;
            }
            let external_id = format!("{}{}", HISTORY_ID_PREFIX, id);
            messages.push(ImportedMessagePayload {
                role: role.to_string(),
                content,
                external_id: external_id.clone(),
                parent_external_id: parent.replace(external_id),
                created_at: created_ms.and_then(|ms| crate::util::epoch_to_rfc3339(ms as f64)),
            });
        }
        messages
    }

    /// Reads what the Codex desktop sidebar lists from `.codex-global-state.sqlite`
    /// (Codex 26.1120+) or legacy `.codex-global-state.json`: its projects, the threads
    /// assigned to them, and the chats outside any project.
    fn read_sidebar_state(&self) -> SidebarState {
        let mut ignored = Vec::new();
        self.read_sidebar_state_with_warnings(&mut ignored)
    }

    fn read_sidebar_state_with_warnings(&self, warnings: &mut Vec<String>) -> SidebarState {
        let sqlite_path = self.codex_home.join(".codex-global-state.sqlite");
        let json_path = self.codex_home.join(".codex-global-state.json");
        let has_sqlite = sqlite_path.is_file();
        let has_json = json_path.is_file();

        let try_sqlite = || Self::read_sidebar_state_from_sqlite(&sqlite_path);
        let try_json = || Self::read_sidebar_state_from_json(&json_path);

        match (has_sqlite, has_json) {
            (true, true) => {
                // Newer Codex builds migrate sidebar state into `.codex-global-state.sqlite`
                // and leave `.codex-global-state.json` behind as a stale snapshot. Prefer
                // whichever store was modified more recently (defaulting to sqlite on ties).
                let sqlite_mtime = sqlite_file_mtime(&sqlite_path);
                let json_mtime = file_mtime(&json_path);
                let prefer_sqlite = match (sqlite_mtime, json_mtime) {
                    (Some(s), Some(j)) => s >= j,
                    (Some(_), None) => true,
                    (None, Some(_)) => false,
                    (None, None) => true,
                };
                if prefer_sqlite {
                    match try_sqlite() {
                        Ok(Some(state)) => state,
                        Ok(None) => {
                            warnings.push(
                                "检测到 .codex-global-state.sqlite 但未找到侧边栏项目配置，已回退读取 .codex-global-state.json。"
                                    .to_string(),
                            );
                            try_json().unwrap_or_default()
                        }
                        Err(err) => {
                            warnings.push(format!(
                                "读取 .codex-global-state.sqlite 失败（{}），已回退读取旧版 .codex-global-state.json。",
                                err
                            ));
                            try_json().unwrap_or_default()
                        }
                    }
                } else {
                    try_json()
                        .or_else(|| try_sqlite().ok().flatten())
                        .unwrap_or_default()
                }
            }
            (true, false) => match try_sqlite() {
                Ok(Some(state)) => state,
                Ok(None) => {
                    warnings.push(
                        "检测到 .codex-global-state.sqlite 但未找到侧边栏项目表结构，Codex 可能更新了存储格式。"
                            .to_string(),
                    );
                    SidebarState::default()
                }
                Err(err) => {
                    warnings.push(format!("无法读取 .codex-global-state.sqlite：{}", err));
                    SidebarState::default()
                }
            },
            (false, true) => try_json().unwrap_or_default(),
            (false, false) => SidebarState::default(),
        }
    }

    fn read_sidebar_state_from_sqlite(path: &Path) -> Result<Option<SidebarState>, String> {
        let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|e| e.to_string())?;
        let _ = conn.busy_timeout(std::time::Duration::from_secs(5));
        let mut stmt = conn
            .prepare(
                "SELECT key, value FROM settings
                 WHERE scope = 'global'
                   AND key IN (
                     'local-projects',
                     'project-order',
                     'thread-project-assignments',
                     'projectless-thread-ids'
                   )",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|e| e.to_string())?;

        let mut map = serde_json::Map::new();
        for (key, raw_val) in rows.flatten() {
            if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&raw_val) {
                map.insert(key, parsed);
            }
        }
        let mut state = parse_sidebar_payload(&serde_json::Value::Object(map));
        state.source_label = Some(".codex-global-state.sqlite".to_string());
        Ok(state.available.then_some(state))
    }

    fn read_sidebar_state_from_json(path: &Path) -> Option<SidebarState> {
        let content = fs::read_to_string(path).ok()?;
        let payload: serde_json::Value = serde_json::from_str(&content).ok()?;
        let mut state = parse_sidebar_payload(&payload);
        state.source_label = Some(".codex-global-state.json".to_string());
        state.available.then_some(state)
    }

    /// Threads Codex has archived; its sidebar leaves them out.
    fn archived_thread_ids(&self) -> HashSet<String> {
        let path = self.codex_home.join("state_5.sqlite");
        if !path.is_file() {
            return HashSet::new();
        }
        let read = || -> rusqlite::Result<HashSet<String>> {
            let conn = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            let _ = conn.busy_timeout(std::time::Duration::from_secs(5));
            let mut stmt = conn.prepare("SELECT id FROM threads WHERE archived = 1")?;
            let ids = stmt
                .query_map([], |row| row.get::<_, String>(0))?
                .filter_map(|r| r.ok())
                .collect();
            Ok(ids)
        };
        read().unwrap_or_default()
    }

    fn rollout_index(&self) -> HashMap<String, PathBuf> {
        let mut ranked: HashMap<String, (i32, u64, PathBuf)> = HashMap::new();
        let re = Regex::new(r"([0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12})$").unwrap();

        for (prio, root) in [
            (2, self.codex_home.join("sessions")),
            (1, self.codex_home.join("archived_sessions")),
        ] {
            if !root.is_dir() {
                continue;
            }
            Self::traverse_rollouts(&root, prio, &re, &mut ranked);
        }

        ranked.into_iter().map(|(k, (_, _, p))| (k, p)).collect()
    }

    fn traverse_rollouts(
        dir: &Path,
        prio: i32,
        re: &Regex,
        ranked: &mut HashMap<String, (i32, u64, PathBuf)>,
    ) {
        if let Ok(entries) = fs::read_dir(dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_dir() {
                    Self::traverse_rollouts(&p, prio, re, ranked);
                } else if p.is_file() {
                    let file_name = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
                    if file_name.starts_with("rollout-") && file_name.ends_with(".jsonl") {
                        let stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or("");
                        if let Some(caps) = re.captures(stem) {
                            let thread_id = caps.get(1).unwrap().as_str().to_string();
                            let mtime = entry.metadata()
                                .and_then(|m| m.modified())
                                .ok()
                                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                                .map(|d| d.as_secs())
                                .unwrap_or(0);

                            let candidate = (prio, mtime, p);
                            let replace = match ranked.get(&thread_id) {
                                Some(existing) => (candidate.0, candidate.1) > (existing.0, existing.1),
                                None => true,
                            };
                            if replace {
                                ranked.insert(thread_id, candidate);
                            }
                        }
                    }
                }
            }
        }
    }

    fn state_index_paths(&self) -> Vec<(String, PathBuf)> {
        let mut paths = Vec::new();
        let current = self.codex_home.join("state_5.sqlite");
        if current.is_file() {
            paths.push(("当前 Codex".to_string(), current));
        }

        let backup_root = self.codex_home.join("backups_state").join("provider-sync");
        if let Ok(entries) = fs::read_dir(&backup_root) {
            for entry in entries.flatten() {
                let db_path = entry.path().join("db").join("state_5.sqlite");
                if db_path.is_file() {
                    let folder_name = entry.file_name().to_string_lossy().to_string();
                    paths.push((format!("切换备份 {}", folder_name), db_path));
                }
            }
        }
        paths
    }

    fn read_thread_index(path: &Path, include_subagents: bool) -> rusqlite::Result<Vec<ThreadIndexRow>> {
        let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let _ = conn.busy_timeout(std::time::Duration::from_secs(5));
        let mut cols = HashSet::new();
        let mut stmt = conn.prepare("PRAGMA table_info(threads)")?;
        let col_iter = stmt.query_map([], |row| row.get::<_, String>(1))?;
        for c in col_iter.flatten() {
            cols.insert(c);
        }

        let mut conditions = Vec::new();
        if cols.contains("has_user_event") {
            // Desktop sessions may contain response_item messages while this legacy
            // flag remains 0. Their names and first prompts still identify real chats.
            let mut evidence = vec!["has_user_event = 1".to_string()];
            for column in ["name", "title", "first_user_message"] {
                if cols.contains(column) {
                    evidence.push(format!("TRIM(COALESCE({}, '')) <> ''", column));
                }
            }
            conditions.push(format!("({})", evidence.join(" OR ")));
        }
        if !include_subagents {
            if cols.contains("thread_source") {
                conditions.push("COALESCE(thread_source, '') <> 'subagent'".to_string());
            }
            if cols.contains("source") {
                conditions.push("source NOT LIKE '{\"subagent\"%'".to_string());
            }
        }

        let where_clause = if conditions.is_empty() {
            String::new()
        } else {
            format!("WHERE {}", conditions.join(" AND "))
        };

        let col_sql = |name: &str| -> String {
            if cols.contains(name) {
                name.to_string()
            } else {
                format!("NULL AS {}", name)
            }
        };

        let sql = format!(
            "SELECT id, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}
             FROM threads {}",
            col_sql("rollout_path"),
            col_sql("updated_at"),
            col_sql("updated_at_ms"),
            col_sql("model_provider"),
            col_sql("title"),
            col_sql("first_user_message"),
            col_sql("name"),
            col_sql("archived"),
            col_sql("model"),
            col_sql("cwd"),
            where_clause
        );

        // Codex stores times as INTEGER epoch values; older builds used other storage
        // classes, so every column is read as a dynamic value.
        let mut qstmt = conn.prepare(&sql)?;
        let rows = qstmt.query_map([], |row| {
            let text = |idx: usize| -> rusqlite::Result<Option<String>> {
                Ok(text_from_value(&row.get::<_, Value>(idx)?))
            };
            let id = text(0)?.unwrap_or_default();
            let updated_at = timestamp_from_value(&row.get::<_, Value>(3)?)
                .or(timestamp_from_value(&row.get::<_, Value>(2)?))
                .unwrap_or_default();
            let archived = match row.get::<_, Value>(8)? {
                Value::Integer(i) => i != 0,
                Value::Text(s) => s == "1" || s.eq_ignore_ascii_case("true"),
                _ => false,
            };
            let display_name = first_non_empty([text(7)?]);

            Ok(ThreadIndexRow {
                id,
                rollout_path: text(1)?,
                updated_at,
                model_provider: text(4)?,
                title_is_name: display_name.is_some(),
                title: first_non_empty([display_name, text(5)?, text(6)?])
                    .unwrap_or_else(|| "Codex 会话".to_string()),
                archived,
                model: text(9)?,
                cwd: text(10)?,
            })
        })?;

        Ok(rows
            .filter_map(|r| r.ok())
            .filter(|r| !r.id.is_empty())
            .collect())
    }

    fn read_catalog_index(path: &Path) -> rusqlite::Result<Vec<ThreadIndexRow>> {
        let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let _ = conn.busy_timeout(std::time::Duration::from_secs(5));
        let mut cols = HashSet::new();
        {
            let mut info = conn.prepare("PRAGMA table_info(local_thread_catalog)")?;
            for c in info.query_map([], |row| row.get::<_, String>(1))?.flatten() {
                cols.insert(c);
            }
        }
        let mut conditions = Vec::new();
        if cols.contains("host_id") {
            conditions.push("host_id = 'local'");
        }
        if cols.contains("missing_candidate") {
            conditions.push("COALESCE(missing_candidate, 0) = 0");
        }
        if cols.contains("thread_source") {
            conditions.push("COALESCE(thread_source, '') <> 'subagent'");
        }
        let where_clause = if conditions.is_empty() {
            String::new()
        } else {
            format!("WHERE {}", conditions.join(" AND "))
        };
        let col = |name: &str| {
            if cols.contains(name) {
                name.to_string()
            } else {
                format!("NULL AS {}", name)
            }
        };
        let sql = format!(
            "SELECT thread_id, {}, {}, {}, {} FROM local_thread_catalog {}",
            col("source_updated_at"),
            col("model_provider"),
            col("display_title"),
            col("cwd"),
            where_clause
        );
        let mut stmt = conn.prepare(&sql)?;

        let rows = stmt.query_map([], |row| {
            let text = |idx: usize| -> rusqlite::Result<Option<String>> {
                Ok(text_from_value(&row.get::<_, Value>(idx)?))
            };
            Ok(ThreadIndexRow {
                id: text(0)?.unwrap_or_default(),
                rollout_path: None,
                updated_at: timestamp_from_value(&row.get::<_, Value>(1)?).unwrap_or_default(),
                model_provider: text(2)?,
                title: first_non_empty([text(3)?]).unwrap_or_else(|| "Codex 会话".to_string()),
                title_is_name: true,
                archived: false,
                model: None,
                cwd: text(4)?,
            })
        })?;

        Ok(rows
            .filter_map(|r| r.ok())
            .filter(|r| !r.id.is_empty())
            .collect())
    }
}

const HISTORY_ID_PREFIX: &str = "item:";

/// Codex archives older rollouts as Zstandard-compressed `.jsonl.zst` files; those
/// cannot be parsed as plain JSONL and should fall back to `thread_history_N.sqlite`.
fn is_plain_rollout_jsonl(path: &Path) -> bool {
    path.is_file()
        && path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("jsonl"))
            .unwrap_or(false)
}

/// Rollout lines start with `{"timestamp":…,"type":…,"payload":{"type":"<kind>"`.
/// Tool output lines can be megabytes long, so lines whose payload kind cannot hold
/// dialogue text are skipped without parsing. Unknown layouts are always parsed.
fn rollout_line_may_hold_message(bytes: &[u8]) -> bool {
    const MARKER: &str = "\"payload\":{\"type\":\"";
    const ITEM_MARKER: &str = "\"item\":{\"type\":\"";
    let head = &bytes[..bytes.len().min(512)];
    let head = match std::str::from_utf8(head) {
        Ok(text) => text,
        Err(e) => std::str::from_utf8(&head[..e.valid_up_to()]).unwrap_or(""),
    };
    match head.find(MARKER) {
        Some(idx) => {
            let after_kind = &head[idx + MARKER.len()..];
            let kind = after_kind.split('"').next().unwrap_or("");
            match kind {
                "user_message" | "agent_message" | "message" => true,
                "item_completed" => match after_kind.find(ITEM_MARKER) {
                    Some(item_idx) => {
                        let item_kind = after_kind[item_idx + ITEM_MARKER.len()..]
                            .split('"')
                            .next()
                            .unwrap_or("");
                        matches!(item_kind, "UserMessage" | "AgentMessage")
                    }
                    None => true,
                },
                _ => false,
            }
        }
        None => true,
    }
}

fn has_history_messages(conn: &Connection, thread_id: &str) -> bool {
    conn.query_row(
        "SELECT 1 FROM thread_items
         WHERE thread_id = ?1 AND item_type IN ('userMessage', 'agentMessage') LIMIT 1",
        [thread_id],
        |_| Ok(()),
    )
    .is_ok()
}

/// The text a user typed, without context blocks Codex adds to the prompt.
/// Attachments are listed before a `## My request` heading.
fn user_request_text(text: &str) -> Option<String> {
    let trimmed = text.trim();
    if trimmed.is_empty()
        || [
            "<in-app-browser-context",
            "<environment_context",
            "<user_instructions",
            "<external_codex_apps_open_page",
            "<skill",
            "# AGENTS.md instructions",
        ]
        .iter()
        .any(|tag| trimmed.starts_with(tag))
    {
        return None;
    }
    if trimmed.starts_with("# Files mentioned by the user") {
        let mut lines = trimmed.lines();
        if lines.any(|l| l.trim_start().starts_with("## My request")) {
            let request = lines.collect::<Vec<_>>().join("\n").trim().to_string();
            return Some(request).filter(|r| !r.is_empty());
        }
    }
    Some(trimmed.to_string())
}

fn extract_user_content_text(content: Option<&serde_json::Value>) -> String {
    match content {
        Some(serde_json::Value::String(s)) => user_request_text(s).unwrap_or_default(),
        Some(serde_json::Value::Array(blocks)) => blocks
            .iter()
            .filter_map(|b| b.get("text").and_then(|t| t.as_str()))
            .filter_map(user_request_text)
            .collect::<Vec<_>>()
            .join("\n\n"),
        _ => String::new(),
    }
}

struct ThreadIndexRow {
    id: String,
    rollout_path: Option<String>,
    updated_at: String,
    model_provider: Option<String>,
    title: String,
    title_is_name: bool,
    archived: bool,
    model: Option<String>,
    cwd: Option<String>,
}

struct MergedCandidate {
    thread_id: String,
    title: String,
    rollout_path: Option<PathBuf>,
    project_path: Option<String>,
    model: Option<String>,
    providers: HashSet<String>,
    updated_at: String,
    archived: bool,
    sources: HashSet<String>,
}

struct EventRow {
    role: String,
    content: String,
    external_id: String,
    created_at: Option<String>,
}

fn select_visible_events(rows: Vec<EventRow>) -> Vec<ImportedMessagePayload> {
    let mut result = Vec::new();
    let mut parent: Option<String> = None;

    for r in rows {
        result.push(ImportedMessagePayload {
            role: r.role,
            content: r.content,
            external_id: r.external_id.clone(),
            parent_external_id: parent,
            created_at: r.created_at,
        });
        parent = Some(r.external_id);
    }
    result
}

fn extract_response_text(content: Option<&serde_json::Value>) -> String {
    match content {
        Some(serde_json::Value::String(s)) => s.clone(),
        Some(serde_json::Value::Array(arr)) => {
            let mut parts = Vec::new();
            for item in arr {
                if let Some(s) = item.get("text").and_then(|t| t.as_str()) {
                    parts.push(s);
                }
            }
            parts.join("\n")
        }
        _ => String::new(),
    }
}

struct RolloutMeta {
    title: String,
    cwd: Option<String>,
    model: Option<String>,
    model_provider: Option<String>,
    updated_at: String,
    archived: bool,
}

fn read_rollout_metadata(path: &Path, thread_id: &str) -> Option<RolloutMeta> {
    let file = File::open(path).ok()?;
    let reader = BufReader::new(file);

    let mtime = fs::metadata(path).ok()
        .and_then(|m| m.modified().ok())
        .map(|t| DateTime::<Utc>::from(t).to_rfc3339())
        .unwrap_or_default();

    let mut cwd = None;
    let mut model = None;
    let mut model_provider = None;
    let mut title = None;

    for (idx, line_res) in reader.lines().enumerate() {
        if idx >= 500 {
            break;
        }
        let line = match line_res {
            Ok(l) => l,
            Err(_) => continue,
        };
        let item: serde_json::Value = match serde_json::from_str(&line) {
            Ok(v) => v,
            Err(_) => continue,
        };

        let item_type = item.get("type").and_then(|t| t.as_str()).unwrap_or("");
        let payload = match item.get("payload") {
            Some(p) if p.is_object() => p,
            _ => continue,
        };

        if item_type == "session_meta" {
            // Subagents and automatic reviews (`guardian_review`) record their parent in
            // `source.subagent`; they never appear in the Codex sidebar.
            let thread_source = payload.get("thread_source").and_then(|s| s.as_str()).unwrap_or("");
            let spawned = payload
                .get("source")
                .map(|s| s.get("subagent").is_some())
                .unwrap_or(false);
            if thread_source == "subagent" || thread_source == "guardian_review" || spawned {
                return None;
            }
            cwd = payload.get("cwd").and_then(|c| c.as_str()).map(|s| s.to_string());
            model_provider = payload.get("model_provider").and_then(|m| m.as_str()).map(|s| s.to_string());
        } else if item_type == "turn_context" {
            if let Some(m) = payload.get("model").and_then(|s| s.as_str()) {
                model = Some(m.to_string());
            }
        } else if title.is_none() {
            let request = if item_type == "event_msg"
                && payload.get("type").and_then(|t| t.as_str()) == Some("user_message")
            {
                payload
                    .get("message")
                    .and_then(|m| m.as_str())
                    .and_then(user_request_text)
            } else if item_type == "event_msg"
                && payload.get("type").and_then(|t| t.as_str()) == Some("item_completed")
            {
                payload
                    .get("item")
                    .filter(|it| it.get("type").and_then(|t| t.as_str()) == Some("UserMessage"))
                    .and_then(|it| {
                        let text = extract_user_content_text(it.get("content"));
                        (!text.is_empty()).then_some(text)
                    })
            } else if item_type == "response_item"
                && payload.get("type").and_then(|t| t.as_str()) == Some("message")
                && payload.get("role").and_then(|r| r.as_str()) == Some("user")
            {
                // Context and the actual request may be separate content blocks.
                payload
                    .get("content")
                    .and_then(|c| c.as_array())
                    .and_then(|blocks| {
                        blocks
                            .iter()
                            .filter_map(|b| b.get("text").and_then(|v| v.as_str()))
                            .find_map(user_request_text)
                    })
            } else {
                None
            };
            if let Some(request) = request {
                let cleaned = clean_title(&request, thread_id);
                if cleaned != "Codex 会话" {
                    title = Some(cleaned);
                }
            }
        }

        if cwd.is_some() && title.is_some() && model.is_some() {
            break;
        }
    }

    Some(RolloutMeta {
        title: title.unwrap_or_else(|| "Codex 会话".to_string()),
        cwd,
        model,
        model_provider,
        updated_at: mtime,
        archived: false,
    })
}

fn clean_title(val: &str, thread_id: &str) -> String {
    let trimmed = val.trim();
    if trimmed.is_empty() || trimmed == thread_id {
        return "Codex 会话".to_string();
    }
    trimmed.chars().take(80).collect()
}

fn normalize_recency(val: &str) -> String {
    normalize_timestamp(val)
}

/// The Codex sidebar's projects and the threads it lists.
#[derive(Default)]
struct SidebarState {
    /// False when Codex keeps no project state: the file is missing or unreadable,
    /// or an older Codex build wrote it.
    available: bool,
    /// Which file provided the sidebar state (`.codex-global-state.sqlite` or `.json`).
    source_label: Option<String>,
    /// In sidebar order.
    projects: Vec<CodexProject>,
    /// Thread ID → local project ID.
    assignments: HashMap<String, String>,
    /// Threads listed among the chats outside any project.
    chats: HashSet<String>,
}

impl SidebarState {
    fn project(&self, thread_id: &str) -> Option<&CodexProject> {
        let project_id = self.assignments.get(thread_id)?;
        self.projects.iter().find(|p| p.project_id == *project_id)
    }

    /// Codex lists a thread under its assigned project, or among the chats, unless
    /// the thread is archived. A thread that is only in a project's folder is not
    /// listed under that project.
    fn placement(&self, thread_id: &str, archived: &HashSet<String>) -> CodexPlacement {
        if !archived.contains(thread_id) {
            if let Some(project) = self.project(thread_id) {
                return CodexPlacement {
                    scope: CodexScope::Project,
                    project_id: Some(project.project_id.clone()),
                };
            }
            if self.chats.contains(thread_id) {
                return CodexPlacement {
                    scope: CodexScope::Chat,
                    project_id: None,
                };
            }
        }
        CodexPlacement {
            scope: CodexScope::Hidden,
            project_id: None,
        }
    }
}

fn file_mtime(path: &Path) -> Option<std::time::SystemTime> {
    fs::metadata(path).ok()?.modified().ok()
}

fn sqlite_file_mtime(path: &Path) -> Option<std::time::SystemTime> {
    let mut latest = file_mtime(path);
    let mut wal_os = path.as_os_str().to_os_string();
    wal_os.push("-wal");
    if let Some(wal_t) = file_mtime(Path::new(&wal_os)) {
        latest = Some(match latest {
            Some(t) if t >= wal_t => t,
            _ => wal_t,
        });
    }
    latest
}

fn strip_win_extended_prefix(path: &str) -> String {
    let trimmed = path.trim();
    trimmed
        .strip_prefix(r"\\?\UNC\")
        .map(|rest| format!(r"\\{}", rest))
        .or_else(|| trimmed.strip_prefix(r"\\?\").map(str::to_string))
        .unwrap_or_else(|| trimmed.to_string())
}

fn parse_sidebar_payload(payload: &serde_json::Value) -> SidebarState {
    let mut projects_by_id = HashMap::new();
    if let Some(raw_projects) = payload.get("local-projects").and_then(|p| p.as_object()) {
        for (project_id, raw_proj) in raw_projects {
            if let Some(roots) = raw_proj.get("rootPaths").and_then(|r| r.as_array()) {
                let root_paths: Vec<String> = roots
                    .iter()
                    .filter_map(|v| v.as_str().map(strip_win_extended_prefix))
                    .filter(|s| !s.is_empty())
                    .collect();
                if root_paths.is_empty() {
                    continue;
                }
                let name = raw_proj
                    .get("name")
                    .and_then(|n| n.as_str())
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| {
                        Path::new(&root_paths[0])
                            .file_name()
                            .map(|f| f.to_string_lossy().to_string())
                            .unwrap_or_default()
                    });
                projects_by_id.insert(
                    project_id.clone(),
                    CodexProject {
                        project_id: project_id.clone(),
                        name,
                        root_paths,
                    },
                );
            }
        }
    }

    let mut ordered_ids = Vec::new();
    if let Some(raw_order) = payload.get("project-order").and_then(|o| o.as_array()) {
        for v in raw_order {
            if let Some(s) = v.as_str() {
                ordered_ids.push(s.to_string());
            }
        }
    }
    for pid in projects_by_id.keys() {
        if !ordered_ids.contains(pid) {
            ordered_ids.push(pid.clone());
        }
    }

    let mut projects = Vec::new();
    for pid in ordered_ids {
        if let Some(proj) = projects_by_id.remove(&pid) {
            projects.push(proj);
        }
    }

    let mut assignments = HashMap::new();
    if let Some(raw_assign) = payload
        .get("thread-project-assignments")
        .and_then(|a| a.as_object())
    {
        for (tid, assign) in raw_assign {
            if assign.get("projectKind").and_then(|k| k.as_str()) == Some("local") {
                if let Some(pid) = assign.get("projectId").and_then(|p| p.as_str()) {
                    assignments.insert(tid.clone(), pid.to_string());
                }
            }
        }
    }

    let chats = payload
        .get("projectless-thread-ids")
        .and_then(|c| c.as_array())
        .map(|ids| {
            ids.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();

    SidebarState {
        // Older Codex builds list workspace folders instead of projects.
        available: payload.get("local-projects").is_some(),
        source_label: None,
        projects,
        assignments,
        chats,
    }
}

fn normalize_path_for_prefix(path: &str) -> String {
    strip_win_extended_prefix(path)
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_lowercase()
}

fn resolve_project_path(
    thread_id: &str,
    cwd: Option<&str>,
    sidebar: &SidebarState,
) -> Option<String> {
    if let Some(proj) = sidebar.project(thread_id) {
        return Some(strip_win_extended_prefix(proj.primary_path()));
    }

    if let Some(c) = cwd {
        let clean_c = strip_win_extended_prefix(c);
        if clean_c.is_empty() {
            return None;
        }
        let norm_c = normalize_path_for_prefix(&clean_c);
        // Prefer the most specific (longest) matching project root so a parent
        // workspace (e.g. `D:\work`) never swallows a nested project (`D:\work\app`).
        let mut best_match: Option<(usize, &str)> = None;
        for proj in &sidebar.projects {
            for root in &proj.root_paths {
                let norm_root = normalize_path_for_prefix(root);
                if norm_root.is_empty() {
                    continue;
                }
                if norm_c == norm_root || norm_c.starts_with(&format!("{}/", norm_root)) {
                    let score = norm_root.len();
                    if best_match.map(|(best, _)| score > best).unwrap_or(true) {
                        best_match = Some((score, proj.primary_path()));
                    }
                }
            }
        }
        if let Some((_, primary)) = best_match {
            return Some(strip_win_extended_prefix(primary));
        }
        return Some(clean_c);
    }

    None
}
