use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::persistence::{Database, ImportedMessagePayload, Repository};
use crate::util::{normalize_timestamp, normalize_windows_path};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct T3CodeProject {
    pub project_id: String,
    pub name: String,
    pub root_paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct T3CodeCandidate {
    pub thread_id: String,
    pub title: String,
    pub preview: String,
    pub message_count: usize,
    pub last_modified_time: String,
    pub project_path: Option<String>,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub branch: Option<String>,
    pub is_imported: bool,
    pub archived: bool,
    pub exists_locally: bool,
    #[serde(default)]
    pub has_updates: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct T3CodeRecoveryReport {
    pub candidates: Vec<T3CodeCandidate>,
    pub total_scanned: usize,
    pub t3_home: String,
    pub db_path: Option<String>,
    pub excluded_count: usize,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct T3CodeRecoveryResult {
    pub conversation_count: usize,
    pub new_conversation_count: usize,
    pub message_count: usize,
    pub title_update_count: usize,
    pub skipped_count: usize,
    pub warnings: Vec<String>,
}

/// Encodes a T3 Code `thread_id` into a colon-free token so `Repository::source_id_from_external_id`
/// (which splits `<source_type>:<source_id>:<message_id>` at the first `:` after `<source_type>:`)
/// preserves imported IDs such as `import:codex:<uuid>` without truncating them to `"import"`.
pub fn encode_t3_source_id(thread_id: &str) -> String {
    thread_id.replace('%', "%25").replace(':', "%3A")
}

struct TempDirGuard(PathBuf);

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn safe_truncate_chars(s: &str, max_chars: usize) -> String {
    let count = s.chars().count();
    if count <= max_chars {
        s.to_string()
    } else {
        let truncated: String = s.chars().take(max_chars).collect();
        format!("{}...", truncated)
    }
}

fn safe_truncate_output(s: &str, max_chars: usize) -> String {
    let count = s.chars().count();
    if count <= max_chars {
        s.to_string()
    } else {
        let truncated: String = s.chars().take(max_chars).collect();
        format!("{}\n...[已截断]", truncated)
    }
}

fn sqlite_has_table(conn: &Connection, name: &str) -> bool {
    conn.query_row(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1 LIMIT 1",
        [name],
        |_| Ok(()),
    )
    .is_ok()
}

fn non_empty(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

fn normalize_opt_path(raw: Option<&str>) -> Option<String> {
    non_empty(raw).map(|p| normalize_windows_path(&p))
}

fn format_attachments(payload: &serde_json::Value) -> Vec<String> {
    let Some(items) = payload.get("attachments").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in items {
        let name = item
            .get("name")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("attachment");
        let mime = item
            .get("mimeType")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        match mime {
            Some(m) => out.push(format!("📎 附件: {} ({})", name, m)),
            None => out.push(format!("📎 附件: {}", name)),
        }
    }
    out
}

fn extract_payload_timestamp(payload: &serde_json::Value, fallback: Option<&str>) -> Option<String> {
    for key in ["completedAt", "startedAt", "createdAt", "updatedAt"] {
        if let Some(raw) = payload.get(key).and_then(|v| v.as_str()) {
            let norm = normalize_timestamp(raw);
            if !norm.is_empty() {
                return Some(norm);
            }
        }
    }
    fallback
        .map(normalize_timestamp)
        .filter(|s| !s.is_empty())
}

fn summarize_dynamic_tool(payload: &serde_json::Value, status: &str) -> Option<String> {
    let tool_name = non_empty(payload.get("toolName").and_then(|v| v.as_str()))
        .or_else(|| non_empty(payload.get("title").and_then(|v| v.as_str())))
        .unwrap_or_else(|| "tool".to_string());

    let summary = if let Some(input) = payload.get("input") {
        if let Some(cmd) = input.get("command").and_then(|v| v.as_str()) {
            non_empty(Some(cmd))
        } else if let Some(s) = input.as_str() {
            non_empty(Some(s))
        } else if input.is_null() {
            None
        } else {
            serde_json::to_string(input)
                .ok()
                .map(|s| safe_truncate_chars(&s, 500))
        }
    } else {
        None
    };

    let status_tag = if status.eq_ignore_ascii_case("failed") {
        " [失败]"
    } else {
        ""
    };
    Some(match summary {
        Some(arg) => format!("- **{}**{}: `{}`", tool_name, status_tag, safe_truncate_chars(&arg, 500)),
        None => format!("- **{}**{}", tool_name, status_tag),
    })
}

fn summarize_command_execution(payload: &serde_json::Value, status: &str) -> Option<String> {
    let input = non_empty(payload.get("input").and_then(|v| v.as_str()))
        .or_else(|| non_empty(payload.get("title").and_then(|v| v.as_str())));
    let output = non_empty(payload.get("output").and_then(|v| v.as_str()));
    let exit_code = payload.get("exitCode").and_then(|v| v.as_i64());

    let cmd_label = input.unwrap_or_else(|| "command".to_string());
    let status_note = match exit_code {
        Some(code) => format!("exit {}", code),
        None if !status.is_empty() => status.to_string(),
        None => "done".to_string(),
    };
    let mut line = format!("- `{}` ({})", safe_truncate_chars(&cmd_label, 240), status_note);
    if let Some(out) = output {
        if out != "Workspace preparation completed." {
            let trimmed = safe_truncate_output(&out, 800);
            line.push_str(&format!("\n  ```text\n  {}\n  ```", trimmed.replace('\n', "\n  ")));
        }
    }
    Some(line)
}

fn summarize_file_change(payload: &serde_json::Value) -> Option<String> {
    let target = non_empty(payload.get("fileName").and_then(|v| v.as_str()))
        .or_else(|| non_empty(payload.get("title").and_then(|v| v.as_str())))?;
    Some(format!("- 📝 修改文件: `{}`", target))
}

fn summarize_checkpoint(payload: &serde_json::Value) -> Option<String> {
    let files = payload.get("files").and_then(|v| v.as_array())?;
    if files.is_empty() {
        return None;
    }
    Some(format!("- 📌 检查点: {} 个文件变更", files.len()))
}

struct ThreadRow {
    thread_id: String,
    project_id: String,
    title: String,
    default_provider: Option<String>,
    updated_at: String,
    archived_at: Option<String>,
    payload_json: String,
    provider_instance_id: Option<String>,
}

struct RawTurnItem {
    turn_item_id: String,
    item_type: String,
    status: String,
    updated_at: String,
    payload_json: String,
}

struct ParsedThreadContent {
    messages: Vec<ImportedMessagePayload>,
    preview: String,
}

pub struct T3CodeRecoveryService<'a> {
    db: &'a Database,
    t3_home: PathBuf,
}

impl<'a> T3CodeRecoveryService<'a> {
    pub const SOURCE_TYPE: &'static str = "t3code_thread";
    pub const SOURCE_KIND: &'static str = "t3code";

    pub fn new(db: &'a Database, custom_home: Option<&Path>) -> Self {
        let home = if let Some(p) = custom_home {
            p.to_path_buf()
        } else {
            let portable = PathBuf::from("./data/t3code");
            if portable.is_dir() {
                portable
            } else if let Ok(env_home) = std::env::var("T3CODE_HOME") {
                PathBuf::from(env_home)
            } else {
                dirs::home_dir()
                    .map(|h| h.join(".t3"))
                    .unwrap_or_else(|| PathBuf::from(".t3"))
            }
        };

        Self { db, t3_home: home }
    }

    pub fn home_directory(&self) -> String {
        self.t3_home.to_string_lossy().to_string()
    }

    pub fn resolve_db_path(&self) -> Option<PathBuf> {
        let candidates = [
            self.t3_home.join("userdata").join("statev2.sqlite"),
            self.t3_home.join("userdata").join("state.sqlite"),
            self.t3_home.join("statev2.sqlite"),
            self.t3_home.join("state.sqlite"),
        ];
        candidates.into_iter().find(|p| p.is_file())
    }

    fn open_t3_readonly(&self, db_path: &Path) -> Result<(Connection, Option<TempDirGuard>), String> {
        if let Ok(conn) = Connection::open_with_flags(
            db_path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        ) {
            let _ = conn.busy_timeout(std::time::Duration::from_millis(3000));
            let _ = conn.pragma_update(None, "query_only", "ON");
            if conn
                .query_row("SELECT 1 FROM sqlite_master LIMIT 1", [], |_| Ok(()))
                .is_ok()
            {
                return Ok((conn, None));
            }
        }

        // Fallback: copy SQLite + WAL/SHM to a temporary directory if live T3 Code holds an exclusive lock.
        let temp_dir = std::env::temp_dir().join(format!("cv_t3_ro_{}", Uuid::new_v4()));
        fs::create_dir_all(&temp_dir)
            .map_err(|e| format!("创建 T3 Code 只读临时目录失败：{}", e))?;
        let guard = TempDirGuard(temp_dir.clone());

        let file_name = db_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("statev2.sqlite");
        let dst_db = temp_dir.join(file_name);
        fs::copy(db_path, &dst_db)
            .map_err(|e| format!("复制 T3 Code 数据库副本失败：{}", e))?;

        for suffix in ["-wal", "-shm"] {
            let sidecar = PathBuf::from(format!("{}{}", db_path.display(), suffix));
            if sidecar.is_file() {
                let dst_sidecar = temp_dir.join(format!("{}{}", file_name, suffix));
                let _ = fs::copy(&sidecar, &dst_sidecar);
            }
        }

        let conn = Connection::open_with_flags(
            &dst_db,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|e| format!("以只读模式打开 T3 Code 数据库失败：{}", e))?;
        let _ = conn.pragma_update(None, "query_only", "ON");
        Ok((conn, Some(guard)))
    }

    fn load_projects_map(conn: &Connection) -> HashMap<String, (String, String, bool)> {
        let mut map = HashMap::new();
        if !sqlite_has_table(conn, "projection_projects") {
            return map;
        }
        let Ok(mut stmt) = conn.prepare(
            "SELECT project_id, title, workspace_root, deleted_at FROM projection_projects",
        ) else {
            return map;
        };
        let Ok(rows) = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Option<String>>(3)?,
            ))
        }) else {
            return map;
        };
        for r in rows.flatten() {
            let (pid, title, root, deleted_at) = r;
            let clean_root = normalize_windows_path(&root);
            if !clean_root.is_empty() {
                map.insert(pid, (title, clean_root, deleted_at.is_some()));
            }
        }
        map
    }

    fn load_runtime_cwds(conn: &Connection) -> HashMap<String, String> {
        let mut map = HashMap::new();
        if !sqlite_has_table(conn, "provider_session_runtime") {
            return map;
        }
        let Ok(mut stmt) =
            conn.prepare("SELECT thread_id, runtime_payload_json FROM provider_session_runtime")
        else {
            return map;
        };
        let Ok(rows) = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
        }) else {
            return map;
        };
        for r in rows.flatten() {
            let (tid, Some(raw_json)) = r else {
                continue;
            };
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw_json) {
                if let Some(cwd) = normalize_opt_path(v.get("cwd").and_then(|c| c.as_str())) {
                    map.insert(tid, cwd);
                }
            }
        }
        map
    }

    fn use_v2_schema(conn: &Connection) -> bool {
        if !sqlite_has_table(conn, "orchestration_v2_projection_threads") {
            return false;
        }
        conn.query_row(
            "SELECT COUNT(*) FROM orchestration_v2_projection_threads",
            [],
            |r| r.get::<_, i64>(0),
        )
        .unwrap_or(0)
            > 0
    }

    fn resolve_project_path(
        payload: &serde_json::Value,
        project_id: &str,
        thread_id: &str,
        projects: &HashMap<String, (String, String, bool)>,
        runtime_cwds: &HashMap<String, String>,
    ) -> Option<String> {
        if let Some(wt) = normalize_opt_path(payload.get("worktreePath").and_then(|v| v.as_str())) {
            return Some(wt);
        }
        if let Some((_, root, is_deleted)) = projects.get(project_id) {
            if !is_deleted {
                return Some(root.clone());
            }
        }
        if let Some((_, root, _)) = projects.get(project_id) {
            return Some(root.clone());
        }
        runtime_cwds.get(thread_id).cloned()
    }

    fn parse_v2_turn_items(items: Vec<RawTurnItem>) -> ParsedThreadContent {
        let mut messages: Vec<ImportedMessagePayload> = Vec::new();
        let mut seen_ext_ids: HashSet<String> = HashSet::new();
        let mut prev_external_id: Option<String> = None;
        let mut preview = String::new();

        let mut pending_reasoning: Vec<String> = Vec::new();
        let mut pending_tools: Vec<String> = Vec::new();
        let mut last_trace_id: Option<String> = None;
        let mut last_trace_time: Option<String> = None;

        let mut push_msg =
            |role: &str, content: String, base_ext_id: String, created_at: Option<String>| {
                if content.trim().is_empty() {
                    return;
                }
                let mut ext_id = base_ext_id.clone();
                let mut suffix = 2usize;
                while !seen_ext_ids.insert(ext_id.clone()) {
                    ext_id = format!("{}#{}", base_ext_id, suffix);
                    suffix += 1;
                }
                messages.push(ImportedMessagePayload {
                    role: role.to_string(),
                    content,
                    external_id: ext_id.clone(),
                    parent_external_id: prev_external_id.clone(),
                    created_at,
                });
                prev_external_id = Some(ext_id);
            };

        let take_trace_sections =
            |reasoning: &mut Vec<String>, tools: &mut Vec<String>| -> Vec<String> {
                let mut sections = Vec::new();
                if !reasoning.is_empty() {
                    let body = std::mem::take(reasoning).join("\n\n");
                    sections.push(format!(
                        "<details>\n<summary>💭 <b>深度思考过程</b></summary>\n\n{}\n</details>",
                        body
                    ));
                }
                if !tools.is_empty() {
                    let count = tools.len();
                    let body = std::mem::take(tools).join("\n");
                    sections.push(format!(
                        "<details>\n<summary>🔧 <b>工具与命令执行（{} 步）</b></summary>\n\n{}\n</details>",
                        count, body
                    ));
                }
                sections
            };

        let flush_pending_trace = |reasoning: &mut Vec<String>,
                                   tools: &mut Vec<String>,
                                   trace_id: &mut Option<String>,
                                   trace_time: &mut Option<String>,
                                   push: &mut dyn FnMut(&str, String, String, Option<String>)| {
            let sections = take_trace_sections(reasoning, tools);
            if !sections.is_empty() {
                let id = trace_id
                    .take()
                    .unwrap_or_else(|| Uuid::new_v4().to_string());
                let ts = trace_time.take();
                push("assistant", sections.join("\n\n"), format!("trace:{}", id), ts);
            } else {
                *trace_id = None;
                *trace_time = None;
            }
        };

        for item in items {
            let payload: serde_json::Value =
                serde_json::from_str(&item.payload_json).unwrap_or(serde_json::Value::Null);
            let ts = extract_payload_timestamp(&payload, Some(&item.updated_at));

            match item.item_type.as_str() {
                "user_message" => {
                    flush_pending_trace(
                        &mut pending_reasoning,
                        &mut pending_tools,
                        &mut last_trace_id,
                        &mut last_trace_time,
                        &mut push_msg,
                    );

                    let mut parts = Vec::new();
                    if let Some(txt) = non_empty(payload.get("text").and_then(|v| v.as_str())) {
                        if preview.is_empty() {
                            preview = safe_truncate_chars(&txt, 120);
                        }
                        parts.push(txt);
                    }
                    parts.extend(format_attachments(&payload));

                    if !parts.is_empty() {
                        let ext_id = non_empty(payload.get("messageId").and_then(|v| v.as_str()))
                            .unwrap_or_else(|| item.turn_item_id.clone());
                        push_msg("user", parts.join("\n\n"), ext_id, ts);
                    }
                }
                "reasoning" => {
                    if let Some(txt) = non_empty(payload.get("text").and_then(|v| v.as_str())) {
                        pending_reasoning.push(txt);
                        last_trace_id = Some(item.turn_item_id);
                        last_trace_time = ts;
                    }
                }
                "command_execution" => {
                    if let Some(line) = summarize_command_execution(&payload, &item.status) {
                        pending_tools.push(line);
                        last_trace_id = Some(item.turn_item_id);
                        last_trace_time = ts;
                    }
                }
                "dynamic_tool" => {
                    if let Some(line) = summarize_dynamic_tool(&payload, &item.status) {
                        pending_tools.push(line);
                        last_trace_id = Some(item.turn_item_id);
                        last_trace_time = ts;
                    }
                }
                "file_change" => {
                    if let Some(line) = summarize_file_change(&payload) {
                        pending_tools.push(line);
                        last_trace_id = Some(item.turn_item_id);
                        last_trace_time = ts;
                    }
                }
                "checkpoint" => {
                    if let Some(line) = summarize_checkpoint(&payload) {
                        pending_tools.push(line);
                        last_trace_id = Some(item.turn_item_id);
                        last_trace_time = ts;
                    }
                }
                "assistant_message" => {
                    let mut parts = take_trace_sections(&mut pending_reasoning, &mut pending_tools);
                    last_trace_id = None;
                    last_trace_time = None;

                    if let Some(txt) = non_empty(payload.get("text").and_then(|v| v.as_str())) {
                        parts.push(txt);
                    }
                    if !parts.is_empty() {
                        let ext_id = non_empty(payload.get("messageId").and_then(|v| v.as_str()))
                            .unwrap_or_else(|| item.turn_item_id.clone());
                        push_msg("assistant", parts.join("\n\n"), ext_id, ts);
                    }
                }
                "system_notice" => {
                    flush_pending_trace(
                        &mut pending_reasoning,
                        &mut pending_tools,
                        &mut last_trace_id,
                        &mut last_trace_time,
                        &mut push_msg,
                    );
                    if let Some(msg) = non_empty(payload.get("message").and_then(|v| v.as_str()))
                        .or_else(|| non_empty(payload.get("title").and_then(|v| v.as_str())))
                    {
                        push_msg("system", msg, item.turn_item_id, ts);
                    }
                }
                _ => {}
            }
        }

        flush_pending_trace(
            &mut pending_reasoning,
            &mut pending_tools,
            &mut last_trace_id,
            &mut last_trace_time,
            &mut push_msg,
        );

        ParsedThreadContent { messages, preview }
    }

    fn parse_v2_projection_messages(conn: &Connection, thread_id: &str) -> ParsedThreadContent {
        let mut messages = Vec::new();
        let mut seen_ext_ids: HashSet<String> = HashSet::new();
        let mut prev_external_id: Option<String> = None;
        let mut preview = String::new();

        if !sqlite_has_table(conn, "orchestration_v2_projection_messages") {
            return ParsedThreadContent { messages, preview };
        }
        let Ok(mut stmt) = conn.prepare(
            "SELECT message_id, role, created_at, updated_at, payload_json
             FROM orchestration_v2_projection_messages
             WHERE thread_id = ?1
             ORDER BY created_at ASC, rowid ASC",
        ) else {
            return ParsedThreadContent { messages, preview };
        };
        let Ok(rows) = stmt.query_map([thread_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
            ))
        }) else {
            return ParsedThreadContent { messages, preview };
        };

        for r in rows.flatten() {
            let (msg_id, role, created_at, updated_at, payload_json) = r;
            let payload: serde_json::Value =
                serde_json::from_str(&payload_json).unwrap_or(serde_json::Value::Null);
            let mut parts = Vec::new();
            if let Some(txt) = non_empty(payload.get("text").and_then(|v| v.as_str())) {
                if role == "user" && preview.is_empty() {
                    preview = safe_truncate_chars(&txt, 120);
                }
                parts.push(txt);
            }
            parts.extend(format_attachments(&payload));
            if parts.is_empty() {
                continue;
            }
            let norm_role = match role.as_str() {
                "assistant" | "user" | "system" | "developer" => role,
                _ => "user".to_string(),
            };
            let ts = extract_payload_timestamp(&payload, Some(&created_at))
                .or_else(|| non_empty(Some(&normalize_timestamp(&updated_at))));
            let mut ext_id = msg_id.clone();
            let mut suffix = 2usize;
            while !seen_ext_ids.insert(ext_id.clone()) {
                ext_id = format!("{}#{}", msg_id, suffix);
                suffix += 1;
            }
            messages.push(ImportedMessagePayload {
                role: norm_role,
                content: parts.join("\n\n"),
                external_id: ext_id.clone(),
                parent_external_id: prev_external_id.clone(),
                created_at: ts,
            });
            prev_external_id = Some(ext_id);
        }

        ParsedThreadContent { messages, preview }
    }

    fn parse_v2_thread_messages(&self, conn: &Connection, thread_id: &str) -> ParsedThreadContent {
        if sqlite_has_table(conn, "orchestration_v2_projection_turn_items")
            && sqlite_has_table(conn, "orchestration_v2_turn_item_positions")
        {
            if let Ok(mut stmt) = conn.prepare(
                "SELECT ti.turn_item_id, ti.type, ti.status, ti.updated_at, ti.payload_json
                 FROM orchestration_v2_turn_item_positions p
                 JOIN orchestration_v2_projection_turn_items ti
                   ON ti.thread_id = p.thread_id AND ti.turn_item_id = p.turn_item_id
                 WHERE p.thread_id = ?1
                 ORDER BY p.ordinal ASC",
            ) {
                if let Ok(rows) = stmt.query_map([thread_id], |row| {
                    Ok(RawTurnItem {
                        turn_item_id: row.get(0)?,
                        item_type: row.get(1)?,
                        status: row.get(2)?,
                        updated_at: row.get(3)?,
                        payload_json: row.get(4)?,
                    })
                }) {
                    let items: Vec<RawTurnItem> = rows.flatten().collect();
                    if !items.is_empty() {
                        return Self::parse_v2_turn_items(items);
                    }
                }
            }
        }
        Self::parse_v2_projection_messages(conn, thread_id)
    }

    fn parse_v1_thread_messages(conn: &Connection, thread_id: &str) -> ParsedThreadContent {
        let mut messages = Vec::new();
        let mut seen_ext_ids: HashSet<String> = HashSet::new();
        let mut prev_external_id: Option<String> = None;
        let mut preview = String::new();

        if !sqlite_has_table(conn, "projection_thread_messages") {
            return ParsedThreadContent { messages, preview };
        }
        let Ok(mut stmt) = conn.prepare(
            "SELECT message_id, role, text, created_at, attachments_json
             FROM projection_thread_messages
             WHERE thread_id = ?1
             ORDER BY created_at ASC, rowid ASC",
        ) else {
            return ParsedThreadContent { messages, preview };
        };
        let Ok(rows) = stmt.query_map([thread_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, Option<String>>(4)?,
            ))
        }) else {
            return ParsedThreadContent { messages, preview };
        };

        for r in rows.flatten() {
            let (msg_id, role, text, created_at, attachments_json) = r;
            let mut parts = Vec::new();
            if let Some(txt) = non_empty(Some(&text)) {
                if role == "user" && preview.is_empty() {
                    preview = safe_truncate_chars(&txt, 120);
                }
                parts.push(txt);
            }
            if let Some(att_raw) = attachments_json {
                if let Ok(arr) = serde_json::from_str::<serde_json::Value>(&att_raw) {
                    let fake_payload = serde_json::json!({ "attachments": arr });
                    parts.extend(format_attachments(&fake_payload));
                }
            }
            if parts.is_empty() {
                continue;
            }
            let norm_role = match role.as_str() {
                "assistant" | "user" | "system" | "developer" => role,
                _ => "user".to_string(),
            };
            let ts = non_empty(Some(&normalize_timestamp(&created_at)));
            let mut ext_id = msg_id.clone();
            let mut suffix = 2usize;
            while !seen_ext_ids.insert(ext_id.clone()) {
                ext_id = format!("{}#{}", msg_id, suffix);
                suffix += 1;
            }
            messages.push(ImportedMessagePayload {
                role: norm_role,
                content: parts.join("\n\n"),
                external_id: ext_id.clone(),
                parent_external_id: prev_external_id.clone(),
                created_at: ts,
            });
            prev_external_id = Some(ext_id);
        }

        ParsedThreadContent { messages, preview }
    }

    pub fn current_projects(&self) -> Vec<T3CodeProject> {
        let Some(db_path) = self.resolve_db_path() else {
            return Vec::new();
        };
        let Ok((conn, _guard)) = self.open_t3_readonly(&db_path) else {
            return Vec::new();
        };
        let projects = Self::load_projects_map(&conn);
        let mut out: Vec<T3CodeProject> = projects
            .into_iter()
            .filter(|(_, (_, _, deleted))| !*deleted)
            .map(|(project_id, (name, root, _))| T3CodeProject {
                project_id,
                name,
                root_paths: vec![root],
            })
            .collect();
        out.sort_by(|a, b| a.name.cmp(&b.name));
        out
    }

    /// 只读扫描本地 T3 Code 会话库（`~/.t3/userdata/statev2.sqlite`）
    pub fn scan(&self) -> T3CodeRecoveryReport {
        let mut warnings = Vec::new();
        let mut candidates = Vec::new();

        if !self.t3_home.is_dir() {
            warnings.push(format!(
                "未在 {} 找到 T3 Code 数据目录",
                self.t3_home.display()
            ));
            return T3CodeRecoveryReport {
                candidates,
                total_scanned: 0,
                t3_home: self.home_directory(),
                db_path: None,
                excluded_count: 0,
                warnings,
            };
        }

        let Some(db_path) = self.resolve_db_path() else {
            warnings.push(format!(
                "未在 {} 找到 T3 Code 会话数据库 (statev2.sqlite / state.sqlite)",
                self.t3_home.display()
            ));
            return T3CodeRecoveryReport {
                candidates,
                total_scanned: 0,
                t3_home: self.home_directory(),
                db_path: None,
                excluded_count: 0,
                warnings,
            };
        };

        let db_path_str = db_path.to_string_lossy().to_string();
        let (conn, _guard) = match self.open_t3_readonly(&db_path) {
            Ok(res) => res,
            Err(e) => {
                warnings.push(e);
                return T3CodeRecoveryReport {
                    candidates,
                    total_scanned: 0,
                    t3_home: self.home_directory(),
                    db_path: Some(db_path_str),
                    excluded_count: 0,
                    warnings,
                };
            }
        };

        let repo = Repository::new(self.db);
        let excluded_ids = repo
            .excluded_source_ids(Self::SOURCE_TYPE)
            .unwrap_or_default();
        let imported_snapshots = repo
            .imported_source_snapshots(Self::SOURCE_TYPE)
            .unwrap_or_default();

        let projects = Self::load_projects_map(&conn);
        let runtime_cwds = Self::load_runtime_cwds(&conn);
        let mut excluded_count = 0;

        if Self::use_v2_schema(&conn) {
            let mut stmt = match conn.prepare(
                "SELECT thread_id, project_id, title, default_provider,
                        updated_at, archived_at, payload_json, provider_instance_id
                 FROM orchestration_v2_projection_threads
                 WHERE deleted_at IS NULL",
            ) {
                Ok(s) => s,
                Err(e) => {
                    warnings.push(format!("查询 T3 Code 会话表失败：{}", e));
                    return T3CodeRecoveryReport {
                        candidates,
                        total_scanned: 0,
                        t3_home: self.home_directory(),
                        db_path: Some(db_path_str),
                        excluded_count: 0,
                        warnings,
                    };
                }
            };

            let thread_rows: Vec<ThreadRow> = stmt
                .query_map([], |row| {
                    Ok(ThreadRow {
                        thread_id: row.get(0)?,
                        project_id: row.get(1)?,
                        title: row.get(2)?,
                        default_provider: row.get(3)?,
                        updated_at: row.get(4)?,
                        archived_at: row.get(5)?,
                        payload_json: row.get(6)?,
                        provider_instance_id: row.get(7)?,
                    })
                })
                .ok()
                .map(|rows| rows.flatten().collect())
                .unwrap_or_default();

            for row in thread_rows {
                let encoded_id = encode_t3_source_id(&row.thread_id);
                if excluded_ids.contains(&encoded_id) {
                    excluded_count += 1;
                    continue;
                }

                let parsed = self.parse_v2_thread_messages(&conn, &row.thread_id);
                if parsed.messages.is_empty() {
                    continue;
                }

                let payload: serde_json::Value =
                    serde_json::from_str(&row.payload_json).unwrap_or(serde_json::Value::Null);
                let project_path = Self::resolve_project_path(
                    &payload,
                    &row.project_id,
                    &row.thread_id,
                    &projects,
                    &runtime_cwds,
                );
                let provider = non_empty(row.default_provider.as_deref())
                    .or_else(|| non_empty(row.provider_instance_id.as_deref()));
                let model = non_empty(
                    payload
                        .get("modelSelection")
                        .and_then(|ms| ms.get("model"))
                        .and_then(|m| m.as_str()),
                );
                let branch = non_empty(payload.get("branch").and_then(|b| b.as_str()));
                let is_imported = row.thread_id.starts_with("import:")
                    || payload.get("historyOrigin").and_then(|v| v.as_str()) == Some("v1_import");
                let archived = row.archived_at.is_some();

                let title = non_empty(Some(&row.title)).unwrap_or_else(|| {
                    if !parsed.preview.is_empty() {
                        safe_truncate_chars(&parsed.preview, 60)
                    } else {
                        "T3 Code 会话".to_string()
                    }
                });
                let preview = if !parsed.preview.is_empty() {
                    parsed.preview
                } else {
                    title.clone()
                };

                let exists_locally = imported_snapshots.contains_key(&encoded_id);
                let has_updates = imported_snapshots
                    .get(&encoded_id)
                    .map(|snap| {
                        snap.has_message_or_path_updates(
                            Self::SOURCE_TYPE,
                            &encoded_id,
                            &parsed.messages,
                            project_path.as_deref(),
                        )
                    })
                    .unwrap_or(false);

                candidates.push(T3CodeCandidate {
                    thread_id: row.thread_id,
                    title,
                    preview,
                    message_count: parsed.messages.len(),
                    last_modified_time: normalize_timestamp(&row.updated_at),
                    project_path,
                    provider,
                    model,
                    branch,
                    is_imported,
                    archived,
                    exists_locally,
                    has_updates,
                });
            }
        } else if sqlite_has_table(&conn, "projection_threads") {
            let Ok(mut stmt) = conn.prepare(
                "SELECT thread_id, project_id, title, branch, worktree_path, updated_at, archived_at
                 FROM projection_threads
                 WHERE deleted_at IS NULL",
            ) else {
                warnings.push("查询 T3 Code v1 会话表失败".to_string());
                return T3CodeRecoveryReport {
                    candidates,
                    total_scanned: 0,
                    t3_home: self.home_directory(),
                    db_path: Some(db_path_str),
                    excluded_count: 0,
                    warnings,
                };
            };

            let v1_rows: Vec<(
                String,
                String,
                String,
                Option<String>,
                Option<String>,
                String,
                Option<String>,
            )> = stmt
                .query_map([], |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                        row.get(6)?,
                    ))
                })
                .ok()
                .map(|r| r.flatten().collect())
                .unwrap_or_default();

            for (tid, pid, title_raw, branch, wt, updated_at, archived_at) in v1_rows {
                let encoded_id = encode_t3_source_id(&tid);
                if excluded_ids.contains(&encoded_id) {
                    excluded_count += 1;
                    continue;
                }
                let parsed = Self::parse_v1_thread_messages(&conn, &tid);
                if parsed.messages.is_empty() {
                    continue;
                }
                let project_path = normalize_opt_path(wt.as_deref())
                    .or_else(|| projects.get(&pid).map(|(_, root, _)| root.clone()))
                    .or_else(|| runtime_cwds.get(&tid).cloned());
                let title = non_empty(Some(&title_raw)).unwrap_or_else(|| {
                    if !parsed.preview.is_empty() {
                        safe_truncate_chars(&parsed.preview, 60)
                    } else {
                        "T3 Code 会话".to_string()
                    }
                });
                let preview = if !parsed.preview.is_empty() {
                    parsed.preview
                } else {
                    title.clone()
                };
                let exists_locally = imported_snapshots.contains_key(&encoded_id);
                let has_updates = imported_snapshots
                    .get(&encoded_id)
                    .map(|snap| {
                        snap.has_message_or_path_updates(
                            Self::SOURCE_TYPE,
                            &encoded_id,
                            &parsed.messages,
                            project_path.as_deref(),
                        )
                    })
                    .unwrap_or(false);

                candidates.push(T3CodeCandidate {
                    is_imported: tid.starts_with("import:"),
                    thread_id: tid,
                    title,
                    preview,
                    message_count: parsed.messages.len(),
                    last_modified_time: normalize_timestamp(&updated_at),
                    project_path,
                    provider: None,
                    model: None,
                    branch: non_empty(branch.as_deref()),
                    archived: archived_at.is_some(),
                    exists_locally,
                    has_updates,
                });
            }
        } else {
            warnings.push("T3 Code 数据库中未找到已知会话表".to_string());
        }

        candidates.sort_by(|a, b| b.last_modified_time.cmp(&a.last_modified_time));
        let total_scanned = candidates.len();

        T3CodeRecoveryReport {
            candidates,
            total_scanned,
            t3_home: self.home_directory(),
            db_path: Some(db_path_str),
            excluded_count,
            warnings,
        }
    }

    pub fn sync_existing_titles(&self, candidates: &[T3CodeCandidate]) -> usize {
        let repo = Repository::new(self.db);
        let mut titles = HashMap::new();
        for c in candidates {
            if c.exists_locally {
                titles.insert(encode_t3_source_id(&c.thread_id), c.title.clone());
            }
        }
        repo.sync_import_titles(Self::SOURCE_TYPE, &titles)
            .unwrap_or(0)
    }

    /// Read-only background incremental sync: scans T3 Code via snapshot copy and imports
    /// any new or updated threads (respecting excluded IDs) without touching T3 Code's DB.
    pub fn auto_sync(&self) -> crate::services::ClientAutoSyncResult {
        let report = self.scan();
        let mut warnings = report.warnings.clone();
        let title_synced = self.sync_existing_titles(&report.candidates);

        let to_sync: Vec<T3CodeCandidate> = report
            .candidates
            .iter()
            .filter(|c| !c.exists_locally || c.has_updates)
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

        crate::services::ClientAutoSyncResult {
            scanned_count: report.candidates.len(),
            synced_conversation_count: synced_convs,
            new_conversation_count: new_convs,
            message_count: messages,
            title_update_count: title_synced + rec_title_updates,
            archive_state_change_count: 0,
            warnings,
            synced_at: chrono::Utc::now().to_rfc3339(),
        }
    }

    fn load_messages_for_thread(
        &self,
        conn: &Connection,
        is_v2: bool,
        thread_id: &str,
    ) -> Vec<ImportedMessagePayload> {
        if is_v2 {
            self.parse_v2_thread_messages(conn, thread_id).messages
        } else {
            Self::parse_v1_thread_messages(conn, thread_id).messages
        }
    }

    pub fn recover(&self, candidates: &[T3CodeCandidate]) -> T3CodeRecoveryResult {
        let repo = Repository::new(self.db);
        let excluded_ids = repo
            .excluded_source_ids(Self::SOURCE_TYPE)
            .unwrap_or_default();

        let mut conversations = 0;
        let mut new_conversations = 0;
        let mut messages = 0;
        let mut title_updates = 0;
        let mut skipped = 0;
        let mut warnings = Vec::new();

        let Some(db_path) = self.resolve_db_path() else {
            warnings.push("未找到 T3 Code 数据库文件".to_string());
            return T3CodeRecoveryResult {
                conversation_count: 0,
                new_conversation_count: 0,
                message_count: 0,
                title_update_count: 0,
                skipped_count: candidates.len(),
                warnings,
            };
        };

        let (conn, _guard) = match self.open_t3_readonly(&db_path) {
            Ok(res) => res,
            Err(e) => {
                warnings.push(e);
                return T3CodeRecoveryResult {
                    conversation_count: 0,
                    new_conversation_count: 0,
                    message_count: 0,
                    title_update_count: 0,
                    skipped_count: candidates.len(),
                    warnings,
                };
            }
        };
        let is_v2 = Self::use_v2_schema(&conn);

        for candidate in candidates {
            let encoded_id = encode_t3_source_id(&candidate.thread_id);
            if excluded_ids.contains(&encoded_id) {
                skipped += 1;
                warnings.push(format!("“{}”已被排除，跳过恢复", candidate.title));
                continue;
            }

            let imported_messages =
                self.load_messages_for_thread(&conn, is_v2, &candidate.thread_id);
            if imported_messages.is_empty() {
                skipped += 1;
                warnings.push(format!("“{}”没有可解析的有效消息", candidate.title));
                continue;
            }

            let active_ext_id = imported_messages.last().map(|m| m.external_id.as_str());
            match repo.sync_import_conversation(
                &candidate.title,
                Self::SOURCE_TYPE,
                &encoded_id,
                &imported_messages,
                active_ext_id,
                candidate.project_path.as_deref(),
                Self::SOURCE_KIND,
            ) {
                Ok((_id, inserted, created, title_updated)) => {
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

        T3CodeRecoveryResult {
            conversation_count: conversations,
            new_conversation_count: new_conversations,
            message_count: messages,
            title_update_count: title_updates,
            skipped_count: skipped,
            warnings,
        }
    }

    /// Synchronizes a single T3 Code thread (accepts either raw `thread_id` or encoded `source_id`).
    pub fn recover_single_thread(&self, thread_id_or_encoded: &str) -> Result<usize, String> {
        let report = self.scan();
        let Some(cand) = report.candidates.into_iter().find(|c| {
            c.thread_id == thread_id_or_encoded
                || encode_t3_source_id(&c.thread_id) == thread_id_or_encoded
        }) else {
            return Ok(0);
        };
        let res = self.recover(&[cand]);
        if let Some(first_err) = res.warnings.first() {
            if res.conversation_count == 0 {
                return Err(first_err.clone());
            }
        }
        Ok(res.message_count)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    fn create_v2_fixture_db(t3_home: &Path) {
        let userdata = t3_home.join("userdata");
        fs::create_dir_all(&userdata).unwrap();
        let db_path = userdata.join("statev2.sqlite");
        let conn = Connection::open(&db_path).unwrap();

        conn.execute_batch(
            r#"
            CREATE TABLE projection_projects (
                project_id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                workspace_root TEXT NOT NULL,
                deleted_at TEXT
            );
            CREATE TABLE orchestration_v2_projection_threads (
                thread_id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                title TEXT NOT NULL,
                default_provider TEXT NOT NULL,
                runtime_mode TEXT NOT NULL,
                interaction_mode TEXT NOT NULL,
                active_provider_thread_id TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                archived_at TEXT,
                deleted_at TEXT,
                payload_json TEXT NOT NULL,
                provider_instance_id TEXT
            );
            CREATE TABLE orchestration_v2_projection_turn_items (
                turn_item_id TEXT PRIMARY KEY,
                thread_id TEXT NOT NULL,
                run_id TEXT,
                node_id TEXT,
                provider_thread_id TEXT,
                provider_turn_id TEXT,
                parent_item_id TEXT,
                ordinal INTEGER NOT NULL,
                type TEXT NOT NULL,
                status TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                payload_json TEXT NOT NULL
            );
            CREATE TABLE orchestration_v2_turn_item_positions (
                thread_id TEXT NOT NULL,
                turn_item_id TEXT NOT NULL,
                ordinal INTEGER NOT NULL,
                PRIMARY KEY (thread_id, turn_item_id)
            );
            CREATE TABLE provider_session_runtime (
                thread_id TEXT PRIMARY KEY,
                runtime_payload_json TEXT
            );
            "#,
        )
        .unwrap();

        conn.execute(
            "INSERT INTO projection_projects (project_id, title, workspace_root, deleted_at)
             VALUES ('proj-1', 'tools', 'E:\\tools', NULL),
                    ('proj-del', 'old_proj', 'E:\\old_proj', '2026-11-01T00:00:00Z')",
            [],
        )
        .unwrap();

        // Thread 1: Native UUID thread with worktreePath null (falls back to projection_projects)
        conn.execute(
            "INSERT INTO orchestration_v2_projection_threads VALUES (
                '410e5f32-1c36-4ae3-ad04-ea747ada889a', 'proj-1', '联合开发两个本地软件', 'antigravity',
                'full-access', 'default', NULL,
                '2026-11-24T07:02:41.116Z', '2026-11-24T07:25:02.197Z', NULL, NULL,
                '{\"modelSelection\":{\"model\":\"gemini-pro-orchestrator-neon\"},\"branch\":\"feat/t3\",\"worktreePath\":null}',
                'antigravity'
            )",
            [],
        )
        .unwrap();

        // Thread 2 & 3: Imported colon-prefixed threads sharing 'import:codex:' prefix
        conn.execute(
            "INSERT INTO orchestration_v2_projection_threads VALUES (
                'import:codex:01a1a5a1-138b-77f3-84ca-5141bb9aaaea', 'proj-del', 'A-1104-VIT PAPER', 'codex',
                'full-access', 'default', NULL,
                '2026-11-04T08:16:01.282Z', '2026-11-06T06:19:25.847Z', NULL, NULL,
                '{\"historyOrigin\":\"v1_import\",\"modelSelection\":{\"model\":\"gpt-6-astra\"},\"worktreePath\":\"E:\\\\worktrees\\\\wt-a\"}',
                'codex'
            ), (
                'import:claudeAgent:f775edfb-fb90-495a-bf6b-f489b10ccb21', 'proj-missing', 'claude-vit', 'claudeAgent',
                'full-access', 'default', NULL,
                '2026-10-22T10:43:20.162Z', '2026-10-26T06:00:50.242Z', '2026-11-01T00:00:00Z', NULL,
                '{\"historyOrigin\":\"v1_import\",\"modelSelection\":{\"model\":\"claude-opus-5-5\"}}',
                'claudeAgent'
            ), (
                'deleted-thread', 'proj-1', 'Should be ignored', 'antigravity',
                'full-access', 'default', NULL,
                '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z', NULL, '2026-11-02T00:00:00Z',
                '{}', 'antigravity'
            )",
            [],
        )
        .unwrap();

        conn.execute(
            "INSERT INTO provider_session_runtime VALUES ('import:claudeAgent:f775edfb-fb90-495a-bf6b-f489b10ccb21', '{\"cwd\":\"E:\\\\hjj_paper\\\\vit_paper\"}')",
            [],
        )
        .unwrap();

        let turn_items = vec![
            (
                "ti-u1",
                "410e5f32-1c36-4ae3-ad04-ea747ada889a",
                1i64,
                "user_message",
                "completed",
                "2026-11-24T07:02:41.117Z",
                r#"{"messageId":"msg-u1","text":"请显示 T3 Code 会话","attachments":[{"name":"ui.png","mimeType":"image/png"}]}"#,
            ),
            (
                "ti-r1",
                "410e5f32-1c36-4ae3-ad04-ea747ada889a",
                2,
                "reasoning",
                "completed",
                "2026-11-24T07:02:42.000Z",
                r#"{"text":"Analyzing statev2.sqlite tables"}"#,
            ),
            (
                "ti-cmd1",
                "410e5f32-1c36-4ae3-ad04-ea747ada889a",
                3,
                "command_execution",
                "completed",
                "2026-11-24T07:02:43.000Z",
                r#"{"title":"Inspect","input":"sqlite3 statev2.sqlite","output":"54 tables","exitCode":0}"#,
            ),
            (
                "ti-tool1",
                "410e5f32-1c36-4ae3-ad04-ea747ada889a",
                4,
                "dynamic_tool",
                "completed",
                "2026-11-24T07:02:44.000Z",
                r#"{"toolName":"read_file","input":{"path":"src/App.tsx"}}"#,
            ),
            (
                "ti-fc1",
                "410e5f32-1c36-4ae3-ad04-ea747ada889a",
                5,
                "file_change",
                "completed",
                "2026-11-24T07:02:45.000Z",
                r#"{"fileName":"src/App.tsx"}"#,
            ),
            (
                "ti-a1",
                "410e5f32-1c36-4ae3-ad04-ea747ada889a",
                6,
                "assistant_message",
                "completed",
                "2026-11-24T07:02:46.000Z",
                r#"{"messageId":"msg-a1","text":"已完成分析，支持 T3 Code 会话。"}"#,
            ),
            (
                "ti-imp1-u",
                "import:codex:01a1a5a1-138b-77f3-84ca-5141bb9aaaea",
                1,
                "user_message",
                "completed",
                "2026-11-04T08:16:01.282Z",
                r#"{"messageId":"imp-u1","text":"First codex prompt"}"#,
            ),
            (
                "ti-imp2-u",
                "import:claudeAgent:f775edfb-fb90-495a-bf6b-f489b10ccb21",
                1,
                "user_message",
                "completed",
                "2026-10-22T10:43:20.162Z",
                r#"{"messageId":"imp2-u1","text":"First claude prompt"}"#,
            ),
        ];

        for (id, tid, ord, typ, status, upd, pj) in turn_items {
            conn.execute(
                "INSERT INTO orchestration_v2_projection_turn_items
                 (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                rusqlite::params![id, tid, ord, typ, status, upd, pj],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO orchestration_v2_turn_item_positions (thread_id, turn_item_id, ordinal)
                 VALUES (?1, ?2, ?3)",
                rusqlite::params![tid, id, ord],
            )
            .unwrap();
        }
    }

    #[test]
    fn test_t3code_v2_scan_recover_incremental_and_exclusions() {
        let temp_dir = std::env::temp_dir().join(format!("test_t3_v2_{}", Uuid::new_v4()));
        let t3_home = temp_dir.join("t3home");
        create_v2_fixture_db(&t3_home);

        let vault_db = Arc::new(
            Database::new(&temp_dir.join("vault.db"), &temp_dir.join("backups")).unwrap(),
        );
        let svc = T3CodeRecoveryService::new(&vault_db, Some(&t3_home));

        let projects = svc.current_projects();
        assert_eq!(projects.len(), 1);
        assert_eq!(projects[0].root_paths[0], r"E:\tools");

        let report = svc.scan();
        assert_eq!(report.candidates.len(), 3);
        assert!(report.candidates.iter().all(|c| !c.exists_locally));

        let native = report
            .candidates
            .iter()
            .find(|c| c.thread_id == "410e5f32-1c36-4ae3-ad04-ea747ada889a")
            .unwrap();
        assert_eq!(native.project_path.as_deref(), Some(r"E:\tools"));
        assert_eq!(native.provider.as_deref(), Some("antigravity"));
        assert_eq!(native.model.as_deref(), Some("gemini-pro-orchestrator-neon"));
        assert_eq!(native.branch.as_deref(), Some("feat/t3"));
        assert!(!native.is_imported);
        assert_eq!(native.message_count, 2);

        let imp_codex = report
            .candidates
            .iter()
            .find(|c| c.thread_id == "import:codex:01a1a5a1-138b-77f3-84ca-5141bb9aaaea")
            .unwrap();
        assert_eq!(imp_codex.project_path.as_deref(), Some(r"E:\worktrees\wt-a"));
        assert!(imp_codex.is_imported);

        let imp_claude = report
            .candidates
            .iter()
            .find(|c| c.thread_id == "import:claudeAgent:f775edfb-fb90-495a-bf6b-f489b10ccb21")
            .unwrap();
        assert_eq!(imp_claude.project_path.as_deref(), Some(r"E:\hjj_paper\vit_paper"));
        assert!(imp_claude.archived);

        // Recover all 3 threads (two share 'import:' prefix and must not collide)
        let res = svc.recover(&report.candidates);
        assert_eq!(res.new_conversation_count, 3);
        assert_eq!(res.conversation_count, 3);
        assert_eq!(res.message_count, 4);

        // Verify stored messages & collapsible trace blocks
        let repo = Repository::new(&vault_db);
        let convs = repo.list_conversation_summaries(false, None).unwrap();
        assert_eq!(convs.len(), 3);
        assert!(convs.iter().all(|c| c.source_kind == "t3code"));

        let native_conv = convs
            .iter()
            .find(|c| c.title == "联合开发两个本地软件")
            .unwrap();
        let native_msgs = repo.list_messages(&native_conv.id).unwrap();
        assert_eq!(native_msgs.len(), 2);
        assert!(native_msgs[0].content.contains("ui.png (image/png)"));
        assert!(native_msgs[1].content.contains("深度思考过程"));
        assert!(native_msgs[1].content.contains("Analyzing statev2.sqlite tables"));
        assert!(native_msgs[1].content.contains("工具与命令执行（3 步）"));
        assert!(native_msgs[1].content.contains("src/App.tsx"));
        assert!(native_msgs[1].content.contains("已完成分析，支持 T3 Code 会话。"));

        // Re-scan: all exist locally and have no updates
        let report2 = svc.scan();
        assert!(report2.candidates.iter().all(|c| c.exists_locally && !c.has_updates));

        // Append a new message to native thread in T3 DB -> has_updates becomes true
        {
            let t3_conn = Connection::open(t3_home.join("userdata").join("statev2.sqlite")).unwrap();
            t3_conn.execute(
                "INSERT INTO orchestration_v2_projection_turn_items
                 (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
                 VALUES ('ti-u2', '410e5f32-1c36-4ae3-ad04-ea747ada889a', 7, 'user_message', 'completed', '2026-11-24T07:30:00Z', '{\"messageId\":\"msg-u2\",\"text\":\"继续\"}')",
                [],
            ).unwrap();
            t3_conn.execute(
                "INSERT INTO orchestration_v2_turn_item_positions (thread_id, turn_item_id, ordinal)
                 VALUES ('410e5f32-1c36-4ae3-ad04-ea747ada889a', 'ti-u2', 7)",
                [],
            ).unwrap();
        }
        let report3 = svc.scan();
        let native3 = report3
            .candidates
            .iter()
            .find(|c| c.thread_id == "410e5f32-1c36-4ae3-ad04-ea747ada889a")
            .unwrap();
        assert!(native3.exists_locally);
        assert!(native3.has_updates);

        // Delete one imported thread and verify exclusion prevents re-import without affecting the other
        let imp_codex_conv = convs.iter().find(|c| c.title == "A-1104-VIT PAPER").unwrap();
        assert!(repo.delete_conversation(&imp_codex_conv.id).unwrap());
        let report4 = svc.scan();
        assert_eq!(report4.excluded_count, 1);
        assert_eq!(report4.candidates.len(), 2);
        assert!(report4
            .candidates
            .iter()
            .any(|c| c.thread_id == "import:claudeAgent:f775edfb-fb90-495a-bf6b-f489b10ccb21"));

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn test_t3code_v1_fallback_table() {
        let temp_dir = std::env::temp_dir().join(format!("test_t3_v1_{}", Uuid::new_v4()));
        let t3_home = temp_dir.join("t3home");
        let userdata = t3_home.join("userdata");
        fs::create_dir_all(&userdata).unwrap();
        let conn = Connection::open(userdata.join("state.sqlite")).unwrap();
        conn.execute_batch(
            "CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace_root TEXT NOT NULL, deleted_at TEXT);
             CREATE TABLE projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, branch TEXT, worktree_path TEXT, updated_at TEXT NOT NULL, archived_at TEXT, deleted_at TEXT);
             CREATE TABLE projection_thread_messages (message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL, attachments_json TEXT);
             INSERT INTO projection_projects VALUES ('p1', 'demo', 'D:\\demo', NULL);
             INSERT INTO projection_threads VALUES ('t-v1', 'p1', 'V1 Thread', 'main', NULL, '2026-10-01T00:00:00Z', NULL, NULL);
             INSERT INTO projection_thread_messages VALUES ('m1', 't-v1', 'user', 'Hello v1', '2026-10-01T00:00:01Z', NULL),
                                                       ('m2', 't-v1', 'assistant', 'Reply v1', '2026-10-01T00:00:02Z', NULL);",
        )
        .unwrap();
        drop(conn);

        let vault_db = Arc::new(
            Database::new(&temp_dir.join("vault.db"), &temp_dir.join("backups")).unwrap(),
        );
        let svc = T3CodeRecoveryService::new(&vault_db, Some(&t3_home));
        let report = svc.scan();
        assert_eq!(report.candidates.len(), 1);
        assert_eq!(report.candidates[0].project_path.as_deref(), Some(r"D:\demo"));
        assert_eq!(report.candidates[0].message_count, 2);

        let res = svc.recover(&report.candidates);
        assert_eq!(res.new_conversation_count, 1);
        assert_eq!(res.message_count, 2);

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    #[ignore = "Manual integration test reading local ~/.t3/userdata/statev2.sqlite"]
    fn test_real_t3code_scan_and_recover() {
        let Some(home) = dirs::home_dir().map(|h| h.join(".t3")) else {
            return;
        };
        if !home.is_dir() {
            return;
        }
        let temp_dir = std::env::temp_dir().join(format!("test_t3_real_{}", Uuid::new_v4()));
        fs::create_dir_all(&temp_dir).unwrap();
        let db = Database::new(&temp_dir.join("test.db"), &temp_dir.join("backups")).unwrap();
        let svc = T3CodeRecoveryService::new(&db, Some(&home));

        let report = svc.scan();
        println!(
            "T3 Code scanned={}, excluded={}, warnings={:?}",
            report.candidates.len(),
            report.excluded_count,
            report.warnings
        );
        for c in &report.candidates {
            println!(
                "  thread={} title='{}' msgs={} provider={:?} model={:?} imported={} path={:?}",
                c.thread_id, c.title, c.message_count, c.provider, c.model, c.is_imported, c.project_path
            );
        }
        assert!(report.warnings.is_empty(), "Unexpected warnings: {:?}", report.warnings);
        assert!(!report.candidates.is_empty(), "Expected at least 1 T3 Code candidate");

        let res = svc.recover(&report.candidates);
        println!(
            "Recovered: convs={}, new={}, msgs={}, warnings={:?}",
            res.conversation_count, res.new_conversation_count, res.message_count, res.warnings
        );
        assert_eq!(res.new_conversation_count, report.candidates.len());

        let report2 = svc.scan();
        assert!(
            report2.candidates.iter().all(|c| c.exists_locally && !c.has_updates),
            "Re-scan after clean recovery should report no updates"
        );

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn test_resolve_vault_conversation_t3code_ids() {
        let temp_dir = std::env::temp_dir().join(format!("test_t3_resolve_{}", Uuid::new_v4()));
        let t3_home = temp_dir.join("t3home");
        create_v2_fixture_db(&t3_home);

        let vault_db = Arc::new(
            Database::new(&temp_dir.join("vault.db"), &temp_dir.join("backups")).unwrap(),
        );
        let svc = T3CodeRecoveryService::new(&vault_db, Some(&t3_home));
        let report = svc.scan();
        svc.recover(&report.candidates);

        let native_id = "410e5f32-1c36-4ae3-ad04-ea747ada889a";
        let resolved_native = crate::services::prism_bridge::resolve_vault_conversation(&vault_db, native_id)
            .expect("resolve native t3code UUID");
        assert_eq!(resolved_native.1, "t3code");

        let imported_raw = "import:codex:01a1a5a1-138b-77f3-84ca-5141bb9aaaea";
        let resolved_imp_raw = crate::services::prism_bridge::resolve_vault_conversation(&vault_db, imported_raw)
            .expect("resolve raw import:codex thread ID");
        assert_eq!(resolved_imp_raw.1, "t3code");
        assert_ne!(resolved_imp_raw.0, resolved_native.0);

        let imported_encoded = encode_t3_source_id(imported_raw);
        let resolved_imp_enc = crate::services::prism_bridge::resolve_vault_conversation(&vault_db, &imported_encoded)
            .expect("resolve encoded import:codex thread ID");
        assert_eq!(resolved_imp_enc, resolved_imp_raw);

        let resolved_vault_id = crate::services::prism_bridge::resolve_vault_conversation(&vault_db, &resolved_native.0)
            .expect("resolve by vault conversation id");
        assert_eq!(resolved_vault_id, resolved_native);

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn test_t3code_auto_sync_is_incremental_and_idempotent() {
        let temp_dir = std::env::temp_dir().join(format!("test_t3_autosync_{}", Uuid::new_v4()));
        let t3_home = temp_dir.join("t3home");
        create_v2_fixture_db(&t3_home);

        let vault_db = Arc::new(
            Database::new(&temp_dir.join("vault.db"), &temp_dir.join("backups")).unwrap(),
        );
        let svc = T3CodeRecoveryService::new(&vault_db, Some(&t3_home));

        let first = svc.auto_sync();
        assert!(first.scanned_count >= 2);
        assert_eq!(first.new_conversation_count, first.scanned_count);
        assert!(first.message_count > 0);

        // Second auto_sync with no external changes must be a clean no-op
        let second = svc.auto_sync();
        assert_eq!(second.new_conversation_count, 0);
        assert_eq!(second.synced_conversation_count, 0);
        assert_eq!(second.message_count, 0);

        let _ = fs::remove_dir_all(&temp_dir);
    }
}
