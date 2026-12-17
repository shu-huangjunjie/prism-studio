use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::domain::{Conversation, MessageRole};
use crate::persistence::{Database, ImportedMessagePayload, Repository};
use crate::util::sanitize_file_name;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MachineArchiveOptions {
    pub target_dir: String,
    #[serde(default = "default_archive_format")]
    pub format: String, // "both" | "markdown" | "json"
    #[serde(default = "default_true")]
    pub include_archived: bool,
    #[serde(default)]
    pub machine_name: Option<String>,
    #[serde(default)]
    pub group_by_machine_dir: bool,
    #[serde(default)]
    pub pull_before_export: bool,
    #[serde(default)]
    pub clean_existing: bool,
}

fn default_archive_format() -> String {
    "both".to_string()
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArchiveWorkspaceConversation {
    pub id: String,
    pub title: String,
    pub harness: String,
    pub project_folder: String,
    pub project_path: Option<String>,
    pub message_count: usize,
    pub updated_at: String,
    pub markdown_path: Option<String>,
    pub abs_markdown_path: Option<String>,
    pub json_path: Option<String>,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArchiveWorkspaceGroup {
    pub machine_name: String,
    pub workspace_name: String,
    pub project_path: Option<String>,
    pub workspace_dir: String,
    pub conversation_count: usize,
    pub total_messages: usize,
    pub conversations: Vec<ArchiveWorkspaceConversation>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArchiveBrowseResult {
    pub archive_root: String,
    pub machines: Vec<String>,
    pub workspaces: Vec<ArchiveWorkspaceGroup>,
    pub total_conversations: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MachineArchiveResult {
    pub archive_root: String,
    #[serde(default)]
    pub repo_root: String,
    pub machine_name: String,
    pub exported_at: String,
    pub total_conversations: usize,
    pub total_messages: usize,
    pub counts_by_source: BTreeMap<String, usize>,
    #[serde(default)]
    pub workspace_counts: BTreeMap<String, usize>,
    pub written_files: usize,
    pub unchanged_files: usize,
    pub is_git_repo: bool,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MachineArchiveImportResult {
    pub archive_root: String,
    pub scanned_files: usize,
    pub conversation_count: usize,
    pub new_conversation_count: usize,
    pub message_count: usize,
    pub skipped_count: usize,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArchivedFolderStatus {
    pub folder_path: String,
    pub default_folder_path: String,
    pub is_custom: bool,
    pub archived_count: usize,
    pub written_files: usize,
    pub removed_files: usize,
    pub counts_by_source: BTreeMap<String, usize>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct ArchivedFolderIndex {
    format_version: u32,
    managed_files: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ArchiveManifestEntry {
    id: String,
    title: String,
    source_kind: String,
    harness: String,
    project_path: Option<String>,
    project_folder: String,
    archived: bool,
    message_count: usize,
    created_at: String,
    updated_at: String,
    markdown_path: Option<String>,
    json_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ArchiveManifest {
    format_version: u32,
    generator: String,
    machine_name: String,
    exported_at: String,
    total_conversations: usize,
    total_messages: usize,
    counts_by_source: BTreeMap<String, usize>,
    conversations: Vec<ArchiveManifestEntry>,
}

pub fn detect_machine_name() -> String {
    for var in ["COMPUTERNAME", "HOSTNAME"] {
        if let Ok(val) = std::env::var(var) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    "local-machine".to_string()
}

fn canonical_harness_bucket(source_kind: &str) -> &'static str {
    match source_kind {
        "antigravity" => "antigravity",
        "claude" => "claude",
        "t3code" => "t3code",
        "codex" | "codex_main" | "codex_rollout" => "codex",
        _ => "codex",
    }
}

fn harness_display_name(bucket: &str) -> &'static str {
    match bucket {
        "codex" => "Codex",
        "antigravity" => "Antigravity",
        "claude" => "Claude Code",
        "t3code" => "T3 Code",
        _ => "Other",
    }
}

fn project_folder_slug(project_path: Option<&str>) -> String {
    let Some(raw) = project_path.map(|s| s.trim()).filter(|s| !s.is_empty()) else {
        return "_uncategorized".to_string();
    };
    let normalized = raw.replace('/', "\\");
    let trimmed = normalized.trim_end_matches('\\');
    let base = trimmed
        .rsplit('\\')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(trimmed);
    let clean = sanitize_file_name(base, "_uncategorized");
    clean.chars().take(60).collect()
}

fn short_stable_id(id: &str) -> String {
    let alnum: String = id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(8)
        .collect();
    if alnum.is_empty() {
        "00000000".to_string()
    } else {
        alnum.to_lowercase()
    }
}

fn write_if_changed(path: &Path, content: &[u8]) -> Result<bool, String> {
    if let Ok(existing) = fs::read(path) {
        if existing == content {
            return Ok(false);
        }
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目录失败：{}", e))?;
    }
    fs::write(path, content).map_err(|e| format!("写入文件失败：{}", e))?;
    Ok(true)
}

fn percent_encode_segment(segment: &str) -> String {
    let mut out = String::with_capacity(segment.len());
    for b in segment.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

fn encode_markdown_link_path(rel_slash: &str) -> String {
    rel_slash
        .split('/')
        .map(percent_encode_segment)
        .collect::<Vec<_>>()
        .join("/")
}

fn escape_md_table_cell(text: &str) -> String {
    text.replace('|', "\\|")
        .replace('\r', " ")
        .replace('\n', " ")
}

fn find_nearest_git_dir(start: &Path) -> bool {
    let mut cur = Some(start);
    while let Some(dir) = cur {
        if dir.join(".git").exists() {
            return true;
        }
        cur = dir.parent();
    }
    false
}

fn collect_json_files_recursive(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_json_files_recursive(&path, out);
        } else if path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("json"))
            .unwrap_or(false)
        {
            out.push(path);
        }
    }
}

pub struct DataService<'a> {
    db: &'a Database,
}

impl<'a> DataService<'a> {
    pub fn new(db: &'a Database) -> Self {
        Self { db }
    }

    pub fn backup(&self) -> Result<PathBuf, String> {
        self.db.backup(None).map_err(|e| format!("备份失败：{}", e))
    }

    pub fn export_json(&self, conversation_id: &str, destination: &Path) -> Result<(), String> {
        let repo = Repository::new(self.db);
        let data = repo
            .export_conversation(conversation_id)
            .map_err(|e| format!("导出数据读取失败：{}", e))?;

        let json_str = serde_json::to_string_pretty(&data)
            .map_err(|e| format!("序列化 JSON 失败：{}", e))?;

        fs::write(destination, json_str).map_err(|e| format!("写入文件失败：{}", e))?;
        Ok(())
    }

    pub fn render_conversation_markdown(
        &self,
        conversation_id: &str,
    ) -> Result<(crate::domain::Conversation, String), String> {
        let repo = Repository::new(self.db);
        let conv = repo
            .get_conversation(conversation_id)
            .map_err(|e| format!("读取会话失败：{}", e))?
            .ok_or_else(|| "会话不存在".to_string())?;

        let msgs = repo
            .load_active_path_or_chronological(conversation_id)
            .map_err(|e| format!("读取消息失败：{}", e))?;

        let mut lines = Vec::new();
        lines.push(format!("# {}", conv.title));
        lines.push(String::new());
        let source_label = match conv.source_kind.as_str() {
            "antigravity" => "Antigravity",
            "claude" => "Claude",
            "t3code" => "T3 Code",
            "codex_main" | "codex" => "Codex",
            other => other,
        };
        lines.push(format!("> 来源客户端：{}", source_label));
        lines.push(format!(
            "> 创建时间：{}",
            conv.created_at
                .with_timezone(&chrono::Local)
                .format("%Y-%m-%d %H:%M:%S")
        ));
        lines.push(format!(
            "> 更新时间：{}",
            conv.updated_at
                .with_timezone(&chrono::Local)
                .format("%Y-%m-%d %H:%M:%S")
        ));
        if let Some(ref proj) = conv.project_path {
            lines.push(format!("> 项目目录：`{}`", proj));
        }
        lines.push(String::new());

        if !conv.system_prompt.is_empty() {
            lines.push("## System".to_string());
            lines.push(String::new());
            lines.push(conv.system_prompt.clone());
            lines.push(String::new());
        }

        for (idx, msg) in msgs.into_iter().enumerate() {
            let role_name = match msg.role {
                MessageRole::System => "System",
                MessageRole::Developer => "Developer",
                MessageRole::User => "User",
                MessageRole::Assistant => "Assistant",
            };
            lines.push(format!("## {}. {}", idx + 1, role_name));
            lines.push(String::new());
            lines.push(msg.content);
            lines.push(String::new());
        }

        Ok((conv, lines.join("\n")))
    }

    pub fn export_markdown(&self, conversation_id: &str, destination: &Path) -> Result<(), String> {
        let (_conv, markdown) = self.render_conversation_markdown(conversation_id)?;
        fs::write(destination, markdown).map_err(|e| format!("写入 Markdown 失败：{}", e))?;
        Ok(())
    }

    pub fn batch_export_markdown(
        &self,
        conversation_ids: &[String],
        target_dir: &Path,
    ) -> Result<usize, String> {
        if !target_dir.exists() {
            fs::create_dir_all(target_dir).map_err(|e| format!("创建目标目录失败：{}", e))?;
        }

        let repo = Repository::new(self.db);
        let mut count = 0;
        let mut used_filenames = std::collections::HashSet::new();
        let mut failures = Vec::new();

        for cid in conversation_ids {
            let conv = match repo.get_conversation(cid) {
                Ok(Some(c)) => c,
                _ => continue,
            };

            let base_name = sanitize_file_name(&conv.title, "conversation");

            let mut final_name = format!("{}.md", base_name);
            let mut suffix = 1;
            while used_filenames.contains(&final_name.to_lowercase())
                || target_dir.join(&final_name).exists()
            {
                final_name = format!("{} ({}).md", base_name, suffix);
                suffix += 1;
            }
            used_filenames.insert(final_name.to_lowercase());

            let dest = target_dir.join(&final_name);
            match self.export_markdown(cid, &dest) {
                Ok(()) => count += 1,
                Err(e) => failures.push(format!("{}：{}", conv.title, e)),
            }
        }

        if count == 0 && !failures.is_empty() {
            return Err(format!("导出失败：{}", failures.join("；")));
        }
        Ok(count)
    }

    /// Renders a self-contained handoff-ready Markdown conversation file suitable for
    /// reading on GitHub or copying directly into any AI harness (Codex / Antigravity /
    /// Claude Code / T3 Code) to continue development seamlessly.
    fn render_archive_handoff_markdown(
        conv: &Conversation,
        msgs: &[crate::domain::CanonicalMessage],
        machine_name: &str,
        harness_bucket: &str,
    ) -> String {
        let mut lines = Vec::new();
        lines.push(format!("# {}", conv.title));
        lines.push(String::new());
        lines.push(
            "> **对话接力包（Context Handoff）** — 可直接将本 Markdown 文件发送给 Codex / Antigravity / Claude Code / T3 Code，请先阅读以下历史对话上下文，再延续原工作继续推进。".to_string(),
        );
        lines.push(format!("> - **来源机器**：`{}`", machine_name));
        lines.push(format!(
            "> - **来源 Harness**：{}",
            harness_display_name(harness_bucket)
        ));
        if let Some(ref proj) = conv.project_path {
            if !proj.trim().is_empty() {
                lines.push(format!("> - **工作目录**：`{}`", proj));
            }
        }
        lines.push(format!("> - **消息数量**：{} 条", msgs.len()));
        lines.push(format!(
            "> - **创建时间**：{}",
            conv.created_at
                .with_timezone(&chrono::Local)
                .format("%Y-%m-%d %H:%M:%S")
        ));
        lines.push(format!(
            "> - **更新时间**：{}",
            conv.updated_at
                .with_timezone(&chrono::Local)
                .format("%Y-%m-%d %H:%M:%S")
        ));
        lines.push(String::new());
        lines.push("---".to_string());
        lines.push(String::new());

        if !conv.system_prompt.is_empty() {
            lines.push("## System".to_string());
            lines.push(String::new());
            lines.push(conv.system_prompt.clone());
            lines.push(String::new());
        }

        for (idx, msg) in msgs.iter().enumerate() {
            let role_name = match msg.role {
                MessageRole::System => "System",
                MessageRole::Developer => "Developer",
                MessageRole::User => "User",
                MessageRole::Assistant => "Assistant",
            };
            lines.push(format!("## {}. {}", idx + 1, role_name));
            lines.push(String::new());
            lines.push(msg.content.clone());
            lines.push(String::new());
        }

        lines.join("\n")
    }

    /// Exports all conversations on this machine into a workspace-first GitHub-friendly layout:
    /// - `workspaces/<workspace>/README.md` & `[Harness] <title>__<id>.md` (clean per-project Markdown ready for 1-file handoff)
    /// - `database/<harness>/<workspace>/<title>__<id>.json` (lossless structured JSON for full DB clone & restore)
    /// - `README.md`, `manifest.json`, `.gitignore` (plus top-level multi-machine `README.md` when grouped by machine).
    pub fn export_machine_archive(
        &self,
        options: &MachineArchiveOptions,
    ) -> Result<MachineArchiveResult, String> {
        let raw_dir = options.target_dir.trim();
        if raw_dir.is_empty() {
            return Err("请选择导出目录".to_string());
        }
        let base_dir = PathBuf::from(crate::util::normalize_windows_path(raw_dir));
        if options.clean_existing && base_dir.is_dir() {
            // Safely remove only PrismStudio-managed archive entries while preserving `.git` and `.gitignore`.
            for name in ["machines", "workspaces", "archived", "database", "conversations"] {
                let p = base_dir.join(name);
                if p.is_dir() {
                    let _ = fs::remove_dir_all(&p);
                }
            }
            for fname in ["manifest.json", "README.md"] {
                let p = base_dir.join(fname);
                if p.is_file() {
                    let _ = fs::remove_file(&p);
                }
            }
        } else if options.pull_before_export {
            super::archive_git::pull_existing_repo_quietly(&base_dir);
        }
        let machine_name = options
            .machine_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(detect_machine_name);

        let archive_root = if options.group_by_machine_dir {
            let safe_machine = sanitize_file_name(&machine_name, "local-machine");
            base_dir.join("machines").join(safe_machine)
        } else {
            base_dir.clone()
        };

        fs::create_dir_all(&archive_root)
            .map_err(|e| format!("创建归档目录失败（{}）：{}", archive_root.display(), e))?;

        // Cleanly migrate earlier PrismStudio archive layouts (`format_version < 4`)
        // to v4 (`workspaces/<harness>/<workspace>/*.md` + `database/<harness>/<workspace>/*.json`)
        let manifest_path = archive_root.join("manifest.json");
        if manifest_path.is_file() {
            if let Ok(raw_manifest) = fs::read_to_string(&manifest_path) {
                if let Ok(old_val) = serde_json::from_str::<serde_json::Value>(&raw_manifest) {
                    let old_ver = old_val.get("format_version").and_then(|v| v.as_u64()).unwrap_or(0);
                    let is_prism = old_val
                        .get("generator")
                        .and_then(|v| v.as_str())
                        .map(|g| g.contains("PrismStudio"))
                        .unwrap_or(false);
                    if is_prism && old_ver > 0 && old_ver < 4 {
                        let legacy_convs = archive_root.join("conversations");
                        if legacy_convs.is_dir() {
                            let _ = fs::remove_dir_all(&legacy_convs);
                        }
                        if old_ver >= 2 {
                            let old_ws = archive_root.join("workspaces");
                            if old_ws.is_dir() {
                                let _ = fs::remove_dir_all(&old_ws);
                            }
                        }
                    }
                }
            }
        }

        let write_md = options.format != "json";
        let write_json = options.format != "markdown";

        let repo = Repository::new(self.db);
        let mut all_convs: Vec<Conversation> = repo
            .list_conversations(false, None)
            .map_err(|e| format!("读取会话列表失败：{}", e))?;
        if options.include_archived {
            let archived_convs = repo
                .list_conversations(true, None)
                .map_err(|e| format!("读取归档会话列表失败：{}", e))?;
            all_convs.extend(archived_convs);
        }
        // Deterministic ordering: group by workspace folder first, then newest updated first
        all_convs.sort_by(|a, b| {
            project_folder_slug(a.project_path.as_deref())
                .to_lowercase()
                .cmp(&project_folder_slug(b.project_path.as_deref()).to_lowercase())
                .then_with(|| b.updated_at.cmp(&a.updated_at))
                .then_with(|| canonical_harness_bucket(&a.source_kind).cmp(canonical_harness_bucket(&b.source_kind)))
                .then_with(|| a.id.cmp(&b.id))
        });

        let mut counts_by_source: BTreeMap<String, usize> = BTreeMap::new();
        for key in ["codex", "antigravity", "claude", "t3code"] {
            counts_by_source.insert(key.to_string(), 0);
        }
        let mut workspace_counts: BTreeMap<String, usize> = BTreeMap::new();

        let mut entries: Vec<ArchiveManifestEntry> = Vec::with_capacity(all_convs.len());
        let mut total_messages = 0usize;
        let mut written_files = 0usize;
        let mut unchanged_files = 0usize;
        let mut warnings = Vec::new();
        let mut used_md_keys: HashSet<String> = HashSet::new();
        let mut used_json_keys: HashSet<String> = HashSet::new();

        for conv in &all_convs {
            let bucket = canonical_harness_bucket(&conv.source_kind);
            *counts_by_source.entry(bucket.to_string()).or_insert(0) += 1;

            let project_slug = project_folder_slug(conv.project_path.as_deref());
            *workspace_counts.entry(project_slug.clone()).or_insert(0) += 1;

            let title_slug: String = sanitize_file_name(&conv.title, "conversation")
                .chars()
                .take(64)
                .collect();
            let id_short = short_stable_id(&conv.id);

            let md_root_seg = if conv.archived { "archived" } else { "workspaces" };
            let mut md_stem = format!("{}__{}", title_slug.trim(), id_short);
            let mut md_key =
                format!("{}/{}/{}/{}", md_root_seg, bucket, project_slug, md_stem).to_lowercase();
            let mut dup_idx = 2usize;
            while used_md_keys.contains(&md_key) {
                md_stem = format!("{}__{}_{}", title_slug.trim(), id_short, dup_idx);
                md_key = format!("{}/{}/{}/{}", md_root_seg, bucket, project_slug, md_stem)
                    .to_lowercase();
                dup_idx += 1;
            }
            used_md_keys.insert(md_key);

            // Lossless database JSON filename: `database/[archived/]<harness>/<workspace>/<title>__<id8>.json`
            let mut json_stem = format!("{}__{}", title_slug.trim(), id_short);
            let mut json_key =
                format!("{}/{}/{}/{}", md_root_seg, bucket, project_slug, json_stem).to_lowercase();
            let mut j_dup = 2usize;
            while used_json_keys.contains(&json_key) {
                json_stem = format!("{}__{}_{}", title_slug.trim(), id_short, j_dup);
                json_key = format!("{}/{}/{}/{}", md_root_seg, bucket, project_slug, json_stem)
                    .to_lowercase();
                j_dup += 1;
            }
            used_json_keys.insert(json_key);

            let msgs = match repo.load_active_path_or_chronological(&conv.id) {
                Ok(m) => m,
                Err(e) => {
                    warnings.push(format!("读取「{}」消息失败：{}", conv.title, e));
                    continue;
                }
            };
            let msg_count = msgs.len();
            total_messages += msg_count;

            let mut md_rel_opt = None;
            if write_md {
                let md_text =
                    Self::render_archive_handoff_markdown(conv, &msgs, &machine_name, bucket);
                let rel_md = format!("{}/{}/{}/{}.md", md_root_seg, bucket, project_slug, md_stem);
                let abs_md = archive_root
                    .join(md_root_seg)
                    .join(bucket)
                    .join(&project_slug)
                    .join(format!("{}.md", md_stem));
                match write_if_changed(&abs_md, md_text.as_bytes()) {
                    Ok(true) => written_files += 1,
                    Ok(false) => unchanged_files += 1,
                    Err(e) => warnings.push(format!("写入 {} 失败：{}", rel_md, e)),
                }
                md_rel_opt = Some(rel_md);
            }

            let mut json_rel_opt = None;
            if write_json {
                match repo.export_conversation(&conv.id) {
                    Ok(mut data) => {
                        if let Some(obj) = data.as_object_mut() {
                            obj.insert(
                                "archive_meta".to_string(),
                                serde_json::json!({
                                    "format_version": 4,
                                    "machine_name": machine_name,
                                    "harness": bucket,
                                    "project_folder": project_slug,
                                    "archived": conv.archived,
                                }),
                            );
                        }
                        match serde_json::to_string_pretty(&data) {
                            Ok(json_str) => {
                                let (rel_json, abs_json) = if conv.archived {
                                    (
                                        format!(
                                            "database/archived/{}/{}/{}.json",
                                            bucket, project_slug, json_stem
                                        ),
                                        archive_root
                                            .join("database")
                                            .join("archived")
                                            .join(bucket)
                                            .join(&project_slug)
                                            .join(format!("{}.json", json_stem)),
                                    )
                                } else {
                                    (
                                        format!(
                                            "database/{}/{}/{}.json",
                                            bucket, project_slug, json_stem
                                        ),
                                        archive_root
                                            .join("database")
                                            .join(bucket)
                                            .join(&project_slug)
                                            .join(format!("{}.json", json_stem)),
                                    )
                                };
                                match write_if_changed(&abs_json, json_str.as_bytes()) {
                                    Ok(true) => written_files += 1,
                                    Ok(false) => unchanged_files += 1,
                                    Err(e) => {
                                        warnings.push(format!("写入 {} 失败：{}", rel_json, e))
                                    }
                                }
                                json_rel_opt = Some(rel_json);
                            }
                            Err(e) => warnings.push(format!("序列化「{}」JSON 失败：{}", conv.title, e)),
                        }
                    }
                    Err(e) => warnings.push(format!("导出「{}」JSON 失败：{}", conv.title, e)),
                }
            }

            entries.push(ArchiveManifestEntry {
                id: conv.id.clone(),
                title: conv.title.clone(),
                source_kind: conv.source_kind.clone(),
                harness: bucket.to_string(),
                project_path: conv.project_path.clone(),
                project_folder: project_slug,
                archived: conv.archived,
                message_count: msg_count,
                created_at: conv.created_at.to_rfc3339(),
                updated_at: conv.updated_at.to_rfc3339(),
                markdown_path: md_rel_opt,
                json_path: json_rel_opt,
            });
        }

        // Write per-harness and per-workspace README.md inside `workspaces/<harness>/<workspace>/` (active only)
        // and a dedicated `archived/README.md` for archived conversations.
        if write_md {
            for bucket in ["codex", "antigravity", "claude", "t3code"] {
                let harness_items: Vec<&ArchiveManifestEntry> = entries
                    .iter()
                    .filter(|e| !e.archived && e.harness == bucket)
                    .collect();
                if harness_items.is_empty() {
                    continue;
                }
                let mut by_ws: BTreeMap<String, Vec<&ArchiveManifestEntry>> = BTreeMap::new();
                for item in &harness_items {
                    by_ws
                        .entry(item.project_folder.clone())
                        .or_default()
                        .push(*item);
                }

                // Harness index: `workspaces/<harness>/README.md`
                let mut h_md = Vec::new();
                h_md.push(format!("# {} 对话归档 — {}", harness_display_name(bucket), machine_name));
                h_md.push(String::new());
                h_md.push(format!(
                    "> 共 **{}** 个工作文件夹、**{}** 个对话（打开任意 `.md` 文件复制全文发送给任意 Harness 即可接力开发）",
                    by_ws.len(),
                    harness_items.len()
                ));
                h_md.push(String::new());
                for (ws_name, group) in &by_ws {
                    let ws_link = encode_markdown_link_path(&format!("{}/README.md", ws_name));
                    h_md.push(format!("## [📁 {}]({}) ({})", ws_name, ws_link, group.len()));
                    h_md.push(String::new());
                    h_md.push("| 对话标题 | 消息数 | 更新时间 | Markdown 接力文件 |".to_string());
                    h_md.push("| --- | ---: | --- | --- |".to_string());
                    for item in group {
                        let title_cell = escape_md_table_cell(&item.title);
                        let updated_short = item
                            .updated_at
                            .get(0..16)
                            .unwrap_or(&item.updated_at)
                            .replace('T', " ");
                        let link_cell = item
                            .markdown_path
                            .as_deref()
                            .and_then(|p| p.strip_prefix(&format!("workspaces/{}/", bucket)))
                            .map(|sub_rel| {
                                format!("[打开 / 复制 MD]({})", encode_markdown_link_path(sub_rel))
                            })
                            .unwrap_or_else(|| "—".to_string());
                        h_md.push(format!(
                            "| {} | {} | {} | {} |",
                            title_cell, item.message_count, updated_short, link_cell
                        ));
                    }
                    h_md.push(String::new());
                }
                let h_readme_path = archive_root.join("workspaces").join(bucket).join("README.md");
                match write_if_changed(&h_readme_path, h_md.join("\n").as_bytes()) {
                    Ok(true) => written_files += 1,
                    Ok(false) => unchanged_files += 1,
                    Err(e) => warnings.push(format!("写入 workspaces/{}/README.md 失败：{}", bucket, e)),
                }

                // Per-workspace index: `workspaces/<harness>/<workspace>/README.md`
                for (ws_name, group) in &by_ws {
                    let mut ws_md = Vec::new();
                    ws_md.push(format!(
                        "# {} · 工作目录：{}",
                        harness_display_name(bucket),
                        ws_name
                    ));
                    ws_md.push(String::new());
                    if let Some(full_path) = group.iter().find_map(|e| e.project_path.as_deref()) {
                        ws_md.push(format!("> 原机路径：`{}`  ", full_path));
                    }
                    ws_md.push(format!(
                        "> 来源机器：`{}` · 共 **{}** 个对话（直接打开任意 `.md` 文件复制全文发送给任意 Harness 即可接力开发）",
                        machine_name,
                        group.len()
                    ));
                    ws_md.push(String::new());
                    ws_md.push("| 对话标题 | 消息数 | 更新时间 | Markdown 接力文件 |".to_string());
                    ws_md.push("| --- | ---: | --- | --- |".to_string());
                    for item in group {
                        let title_cell = escape_md_table_cell(&item.title);
                        let updated_short = item
                            .updated_at
                            .get(0..16)
                            .unwrap_or(&item.updated_at)
                            .replace('T', " ");
                        let link_cell = item
                            .markdown_path
                            .as_deref()
                            .and_then(|p| p.rsplit('/').next())
                            .map(|fname| {
                                format!("[打开 / 复制 MD]({})", percent_encode_segment(fname))
                            })
                            .unwrap_or_else(|| "—".to_string());
                        ws_md.push(format!(
                            "| {} | {} | {} | {} |",
                            title_cell, item.message_count, updated_short, link_cell
                        ));
                    }
                    ws_md.push(String::new());
                    let ws_readme_path = archive_root
                        .join("workspaces")
                        .join(bucket)
                        .join(ws_name)
                        .join("README.md");
                    match write_if_changed(&ws_readme_path, ws_md.join("\n").as_bytes()) {
                        Ok(true) => written_files += 1,
                        Ok(false) => unchanged_files += 1,
                        Err(e) => warnings.push(format!(
                            "写入 workspaces/{}/{}/README.md 失败：{}",
                            bucket, ws_name, e
                        )),
                    }
                }
            }

            let archived_entries: Vec<&ArchiveManifestEntry> =
                entries.iter().filter(|e| e.archived).collect();
            if !archived_entries.is_empty() {
                let mut a_md = Vec::new();
                a_md.push(format!("# 已归档会话专库 — {}", machine_name));
                a_md.push(String::new());
                a_md.push(format!(
                    "> 共 **{}** 条已归档会话（已从软件活跃列表隐藏，独立存放于本 `archived/` 目录中）",
                    archived_entries.len()
                ));
                a_md.push(String::new());
                a_md.push("| 客户端 | 工作文件夹 | 对话标题 | 消息数 | 更新时间 | Markdown 文件 |".to_string());
                a_md.push("| --- | --- | --- | ---: | --- | --- |".to_string());
                for item in &archived_entries {
                    let title_cell = escape_md_table_cell(&item.title);
                    let updated_short = item
                        .updated_at
                        .get(0..16)
                        .unwrap_or(&item.updated_at)
                        .replace('T', " ");
                    let link_cell = item
                        .markdown_path
                        .as_deref()
                        .and_then(|p| p.strip_prefix("archived/"))
                        .map(|sub_rel| format!("[打开 / 复制 MD]({})", encode_markdown_link_path(sub_rel)))
                        .unwrap_or_else(|| "—".to_string());
                    a_md.push(format!(
                        "| {} | `{}` | {} | {} | {} | {} |",
                        harness_display_name(&item.harness),
                        escape_md_table_cell(&item.project_folder),
                        title_cell,
                        item.message_count,
                        updated_short,
                        link_cell
                    ));
                }
                a_md.push(String::new());
                let a_readme_path = archive_root.join("archived").join("README.md");
                match write_if_changed(&a_readme_path, a_md.join("\n").as_bytes()) {
                    Ok(true) => written_files += 1,
                    Ok(false) => unchanged_files += 1,
                    Err(e) => warnings.push(format!("写入 archived/README.md 失败：{}", e)),
                }
            }
        }

        let exported_at = chrono::Utc::now().to_rfc3339();
        let manifest = ArchiveManifest {
            format_version: 4,
            generator: "PrismStudio Context Vault".to_string(),
            machine_name: machine_name.clone(),
            exported_at: exported_at.clone(),
            total_conversations: entries.len(),
            total_messages,
            counts_by_source: counts_by_source.clone(),
            conversations: entries.clone(),
        };

        let manifest_json = serde_json::to_string_pretty(&manifest)
            .map_err(|e| format!("序列化 manifest.json 失败：{}", e))?;
        match write_if_changed(&manifest_path, manifest_json.as_bytes())? {
            true => written_files += 1,
            false => unchanged_files += 1,
        }

        // Write a workspace-first GitHub-readable README.md index for this machine
        let mut readme = Vec::new();
        readme.push(format!("# AI 对话归档 — {}", machine_name));
        readme.push(String::new());
        readme.push(format!(
            "> 由 **棱镜工坊 PrismStudio · Context Vault** 导出于 `{}`  ",
            chrono::Local::now().format("%Y-%m-%d %H:%M:%S")
        ));
        readme.push(format!(
            "> 共收录 **{}** 个工作文件夹、**{}** 个对话、**{}** 条消息（Codex: {} · Antigravity: {} · Claude Code: {} · T3 Code: {}）",
            workspace_counts.len(),
            entries.len(),
            total_messages,
            counts_by_source.get("codex").copied().unwrap_or(0),
            counts_by_source.get("antigravity").copied().unwrap_or(0),
            counts_by_source.get("claude").copied().unwrap_or(0),
            counts_by_source.get("t3code").copied().unwrap_or(0),
        ));
        readme.push(String::new());
        readme.push("## 目录区别与使用方式".to_string());
        readme.push(String::new());
        readme.push(
            "- **`workspaces/<harness>/<工作文件夹>/*.md`（给人阅读 & 单条接力）**：先按 Harness 工具（`codex` / `antigravity` / `claude` / `t3code`）、再按工作文件夹分类；只含干净 Markdown，直接打开任意 `.md` 复制全文发给任意 Harness 即可接力开发。".to_string(),
        );
        readme.push(
            "- **`database/<harness>/<工作文件夹>/*.json`（给软件整库还原）**：目录层级与 `workspaces/` 一致，保存完整消息 ID、父子消息树与结构化元数据；换电脑克隆本仓库后，在 PrismStudio「本机归档 → 换机还原」中可整库无损恢复。".to_string(),
        );
        readme.push(String::new());

        readme.push("## 按 Harness 与工作文件夹索引".to_string());
        readme.push(String::new());
        for bucket in ["codex", "antigravity", "claude", "t3code"] {
            let harness_items: Vec<&ArchiveManifestEntry> =
                entries.iter().filter(|e| e.harness == bucket).collect();
            if harness_items.is_empty() {
                continue;
            }
            let h_link = encode_markdown_link_path(&format!("workspaces/{}/README.md", bucket));
            readme.push(format!(
                "### [🤖 {}]({}) ({} 个对话)",
                harness_display_name(bucket),
                h_link,
                harness_items.len()
            ));
            readme.push(String::new());
            readme.push("| 工作文件夹 | 标题 | 消息数 | 更新时间 | 文件 |".to_string());
            readme.push("| --- | --- | ---: | --- | --- |".to_string());
            for item in harness_items {
                let title_cell = escape_md_table_cell(&item.title);
                let ws_link = encode_markdown_link_path(&format!(
                    "workspaces/{}/{}/README.md",
                    bucket, item.project_folder
                ));
                let ws_cell = format!(
                    "[`{}`]({})",
                    escape_md_table_cell(&item.project_folder),
                    ws_link
                );
                let updated_short = item
                    .updated_at
                    .get(0..16)
                    .unwrap_or(&item.updated_at)
                    .replace('T', " ");
                let mut links = Vec::new();
                if let Some(ref md) = item.markdown_path {
                    links.push(format!("[MD 接力]({})", encode_markdown_link_path(md)));
                }
                if let Some(ref js) = item.json_path {
                    links.push(format!("[JSON]({})", encode_markdown_link_path(js)));
                }
                readme.push(format!(
                    "| {} | {} | {} | {} | {} |",
                    ws_cell,
                    title_cell,
                    item.message_count,
                    updated_short,
                    links.join(" / ")
                ));
            }
            readme.push(String::new());
        }

        let readme_text = readme.join("\n");
        match write_if_changed(&archive_root.join("README.md"), readme_text.as_bytes())? {
            true => written_files += 1,
            false => unchanged_files += 1,
        }

        // When grouping under `machines/<host>/`, also maintain a root `README.md` listing all machines
        if options.group_by_machine_dir {
            if let Ok(changed) = write_root_machines_readme(&base_dir) {
                if changed {
                    written_files += 1;
                } else {
                    unchanged_files += 1;
                }
            }
        }

        // Create a clean .gitignore if none exists yet at the base directory
        let gitignore_path = base_dir.join(".gitignore");
        if !gitignore_path.exists() {
            let default_ignore = ".DS_Store\nThumbs.db\ndesktop.ini\n*.tmp\n";
            let _ = fs::write(&gitignore_path, default_ignore);
        }

        let is_git_repo = find_nearest_git_dir(&archive_root);

        Ok(MachineArchiveResult {
            archive_root: archive_root.to_string_lossy().to_string(),
            repo_root: base_dir.to_string_lossy().to_string(),
            machine_name,
            exported_at,
            total_conversations: entries.len(),
            total_messages,
            counts_by_source,
            workspace_counts,
            written_files,
            unchanged_files,
            is_git_repo,
            warnings,
        })
    }

    /// Restores conversations from a previously exported machine archive directory (e.g. cloned
    /// from GitHub onto a new computer) cleanly and idempotently.
    /// Supports both v2 (`database/`) and legacy v1 (`conversations/`) layouts as well as multi-machine `machines/` roots.
    pub fn import_machine_archive(
        &self,
        archive_dir: &Path,
    ) -> Result<MachineArchiveImportResult, String> {
        if !archive_dir.is_dir() {
            return Err(format!("归档目录不存在：{}", archive_dir.display()));
        }

        let mut json_files = Vec::new();
        let db_dir = archive_dir.join("database");
        let convs_dir = archive_dir.join("conversations");
        let machines_dir = archive_dir.join("machines");
        if db_dir.is_dir() {
            collect_json_files_recursive(&db_dir, &mut json_files);
        }
        if convs_dir.is_dir() {
            collect_json_files_recursive(&convs_dir, &mut json_files);
        }
        if json_files.is_empty() {
            if machines_dir.is_dir() {
                collect_json_files_recursive(&machines_dir, &mut json_files);
            } else {
                collect_json_files_recursive(archive_dir, &mut json_files);
            }
        }
        json_files.retain(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .map(|n| !n.eq_ignore_ascii_case("manifest.json"))
                .unwrap_or(true)
        });
        json_files.sort();

        let repo = Repository::new(self.db);
        let mut conversation_count = 0usize;
        let mut new_conversation_count = 0usize;
        let mut message_count = 0usize;
        let mut skipped_count = 0usize;
        let mut warnings = Vec::new();

        for path in &json_files {
            let raw = match fs::read_to_string(path) {
                Ok(t) => t,
                Err(e) => {
                    skipped_count += 1;
                    warnings.push(format!("读取 {} 失败：{}", path.display(), e));
                    continue;
                }
            };
            let val: serde_json::Value = match serde_json::from_str(&raw) {
                Ok(v) => v,
                Err(_) => {
                    skipped_count += 1;
                    continue;
                }
            };
            let Some(conv_obj) = val.get("conversation").and_then(|v| v.as_object()) else {
                skipped_count += 1;
                continue;
            };
            let Some(msgs_arr) = val.get("messages").and_then(|v| v.as_array()) else {
                skipped_count += 1;
                continue;
            };

            let conv_id = conv_obj
                .get("id")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| {
                    path.file_stem()
                        .and_then(|s| s.to_str())
                        .unwrap_or("archive-conv")
                        .to_string()
                });
            let title = conv_obj
                .get("title")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("已恢复会话");
            let project_path = conv_obj
                .get("project_path")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty());
            let source_kind = conv_obj
                .get("source_kind")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("codex_main");

            let mut imported_msgs = Vec::with_capacity(msgs_arr.len());
            let mut prev_ext_id: Option<String> = None;
            for (idx, m) in msgs_arr.iter().enumerate() {
                let role = m
                    .get("role")
                    .and_then(|v| v.as_str())
                    .unwrap_or("user")
                    .to_ascii_lowercase();
                let content = m
                    .get("content")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                if content.trim().is_empty() {
                    continue;
                }
                let ext_id = m
                    .get("id")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.trim().is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("archive:{}:{}", conv_id, idx + 1));
                let created_at = m
                    .get("created_at")
                    .and_then(|v| v.as_str())
                    .map(str::to_string);
                imported_msgs.push(ImportedMessagePayload {
                    role,
                    content,
                    external_id: ext_id.clone(),
                    parent_external_id: prev_ext_id.clone(),
                    created_at,
                });
                prev_ext_id = Some(ext_id);
            }

            if imported_msgs.is_empty() {
                skipped_count += 1;
                continue;
            }

            let active_ext = imported_msgs.last().map(|m| m.external_id.as_str());
            let source_type = match canonical_harness_bucket(source_kind) {
                "antigravity" => "archive_antigravity",
                "claude" => "archive_claude",
                "t3code" => "archive_t3code",
                _ => "archive_codex",
            };

            let is_archived = conv_obj
                .get("archived")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            match repo.sync_import_conversation(
                title,
                source_type,
                &conv_id,
                &imported_msgs,
                active_ext,
                project_path,
                source_kind,
            ) {
                Ok((imported_id, inserted, created, title_updated)) => {
                    if is_archived {
                        let _ = repo.set_archived(&imported_id, true);
                    }
                    conversation_count += 1;
                    if created {
                        new_conversation_count += 1;
                    }
                    message_count += inserted;
                    if !created && inserted == 0 && !title_updated {
                        skipped_count += 1;
                    }
                }
                Err(e) => {
                    skipped_count += 1;
                    warnings.push(format!("恢复「{}」失败：{}", title, e));
                }
            }
        }

        Ok(MachineArchiveImportResult {
            archive_root: archive_dir.to_string_lossy().to_string(),
            scanned_files: json_files.len(),
            conversation_count,
            new_conversation_count,
            message_count,
            skipped_count,
            warnings,
        })
    }

    /// Synchronizes all archived conversations (`archived = 1`) into a dedicated local folder
    /// organized by `<harness>/<project>/<title>__<id8>.{md,json}` with a top-level `README.md`.
    /// Tracks PrismStudio-managed files in `.prism-archived-index.json` so unarchived/deleted
    /// entries are pruned safely without ever touching user-created files.
    pub fn sync_archived_conversations_folder(
        &self,
        target_dir: &Path,
        default_dir: &Path,
        is_custom: bool,
    ) -> Result<ArchivedFolderStatus, String> {
        fs::create_dir_all(target_dir)
            .map_err(|e| format!("创建归档会话目录失败（{}）：{}", target_dir.display(), e))?;

        let repo = Repository::new(self.db);
        let mut archived_convs = repo
            .list_conversations(true, None)
            .map_err(|e| format!("读取已归档会话失败：{}", e))?;
        archived_convs.sort_by(|a, b| {
            canonical_harness_bucket(&a.source_kind)
                .cmp(canonical_harness_bucket(&b.source_kind))
                .then_with(|| {
                    project_folder_slug(a.project_path.as_deref())
                        .to_lowercase()
                        .cmp(&project_folder_slug(b.project_path.as_deref()).to_lowercase())
                })
                .then_with(|| b.updated_at.cmp(&a.updated_at))
                .then_with(|| a.id.cmp(&b.id))
        });

        let machine_name = detect_machine_name();
        let mut counts_by_source: BTreeMap<String, usize> = BTreeMap::new();
        for key in ["antigravity", "codex", "claude", "t3code"] {
            counts_by_source.insert(key.to_string(), 0);
        }

        let mut current_managed: HashSet<String> = HashSet::new();
        let mut used_stems: HashSet<String> = HashSet::new();
        let mut written_files = 0usize;
        let mut readme_rows: Vec<(String, String, String, usize, String, String)> = Vec::new();

        for conv in &archived_convs {
            let bucket = canonical_harness_bucket(&conv.source_kind);
            *counts_by_source.entry(bucket.to_string()).or_insert(0) += 1;
            let project_slug = project_folder_slug(conv.project_path.as_deref());
            let title_slug: String = sanitize_file_name(&conv.title, "conversation")
                .chars()
                .take(64)
                .collect();
            let id_short = short_stable_id(&conv.id);

            let mut stem = format!("{}__{}", title_slug.trim(), id_short);
            let mut key = format!("{}/{}/{}", bucket, project_slug, stem).to_lowercase();
            let mut dup = 2usize;
            while used_stems.contains(&key) {
                stem = format!("{}__{}_{}", title_slug.trim(), id_short, dup);
                key = format!("{}/{}/{}", bucket, project_slug, stem).to_lowercase();
                dup += 1;
            }
            used_stems.insert(key);

            let msgs = repo
                .load_active_path_or_chronological(&conv.id)
                .unwrap_or_default();
            let msg_count = msgs.len();

            let rel_md = format!("{}/{}/{}.md", bucket, project_slug, stem);
            let abs_md = target_dir
                .join(bucket)
                .join(&project_slug)
                .join(format!("{}.md", stem));
            let md_text =
                Self::render_archive_handoff_markdown(conv, &msgs, &machine_name, bucket);
            if write_if_changed(&abs_md, md_text.as_bytes())? {
                written_files += 1;
            }
            current_managed.insert(rel_md.clone());

            if let Ok(mut data) = repo.export_conversation(&conv.id) {
                if let Some(obj) = data.as_object_mut() {
                    obj.insert(
                        "archive_meta".to_string(),
                        serde_json::json!({
                            "format_version": 4,
                            "machine_name": machine_name,
                            "harness": bucket,
                            "project_folder": project_slug,
                            "archived": true,
                        }),
                    );
                }
                if let Ok(json_str) = serde_json::to_string_pretty(&data) {
                    let rel_json = format!("{}/{}/{}.json", bucket, project_slug, stem);
                    let abs_json = target_dir
                        .join(bucket)
                        .join(&project_slug)
                        .join(format!("{}.json", stem));
                    if write_if_changed(&abs_json, json_str.as_bytes())? {
                        written_files += 1;
                    }
                    current_managed.insert(rel_json);
                }
            }

            let updated_short = conv
                .updated_at
                .with_timezone(&chrono::Local)
                .format("%Y-%m-%d %H:%M")
                .to_string();
            readme_rows.push((
                bucket.to_string(),
                project_slug,
                conv.title.clone(),
                msg_count,
                updated_short,
                rel_md,
            ));
        }

        // Write top-level human-readable README.md index
        let mut readme = Vec::new();
        readme.push("# 已归档 AI 会话专库（PrismStudio）".to_string());
        readme.push(String::new());
        readme.push(format!(
            "> 本文件夹用于独立存放已归档的 AI 会话，使其不再占用软件主界面列表。当前共收录 **{}** 条已归档会话（Antigravity: {} · Codex: {} · Claude Code: {} · T3 Code: {}）。",
            archived_convs.len(),
            counts_by_source.get("antigravity").copied().unwrap_or(0),
            counts_by_source.get("codex").copied().unwrap_or(0),
            counts_by_source.get("claude").copied().unwrap_or(0),
            counts_by_source.get("t3code").copied().unwrap_or(0),
        ));
        readme.push(String::new());
        if readme_rows.is_empty() {
            readme.push("当前暂无已归档的会话。".to_string());
        } else {
            readme.push("| 客户端 | 项目文件夹 | 会话标题 | 消息数 | 更新时间 | Markdown 文件 |".to_string());
            readme.push("| --- | --- | --- | ---: | --- | --- |".to_string());
            for (bucket, project, title, msg_count, updated_short, rel_md) in &readme_rows {
                readme.push(format!(
                    "| {} | `{}` | {} | {} | {} | [打开 MD]({}) |",
                    harness_display_name(bucket),
                    escape_md_table_cell(project),
                    escape_md_table_cell(title),
                    msg_count,
                    updated_short,
                    encode_markdown_link_path(rel_md)
                ));
            }
        }
        readme.push(String::new());

        if write_if_changed(&target_dir.join("README.md"), readme.join("\n").as_bytes())? {
            written_files += 1;
        }

        // Prune stale PrismStudio-managed files that were unarchived or deleted
        let index_path = target_dir.join(".prism-archived-index.json");
        let prev_index: ArchivedFolderIndex = fs::read_to_string(&index_path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();

        let mut removed_files = 0usize;
        for old_rel in &prev_index.managed_files {
            if current_managed.contains(old_rel) {
                continue;
            }
            if old_rel.contains("..") || old_rel.starts_with('/') || old_rel.starts_with('\\') {
                continue;
            }
            let mut abs_old = target_dir.to_path_buf();
            for seg in old_rel.split('/') {
                if !seg.is_empty() {
                    abs_old.push(seg);
                }
            }
            if abs_old.is_file() && fs::remove_file(&abs_old).is_ok() {
                removed_files += 1;
                let mut cur_parent = abs_old.parent().map(Path::to_path_buf);
                while let Some(dir) = cur_parent {
                    if dir == target_dir {
                        break;
                    }
                    let is_empty = fs::read_dir(&dir)
                        .map(|mut rd| rd.next().is_none())
                        .unwrap_or(false);
                    if is_empty {
                        let _ = fs::remove_dir(&dir);
                        cur_parent = dir.parent().map(Path::to_path_buf);
                    } else {
                        break;
                    }
                }
            }
        }

        let mut managed_sorted: Vec<String> = current_managed.into_iter().collect();
        managed_sorted.sort();
        let new_index = ArchivedFolderIndex {
            format_version: 1,
            managed_files: managed_sorted,
        };
        if let Ok(index_json) = serde_json::to_string_pretty(&new_index) {
            let _ = write_if_changed(&index_path, index_json.as_bytes());
        }

        Ok(ArchivedFolderStatus {
            folder_path: target_dir.to_string_lossy().to_string(),
            default_folder_path: default_dir.to_string_lossy().to_string(),
            is_custom,
            archived_count: archived_convs.len(),
            written_files,
            removed_files,
            counts_by_source,
        })
    }
}

fn write_root_machines_readme(base_dir: &Path) -> Result<bool, String> {
    let machines_dir = base_dir.join("machines");
    if !machines_dir.is_dir() {
        return Ok(false);
    }
    let mut manifests: Vec<(String, ArchiveManifest)> = Vec::new();
    if let Ok(entries) = fs::read_dir(&machines_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if !p.is_dir() {
                continue;
            }
            let dir_name = p
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("machine")
                .to_string();
            let manifest_file = p.join("manifest.json");
            if let Ok(raw) = fs::read_to_string(&manifest_file) {
                if let Ok(m) = serde_json::from_str::<ArchiveManifest>(&raw) {
                    manifests.push((dir_name, m));
                }
            }
        }
    }
    manifests.sort_by(|a, b| a.0.to_lowercase().cmp(&b.0.to_lowercase()));

    let mut lines = Vec::new();
    lines.push("# 多机 AI 对话归档库（PrismStudio · Context Vault）".to_string());
    lines.push(String::new());
    lines.push(
        "> 收录每台开发机上 Codex / Antigravity / Claude Code / T3 Code 的全部历史对话。支持按工作文件夹直接在线阅读与单条 `.md` 接力，也支持整库克隆换机无损恢复。".to_string(),
    );
    lines.push(String::new());
    lines.push("## 已归档机器".to_string());
    lines.push(String::new());
    lines.push("| 机器名 | 对话数 | 消息数 | Harness 分类 | 入口 |".to_string());
    lines.push("| --- | ---: | ---: | --- | --- |".to_string());

    for (dir_name, m) in &manifests {
        let harness_links: Vec<String> = ["codex", "antigravity", "claude", "t3code"]
            .iter()
            .filter_map(|bucket| {
                let cnt = m.counts_by_source.get(*bucket).copied().unwrap_or(0);
                if cnt == 0 {
                    return None;
                }
                let link = encode_markdown_link_path(&format!(
                    "machines/{}/workspaces/{}/README.md",
                    dir_name, bucket
                ));
                Some(format!(
                    "[{}]({}) ({})",
                    harness_display_name(bucket),
                    link,
                    cnt
                ))
            })
            .collect();
        let machine_link = encode_markdown_link_path(&format!("machines/{}/README.md", dir_name));
        lines.push(format!(
            "| **{}** | {} | {} | {} | [查看本机全部对话]({}) |",
            escape_md_table_cell(&m.machine_name),
            m.total_conversations,
            m.total_messages,
            harness_links.join(" · "),
            machine_link
        ));
    }
    lines.push(String::new());
    lines.push("## 快速使用".to_string());
    lines.push(String::new());
    lines.push(
        "1. **单条对话接力**：点击上方任意 Harness 进入 `workspaces/<harness>/<工作文件夹>/`，点开 `.md` 文件复制全文发送给任意 Harness 即可接力开发。".to_string(),
    );
    lines.push(
        "2. **换机整库还原**：`git clone` 本仓库后，在 PrismStudio「会话 → 本机归档 → 换机克隆 / 恢复数据库」中一键导入全部历史对话。".to_string(),
    );
    lines.push(
        "3. **新电脑由 AI Agent 自动配置**：克隆本私有仓库后，将配置写入 `%LOCALAPPDATA%\\PrismStudio\\data\\archive-config.json`（若为便携版，先查看 `%LOCALAPPDATA%\\PrismContextBridge\\prism-studio.json` 中的 `dataRoot`），字段包含 `targetDir`、`remoteUrl`、`branch`、`machineName`（请勿与上方已有机器名重名）、`groupByMachineDir: true`、`format: \"both\"`、`syncBeforeExport: true`、`includeArchived: true`；写完后可执行 `prism-studio.exe --archive-sync --result-file <输出json>`，或在 PrismStudio 弹窗中直接点「一键保存并推送到 GitHub」。".to_string(),
    );
    lines.push(String::new());

    write_if_changed(&base_dir.join("README.md"), lines.join("\n").as_bytes())
}

fn collect_archive_manifest_roots(archive_dir: &Path) -> Vec<(String, PathBuf)> {
    let mut roots = Vec::new();
    let machines_dir = archive_dir.join("machines");
    if machines_dir.is_dir() {
        if let Ok(entries) = fs::read_dir(&machines_dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_dir()
                    && (p.join("manifest.json").is_file()
                        || p.join("workspaces").is_dir()
                        || p.join("conversations").is_dir())
                {
                    let name = p
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("machine")
                        .to_string();
                    roots.push((name, p));
                }
            }
        }
    }
    if roots.is_empty()
        && (archive_dir.join("manifest.json").is_file()
            || archive_dir.join("workspaces").is_dir()
            || archive_dir.join("conversations").is_dir())
    {
        let fallback_name = archive_dir
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("local-machine")
            .to_string();
        roots.push((fallback_name, archive_dir.to_path_buf()));
    }
    roots.sort_by(|a, b| a.0.to_lowercase().cmp(&b.0.to_lowercase()));
    roots
}

/// Scans an archive directory (single machine or multi-machine GitHub repo root) and returns
/// all workspace folders and their Markdown conversation files for one-click browsing & handoff copy.
pub fn list_archive_workspaces(archive_dir: &Path) -> Result<ArchiveBrowseResult, String> {
    if !archive_dir.is_dir() {
        return Err(format!("归档目录不存在：{}", archive_dir.display()));
    }

    let roots = collect_archive_manifest_roots(archive_dir);
    let mut machines = Vec::new();
    let mut workspaces: Vec<ArchiveWorkspaceGroup> = Vec::new();
    let mut total_conversations = 0usize;

    for (fallback_machine, root) in roots {
        let manifest_path = root.join("manifest.json");
        let parsed_manifest: Option<ArchiveManifest> = fs::read_to_string(&manifest_path)
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok());

        if let Some(manifest) = parsed_manifest {
            let machine = manifest.machine_name.clone();
            if !machines.contains(&machine) {
                machines.push(machine.clone());
            }
            let mut by_ws: BTreeMap<String, Vec<ArchiveWorkspaceConversation>> = BTreeMap::new();
            for entry in manifest.conversations {
                let abs_md = entry.markdown_path.as_deref().map(|rel| {
                    let mut p = root.clone();
                    for seg in rel.split('/') {
                        p.push(seg);
                    }
                    p
                });
                let size_bytes = abs_md
                    .as_ref()
                    .and_then(|p| fs::metadata(p).ok())
                    .map(|m| m.len())
                    .unwrap_or(0);
                let abs_md_str = abs_md
                    .filter(|p| p.is_file())
                    .map(|p| p.to_string_lossy().to_string());
                total_conversations += 1;
                by_ws
                    .entry(entry.project_folder.clone())
                    .or_default()
                    .push(ArchiveWorkspaceConversation {
                        id: entry.id,
                        title: entry.title,
                        harness: entry.harness,
                        project_folder: entry.project_folder,
                        project_path: entry.project_path,
                        message_count: entry.message_count,
                        updated_at: entry.updated_at,
                        markdown_path: entry.markdown_path,
                        abs_markdown_path: abs_md_str,
                        json_path: entry.json_path,
                        size_bytes,
                    });
            }

            for (ws_name, mut convs) in by_ws {
                convs.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
                let project_path = convs.iter().find_map(|c| c.project_path.clone());
                let total_messages = convs.iter().map(|c| c.message_count).sum();
                let ws_dir = convs
                    .first()
                    .and_then(|c| c.abs_markdown_path.as_deref())
                    .and_then(|p| Path::new(p).parent().map(Path::to_path_buf))
                    .filter(|p| p.is_dir())
                    .unwrap_or_else(|| {
                        let legacy = root.join("workspaces").join(&ws_name);
                        if legacy.is_dir() {
                            legacy
                        } else {
                            root.join("workspaces")
                        }
                    });
                workspaces.push(ArchiveWorkspaceGroup {
                    machine_name: machine.clone(),
                    workspace_name: ws_name,
                    project_path,
                    workspace_dir: ws_dir.to_string_lossy().to_string(),
                    conversation_count: convs.len(),
                    total_messages,
                    conversations: convs,
                });
            }
        } else {
            // Fallback when manifest.json is missing: scan `workspaces/<ws>/*.md` directly
            let ws_root = root.join("workspaces");
            if ws_root.is_dir() {
                if !machines.contains(&fallback_machine) {
                    machines.push(fallback_machine.clone());
                }
                if let Ok(ws_entries) = fs::read_dir(&ws_root) {
                    for ws_entry in ws_entries.flatten() {
                        let ws_path = ws_entry.path();
                        if !ws_path.is_dir() {
                            continue;
                        }
                        let ws_name = ws_path
                            .file_name()
                            .and_then(|n| n.to_str())
                            .unwrap_or("_uncategorized")
                            .to_string();
                        let mut convs = Vec::new();
                        if let Ok(entries) = fs::read_dir(&ws_path) {
                            for entry in entries.flatten() {
                                let p = entry.path();
                                if p.is_dir() {
                                    // v3 layout: `workspaces/<ws>/<harness>/*.md`
                                    let harness_dir = p
                                        .file_name()
                                        .and_then(|n| n.to_str())
                                        .unwrap_or("codex")
                                        .to_ascii_lowercase();
                                    let harness = match harness_dir.as_str() {
                                        "antigravity" => "antigravity",
                                        "claude" => "claude",
                                        "t3code" => "t3code",
                                        _ => "codex",
                                    };
                                    if let Ok(sub_files) = fs::read_dir(&p) {
                                        for sf in sub_files.flatten() {
                                            let fp = sf.path();
                                            if !fp.is_file() {
                                                continue;
                                            }
                                            let fname = fp.file_name().and_then(|n| n.to_str()).unwrap_or("");
                                            if fname.eq_ignore_ascii_case("README.md")
                                                || !fname.to_ascii_lowercase().ends_with(".md")
                                            {
                                                continue;
                                            }
                                            let size_bytes = fs::metadata(&fp).map(|m| m.len()).unwrap_or(0);
                                            let stem = fp.file_stem().and_then(|s| s.to_str()).unwrap_or(fname);
                                            total_conversations += 1;
                                            convs.push(ArchiveWorkspaceConversation {
                                                id: stem.to_string(),
                                                title: stem.to_string(),
                                                harness: harness.to_string(),
                                                project_folder: ws_name.clone(),
                                                project_path: None,
                                                message_count: 0,
                                                updated_at: String::new(),
                                                markdown_path: Some(format!(
                                                    "workspaces/{}/{}/{}",
                                                    ws_name, harness_dir, fname
                                                )),
                                                abs_markdown_path: Some(fp.to_string_lossy().to_string()),
                                                json_path: None,
                                                size_bytes,
                                            });
                                        }
                                    }
                                    continue;
                                }
                                if !p.is_file() {
                                    continue;
                                }
                                let fname = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
                                if fname.eq_ignore_ascii_case("README.md")
                                    || !fname.to_ascii_lowercase().ends_with(".md")
                                {
                                    continue;
                                }
                                let size_bytes = fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
                                let stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or(fname);
                                let harness = if stem.starts_with("[Antigravity]") {
                                    "antigravity"
                                } else if stem.starts_with("[Claude]") {
                                    "claude"
                                } else if stem.starts_with("[T3Code]") {
                                    "t3code"
                                } else {
                                    "codex"
                                };
                                total_conversations += 1;
                                convs.push(ArchiveWorkspaceConversation {
                                    id: stem.to_string(),
                                    title: stem.to_string(),
                                    harness: harness.to_string(),
                                    project_folder: ws_name.clone(),
                                    project_path: None,
                                    message_count: 0,
                                    updated_at: String::new(),
                                    markdown_path: Some(format!("workspaces/{}/{}", ws_name, fname)),
                                    abs_markdown_path: Some(p.to_string_lossy().to_string()),
                                    json_path: None,
                                    size_bytes,
                                });
                            }
                        }
                        if !convs.is_empty() {
                            workspaces.push(ArchiveWorkspaceGroup {
                                machine_name: fallback_machine.clone(),
                                workspace_name: ws_name,
                                project_path: None,
                                workspace_dir: ws_path.to_string_lossy().to_string(),
                                conversation_count: convs.len(),
                                total_messages: 0,
                                conversations: convs,
                            });
                        }
                    }
                }
            }
        }
    }

    workspaces.sort_by(|a, b| {
        a.machine_name
            .to_lowercase()
            .cmp(&b.machine_name.to_lowercase())
            .then_with(|| b.conversation_count.cmp(&a.conversation_count))
            .then_with(|| a.workspace_name.to_lowercase().cmp(&b.workspace_name.to_lowercase()))
    });

    Ok(ArchiveBrowseResult {
        archive_root: archive_dir.to_string_lossy().to_string(),
        machines,
        workspaces,
        total_conversations,
    })
}

/// Safely reads an exported Markdown conversation file for clipboard handoff or preview.
pub fn read_archive_markdown_file(file_path: &Path) -> Result<String, String> {
    if !file_path.is_file() {
        return Err(format!("Markdown 文件不存在：{}", file_path.display()));
    }
    let ext = file_path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if ext != "md" && ext != "markdown" {
        return Err("仅允许读取 Markdown (.md) 对话文件".to_string());
    }
    fs::read_to_string(file_path).map_err(|e| format!("读取 Markdown 文件失败：{}", e))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::persistence::database::Database;
    use std::sync::Arc;

    #[test]
    fn test_machine_archive_export_incremental_and_lossless_restore() {
        let temp_dir = std::env::temp_dir().join(format!("cv_archive_test_{}", uuid::Uuid::new_v4()));
        let _ = fs::remove_dir_all(&temp_dir);
        fs::create_dir_all(&temp_dir).unwrap();

        let db = Arc::new(Database::new(&temp_dir.join("src.db"), &temp_dir.join("backups")).unwrap());
        let repo = Repository::new(&db);

        let msgs1 = vec![
            ImportedMessagePayload {
                role: "user".into(),
                content: "帮我设计中间包几何模型".into(),
                external_id: "m1".into(),
                parent_external_id: None,
                created_at: None,
            },
            ImportedMessagePayload {
                role: "assistant".into(),
                content: "已生成几何与流场方案".into(),
                external_id: "m2".into(),
                parent_external_id: Some("m1".into()),
                created_at: None,
            },
        ];
        repo.sync_import_conversation(
            "tundish design v1",
            "codex_rollout",
            "codex-thread-1",
            &msgs1,
            Some("m2"),
            Some("D:\\huangjunjie\\tundish_design"),
            "codex_main",
        )
        .unwrap();

        let msgs2 = vec![ImportedMessagePayload {
            role: "user".into(),
            content: "Antigravity 会话测试".into(),
            external_id: "ag-m1".into(),
            parent_external_id: None,
            created_at: None,
        }];
        repo.sync_import_conversation(
            "Antigravity 调试",
            "antigravity_brain",
            "agy-conv-1",
            &msgs2,
            Some("ag-m1"),
            Some("D:\\huangjunjie\\tools"),
            "antigravity",
        )
        .unwrap();

        let service = DataService::new(&db);
        let archive_dir = temp_dir.join("github_repo");
        let opts = MachineArchiveOptions {
            target_dir: archive_dir.to_string_lossy().to_string(),
            format: "both".into(),
            include_archived: true,
            machine_name: Some("DEV-PC".into()),
            group_by_machine_dir: false,
            pull_before_export: false,
            clean_existing: false,
        };

        let first = service.export_machine_archive(&opts).unwrap();
        assert_eq!(first.total_conversations, 2);
        assert_eq!(first.total_messages, 3);
        assert_eq!(first.counts_by_source.get("codex"), Some(&1));
        assert_eq!(first.counts_by_source.get("antigravity"), Some(&1));
        assert_eq!(first.workspace_counts.get("tundish_design"), Some(&1));
        assert_eq!(first.workspace_counts.get("tools"), Some(&1));
        assert!(archive_dir.join("README.md").is_file());
        assert!(archive_dir.join("manifest.json").is_file());
        assert!(archive_dir.join(".gitignore").is_file());
        assert!(archive_dir.join("workspaces").join("codex").join("README.md").is_file());
        assert!(archive_dir
            .join("workspaces")
            .join("codex")
            .join("tundish_design")
            .join("README.md")
            .is_file());
        assert!(archive_dir.join("workspaces").join("antigravity").join("README.md").is_file());
        assert!(archive_dir
            .join("workspaces")
            .join("antigravity")
            .join("tools")
            .join("README.md")
            .is_file());
        assert!(archive_dir.join("database").join("codex").join("tundish_design").is_dir());

        // Browse workspaces & read single-file handoff Markdown
        let browse = list_archive_workspaces(&archive_dir).unwrap();
        assert_eq!(browse.total_conversations, 2);
        assert_eq!(browse.workspaces.len(), 2);
        let tundish_ws = browse
            .workspaces
            .iter()
            .find(|w| w.workspace_name == "tundish_design")
            .unwrap();
        let md_abs = tundish_ws.conversations[0].abs_markdown_path.as_ref().unwrap();
        let md_text = read_archive_markdown_file(Path::new(md_abs)).unwrap();
        assert!(md_text.contains("对话接力包"));
        assert!(md_text.contains("DEV-PC"));
        assert!(md_text.contains("帮我设计中间包几何模型"));

        // Re-exporting unchanged data keeps conversation files untouched (clean git diff)
        let second = service.export_machine_archive(&opts).unwrap();
        assert!(second.unchanged_files >= 6);

        // Lossless restore into a brand new empty Vault database
        let db2 = Arc::new(Database::new(&temp_dir.join("dst.db"), &temp_dir.join("backups2")).unwrap());
        let service2 = DataService::new(&db2);
        let restored = service2.import_machine_archive(&archive_dir).unwrap();
        assert_eq!(restored.scanned_files, 2);
        assert_eq!(restored.new_conversation_count, 2);

        // Multi-machine grouped export writes root README.md indexing machines/<host>/
        let multi_dir = temp_dir.join("multi_repo");
        let multi_opts = MachineArchiveOptions {
            target_dir: multi_dir.to_string_lossy().to_string(),
            format: "both".into(),
            include_archived: true,
            machine_name: Some("LEIZUOSHENG-RTX".into()),
            group_by_machine_dir: true,
            pull_before_export: false,
            clean_existing: false,
        };
        service.export_machine_archive(&multi_opts).unwrap();
        let root_readme = fs::read_to_string(multi_dir.join("README.md")).unwrap();
        assert!(root_readme.contains("LEIZUOSHENG-RTX"));
        assert!(root_readme.contains("Codex"));
        assert!(root_readme.contains("Antigravity"));
        let multi_browse = list_archive_workspaces(&multi_dir).unwrap();
        assert_eq!(multi_browse.machines, vec!["LEIZUOSHENG-RTX".to_string()]);
        assert_eq!(multi_browse.total_conversations, 2);
        assert_eq!(restored.message_count, 3);

        let restored_convs = Repository::new(&db2).list_conversations(false, None).unwrap();
        assert_eq!(restored_convs.len(), 2);
        assert!(restored_convs.iter().any(|c| c.source_kind == "antigravity" && c.title == "Antigravity 调试"));
        assert!(restored_convs.iter().any(|c| c.source_kind == "codex_main" && c.title == "tundish design v1"));

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn test_batch_export_markdown() {
        let temp_dir = std::env::temp_dir().join(format!("cv_batch_test_{}", uuid::Uuid::new_v4()));
        let _ = fs::remove_dir_all(&temp_dir);
        fs::create_dir_all(&temp_dir).unwrap();
        let db_path = temp_dir.join("test.db");
        let backups = temp_dir.join("backups");

        let db = Arc::new(Database::new(&db_path, &backups).unwrap());
        let service = DataService::new(&db);

        {
            let conn = db.lock_conn();
            let now = chrono::Utc::now().to_rfc3339();
            conn.execute(
                "INSERT INTO conversations (id, title, source_title, title_user_edited, system_prompt, project_path, source_kind, archived, created_at, updated_at)
                 VALUES ('test-c1', '会话测试 1', '会话测试 1', 0, '系统提示词', 'C:\\proj1', 'antigravity', 0, ?1, ?2)",
                rusqlite::params![now, now],
            ).unwrap();
            conn.execute(
                "INSERT INTO conversations (id, title, source_title, title_user_edited, system_prompt, project_path, source_kind, archived, created_at, updated_at)
                 VALUES ('test-c2', '会话测试 2', '会话测试 2', 0, '', NULL, 'antigravity', 0, ?1, ?2)",
                rusqlite::params![now, now],
            ).unwrap();
        }

        let export_dir = temp_dir.join("exports");
        let count = service.batch_export_markdown(&["test-c1".to_string(), "test-c2".to_string()], &export_dir).unwrap();
        assert_eq!(count, 2);
        assert!(export_dir.join("会话测试 1.md").exists());
        assert!(export_dir.join("会话测试 2.md").exists());

        let _ = fs::remove_dir_all(temp_dir);
    }

    #[test]
    fn test_sync_archived_conversations_folder_lifecycle() {
        let temp_dir = std::env::temp_dir().join(format!("cv_arch_folder_{}", uuid::Uuid::new_v4()));
        let _ = fs::remove_dir_all(&temp_dir);
        fs::create_dir_all(&temp_dir).unwrap();

        let db = Arc::new(Database::new(&temp_dir.join("vault.db"), &temp_dir.join("backups")).unwrap());
        let repo = Repository::new(&db);

        let msgs = vec![ImportedMessagePayload {
            role: "user".into(),
            content: "已归档会话测试内容".into(),
            external_id: "u1".into(),
            parent_external_id: None,
            created_at: None,
        }];
        let (active_id, _, _, _) = repo
            .sync_import_conversation(
                "活跃会话",
                "antigravity_transcript",
                "ag-active",
                &msgs,
                Some("u1"),
                Some(r"D:\proj\ParticleTwin"),
                "antigravity",
            )
            .unwrap();
        let (archived_id, _, _, _) = repo
            .sync_import_conversation(
                "Particle Twin v2 归档",
                "antigravity_transcript",
                "ag-archived",
                &msgs,
                Some("u1"),
                Some(r"D:\proj\ParticleTwin"),
                "antigravity",
            )
            .unwrap();
        repo.set_archived(&archived_id, true).unwrap();

        let folder = temp_dir.join("archived-conversations");
        fs::create_dir_all(&folder).unwrap();
        // Place a user-owned note to ensure sync never removes unmanaged files
        let user_note = folder.join("my-custom-note.txt");
        fs::write(&user_note, "keep me").unwrap();

        let service = DataService::new(&db);
        let status = service
            .sync_archived_conversations_folder(&folder, &folder, false)
            .unwrap();
        assert_eq!(status.archived_count, 1);
        assert_eq!(status.counts_by_source.get("antigravity"), Some(&1));
        assert!(folder.join("README.md").is_file());
        let readme = fs::read_to_string(folder.join("README.md")).unwrap();
        assert!(readme.contains("Particle Twin v2 归档"));
        assert!(!readme.contains("活跃会话"));
        assert!(folder.join("antigravity").join("ParticleTwin").is_dir());
        assert!(user_note.is_file());

        // Second sync is incremental (0 new writes)
        let status2 = service
            .sync_archived_conversations_folder(&folder, &folder, false)
            .unwrap();
        assert_eq!(status2.written_files, 0);
        assert_eq!(status2.removed_files, 0);

        // Unarchive -> managed files removed cleanly while user_note stays intact
        repo.set_archived(&archived_id, false).unwrap();
        let status3 = service
            .sync_archived_conversations_folder(&folder, &folder, false)
            .unwrap();
        assert_eq!(status3.archived_count, 0);
        assert_eq!(status3.removed_files, 2);
        assert!(!folder.join("antigravity").exists());
        assert!(user_note.is_file());
        let _ = active_id;

        let _ = fs::remove_dir_all(&temp_dir);
    }
}
