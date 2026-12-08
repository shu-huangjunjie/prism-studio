//! Native local Agent bridge for PrismStudio's VS Code-style docked Agent Panel.
//!
//! Speaks the real local bidirectional protocols of all three clients so PrismStudio
//! shares the exact same live conversations with local desktop/CLI clients:
//! - **Antigravity**: `agy.exe acp --stdio --app-data-dir antigravity` (ACP JSON-RPC 2.0)
//! - **Codex**: `codex.exe app-server --stdio` (Codex App-Server JSON-RPC 2.0)
//! - **Claude Code**: `claude.exe -p --output-format stream-json --verbose --include-partial-messages`
//!   plus native `~/.claude/projects/*/*.jsonl` history & live sync watcher.

use std::collections::{HashMap, VecDeque};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};
use uuid::Uuid;

use crate::services::{process_util, quick_launch};

pub const AGENT_EVENT_NAME: &str = "prism://agent-event";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentProvider {
    Antigravity,
    Codex,
    Claude,
}

impl AgentProvider {
    pub fn label(self) -> &'static str {
        match self {
            AgentProvider::Antigravity => "Antigravity",
            AgentProvider::Codex => "Codex",
            AgentProvider::Claude => "Claude Code",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentPermissionMode {
    Auto,
    AcceptEdits,
    Ask,
    Plan,
}

impl Default for AgentPermissionMode {
    fn default() -> Self {
        AgentPermissionMode::Auto
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentProviderInfo {
    pub provider: AgentProvider,
    pub label: String,
    pub available: bool,
    pub executable_path: Option<String>,
    pub desktop_running: bool,
    pub sync_note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentModelOption {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSessionSummary {
    pub provider: AgentProvider,
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
    #[serde(default)]
    pub file_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentToolCall {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub status: String,
    pub summary: String,
    #[serde(default)]
    pub output: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentMessage {
    pub id: String,
    pub role: String,
    pub content: String,
    #[serde(default)]
    pub thinking: Option<String>,
    #[serde(default)]
    pub tool_calls: Vec<AgentToolCall>,
    #[serde(default)]
    pub timestamp: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSessionLoaded {
    pub provider: AgentProvider,
    pub session_id: String,
    pub title: String,
    pub cwd: Option<String>,
    pub models: Vec<AgentModelOption>,
    pub current_model: Option<String>,
    pub messages: Vec<AgentMessage>,
    pub file_path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentApprovalRequest {
    pub request_id: String,
    pub provider: AgentProvider,
    pub session_id: String,
    pub title: String,
    pub detail: String,
    pub kind: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AgentStreamEvent {
    #[serde(rename_all = "camelCase")]
    TurnStarted {
        provider: AgentProvider,
        session_id: String,
        turn_id: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    TextDelta {
        provider: AgentProvider,
        session_id: String,
        delta: String,
    },
    #[serde(rename_all = "camelCase")]
    ThoughtDelta {
        provider: AgentProvider,
        session_id: String,
        delta: String,
    },
    #[serde(rename_all = "camelCase")]
    ToolStart {
        provider: AgentProvider,
        session_id: String,
        tool: AgentToolCall,
    },
    #[serde(rename_all = "camelCase")]
    ToolUpdate {
        provider: AgentProvider,
        session_id: String,
        tool_id: String,
        status: String,
        summary: Option<String>,
        output_delta: Option<String>,
        output: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    TurnCompleted {
        provider: AgentProvider,
        session_id: String,
        status: String,
        error: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    SessionUpdated {
        provider: AgentProvider,
        session_id: String,
        title: Option<String>,
        usage_used: Option<u64>,
        usage_size: Option<u64>,
    },
    #[serde(rename_all = "camelCase")]
    SessionSynced {
        provider: AgentProvider,
        session_id: String,
        messages: Vec<AgentMessage>,
        source: String,
    },
    #[serde(rename_all = "camelCase")]
    SessionsChanged {
        provider: AgentProvider,
    },
    #[serde(rename_all = "camelCase")]
    ApprovalRequired {
        approval: AgentApprovalRequest,
    },
    #[serde(rename_all = "camelCase")]
    Error {
        provider: AgentProvider,
        session_id: Option<String>,
        message: String,
    },
}

// ---------------------------------------------------------------------------
// Executable discovery (extends quick_launch with WindowsApps MSIX Codex lookup)
// ---------------------------------------------------------------------------

#[cfg(windows)]
fn find_codex_msix_executable() -> Option<PathBuf> {
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegEnumKeyExW, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER,
        KEY_ENUMERATE_SUB_KEYS, KEY_QUERY_VALUE, REG_VALUE_TYPE,
    };

    const SUBKEY: &str =
        r"Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages";

    unsafe {
        let mut root = HKEY::default();
        let subkey_w = HSTRING::from(SUBKEY);
        if RegOpenKeyExW(
            HKEY_CURRENT_USER,
            PCWSTR(subkey_w.as_ptr()),
            Some(0),
            KEY_ENUMERATE_SUB_KEYS | KEY_QUERY_VALUE,
            &mut root,
        ) != ERROR_SUCCESS
        {
            return None;
        }
        let mut idx: u32 = 0;
        let mut matches: Vec<PathBuf> = Vec::new();
        loop {
            let mut name_buf = [0u16; 260];
            let mut name_len = name_buf.len() as u32;
            let err = RegEnumKeyExW(
                root,
                idx,
                Some(windows::core::PWSTR(name_buf.as_mut_ptr())),
                &mut name_len,
                None,
                None,
                None,
                None,
            );
            if err != ERROR_SUCCESS {
                break;
            }
            idx += 1;
            let pkg_name = String::from_utf16_lossy(&name_buf[..name_len as usize]);
            if !pkg_name.to_ascii_lowercase().starts_with("openai.codex_") {
                continue;
            }
            let mut pkg_key = HKEY::default();
            let pkg_w = HSTRING::from(&pkg_name);
            if RegOpenKeyExW(
                root,
                PCWSTR(pkg_w.as_ptr()),
                Some(0),
                KEY_QUERY_VALUE,
                &mut pkg_key,
            ) == ERROR_SUCCESS
            {
                let val_name = HSTRING::from("PackageRootFolder");
                let mut val_type = REG_VALUE_TYPE(0);
                let mut byte_len: u32 = 0;
                if RegQueryValueExW(
                    pkg_key,
                    PCWSTR(val_name.as_ptr()),
                    None,
                    Some(&mut val_type),
                    None,
                    Some(&mut byte_len),
                ) == ERROR_SUCCESS
                    && byte_len > 2
                {
                    let mut buf = vec![0u8; byte_len as usize];
                    if RegQueryValueExW(
                        pkg_key,
                        PCWSTR(val_name.as_ptr()),
                        None,
                        Some(&mut val_type),
                        Some(buf.as_mut_ptr()),
                        Some(&mut byte_len),
                    ) == ERROR_SUCCESS
                    {
                        let u16s: Vec<u16> = buf[..(byte_len as usize / 2) * 2]
                            .chunks_exact(2)
                            .map(|c| u16::from_le_bytes([c[0], c[1]]))
                            .take_while(|&w| w != 0)
                            .collect();
                        let root_folder = String::from_utf16_lossy(&u16s);
                        let exe = PathBuf::from(&root_folder)
                            .join("app")
                            .join("resources")
                            .join("codex.exe");
                        if exe.is_file() {
                            matches.push(exe);
                        }
                    }
                }
                let _ = RegCloseKey(pkg_key);
            }
        }
        let _ = RegCloseKey(root);
        matches
            .into_iter()
            .max_by_key(|p| fs::metadata(p).and_then(|m| m.modified()).ok())
    }
}

#[cfg(not(windows))]
fn find_codex_msix_executable() -> Option<PathBuf> {
    None
}

pub fn resolve_provider_executable(provider: AgentProvider) -> Option<PathBuf> {
    match provider {
        AgentProvider::Antigravity => quick_launch::find_agy_cli_executable(),
        AgentProvider::Codex => {
            // Prefer Codex Desktop MSIX bundled codex.exe if installed (matches Codex Desktop 0.174+ schema),
            // otherwise fall back to quick_launch CLI discovery.
            find_codex_msix_executable().or_else(quick_launch::find_codex_cli_executable)
        }
        AgentProvider::Claude => quick_launch::find_claude_cli_executable(),
    }
}

fn spawn_hidden_command(program: &Path) -> Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let is_cmd = program
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("cmd") || e.eq_ignore_ascii_case("bat"));
        let mut cmd = if is_cmd {
            let mut c = Command::new("cmd.exe");
            c.args(["/C", &program.to_string_lossy()]);
            c
        } else {
            Command::new(program)
        };
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd
    }
    #[cfg(not(windows))]
    {
        Command::new(program)
    }
}

// ---------------------------------------------------------------------------
// Generic Persistent JSON-RPC 2.0 over stdio Client
// ---------------------------------------------------------------------------

struct JsonRpcProcess {
    child: Mutex<Child>,
    stdin: Mutex<ChildStdin>,
    next_id: AtomicU64,
    pending: Arc<Mutex<HashMap<u64, mpsc::Sender<Value>>>>,
    alive: Arc<AtomicBool>,
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
}

impl JsonRpcProcess {
    fn spawn<N, R>(
        program: &Path,
        args: &[&str],
        cwd: Option<&Path>,
        on_notification: N,
        on_server_request: R,
    ) -> Result<Arc<Self>, String>
    where
        N: Fn(&str, &Value) + Send + Sync + 'static,
        R: Fn(&Arc<JsonRpcProcess>, Value, &str, &Value) + Send + Sync + 'static,
    {
        let mut cmd = spawn_hidden_command(program);
        cmd.args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(dir) = cwd.filter(|d| d.is_dir()) {
            cmd.current_dir(dir);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("无法启动 {}：{}", program.display(), e))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "无法获取子进程 stdin".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "无法获取子进程 stdout".to_string())?;
        let stderr = child.stderr.take();

        let pending: Arc<Mutex<HashMap<u64, mpsc::Sender<Value>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let alive = Arc::new(AtomicBool::new(true));
        let stderr_tail: Arc<Mutex<VecDeque<String>>> =
            Arc::new(Mutex::new(VecDeque::with_capacity(24)));

        let proc_arc = Arc::new(Self {
            child: Mutex::new(child),
            stdin: Mutex::new(stdin),
            next_id: AtomicU64::new(1),
            pending: pending.clone(),
            alive: alive.clone(),
            stderr_tail: stderr_tail.clone(),
        });

        // Drain stderr into bounded ring buffer
        if let Some(err_pipe) = stderr {
            let tail = stderr_tail.clone();
            std::thread::spawn(move || {
                let reader = BufReader::new(err_pipe);
                for line in reader.lines().map_while(Result::ok) {
                    let trimmed = line.trim().to_string();
                    if trimmed.is_empty() {
                        continue;
                    }
                    if let Ok(mut guard) = tail.lock() {
                        if guard.len() >= 20 {
                            guard.pop_front();
                        }
                        guard.push_back(trimmed);
                    }
                }
            });
        }

        // Stdout JSON-RPC dispatcher thread
        let on_notif = Arc::new(on_notification);
        let on_req = Arc::new(on_server_request);
        let proc_weak = Arc::downgrade(&proc_arc);
        std::thread::spawn(move || {
            let reader = BufReader::new(stdout);
            for line in reader.lines().map_while(Result::ok) {
                let trimmed = line.trim();
                if !trimmed.starts_with('{') {
                    continue;
                }
                let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };
                let has_id = val.get("id").is_some_and(|v| !v.is_null());
                let method = val.get("method").and_then(Value::as_str);

                if has_id && method.is_none() {
                    // Response to our client request
                    if let Some(id_num) = val.get("id").and_then(Value::as_u64) {
                        let tx = pending.lock().ok().and_then(|mut map| map.remove(&id_num));
                        if let Some(tx) = tx {
                            let _ = tx.send(val);
                        }
                    }
                } else if has_id && method.is_some() {
                    // Server-initiated request (e.g. approval / permission)
                    if let Some(proc_strong) = proc_weak.upgrade() {
                        let id_val = val.get("id").cloned().unwrap_or(Value::Null);
                        let method_owned = method.unwrap_or_default().to_string();
                        let params_owned = val.get("params").cloned().unwrap_or(Value::Null);
                        let cb = on_req.clone();
                        std::thread::spawn(move || {
                            cb(&proc_strong, id_val, &method_owned, &params_owned);
                        });
                    }
                } else if let Some(m) = method {
                    let params = val.get("params").unwrap_or(&Value::Null);
                    on_notif(m, params);
                }
            }
            alive.store(false, Ordering::SeqCst);
            // Wake any pending callers immediately on EOF
            if let Ok(mut map) = pending.lock() {
                for (_, tx) in map.drain() {
                    let _ = tx.send(json!({ "error": { "message": "本地 Agent 进程已退出" } }));
                }
            }
        });

        Ok(proc_arc)
    }

    fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }

    fn write_json(&self, val: &Value) -> Result<(), String> {
        let mut line = serde_json::to_string(val).map_err(|e| e.to_string())?;
        line.push('\n');
        let mut guard = self
            .stdin
            .lock()
            .map_err(|_| "Agent stdin 锁异常".to_string())?;
        guard
            .write_all(line.as_bytes())
            .and_then(|_| guard.flush())
            .map_err(|e| format!("写入本地 Agent 管道失败：{}", e))
    }

    fn call(&self, method: &str, params: Value, timeout: Duration) -> Result<Value, String> {
        if !self.is_alive() {
            return Err(self.exit_error("本地 Agent 进程未运行"));
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel();
        {
            let mut guard = self
                .pending
                .lock()
                .map_err(|_| "Agent pending 锁异常".to_string())?;
            guard.insert(id, tx);
        }
        let req = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        if let Err(e) = self.write_json(&req) {
            if let Ok(mut guard) = self.pending.lock() {
                guard.remove(&id);
            }
            return Err(e);
        }
        match rx.recv_timeout(timeout) {
            Ok(resp) => {
                if let Some(err) = resp.get("error") {
                    let msg = err
                        .get("message")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                        .unwrap_or_else(|| err.to_string());
                    Err(msg)
                } else {
                    Ok(resp.get("result").cloned().unwrap_or(Value::Null))
                }
            }
            Err(_) => {
                if let Ok(mut guard) = self.pending.lock() {
                    guard.remove(&id);
                }
                Err(format!("等待 {} 响应超时", method))
            }
        }
    }

    fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        self.write_json(&json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        }))
    }

    fn respond(&self, id: Value, result: Value) -> Result<(), String> {
        self.write_json(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": result,
        }))
    }

    fn exit_error(&self, prefix: &str) -> String {
        let tail = self
            .stderr_tail
            .lock()
            .ok()
            .map(|q| q.iter().rev().take(3).cloned().collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join(" | "))
            .unwrap_or_default();
        if tail.is_empty() {
            prefix.to_string()
        } else {
            format!("{}（{}）", prefix, tail)
        }
    }

    fn shutdown(&self) {
        self.alive.store(false, Ordering::SeqCst);
        if let Ok(mut child) = self.child.lock() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

// ---------------------------------------------------------------------------
// Antigravity ACP Replay Accumulator & Message Parsers
// ---------------------------------------------------------------------------

#[derive(Default)]
struct AcpReplayAccumulator {
    session_id: String,
    messages: Vec<AgentMessage>,
}

impl AcpReplayAccumulator {
    fn new(session_id: String) -> Self {
        Self {
            session_id,
            messages: Vec::new(),
        }
    }

    fn apply_update(&mut self, update: &Value) {
        let Some(kind) = update.get("sessionUpdate").and_then(Value::as_str) else {
            return;
        };
        match kind {
            "user_message_chunk" => {
                let text = extract_acp_content_text(update.get("content"));
                if text.is_empty() {
                    return;
                }
                if let Some(last) = self.messages.last_mut().filter(|m| m.role == "user") {
                    last.content.push_str(&text);
                } else {
                    self.messages.push(AgentMessage {
                        id: format!("u-{}", self.messages.len()),
                        role: "user".to_string(),
                        content: text,
                        thinking: None,
                        tool_calls: Vec::new(),
                        timestamp: None,
                    });
                }
            }
            "agent_thought_chunk" => {
                let text = extract_acp_content_text(update.get("content"));
                if text.is_empty() {
                    return;
                }
                let msg = self.ensure_assistant_msg();
                match &mut msg.thinking {
                    Some(existing) => existing.push_str(&text),
                    None => msg.thinking = Some(text),
                }
            }
            "agent_message_chunk" => {
                let text = extract_acp_content_text(update.get("content"));
                if text.is_empty() {
                    return;
                }
                let msg = self.ensure_assistant_msg();
                msg.content.push_str(&text);
            }
            "tool_call" => {
                let tool = parse_acp_tool_call(update);
                let msg = self.ensure_assistant_msg();
                if let Some(existing) = msg.tool_calls.iter_mut().find(|t| t.id == tool.id) {
                    *existing = tool;
                } else {
                    msg.tool_calls.push(tool);
                }
            }
            "tool_call_update" => {
                let tool_id = update
                    .get("toolCallId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                if tool_id.is_empty() {
                    return;
                }
                let status = update
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("completed")
                    .to_string();
                let output = extract_acp_tool_output(update);
                let msg = self.ensure_assistant_msg();
                if let Some(existing) = msg.tool_calls.iter_mut().find(|t| t.id == tool_id) {
                    existing.status = status;
                    if output.is_some() {
                        existing.output = output;
                    }
                } else {
                    let mut tool = parse_acp_tool_call(update);
                    tool.status = status;
                    if output.is_some() {
                        tool.output = output;
                    }
                    msg.tool_calls.push(tool);
                }
            }
            _ => {}
        }
    }

    fn ensure_assistant_msg(&mut self) -> &mut AgentMessage {
        let needs_new = self
            .messages
            .last()
            .is_none_or(|m| m.role != "assistant");
        if needs_new {
            let idx = self.messages.len();
            self.messages.push(AgentMessage {
                id: format!("a-{}", idx),
                role: "assistant".to_string(),
                content: String::new(),
                thinking: None,
                tool_calls: Vec::new(),
                timestamp: None,
            });
        }
        self.messages.last_mut().unwrap()
    }
}

fn extract_acp_content_text(content: Option<&Value>) -> String {
    let Some(c) = content else {
        return String::new();
    };
    if let Some(s) = c.as_str() {
        return s.to_string();
    }
    if let Some(t) = c.get("text").and_then(Value::as_str) {
        return t.to_string();
    }
    if let Some(arr) = c.as_array() {
        return arr
            .iter()
            .filter_map(|item| item.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("");
    }
    String::new()
}

fn extract_acp_tool_output(update: &Value) -> Option<String> {
    if let Some(content) = update.get("content") {
        let text = extract_acp_content_text(Some(content));
        if !text.trim().is_empty() {
            return Some(truncate_chars(&text, 4000));
        }
        if let Some(arr) = content.as_array() {
            let mut parts = Vec::new();
            for item in arr {
                if let Some(t) = item
                    .get("content")
                    .and_then(|c| c.get("text"))
                    .and_then(Value::as_str)
                {
                    parts.push(t.to_string());
                } else if let Some(t) = item.get("text").and_then(Value::as_str) {
                    parts.push(t.to_string());
                }
            }
            let joined = parts.join("\n");
            if !joined.trim().is_empty() {
                return Some(truncate_chars(&joined, 4000));
            }
        }
    }
    if let Some(raw) = update.get("rawOutput") {
        let s = match raw.as_str() {
            Some(t) => t.to_string(),
            None => raw.to_string(),
        };
        if !s.trim().is_empty() && s != "null" {
            return Some(truncate_chars(&s, 4000));
        }
    }
    None
}

fn parse_acp_tool_call(update: &Value) -> AgentToolCall {
    let id = update
        .get("toolCallId")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let name = update
        .get("title")
        .or_else(|| update.get("name"))
        .and_then(Value::as_str)
        .unwrap_or("tool")
        .to_string();
    let raw_kind = update
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or("tool");
    let kind = match raw_kind {
        "execute" | "shell" | "terminal" => "command",
        "edit" | "write" => "edit",
        "read" | "search" => "read",
        _ => "tool",
    }
    .to_string();
    let status = update
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("running")
        .to_string();
    let summary = summarize_tool_args(&name, update.get("args").or_else(|| update.get("rawInput")));
    let output = extract_acp_tool_output(update);
    AgentToolCall {
        id,
        name,
        kind,
        status,
        summary,
        output,
    }
}

fn summarize_tool_args(name: &str, args: Option<&Value>) -> String {
    let Some(val) = args else {
        return name.to_string();
    };
    if let Some(obj) = val.as_object() {
        for key in [
            "CommandLine",
            "command",
            "Path",
            "path",
            "file_path",
            "TargetFile",
            "AbsolutePath",
            "query",
            "Query",
            "toolSummary",
        ] {
            if let Some(s) = obj.get(key).and_then(Value::as_str).filter(|s| !s.trim().is_empty()) {
                return truncate_chars(s.trim(), 180);
            }
        }
    }
    let compact = match val.as_str() {
        Some(s) => s.to_string(),
        None => val.to_string(),
    };
    if compact == "{}" || compact == "null" {
        name.to_string()
    } else {
        truncate_chars(&compact, 160)
    }
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        s.to_string()
    } else {
        let mut out: String = s.chars().take(max_chars).collect();
        out.push('…');
        out
    }
}

pub(super) fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn decode_acp_cwd(raw: Option<&str>) -> Option<String> {
    let s = raw?.trim();
    if s.is_empty() {
        return None;
    }
    let without_scheme = s.strip_prefix("file://").unwrap_or(s);
    let decoded = percent_decode(without_scheme);
    // Antigravity ACP often formats Windows paths as `/d:/huangjunjie/tools`
    let stripped = if decoded.len() >= 3
        && decoded.starts_with('/')
        && decoded.as_bytes()[1].is_ascii_alphabetic()
        && decoded.as_bytes()[2] == b':'
    {
        &decoded[1..]
    } else {
        decoded.as_str()
    };
    Some(crate::util::normalize_windows_path(stripped))
}

fn parse_acp_models(result: &Value) -> (Vec<AgentModelOption>, Option<String>) {
    let mut models = Vec::new();
    let current = result
        .pointer("/models/currentModelId")
        .and_then(Value::as_str)
        .map(str::to_string);
    if let Some(arr) = result
        .pointer("/models/availableModels")
        .and_then(Value::as_array)
    {
        for item in arr {
            let Some(id) = item.get("modelId").and_then(Value::as_str) else {
                continue;
            };
            let name = item
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or(id)
                .to_string();
            let description = item
                .get("description")
                .and_then(Value::as_str)
                .map(str::to_string);
            models.push(AgentModelOption {
                id: id.to_string(),
                name,
                description,
            });
        }
    }
    (models, current)
}

// ---------------------------------------------------------------------------
// Codex Thread/Turn Parsing Helpers
// ---------------------------------------------------------------------------

pub fn parse_codex_thread_messages(thread: &Value) -> Vec<AgentMessage> {
    let mut messages: Vec<AgentMessage> = Vec::new();
    let Some(turns) = thread.get("turns").and_then(Value::as_array) else {
        return messages;
    };

    for (t_idx, turn) in turns.iter().enumerate() {
        let Some(items) = turn.get("items").and_then(Value::as_array) else {
            continue;
        };
        let mut assistant_text = String::new();
        let mut assistant_thinking = String::new();
        let mut assistant_tools: Vec<AgentToolCall> = Vec::new();

        for (i_idx, item) in items.iter().enumerate() {
            let item_type = item.get("type").and_then(Value::as_str).unwrap_or("");
            match item_type {
                "userMessage" => {
                    // Flush any prior assistant turn content before new user message
                    if !assistant_text.is_empty()
                        || !assistant_thinking.is_empty()
                        || !assistant_tools.is_empty()
                    {
                        messages.push(AgentMessage {
                            id: format!("cx-a-{}-{}", t_idx, i_idx),
                            role: "assistant".to_string(),
                            content: std::mem::take(&mut assistant_text),
                            thinking: if assistant_thinking.is_empty() {
                                None
                            } else {
                                Some(std::mem::take(&mut assistant_thinking))
                            },
                            tool_calls: std::mem::take(&mut assistant_tools),
                            timestamp: None,
                        });
                    }
                    let text = item
                        .get("content")
                        .and_then(Value::as_array)
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|p| p.get("text").and_then(Value::as_str))
                                .collect::<Vec<_>>()
                                .join("\n")
                        })
                        .unwrap_or_default();
                    if !text.trim().is_empty() {
                        messages.push(AgentMessage {
                            id: item
                                .get("id")
                                .and_then(Value::as_str)
                                .map(str::to_string)
                                .unwrap_or_else(|| format!("cx-u-{}-{}", t_idx, i_idx)),
                            role: "user".to_string(),
                            content: text,
                            thinking: None,
                            tool_calls: Vec::new(),
                            timestamp: None,
                        });
                    }
                }
                "agentMessage" => {
                    if let Some(t) = item.get("text").and_then(Value::as_str) {
                        if !assistant_text.is_empty() && !t.is_empty() {
                            assistant_text.push_str("\n\n");
                        }
                        assistant_text.push_str(t);
                    }
                }
                "reasoning" => {
                    if let Some(summary) = item.get("summary").and_then(Value::as_array) {
                        for part in summary {
                            if let Some(t) = part.as_str() {
                                if !assistant_thinking.is_empty() {
                                    assistant_thinking.push('\n');
                                }
                                assistant_thinking.push_str(t);
                            }
                        }
                    } else if let Some(content) = item.get("content").and_then(Value::as_array) {
                        for part in content {
                            if let Some(t) = part.as_str() {
                                if !assistant_thinking.is_empty() {
                                    assistant_thinking.push('\n');
                                }
                                assistant_thinking.push_str(t);
                            }
                        }
                    }
                }
                "commandExecution" | "fileChange" | "mcpToolCall" | "webSearch" => {
                    if let Some(tc) = parse_codex_tool_item(item) {
                        assistant_tools.push(tc);
                    }
                }
                _ => {}
            }
        }

        if !assistant_text.is_empty()
            || !assistant_thinking.is_empty()
            || !assistant_tools.is_empty()
        {
            messages.push(AgentMessage {
                id: format!("cx-a-{}", t_idx),
                role: "assistant".to_string(),
                content: assistant_text,
                thinking: (!assistant_thinking.is_empty()).then_some(assistant_thinking),
                tool_calls: assistant_tools,
                timestamp: None,
            });
        }
    }

    messages
}

fn parse_codex_tool_item(item: &Value) -> Option<AgentToolCall> {
    let item_type = item.get("type").and_then(Value::as_str)?;
    let id = item
        .get("id")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let raw_status = item
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("completed");
    let status = match raw_status {
        "inProgress" | "in_progress" | "running" => "running",
        "failed" | "declined" | "error" => "failed",
        _ => "completed",
    }
    .to_string();

    match item_type {
        "commandExecution" => {
            let cmd = item
                .get("command")
                .and_then(Value::as_str)
                .unwrap_or("shell command");
            let output = item
                .get("aggregatedOutput")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(|s| truncate_chars(s, 4000));
            Some(AgentToolCall {
                id,
                name: "Terminal".to_string(),
                kind: "command".to_string(),
                status,
                summary: truncate_chars(cmd, 180),
                output,
            })
        }
        "fileChange" => {
            let paths: Vec<String> = item
                .get("changes")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|c| c.get("path").and_then(Value::as_str).map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            let summary = if paths.is_empty() {
                "编辑文件".to_string()
            } else {
                truncate_chars(&paths.join(", "), 180)
            };
            Some(AgentToolCall {
                id,
                name: "File Edit".to_string(),
                kind: "edit".to_string(),
                status,
                summary,
                output: None,
            })
        }
        "mcpToolCall" => {
            let server = item.get("server").and_then(Value::as_str).unwrap_or("mcp");
            let tool = item.get("tool").and_then(Value::as_str).unwrap_or("call");
            let name = format!("{}/{}", server, tool);
            let summary = summarize_tool_args(&name, item.get("arguments"));
            Some(AgentToolCall {
                id,
                name,
                kind: "mcp".to_string(),
                status,
                summary,
                output: None,
            })
        }
        "webSearch" => {
            let query = item
                .get("query")
                .and_then(Value::as_str)
                .unwrap_or("Web Search");
            Some(AgentToolCall {
                id,
                name: "Web Search".to_string(),
                kind: "read".to_string(),
                status,
                summary: truncate_chars(query, 180),
                output: None,
            })
        }
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// Claude Code JSONL Session Discovery & History Parser
// ---------------------------------------------------------------------------

pub fn list_claude_local_sessions(claude_home: &Path, limit: usize) -> Vec<AgentSessionSummary> {
    let projects_dir = claude_home.join("projects");
    let Ok(project_entries) = fs::read_dir(&projects_dir) else {
        return Vec::new();
    };
    let mut files: Vec<(PathBuf, SystemTime)> = Vec::new();
    for proj in project_entries.flatten() {
        let p = proj.path();
        if !p.is_dir() {
            continue;
        }
        let Ok(entries) = fs::read_dir(&p) else {
            continue;
        };
        for entry in entries.flatten() {
            let fp = entry.path();
            if fp.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                continue;
            }
            if let Ok(meta) = fs::metadata(&fp) {
                if meta.len() > 0 {
                    let mtime = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
                    files.push((fp, mtime));
                }
            }
        }
    }
    files.sort_by(|a, b| b.1.cmp(&a.1));

    let mut out = Vec::new();
    for (fp, mtime) in files.into_iter().take(limit) {
        let Some(stem) = fp.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        let (title, cwd, model) = peek_claude_jsonl_meta(&fp);
        let updated_at = Some(DateTime::<Utc>::from(mtime).to_rfc3339());
        out.push(AgentSessionSummary {
            provider: AgentProvider::Claude,
            id: stem.to_string(),
            title: title.unwrap_or_else(|| format!("Claude {}", &stem[..stem.len().min(8)])),
            cwd,
            model,
            updated_at,
            file_path: Some(fp.to_string_lossy().to_string()),
        });
    }
    out
}

fn peek_claude_jsonl_meta(path: &Path) -> (Option<String>, Option<String>, Option<String>) {
    let Ok(file) = fs::File::open(path) else {
        return (None, None, None);
    };
    let reader = BufReader::new(file);
    let mut title: Option<String> = None;
    let mut cwd: Option<String> = None;
    let mut model: Option<String> = None;

    for line in reader.lines().take(120).map_while(Result::ok) {
        let trimmed = line.trim();
        if !trimmed.starts_with('{') {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if cwd.is_none() {
            cwd = v
                .get("cwd")
                .and_then(Value::as_str)
                .map(crate::util::normalize_windows_path);
        }
        if model.is_none() {
            model = v
                .pointer("/message/model")
                .and_then(Value::as_str)
                .map(str::to_string);
        }
        if title.is_none() && v.get("type").and_then(Value::as_str) == Some("user") {
            let text = extract_claude_message_text(v.pointer("/message/content"));
            let cleaned = text.trim();
            if !cleaned.is_empty() && !cleaned.starts_with('<') {
                title = Some(truncate_chars(cleaned.lines().next().unwrap_or(cleaned), 64));
            }
        }
        if title.is_some() && cwd.is_some() && model.is_some() {
            break;
        }
    }
    (title, cwd, model)
}

fn extract_claude_message_text(content: Option<&Value>) -> String {
    let Some(c) = content else {
        return String::new();
    };
    if let Some(s) = c.as_str() {
        return s.to_string();
    }
    if let Some(arr) = c.as_array() {
        let mut parts = Vec::new();
        for block in arr {
            if block.get("type").and_then(Value::as_str) == Some("text") {
                if let Some(t) = block.get("text").and_then(Value::as_str) {
                    parts.push(t.to_string());
                }
            }
        }
        return parts.join("\n");
    }
    String::new()
}

pub fn parse_claude_jsonl_messages(path: &Path) -> (Vec<AgentMessage>, Option<String>, Option<String>) {
    let Ok(file) = fs::File::open(path) else {
        return (Vec::new(), None, None);
    };
    let reader = BufReader::new(file);
    let mut messages: Vec<AgentMessage> = Vec::new();
    let mut cwd: Option<String> = None;
    let mut model: Option<String> = None;

    for (idx, line) in reader.lines().map_while(Result::ok).enumerate() {
        let trimmed = line.trim();
        if !trimmed.starts_with('{') {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if cwd.is_none() {
            cwd = v
                .get("cwd")
                .and_then(Value::as_str)
                .map(crate::util::normalize_windows_path);
        }
        let entry_type = v.get("type").and_then(Value::as_str).unwrap_or("");
        let ts = v
            .get("timestamp")
            .and_then(Value::as_str)
            .map(str::to_string);

        match entry_type {
            "user" => {
                // Skip pure tool_result user records, attach their output to previous tool call instead
                if let Some(arr) = v.pointer("/message/content").and_then(Value::as_array) {
                    let mut has_only_tool_results = !arr.is_empty();
                    for block in arr {
                        if block.get("type").and_then(Value::as_str) == Some("tool_result") {
                            let tid = block
                                .get("tool_use_id")
                                .and_then(Value::as_str)
                                .unwrap_or("");
                            let out_text = extract_claude_message_text(block.get("content"));
                            let is_err = block
                                .get("is_error")
                                .and_then(Value::as_bool)
                                .unwrap_or(false);
                            if let Some(last_a) =
                                messages.iter_mut().rev().find(|m| m.role == "assistant")
                            {
                                if let Some(tc) =
                                    last_a.tool_calls.iter_mut().find(|t| t.id == tid)
                                {
                                    tc.status = if is_err { "failed" } else { "completed" }.into();
                                    if !out_text.trim().is_empty() {
                                        tc.output = Some(truncate_chars(&out_text, 4000));
                                    }
                                }
                            }
                        } else {
                            has_only_tool_results = false;
                        }
                    }
                    if has_only_tool_results {
                        continue;
                    }
                }
                let text = extract_claude_message_text(v.pointer("/message/content"));
                if !text.trim().is_empty() {
                    messages.push(AgentMessage {
                        id: v
                            .get("uuid")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                            .unwrap_or_else(|| format!("cl-u-{}", idx)),
                        role: "user".to_string(),
                        content: text,
                        thinking: None,
                        tool_calls: Vec::new(),
                        timestamp: ts,
                    });
                }
            }
            "assistant" => {
                if let Some(m) = v.pointer("/message/model").and_then(Value::as_str) {
                    model = Some(m.to_string());
                }
                let mut text_parts = Vec::new();
                let mut thinking_parts = Vec::new();
                let mut tool_calls = Vec::new();
                if let Some(arr) = v.pointer("/message/content").and_then(Value::as_array) {
                    for block in arr {
                        match block.get("type").and_then(Value::as_str).unwrap_or("") {
                            "text" => {
                                if let Some(t) = block.get("text").and_then(Value::as_str) {
                                    text_parts.push(t.to_string());
                                }
                            }
                            "thinking" => {
                                if let Some(t) = block.get("thinking").and_then(Value::as_str) {
                                    thinking_parts.push(t.to_string());
                                }
                            }
                            "tool_use" => {
                                let tid = block
                                    .get("id")
                                    .and_then(Value::as_str)
                                    .map(str::to_string)
                                    .unwrap_or_else(|| Uuid::new_v4().to_string());
                                let name = block
                                    .get("name")
                                    .and_then(Value::as_str)
                                    .unwrap_or("tool")
                                    .to_string();
                                let kind = match name.as_str() {
                                    "Bash" | "bash" => "command",
                                    "Edit" | "Write" | "MultiEdit" => "edit",
                                    "Read" | "Glob" | "Grep" => "read",
                                    _ => "tool",
                                }
                                .to_string();
                                let summary = summarize_tool_args(&name, block.get("input"));
                                tool_calls.push(AgentToolCall {
                                    id: tid,
                                    name,
                                    kind,
                                    status: "completed".to_string(),
                                    summary,
                                    output: None,
                                });
                            }
                            _ => {}
                        }
                    }
                }
                let text = text_parts.join("\n");
                let thinking = thinking_parts.join("\n");
                if text.trim().is_empty() && thinking.trim().is_empty() && tool_calls.is_empty() {
                    continue;
                }
                // Merge consecutive assistant records within the same turn
                if let Some(last) = messages.last_mut().filter(|m| m.role == "assistant") {
                    if !text.is_empty() {
                        if !last.content.is_empty() {
                            last.content.push_str("\n\n");
                        }
                        last.content.push_str(&text);
                    }
                    if !thinking.is_empty() {
                        match &mut last.thinking {
                            Some(existing) => {
                                existing.push('\n');
                                existing.push_str(&thinking);
                            }
                            None => last.thinking = Some(thinking),
                        }
                    }
                    last.tool_calls.extend(tool_calls);
                } else {
                    messages.push(AgentMessage {
                        id: v
                            .get("uuid")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                            .unwrap_or_else(|| format!("cl-a-{}", idx)),
                        role: "assistant".to_string(),
                        content: text,
                        thinking: (!thinking.is_empty()).then_some(thinking),
                        tool_calls,
                        timestamp: ts,
                    });
                }
            }
            _ => {}
        }
    }

    (messages, cwd, model)
}

fn find_claude_session_file(claude_home: &Path, session_id: &str) -> Option<PathBuf> {
    let projects_dir = claude_home.join("projects");
    let target_name = format!("{}.jsonl", session_id);
    for proj in fs::read_dir(&projects_dir).ok()?.flatten() {
        let cand = proj.path().join(&target_name);
        if cand.is_file() {
            return Some(cand);
        }
    }
    None
}

fn find_codex_rollout_file(codex_home: &Path, session_id: &str) -> Option<PathBuf> {
    let sessions_dir = codex_home.join("sessions");
    if !sessions_dir.is_dir() || session_id.trim().is_empty() {
        return None;
    }
    let mut stack = vec![sessions_dir];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                stack.push(p);
            } else if p.extension().and_then(|e| e.to_str()) == Some("jsonl") {
                if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                    if name.contains(session_id) {
                        return Some(p);
                    }
                }
            }
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Unified AgentSessionManager
// ---------------------------------------------------------------------------

struct ActiveTurnState {
    provider: AgentProvider,
    session_id: String,
    codex_turn_id: Option<String>,
    claude_child_pid: Option<u32>,
}

pub struct AgentSessionManager {
    codex_home: PathBuf,
    claude_home: PathBuf,
    gemini_home: PathBuf,
    event_sink: Mutex<Option<Arc<dyn Fn(AgentStreamEvent) + Send + Sync>>>,
    agy_client: Mutex<Option<Arc<JsonRpcProcess>>>,
    codex_client: Mutex<Option<Arc<JsonRpcProcess>>>,
    agy_replay: Arc<Mutex<Option<AcpReplayAccumulator>>>,
    permission_mode: Arc<Mutex<AgentPermissionMode>>,
    pending_approvals: Arc<Mutex<HashMap<String, mpsc::Sender<bool>>>>,
    active_turn: Arc<Mutex<Option<ActiveTurnState>>>,
    is_streaming: Arc<AtomicBool>,
    last_local_turn_end: Arc<Mutex<Option<Instant>>>,
    watch_gen: Arc<AtomicU64>,
    codex_rollout_cache: Arc<Mutex<HashMap<String, PathBuf>>>,
}

impl AgentSessionManager {
    pub fn new(codex_home: PathBuf, claude_home: PathBuf, gemini_home: PathBuf) -> Self {
        Self {
            codex_home,
            claude_home,
            gemini_home,
            event_sink: Mutex::new(None),
            agy_client: Mutex::new(None),
            codex_client: Mutex::new(None),
            agy_replay: Arc::new(Mutex::new(None)),
            permission_mode: Arc::new(Mutex::new(AgentPermissionMode::Auto)),
            pending_approvals: Arc::new(Mutex::new(HashMap::new())),
            active_turn: Arc::new(Mutex::new(None)),
            is_streaming: Arc::new(AtomicBool::new(false)),
            last_local_turn_end: Arc::new(Mutex::new(None)),
            watch_gen: Arc::new(AtomicU64::new(0)),
            codex_rollout_cache: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn bind_app(&self, app: AppHandle) {
        if let Ok(mut guard) = self.event_sink.lock() {
            *guard = Some(Arc::new(move |event: AgentStreamEvent| {
                let _ = app.emit(AGENT_EVENT_NAME, &event);
            }));
        }
    }

    fn emit_event(&self, event: AgentStreamEvent) {
        let sink = self.event_sink.lock().ok().and_then(|g| g.clone());
        if let Some(cb) = sink {
            cb(event);
        }
    }

    pub fn set_permission_mode(&self, mode: AgentPermissionMode) {
        if let Ok(mut guard) = self.permission_mode.lock() {
            *guard = mode;
        }
    }

    pub fn list_providers(&self) -> Vec<AgentProviderInfo> {
        let running = process_util::running_image_names();
        let agy_exe = resolve_provider_executable(AgentProvider::Antigravity);
        let codex_exe = resolve_provider_executable(AgentProvider::Codex);
        let claude_exe = resolve_provider_executable(AgentProvider::Claude);

        vec![
            AgentProviderInfo {
                provider: AgentProvider::Antigravity,
                label: "Antigravity".to_string(),
                available: agy_exe.is_some(),
                executable_path: agy_exe.map(|p| p.to_string_lossy().to_string()),
                desktop_running: running
                    .iter()
                    .any(|n| n.eq_ignore_ascii_case("antigravity.exe")),
                sync_note: "通过原生 agy ACP 协议直连 ~/.gemini/antigravity，与 Antigravity 桌面端实时共享会话".to_string(),
            },
            AgentProviderInfo {
                provider: AgentProvider::Codex,
                label: "Codex".to_string(),
                available: codex_exe.is_some(),
                executable_path: codex_exe.map(|p| p.to_string_lossy().to_string()),
                desktop_running: running
                    .iter()
                    .any(|n| n.eq_ignore_ascii_case("codex.exe")),
                sync_note: "通过原生 codex app-server 协议直连 ~/.codex，与 Codex 桌面端 / VS Code 插件完全同源".to_string(),
            },
            AgentProviderInfo {
                provider: AgentProvider::Claude,
                label: "Claude Code".to_string(),
                available: claude_exe.is_some(),
                executable_path: claude_exe.map(|p| p.to_string_lossy().to_string()),
                desktop_running: running
                    .iter()
                    .any(|n| n.eq_ignore_ascii_case("claude.exe") || n.eq_ignore_ascii_case("claude-desktop.exe")),
                sync_note: "通过原生 stream-json 双向流直连 ~/.claude/projects，与本地 Claude Code 实时互通".to_string(),
            },
        ]
    }

    // -----------------------------------------------------------------------
    // Persistent Daemon Lifecycle
    // -----------------------------------------------------------------------

    fn ensure_agy_client(self: &Arc<Self>) -> Result<Arc<JsonRpcProcess>, String> {
        let mut guard = self
            .agy_client
            .lock()
            .map_err(|_| "Antigravity 客户端锁异常".to_string())?;
        if let Some(existing) = guard.as_ref().filter(|c| c.is_alive()) {
            return Ok(existing.clone());
        }
        let exe = resolve_provider_executable(AgentProvider::Antigravity)
            .ok_or_else(|| "未检测到本机 Antigravity CLI（agy.exe），请先安装或配置路径".to_string())?;

        let mgr_notif = Arc::clone(self);
        let mgr_req = Arc::clone(self);
        let proc_arc = JsonRpcProcess::spawn(
            &exe,
            &["acp", "--stdio", "--app-data-dir", "antigravity"],
            None,
            move |method, params| {
                mgr_notif.handle_agy_notification(method, params);
            },
            move |proc_ref, req_id, method, params| {
                mgr_req.handle_agy_server_request(proc_ref, req_id, method, params);
            },
        )?;

        proc_arc.call(
            "initialize",
            json!({
                "protocolVersion": 1,
                "clientCapabilities": {}
            }),
            Duration::from_secs(15),
        )?;

        *guard = Some(proc_arc.clone());
        Ok(proc_arc)
    }

    fn ensure_codex_client(self: &Arc<Self>) -> Result<Arc<JsonRpcProcess>, String> {
        let mut guard = self
            .codex_client
            .lock()
            .map_err(|_| "Codex 客户端锁异常".to_string())?;
        if let Some(existing) = guard.as_ref().filter(|c| c.is_alive()) {
            return Ok(existing.clone());
        }
        let exe = resolve_provider_executable(AgentProvider::Codex)
            .ok_or_else(|| "未检测到本机 Codex CLI / Codex Desktop（codex.exe）".to_string())?;

        let mgr_notif = Arc::clone(self);
        let mgr_req = Arc::clone(self);
        let proc_arc = JsonRpcProcess::spawn(
            &exe,
            &["app-server", "--stdio"],
            None,
            move |method, params| {
                mgr_notif.handle_codex_notification(method, params);
            },
            move |proc_ref, req_id, method, params| {
                mgr_req.handle_codex_server_request(proc_ref, req_id, method, params);
            },
        )?;

        proc_arc.call(
            "initialize",
            json!({
                "clientInfo": {
                    "name": "prism-studio",
                    "version": env!("CARGO_PKG_VERSION")
                }
            }),
            Duration::from_secs(15),
        )?;
        let _ = proc_arc.notify("initialized", json!({}));

        *guard = Some(proc_arc.clone());
        Ok(proc_arc)
    }

    // -----------------------------------------------------------------------
    // Notification & Server-Request Handlers
    // -----------------------------------------------------------------------

    fn handle_agy_notification(&self, method: &str, params: &Value) {
        if method != "session/update" {
            return;
        }
        let session_id = params
            .get("sessionId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let Some(update) = params.get("update") else {
            return;
        };

        // If `session/load` is actively collecting historical replay chunks for this session,
        // fold them into the replay accumulator instead of emitting live deltas.
        if let Ok(mut replay_guard) = self.agy_replay.lock() {
            if let Some(acc) = replay_guard.as_mut() {
                if acc.session_id == session_id {
                    acc.apply_update(update);
                    return;
                }
            }
        }

        let Some(kind) = update.get("sessionUpdate").and_then(Value::as_str) else {
            return;
        };
        match kind {
            "agent_message_chunk" => {
                let delta = extract_acp_content_text(update.get("content"));
                if !delta.is_empty() {
                    self.emit_event(AgentStreamEvent::TextDelta {
                        provider: AgentProvider::Antigravity,
                        session_id,
                        delta,
                    });
                }
            }
            "agent_thought_chunk" => {
                let delta = extract_acp_content_text(update.get("content"));
                if !delta.is_empty() {
                    self.emit_event(AgentStreamEvent::ThoughtDelta {
                        provider: AgentProvider::Antigravity,
                        session_id,
                        delta,
                    });
                }
            }
            "tool_call" => {
                let tool = parse_acp_tool_call(update);
                self.emit_event(AgentStreamEvent::ToolStart {
                    provider: AgentProvider::Antigravity,
                    session_id,
                    tool,
                });
            }
            "tool_call_update" => {
                let tool_id = update
                    .get("toolCallId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let status = update
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("completed")
                    .to_string();
                let output = extract_acp_tool_output(update);
                self.emit_event(AgentStreamEvent::ToolUpdate {
                    provider: AgentProvider::Antigravity,
                    session_id,
                    tool_id,
                    status,
                    summary: None,
                    output_delta: None,
                    output,
                });
            }
            "usage_update" => {
                self.emit_event(AgentStreamEvent::SessionUpdated {
                    provider: AgentProvider::Antigravity,
                    session_id,
                    title: None,
                    usage_used: update.get("used").and_then(Value::as_u64),
                    usage_size: update.get("size").and_then(Value::as_u64),
                });
            }
            "session_info_update" => {
                self.emit_event(AgentStreamEvent::SessionUpdated {
                    provider: AgentProvider::Antigravity,
                    session_id,
                    title: update.get("title").and_then(Value::as_str).map(str::to_string),
                    usage_used: None,
                    usage_size: None,
                });
            }
            _ => {}
        }
    }

    fn handle_agy_server_request(
        &self,
        proc_ref: &Arc<JsonRpcProcess>,
        req_id: Value,
        method: &str,
        params: &Value,
    ) {
        if method != "session/request_permission" {
            let _ = proc_ref.respond(req_id, json!({}));
            return;
        }
        let session_id = params
            .get("sessionId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let allow_option = params
            .get("options")
            .and_then(Value::as_array)
            .and_then(|opts| {
                opts.iter()
                    .find(|o| {
                        matches!(
                            o.get("kind").and_then(Value::as_str),
                            Some("allow_once" | "allow_always")
                        )
                    })
                    .or_else(|| opts.first())
            })
            .and_then(|o| o.get("optionId").and_then(Value::as_str))
            .map(str::to_string);

        let mode = self
            .permission_mode
            .lock()
            .map(|g| *g)
            .unwrap_or(AgentPermissionMode::Auto);
        let tool_kind = params
            .pointer("/toolCall/kind")
            .and_then(Value::as_str)
            .unwrap_or("permission");
        let auto_allow = match mode {
            AgentPermissionMode::Auto => true,
            AgentPermissionMode::AcceptEdits => matches!(tool_kind, "edit" | "write" | "read"),
            AgentPermissionMode::Ask | AgentPermissionMode::Plan => false,
        };

        let approved = if auto_allow {
            true
        } else {
            let title = params
                .pointer("/toolCall/title")
                .and_then(Value::as_str)
                .unwrap_or("Antigravity 请求执行操作")
                .to_string();
            let detail = summarize_tool_args(
                &title,
                params
                    .pointer("/toolCall/rawInput")
                    .or_else(|| params.pointer("/toolCall/args")),
            );
            self.wait_for_user_approval(AgentApprovalRequest {
                request_id: Uuid::new_v4().to_string(),
                provider: AgentProvider::Antigravity,
                session_id,
                title,
                detail,
                kind: tool_kind.to_string(),
            })
        };

        let outcome = if approved {
            if let Some(opt_id) = allow_option {
                json!({ "outcome": { "outcome": "selected", "optionId": opt_id } })
            } else {
                json!({ "outcome": { "outcome": "cancelled" } })
            }
        } else {
            json!({ "outcome": { "outcome": "cancelled" } })
        };
        let _ = proc_ref.respond(req_id, outcome);
    }

    fn handle_codex_notification(&self, method: &str, params: &Value) {
        let session_id = params
            .get("threadId")
            .or_else(|| params.pointer("/thread/id"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();

        match method {
            "turn/started" => {
                let turn_id = params
                    .pointer("/turn/id")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                if let Ok(mut guard) = self.active_turn.lock() {
                    if let Some(active) = guard.as_mut() {
                        if active.provider == AgentProvider::Codex
                            && active.session_id == session_id
                        {
                            active.codex_turn_id = turn_id.clone();
                        }
                    }
                }
                self.emit_event(AgentStreamEvent::TurnStarted {
                    provider: AgentProvider::Codex,
                    session_id,
                    turn_id,
                });
            }
            "item/agentMessage/delta" => {
                if let Some(delta) = params.get("delta").and_then(Value::as_str) {
                    self.emit_event(AgentStreamEvent::TextDelta {
                        provider: AgentProvider::Codex,
                        session_id,
                        delta: delta.to_string(),
                    });
                }
            }
            "item/reasoning/summaryTextDelta" | "item/reasoning/textDelta" => {
                if let Some(delta) = params.get("delta").and_then(Value::as_str) {
                    self.emit_event(AgentStreamEvent::ThoughtDelta {
                        provider: AgentProvider::Codex,
                        session_id,
                        delta: delta.to_string(),
                    });
                }
            }
            "item/commandExecution/outputDelta" => {
                let tool_id = params
                    .get("itemId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let delta = params
                    .get("delta")
                    .and_then(Value::as_str)
                    .map(|s| truncate_chars(s, 2000));
                if !tool_id.is_empty() && delta.is_some() {
                    self.emit_event(AgentStreamEvent::ToolUpdate {
                        provider: AgentProvider::Codex,
                        session_id,
                        tool_id,
                        status: "running".to_string(),
                        summary: None,
                        output_delta: delta,
                        output: None,
                    });
                }
            }
            "item/started" => {
                if let Some(item) = params.get("item") {
                    if let Some(mut tool) = parse_codex_tool_item(item) {
                        tool.status = "running".to_string();
                        self.emit_event(AgentStreamEvent::ToolStart {
                            provider: AgentProvider::Codex,
                            session_id,
                            tool,
                        });
                    }
                }
            }
            "item/completed" => {
                if let Some(item) = params.get("item") {
                    if let Some(tool) = parse_codex_tool_item(item) {
                        self.emit_event(AgentStreamEvent::ToolUpdate {
                            provider: AgentProvider::Codex,
                            session_id,
                            tool_id: tool.id,
                            status: tool.status,
                            summary: Some(tool.summary),
                            output_delta: None,
                            output: tool.output,
                        });
                    }
                }
            }
            "turn/completed" => {
                self.is_streaming.store(false, Ordering::SeqCst);
                if let Ok(mut ts) = self.last_local_turn_end.lock() {
                    *ts = Some(Instant::now());
                }
                if let Ok(mut guard) = self.active_turn.lock() {
                    if guard
                        .as_ref()
                        .is_some_and(|a| a.provider == AgentProvider::Codex && a.session_id == session_id)
                    {
                        *guard = None;
                    }
                }
                let status = params
                    .pointer("/turn/status")
                    .and_then(Value::as_str)
                    .unwrap_or("completed")
                    .to_string();
                let error = params
                    .pointer("/turn/error/message")
                    .or_else(|| params.pointer("/turn/error"))
                    .and_then(Value::as_str)
                    .map(str::to_string);
                self.emit_event(AgentStreamEvent::TurnCompleted {
                    provider: AgentProvider::Codex,
                    session_id,
                    status,
                    error,
                });
            }
            "thread/name/updated" => {
                let title = params
                    .get("threadName")
                    .or_else(|| params.get("name"))
                    .and_then(Value::as_str)
                    .map(str::to_string);
                self.emit_event(AgentStreamEvent::SessionUpdated {
                    provider: AgentProvider::Codex,
                    session_id,
                    title,
                    usage_used: None,
                    usage_size: None,
                });
            }
            _ => {}
        }
    }

    fn handle_codex_server_request(
        &self,
        proc_ref: &Arc<JsonRpcProcess>,
        req_id: Value,
        method: &str,
        params: &Value,
    ) {
        let session_id = params
            .get("threadId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let mode = self
            .permission_mode
            .lock()
            .map(|g| *g)
            .unwrap_or(AgentPermissionMode::Auto);

        match method {
            "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" => {
                let is_file = method.contains("fileChange");
                let auto_allow = match mode {
                    AgentPermissionMode::Auto => true,
                    AgentPermissionMode::AcceptEdits => is_file,
                    AgentPermissionMode::Ask | AgentPermissionMode::Plan => false,
                };
                let approved = if auto_allow {
                    true
                } else {
                    let title = if is_file {
                        "Codex 请求修改文件".to_string()
                    } else {
                        "Codex 请求执行命令".to_string()
                    };
                    let detail = params
                        .get("command")
                        .and_then(Value::as_str)
                        .or_else(|| params.get("reason").and_then(Value::as_str))
                        .map(|s| truncate_chars(s, 320))
                        .unwrap_or_else(|| summarize_tool_args(&title, Some(params)));
                    self.wait_for_user_approval(AgentApprovalRequest {
                        request_id: Uuid::new_v4().to_string(),
                        provider: AgentProvider::Codex,
                        session_id,
                        title,
                        detail,
                        kind: if is_file { "file_change" } else { "command" }.to_string(),
                    })
                };
                let decision = if approved { "accept" } else { "decline" };
                let _ = proc_ref.respond(req_id, json!({ "decision": decision }));
            }
            _ => {
                let _ = proc_ref.respond(req_id, json!({}));
            }
        }
    }

    fn wait_for_user_approval(&self, req: AgentApprovalRequest) -> bool {
        let request_id = req.request_id.clone();
        let (tx, rx) = mpsc::channel();
        if let Ok(mut map) = self.pending_approvals.lock() {
            map.insert(request_id.clone(), tx);
        }
        self.emit_event(AgentStreamEvent::ApprovalRequired { approval: req });
        let approved = rx
            .recv_timeout(Duration::from_secs(300))
            .unwrap_or(false);
        if let Ok(mut map) = self.pending_approvals.lock() {
            map.remove(&request_id);
        }
        approved
    }

    pub fn respond_approval(&self, request_id: &str, approved: bool) -> Result<(), String> {
        let tx = self
            .pending_approvals
            .lock()
            .ok()
            .and_then(|mut map| map.remove(request_id));
        if let Some(tx) = tx {
            let _ = tx.send(approved);
            Ok(())
        } else {
            Err("该审批请求已失效或已处理".to_string())
        }
    }

    // -----------------------------------------------------------------------
    // High-Level Operations: List / Create / Load / Send / Cancel / Watch
    // -----------------------------------------------------------------------

    pub fn list_sessions(
        self: &Arc<Self>,
        provider: AgentProvider,
        limit: usize,
    ) -> Result<Vec<AgentSessionSummary>, String> {
        match provider {
            AgentProvider::Antigravity => {
                let client = self.ensure_agy_client()?;
                let res = client.call("session/list", json!({}), Duration::from_secs(12))?;
                let mut out = Vec::new();
                if let Some(arr) = res.get("sessions").and_then(Value::as_array) {
                    for s in arr.iter().take(limit) {
                        let Some(id) = s.get("sessionId").and_then(Value::as_str) else {
                            continue;
                        };
                        let title = s
                            .get("title")
                            .and_then(Value::as_str)
                            .filter(|t| !t.trim().is_empty())
                            .map(str::to_string)
                            .unwrap_or_else(|| format!("Antigravity {}", &id[..id.len().min(8)]));
                        let cwd = decode_acp_cwd(s.get("cwd").and_then(Value::as_str));
                        let updated_at = s
                            .get("updatedAt")
                            .and_then(Value::as_str)
                            .map(str::to_string);
                        let pb_path = self
                            .gemini_home
                            .join("antigravity")
                            .join("conversations")
                            .join(format!("{}.pb", id));
                        out.push(AgentSessionSummary {
                            provider: AgentProvider::Antigravity,
                            id: id.to_string(),
                            title,
                            cwd,
                            model: None,
                            updated_at,
                            file_path: Some(pb_path.to_string_lossy().to_string()),
                        });
                    }
                }
                Ok(out)
            }
            AgentProvider::Codex => {
                let client = self.ensure_codex_client()?;
                let res = client.call(
                    "thread/list",
                    json!({ "limit": limit.min(80) }),
                    Duration::from_secs(12),
                )?;
                let mut out = Vec::new();
                if let Some(arr) = res.get("data").and_then(Value::as_array) {
                    for t in arr {
                        let Some(id) = t.get("id").and_then(Value::as_str) else {
                            continue;
                        };
                        let name = t
                            .get("name")
                            .and_then(Value::as_str)
                            .filter(|s| !s.trim().is_empty());
                        let preview = t
                            .get("preview")
                            .and_then(Value::as_str)
                            .filter(|s| !s.trim().is_empty());
                        let title = name
                            .or(preview)
                            .map(|s| truncate_chars(s.lines().next().unwrap_or(s).trim(), 72))
                            .unwrap_or_else(|| format!("Codex {}", &id[..id.len().min(8)]));
                        let cwd = t
                            .get("cwd")
                            .and_then(Value::as_str)
                            .map(crate::util::normalize_windows_path);
                        let model = t.get("model").and_then(Value::as_str).map(str::to_string);
                        let updated_at = t.get("updatedAt").and_then(|v| {
                            v.as_str().map(str::to_string).or_else(|| {
                                v.as_i64()
                                    .and_then(|secs| DateTime::<Utc>::from_timestamp(secs, 0))
                                    .map(|dt| dt.to_rfc3339())
                            })
                        });
                        let rollout_path = t
                            .get("path")
                            .and_then(Value::as_str)
                            .map(crate::util::normalize_windows_path);
                        if let Some(ref rp) = rollout_path {
                            if let Ok(mut cache) = self.codex_rollout_cache.lock() {
                                cache.insert(id.to_string(), PathBuf::from(rp));
                            }
                        }
                        out.push(AgentSessionSummary {
                            provider: AgentProvider::Codex,
                            id: id.to_string(),
                            title,
                            cwd,
                            model,
                            updated_at,
                            file_path: rollout_path,
                        });
                    }
                }
                Ok(out)
            }
            AgentProvider::Claude => Ok(list_claude_local_sessions(&self.claude_home, limit)),
        }
    }

    pub fn list_models(
        self: &Arc<Self>,
        provider: AgentProvider,
    ) -> Result<Vec<AgentModelOption>, String> {
        match provider {
            AgentProvider::Codex => {
                let client = self.ensure_codex_client()?;
                let res = client.call("model/list", json!({}), Duration::from_secs(10))?;
                let mut models = Vec::new();
                if let Some(arr) = res.get("data").and_then(Value::as_array) {
                    for item in arr {
                        let Some(id) = item
                            .get("id")
                            .or_else(|| item.get("model"))
                            .and_then(Value::as_str)
                        else {
                            continue;
                        };
                        let name = item
                            .get("displayName")
                            .or_else(|| item.get("name"))
                            .and_then(Value::as_str)
                            .unwrap_or(id)
                            .to_string();
                        let description = item
                            .get("description")
                            .and_then(Value::as_str)
                            .map(str::to_string);
                        models.push(AgentModelOption {
                            id: id.to_string(),
                            name,
                            description,
                        });
                    }
                }
                Ok(models)
            }
            AgentProvider::Claude => Ok(vec![
                AgentModelOption {
                    id: "sonnet".to_string(),
                    name: "Claude Sonnet (默认)".to_string(),
                    description: Some("均衡速度与代码能力".to_string()),
                },
                AgentModelOption {
                    id: "opus".to_string(),
                    name: "Claude Opus (旗舰)".to_string(),
                    description: Some("深度推理与复杂重构".to_string()),
                },
                AgentModelOption {
                    id: "haiku".to_string(),
                    name: "Claude Haiku (极速)".to_string(),
                    description: Some("轻量快速问答".to_string()),
                },
            ]),
            AgentProvider::Antigravity => {
                // Antigravity returns its live model catalog on `session/new` / `session/load`.
                Ok(Vec::new())
            }
        }
    }

    pub fn create_session(
        self: &Arc<Self>,
        provider: AgentProvider,
        cwd: Option<String>,
        model: Option<String>,
        permission_mode: AgentPermissionMode,
    ) -> Result<AgentSessionLoaded, String> {
        self.set_permission_mode(permission_mode);
        let resolved_cwd = cwd
            .map(|c| crate::util::normalize_windows_path(&c))
            .filter(|c| Path::new(c).is_dir())
            .unwrap_or_else(|| {
                std::env::current_dir()
                    .map(|p| p.to_string_lossy().to_string())
                    .unwrap_or_else(|_| ".".to_string())
            });

        let loaded = match provider {
            AgentProvider::Antigravity => {
                let client = self.ensure_agy_client()?;
                let res = client.call(
                    "session/new",
                    json!({
                        "cwd": resolved_cwd,
                        "mcpServers": [],
                    }),
                    Duration::from_secs(20),
                )?;
                let session_id = res
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "Antigravity session/new 未返回 sessionId".to_string())?
                    .to_string();
                let (models, current_model) = parse_acp_models(&res);
                let wanted_model = model.as_deref().filter(|m| !m.is_empty());
                if let Some(m) = wanted_model {
                    let _ = client.call(
                        "session/set_model",
                        json!({ "sessionId": session_id, "modelId": m }),
                        Duration::from_secs(5),
                    );
                }
                let pb_path = self
                    .gemini_home
                    .join("antigravity")
                    .join("conversations")
                    .join(format!("{}.pb", session_id));
                AgentSessionLoaded {
                    provider: AgentProvider::Antigravity,
                    session_id,
                    title: "新 Antigravity 对话".to_string(),
                    cwd: Some(resolved_cwd),
                    models,
                    current_model: wanted_model.map(str::to_string).or(current_model),
                    messages: Vec::new(),
                    file_path: Some(pb_path.to_string_lossy().to_string()),
                }
            }
            AgentProvider::Codex => {
                let client = self.ensure_codex_client()?;
                let (approval_policy, sandbox) = codex_permission_params(permission_mode);
                let mut params = json!({
                    "cwd": resolved_cwd,
                    "approvalPolicy": approval_policy,
                    "sandbox": sandbox,
                });
                let wanted_model = model.as_deref().filter(|m| !m.is_empty());
                if let Some(m) = wanted_model {
                    params["model"] = json!(m);
                }
                let res = client.call("thread/start", params, Duration::from_secs(15))?;
                let thread = res.get("thread").unwrap_or(&res);
                let session_id = thread
                    .get("id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "Codex thread/start 未返回 thread.id".to_string())?
                    .to_string();
                let file_path = thread
                    .get("path")
                    .and_then(Value::as_str)
                    .map(crate::util::normalize_windows_path);
                if let Some(ref fp) = file_path {
                    if let Ok(mut cache) = self.codex_rollout_cache.lock() {
                        cache.insert(session_id.clone(), PathBuf::from(fp));
                    }
                }
                let models = self.list_models(AgentProvider::Codex).unwrap_or_default();
                let current_model = thread
                    .get("model")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .or_else(|| wanted_model.map(str::to_string));
                AgentSessionLoaded {
                    provider: AgentProvider::Codex,
                    session_id,
                    title: "新 Codex 对话".to_string(),
                    cwd: Some(resolved_cwd),
                    models,
                    current_model,
                    messages: Vec::new(),
                    file_path,
                }
            }
            AgentProvider::Claude => {
                let session_id = Uuid::new_v4().to_string();
                let models = self.list_models(AgentProvider::Claude).unwrap_or_default();
                AgentSessionLoaded {
                    provider: AgentProvider::Claude,
                    session_id,
                    title: "新 Claude Code 对话".to_string(),
                    cwd: Some(resolved_cwd),
                    models,
                    current_model: model.or_else(|| Some("sonnet".to_string())),
                    messages: Vec::new(),
                    file_path: None,
                }
            }
        };

        self.start_sync_watcher(
            loaded.provider,
            loaded.session_id.clone(),
            loaded.cwd.clone(),
            loaded.file_path.clone(),
        );
        Ok(loaded)
    }

    pub fn load_session(
        self: &Arc<Self>,
        provider: AgentProvider,
        session_id: String,
        cwd: Option<String>,
        permission_mode: AgentPermissionMode,
    ) -> Result<AgentSessionLoaded, String> {
        self.set_permission_mode(permission_mode);
        let fallback_cwd = cwd
            .map(|c| crate::util::normalize_windows_path(&c))
            .filter(|c| Path::new(c).is_dir())
            .unwrap_or_else(|| {
                std::env::current_dir()
                    .map(|p| p.to_string_lossy().to_string())
                    .unwrap_or_else(|_| ".".to_string())
            });

        let loaded = match provider {
            AgentProvider::Antigravity => {
                let client = self.ensure_agy_client()?;
                // Install replay collector before `session/load`
                if let Ok(mut guard) = self.agy_replay.lock() {
                    *guard = Some(AcpReplayAccumulator::new(session_id.clone()));
                }
                let call_res = client.call(
                    "session/load",
                    json!({
                        "sessionId": session_id,
                        "cwd": fallback_cwd,
                        "mcpServers": [],
                    }),
                    Duration::from_secs(25),
                );
                let messages = self
                    .agy_replay
                    .lock()
                    .ok()
                    .and_then(|mut g| g.take())
                    .map(|acc| acc.messages)
                    .unwrap_or_default();
                let res = call_res?;
                let (models, current_model) = parse_acp_models(&res);
                let pb_path = self
                    .gemini_home
                    .join("antigravity")
                    .join("conversations")
                    .join(format!("{}.pb", session_id));
                AgentSessionLoaded {
                    provider: AgentProvider::Antigravity,
                    session_id: session_id.clone(),
                    title: format!("Antigravity {}", &session_id[..session_id.len().min(8)]),
                    cwd: Some(fallback_cwd),
                    models,
                    current_model,
                    messages,
                    file_path: Some(pb_path.to_string_lossy().to_string()),
                }
            }
            AgentProvider::Codex => {
                let client = self.ensure_codex_client()?;
                let (approval_policy, sandbox) = codex_permission_params(permission_mode);
                // Resume attaches thread for live turns AND returns thread metadata;
                // then thread/read(includeTurns: true) fetches all turn items cleanly.
                let _ = client.call(
                    "thread/resume",
                    json!({
                        "threadId": session_id,
                        "cwd": fallback_cwd,
                        "approvalPolicy": approval_policy,
                        "sandbox": sandbox,
                    }),
                    Duration::from_secs(15),
                );
                let read_res = client.call(
                    "thread/read",
                    json!({
                        "threadId": session_id,
                        "includeTurns": true,
                    }),
                    Duration::from_secs(15),
                )?;
                let thread = read_res.get("thread").unwrap_or(&read_res);
                let messages = parse_codex_thread_messages(thread);
                let title = thread
                    .get("name")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .or_else(|| {
                        thread
                            .get("preview")
                            .and_then(Value::as_str)
                            .filter(|s| !s.trim().is_empty())
                    })
                    .map(|s| truncate_chars(s.lines().next().unwrap_or(s), 72))
                    .unwrap_or_else(|| format!("Codex {}", &session_id[..session_id.len().min(8)]));
                let thread_cwd = thread
                    .get("cwd")
                    .and_then(Value::as_str)
                    .map(crate::util::normalize_windows_path)
                    .or(Some(fallback_cwd));
                let current_model = thread
                    .get("model")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                let file_path = thread
                    .get("path")
                    .and_then(Value::as_str)
                    .map(crate::util::normalize_windows_path)
                    .or_else(|| {
                        self.codex_rollout_cache
                            .lock()
                            .ok()
                            .and_then(|c| c.get(&session_id).map(|p| p.to_string_lossy().to_string()))
                    });
                if let Some(ref fp) = file_path {
                    if let Ok(mut cache) = self.codex_rollout_cache.lock() {
                        cache.insert(session_id.clone(), PathBuf::from(fp));
                    }
                }
                let models = self.list_models(AgentProvider::Codex).unwrap_or_default();
                AgentSessionLoaded {
                    provider: AgentProvider::Codex,
                    session_id,
                    title,
                    cwd: thread_cwd,
                    models,
                    current_model,
                    messages,
                    file_path,
                }
            }
            AgentProvider::Claude => {
                let file = find_claude_session_file(&self.claude_home, &session_id);
                let (messages, parsed_cwd, parsed_model) = match &file {
                    Some(fp) => parse_claude_jsonl_messages(fp),
                    None => (Vec::new(), None, None),
                };
                let title = messages
                    .iter()
                    .find(|m| m.role == "user")
                    .map(|m| truncate_chars(m.content.lines().next().unwrap_or(&m.content), 64))
                    .unwrap_or_else(|| format!("Claude {}", &session_id[..session_id.len().min(8)]));
                let models = self.list_models(AgentProvider::Claude).unwrap_or_default();
                AgentSessionLoaded {
                    provider: AgentProvider::Claude,
                    session_id,
                    title,
                    cwd: parsed_cwd.or(Some(fallback_cwd)),
                    models,
                    current_model: parsed_model.or_else(|| Some("sonnet".to_string())),
                    messages,
                    file_path: file.map(|p| p.to_string_lossy().to_string()),
                }
            }
        };

        self.start_sync_watcher(
            loaded.provider,
            loaded.session_id.clone(),
            loaded.cwd.clone(),
            loaded.file_path.clone(),
        );
        Ok(loaded)
    }

    pub fn send_prompt(
        self: &Arc<Self>,
        provider: AgentProvider,
        session_id: String,
        prompt: String,
        cwd: Option<String>,
        model: Option<String>,
        permission_mode: AgentPermissionMode,
        is_new_claude_session: bool,
    ) -> Result<(), String> {
        let trimmed = prompt.trim().to_string();
        if trimmed.is_empty() {
            return Err("消息内容不能为空".to_string());
        }
        self.set_permission_mode(permission_mode);
        self.is_streaming.store(true, Ordering::SeqCst);
        if let Ok(mut guard) = self.active_turn.lock() {
            *guard = Some(ActiveTurnState {
                provider,
                session_id: session_id.clone(),
                codex_turn_id: None,
                claude_child_pid: None,
            });
        }

        let mgr = Arc::clone(self);
        std::thread::spawn(move || {
            let result = match provider {
                AgentProvider::Antigravity => {
                    mgr.run_agy_prompt(&session_id, &trimmed, model.as_deref())
                }
                AgentProvider::Codex => {
                    mgr.run_codex_prompt(&session_id, &trimmed, cwd.as_deref(), model.as_deref(), permission_mode)
                }
                AgentProvider::Claude => mgr.run_claude_prompt(
                    &session_id,
                    &trimmed,
                    cwd.as_deref(),
                    model.as_deref(),
                    permission_mode,
                    is_new_claude_session,
                ),
            };
            if let Err(err_msg) = result {
                mgr.is_streaming.store(false, Ordering::SeqCst);
                if let Ok(mut ts) = mgr.last_local_turn_end.lock() {
                    *ts = Some(Instant::now());
                }
                if let Ok(mut guard) = mgr.active_turn.lock() {
                    *guard = None;
                }
                mgr.emit_event(AgentStreamEvent::TurnCompleted {
                    provider,
                    session_id,
                    status: "failed".to_string(),
                    error: Some(err_msg),
                });
            }
        });

        Ok(())
    }

    fn run_agy_prompt(
        self: &Arc<Self>,
        session_id: &str,
        prompt: &str,
        model: Option<&str>,
    ) -> Result<(), String> {
        let client = self.ensure_agy_client()?;
        if let Some(m) = model.filter(|s| !s.trim().is_empty()) {
            let _ = client.call(
                "session/set_model",
                json!({ "sessionId": session_id, "modelId": m }),
                Duration::from_secs(5),
            );
        }
        self.emit_event(AgentStreamEvent::TurnStarted {
            provider: AgentProvider::Antigravity,
            session_id: session_id.to_string(),
            turn_id: None,
        });
        let res = client.call(
            "session/prompt",
            json!({
                "sessionId": session_id,
                "prompt": [{ "type": "text", "text": prompt }],
            }),
            Duration::from_secs(600),
        )?;
        self.is_streaming.store(false, Ordering::SeqCst);
        if let Ok(mut ts) = self.last_local_turn_end.lock() {
            *ts = Some(Instant::now());
        }
        if let Ok(mut guard) = self.active_turn.lock() {
            *guard = None;
        }
        let stop_reason = res
            .get("stopReason")
            .and_then(Value::as_str)
            .unwrap_or("completed")
            .to_string();
        self.emit_event(AgentStreamEvent::TurnCompleted {
            provider: AgentProvider::Antigravity,
            session_id: session_id.to_string(),
            status: stop_reason,
            error: None,
        });
        Ok(())
    }

    fn run_codex_prompt(
        self: &Arc<Self>,
        session_id: &str,
        prompt: &str,
        cwd: Option<&str>,
        model: Option<&str>,
        permission_mode: AgentPermissionMode,
    ) -> Result<(), String> {
        let client = self.ensure_codex_client()?;
        let (approval_policy, _sandbox) = codex_permission_params(permission_mode);
        let mut params = json!({
            "threadId": session_id,
            "input": [{ "type": "text", "text": prompt }],
            "approvalPolicy": approval_policy,
        });
        if let Some(dir) = cwd.filter(|d| Path::new(d).is_dir()) {
            params["cwd"] = json!(crate::util::normalize_windows_path(dir));
        }
        if let Some(m) = model.filter(|s| !s.trim().is_empty()) {
            params["model"] = json!(m);
        }
        let res = client.call("turn/start", params, Duration::from_secs(30))?;
        if let Some(turn_id) = res.pointer("/turn/id").and_then(Value::as_str) {
            if let Ok(mut guard) = self.active_turn.lock() {
                if let Some(active) = guard.as_mut() {
                    active.codex_turn_id = Some(turn_id.to_string());
                }
            }
        }
        // Codex streams notifications (`item/agentMessage/delta`, `turn/completed`, etc.)
        // asynchronously via `handle_codex_notification`.
        Ok(())
    }

    fn run_claude_prompt(
        self: &Arc<Self>,
        session_id: &str,
        prompt: &str,
        cwd: Option<&str>,
        model: Option<&str>,
        permission_mode: AgentPermissionMode,
        is_new_session: bool,
    ) -> Result<(), String> {
        let exe = resolve_provider_executable(AgentProvider::Claude)
            .ok_or_else(|| "未检测到本机 Claude Code CLI（claude.exe）".to_string())?;
        let mut cmd = spawn_hidden_command(&exe);
        cmd.args([
            "-p",
            "--output-format",
            "stream-json",
            "--verbose",
            "--include-partial-messages",
        ]);
        if is_new_session {
            cmd.args(["--session-id", session_id]);
        } else {
            cmd.args(["--resume", session_id]);
        }
        if let Some(m) = model.filter(|s| !s.trim().is_empty()) {
            cmd.args(["--model", m]);
        }
        let perm_flag = match permission_mode {
            AgentPermissionMode::Auto => "bypassPermissions",
            AgentPermissionMode::AcceptEdits => "acceptEdits",
            AgentPermissionMode::Ask => "default",
            AgentPermissionMode::Plan => "plan",
        };
        cmd.args(["--permission-mode", perm_flag]);
        if let Some(dir) = cwd.filter(|d| Path::new(d).is_dir()) {
            cmd.current_dir(dir);
        }
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("启动 Claude Code 失败：{}", e))?;
        let pid = child.id();
        if let Ok(mut guard) = self.active_turn.lock() {
            if let Some(active) = guard.as_mut() {
                active.claude_child_pid = Some(pid);
            }
        }
        self.emit_event(AgentStreamEvent::TurnStarted {
            provider: AgentProvider::Claude,
            session_id: session_id.to_string(),
            turn_id: None,
        });

        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(prompt.as_bytes());
            let _ = stdin.flush();
        }
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "无法读取 Claude Code 输出流".to_string())?;
        let stderr = child.stderr.take();
        let err_tail = Arc::new(Mutex::new(Vec::<String>::new()));
        if let Some(err_pipe) = stderr {
            let tail = err_tail.clone();
            std::thread::spawn(move || {
                let reader = BufReader::new(err_pipe);
                for line in reader.lines().map_while(Result::ok) {
                    if !line.trim().is_empty() {
                        if let Ok(mut g) = tail.lock() {
                            if g.len() < 12 {
                                g.push(line);
                            }
                        }
                    }
                }
            });
        }

        let mut emitted_partial_text = false;
        let mut final_error: Option<String> = None;
        let reader = BufReader::new(stdout);
        for line in reader.lines().map_while(Result::ok) {
            let trimmed = line.trim();
            if !trimmed.starts_with('{') {
                continue;
            }
            let Ok(v) = serde_json::from_str::<Value>(trimmed) else {
                continue;
            };
            match v.get("type").and_then(Value::as_str).unwrap_or("") {
                "stream_event" => {
                    let ev = v.get("event").unwrap_or(&Value::Null);
                    if ev.get("type").and_then(Value::as_str) == Some("content_block_delta") {
                        let delta = ev.get("delta").unwrap_or(&Value::Null);
                        match delta.get("type").and_then(Value::as_str).unwrap_or("") {
                            "text_delta" => {
                                if let Some(text) = delta.get("text").and_then(Value::as_str) {
                                    emitted_partial_text = true;
                                    self.emit_event(AgentStreamEvent::TextDelta {
                                        provider: AgentProvider::Claude,
                                        session_id: session_id.to_string(),
                                        delta: text.to_string(),
                                    });
                                }
                            }
                            "thinking_delta" => {
                                if let Some(t) = delta.get("thinking").and_then(Value::as_str) {
                                    self.emit_event(AgentStreamEvent::ThoughtDelta {
                                        provider: AgentProvider::Claude,
                                        session_id: session_id.to_string(),
                                        delta: t.to_string(),
                                    });
                                }
                            }
                            _ => {}
                        }
                    }
                }
                "assistant" => {
                    if let Some(arr) = v.pointer("/message/content").and_then(Value::as_array) {
                        for block in arr {
                            match block.get("type").and_then(Value::as_str).unwrap_or("") {
                                "text" if !emitted_partial_text => {
                                    if let Some(text) = block.get("text").and_then(Value::as_str) {
                                        self.emit_event(AgentStreamEvent::TextDelta {
                                            provider: AgentProvider::Claude,
                                            session_id: session_id.to_string(),
                                            delta: text.to_string(),
                                        });
                                    }
                                }
                                "tool_use" => {
                                    let tid = block
                                        .get("id")
                                        .and_then(Value::as_str)
                                        .map(str::to_string)
                                        .unwrap_or_else(|| Uuid::new_v4().to_string());
                                    let name = block
                                        .get("name")
                                        .and_then(Value::as_str)
                                        .unwrap_or("tool")
                                        .to_string();
                                    let kind = match name.as_str() {
                                        "Bash" | "bash" => "command",
                                        "Edit" | "Write" | "MultiEdit" => "edit",
                                        "Read" | "Glob" | "Grep" => "read",
                                        _ => "tool",
                                    }
                                    .to_string();
                                    let summary = summarize_tool_args(&name, block.get("input"));
                                    self.emit_event(AgentStreamEvent::ToolStart {
                                        provider: AgentProvider::Claude,
                                        session_id: session_id.to_string(),
                                        tool: AgentToolCall {
                                            id: tid,
                                            name,
                                            kind,
                                            status: "running".to_string(),
                                            summary,
                                            output: None,
                                        },
                                    });
                                }
                                _ => {}
                            }
                        }
                    }
                }
                "user" => {
                    if let Some(arr) = v.pointer("/message/content").and_then(Value::as_array) {
                        for block in arr {
                            if block.get("type").and_then(Value::as_str) == Some("tool_result") {
                                let tid = block
                                    .get("tool_use_id")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_string();
                                let out_text = extract_claude_message_text(block.get("content"));
                                let is_err = block
                                    .get("is_error")
                                    .and_then(Value::as_bool)
                                    .unwrap_or(false);
                                self.emit_event(AgentStreamEvent::ToolUpdate {
                                    provider: AgentProvider::Claude,
                                    session_id: session_id.to_string(),
                                    tool_id: tid,
                                    status: if is_err { "failed" } else { "completed" }.to_string(),
                                    summary: None,
                                    output_delta: None,
                                    output: (!out_text.trim().is_empty())
                                        .then(|| truncate_chars(&out_text, 4000)),
                                });
                            }
                        }
                    }
                }
                "result" => {
                    if v.get("is_error").and_then(Value::as_bool).unwrap_or(false) {
                        final_error = v
                            .get("result")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                            .or_else(|| Some("Claude Code 执行失败".to_string()));
                    }
                }
                _ => {}
            }
        }

        let status = child.wait().ok();
        self.is_streaming.store(false, Ordering::SeqCst);
        if let Ok(mut ts) = self.last_local_turn_end.lock() {
            *ts = Some(Instant::now());
        }
        if let Ok(mut guard) = self.active_turn.lock() {
            *guard = None;
        }
        if final_error.is_none() && status.is_some_and(|s| !s.success()) {
            let tail = err_tail.lock().ok().map(|v| v.join(" | ")).unwrap_or_default();
            if !tail.is_empty() {
                final_error = Some(tail);
            }
        }
        self.emit_event(AgentStreamEvent::TurnCompleted {
            provider: AgentProvider::Claude,
            session_id: session_id.to_string(),
            status: if final_error.is_some() {
                "failed"
            } else {
                "completed"
            }
            .to_string(),
            error: final_error,
        });
        // Update watcher path now that Claude wrote the `.jsonl` file
        if let Some(fp) = find_claude_session_file(&self.claude_home, session_id) {
            self.start_sync_watcher(
                AgentProvider::Claude,
                session_id.to_string(),
                cwd.map(str::to_string),
                Some(fp.to_string_lossy().to_string()),
            );
        }
        Ok(())
    }

    pub fn cancel_turn(self: &Arc<Self>) -> Result<(), String> {
        let active = self.active_turn.lock().ok().and_then(|mut g| g.take());
        self.is_streaming.store(false, Ordering::SeqCst);
        if let Ok(mut ts) = self.last_local_turn_end.lock() {
            *ts = Some(Instant::now());
        }
        let Some(turn) = active else {
            return Ok(());
        };
        match turn.provider {
            AgentProvider::Antigravity => {
                if let Ok(client) = self.ensure_agy_client() {
                    let _ = client.notify(
                        "session/cancel",
                        json!({ "sessionId": turn.session_id }),
                    );
                }
            }
            AgentProvider::Codex => {
                if let (Ok(client), Some(turn_id)) = (self.ensure_codex_client(), turn.codex_turn_id) {
                    let _ = client.call(
                        "turn/interrupt",
                        json!({ "threadId": turn.session_id, "turnId": turn_id }),
                        Duration::from_secs(5),
                    );
                }
            }
            AgentProvider::Claude => {
                if let Some(pid) = turn.claude_child_pid {
                    #[cfg(windows)]
                    {
                        use std::os::windows::process::CommandExt;
                        let _ = Command::new("taskkill")
                            .args(["/PID", &pid.to_string(), "/T", "/F"])
                            .creation_flags(0x08000000)
                            .status();
                    }
                }
            }
        }
        self.emit_event(AgentStreamEvent::TurnCompleted {
            provider: turn.provider,
            session_id: turn.session_id,
            status: "cancelled".to_string(),
            error: None,
        });
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Real-Time Bidirectional Sync Watcher (External Client -> PrismStudio)
    // -----------------------------------------------------------------------

    pub fn stop_sync_watcher(&self) {
        self.watch_gen.fetch_add(1, Ordering::SeqCst);
    }

    pub fn start_sync_watcher(
        self: &Arc<Self>,
        provider: AgentProvider,
        session_id: String,
        cwd: Option<String>,
        file_path: Option<String>,
    ) {
        let my_gen = self.watch_gen.fetch_add(1, Ordering::SeqCst) + 1;
        let mgr = Arc::clone(self);

        std::thread::spawn(move || {
            let watched_paths = mgr.resolve_watch_files(provider, &session_id, file_path.as_deref());
            let mut last_stamp = files_stamp(&watched_paths);

            while mgr.watch_gen.load(Ordering::SeqCst) == my_gen {
                std::thread::sleep(Duration::from_millis(1200));
                if mgr.watch_gen.load(Ordering::SeqCst) != my_gen {
                    break;
                }
                let paths_now = if watched_paths.is_empty() {
                    mgr.resolve_watch_files(provider, &session_id, file_path.as_deref())
                } else {
                    watched_paths.clone()
                };
                let cur_stamp = files_stamp(&paths_now);
                if cur_stamp == last_stamp {
                    continue;
                }
                // Update stamp immediately so we don't fire repeatedly
                last_stamp = cur_stamp;

                // Ignore changes caused by our own active or just-finished turn (< 2.5s cooldown)
                if mgr.is_streaming.load(Ordering::SeqCst) {
                    continue;
                }
                let recently_sent = mgr
                    .last_local_turn_end
                    .lock()
                    .ok()
                    .and_then(|t| *t)
                    .is_some_and(|t| t.elapsed() < Duration::from_millis(2500));
                if recently_sent {
                    continue;
                }

                // External local client updated this session! Reload and emit `SessionSynced`.
                if let Ok(messages) = mgr.fetch_latest_messages_for_sync(
                    provider,
                    &session_id,
                    cwd.as_deref(),
                    file_path.as_deref(),
                ) {
                    mgr.emit_event(AgentStreamEvent::SessionSynced {
                        provider,
                        session_id: session_id.clone(),
                        messages,
                        source: format!("{} 本地客户端", provider.label()),
                    });
                    mgr.emit_event(AgentStreamEvent::SessionsChanged { provider });
                }
            }
        });
    }

    fn resolve_watch_files(
        &self,
        provider: AgentProvider,
        session_id: &str,
        file_path: Option<&str>,
    ) -> Vec<PathBuf> {
        let mut paths = Vec::new();
        if let Some(fp) = file_path.filter(|s| !s.trim().is_empty()) {
            paths.push(PathBuf::from(fp));
        }
        match provider {
            AgentProvider::Antigravity => {
                let agy = self.gemini_home.join("antigravity");
                paths.push(agy.join("conversations").join(format!("{}.pb", session_id)));
                paths.push(
                    agy.join("brain")
                        .join(session_id)
                        .join(".system_generated")
                        .join("logs")
                        .join("transcript.jsonl"),
                );
            }
            AgentProvider::Codex => {
                if let Ok(cache) = self.codex_rollout_cache.lock() {
                    if let Some(p) = cache.get(session_id) {
                        if !paths.contains(p) {
                            paths.push(p.clone());
                        }
                    }
                }
                if paths.is_empty() {
                    if let Some(found) = find_codex_rollout_file(&self.codex_home, session_id) {
                        paths.push(found);
                    }
                }
            }
            AgentProvider::Claude => {
                if let Some(p) = find_claude_session_file(&self.claude_home, session_id) {
                    if !paths.contains(&p) {
                        paths.push(p);
                    }
                }
            }
        }
        paths
    }

    fn fetch_latest_messages_for_sync(
        self: &Arc<Self>,
        provider: AgentProvider,
        session_id: &str,
        cwd: Option<&str>,
        file_path: Option<&str>,
    ) -> Result<Vec<AgentMessage>, String> {
        match provider {
            AgentProvider::Codex => {
                let client = self.ensure_codex_client()?;
                let res = client.call(
                    "thread/read",
                    json!({ "threadId": session_id, "includeTurns": true }),
                    Duration::from_secs(12),
                )?;
                let thread = res.get("thread").unwrap_or(&res);
                Ok(parse_codex_thread_messages(thread))
            }
            AgentProvider::Antigravity => {
                let client = self.ensure_agy_client()?;
                if let Ok(mut guard) = self.agy_replay.lock() {
                    *guard = Some(AcpReplayAccumulator::new(session_id.to_string()));
                }
                let resolved_cwd = cwd.unwrap_or(".");
                let res = client.call(
                    "session/load",
                    json!({
                        "sessionId": session_id,
                        "cwd": resolved_cwd,
                        "mcpServers": [],
                    }),
                    Duration::from_secs(20),
                );
                let messages = self
                    .agy_replay
                    .lock()
                    .ok()
                    .and_then(|mut g| g.take())
                    .map(|acc| acc.messages)
                    .unwrap_or_default();
                res?;
                Ok(messages)
            }
            AgentProvider::Claude => {
                let fp = file_path
                    .map(PathBuf::from)
                    .filter(|p| p.is_file())
                    .or_else(|| find_claude_session_file(&self.claude_home, session_id))
                    .ok_or_else(|| "未找到 Claude 会话文件".to_string())?;
                let (messages, _, _) = parse_claude_jsonl_messages(&fp);
                Ok(messages)
            }
        }
    }

    pub fn shutdown_all(&self) {
        self.stop_sync_watcher();
        if let Ok(mut guard) = self.agy_client.lock() {
            if let Some(c) = guard.take() {
                c.shutdown();
            }
        }
        if let Ok(mut guard) = self.codex_client.lock() {
            if let Some(c) = guard.take() {
                c.shutdown();
            }
        }
    }
}

fn codex_permission_params(mode: AgentPermissionMode) -> (&'static str, &'static str) {
    match mode {
        AgentPermissionMode::Auto => ("never", "danger-full-access"),
        AgentPermissionMode::AcceptEdits => ("on-request", "workspace-write"),
        AgentPermissionMode::Ask => ("on-request", "workspace-write"),
        AgentPermissionMode::Plan => ("on-request", "read-only"),
    }
}

fn files_stamp(paths: &[PathBuf]) -> Vec<(u64, u128)> {
    paths
        .iter()
        .map(|p| match fs::metadata(p) {
            Ok(meta) => {
                let mtime = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
                    .map(|d| d.as_nanos())
                    .unwrap_or(0);
                (meta.len(), mtime)
            }
            Err(_) => (0, 0),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_codex_thread_turns_and_tool_items() {
        let thread = json!({
            "id": "th-1",
            "turns": [{
                "id": "turn-1",
                "items": [
                    { "type": "userMessage", "id": "u1", "content": [{ "type": "text", "text": "check git status" }] },
                    { "type": "reasoning", "summary": ["Inspect repository"] },
                    { "type": "commandExecution", "id": "c1", "command": "git status", "status": "completed", "aggregatedOutput": "clean" },
                    { "type": "agentMessage", "id": "a1", "text": "Working tree is clean." }
                ]
            }]
        });
        let msgs = parse_codex_thread_messages(&thread);
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[0].role, "user");
        assert_eq!(msgs[0].content, "check git status");
        assert_eq!(msgs[1].role, "assistant");
        assert_eq!(msgs[1].content, "Working tree is clean.");
        assert_eq!(msgs[1].thinking.as_deref(), Some("Inspect repository"));
        assert_eq!(msgs[1].tool_calls.len(), 1);
        assert_eq!(msgs[1].tool_calls[0].summary, "git status");
        assert_eq!(msgs[1].tool_calls[0].output.as_deref(), Some("clean"));
    }

    #[test]
    fn accumulates_antigravity_acp_replay_updates() {
        let mut acc = AcpReplayAccumulator::new("s-1".to_string());
        acc.apply_update(&json!({
            "sessionUpdate": "user_message_chunk",
            "content": { "type": "text", "text": "Hello " }
        }));
        acc.apply_update(&json!({
            "sessionUpdate": "user_message_chunk",
            "content": { "type": "text", "text": "Antigravity" }
        }));
        acc.apply_update(&json!({
            "sessionUpdate": "agent_thought_chunk",
            "content": { "type": "text", "text": "Thinking..." }
        }));
        acc.apply_update(&json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "tc-1",
            "name": "read_file",
            "kind": "read",
            "status": "completed",
            "args": { "Path": "D:\\demo\\a.py" }
        }));
        acc.apply_update(&json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "Done!" }
        }));
        assert_eq!(acc.messages.len(), 2);
        assert_eq!(acc.messages[0].content, "Hello Antigravity");
        assert_eq!(acc.messages[1].thinking.as_deref(), Some("Thinking..."));
        assert_eq!(acc.messages[1].content, "Done!");
        assert_eq!(acc.messages[1].tool_calls.len(), 1);
        assert_eq!(acc.messages[1].tool_calls[0].summary, "D:\\demo\\a.py");
    }

    #[test]
    fn parses_claude_jsonl_and_attaches_tool_results() {
        let dir = std::env::temp_dir().join(format!("prism-agent-cl-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let fp = dir.join("sess-1.jsonl");
        let lines = [
            json!({
                "type": "user",
                "uuid": "u1",
                "cwd": "D:\\demo",
                "message": { "role": "user", "content": "Run tests" }
            }),
            json!({
                "type": "assistant",
                "uuid": "a1",
                "message": {
                    "role": "assistant",
                    "model": "claude-sonnet-4-6",
                    "content": [
                        { "type": "thinking", "thinking": "Check suite" },
                        { "type": "tool_use", "id": "tu-1", "name": "Bash", "input": { "command": "npm test" } }
                    ]
                }
            }),
            json!({
                "type": "user",
                "uuid": "u2",
                "message": {
                    "role": "user",
                    "content": [{ "type": "tool_result", "tool_use_id": "tu-1", "content": "All passed" }]
                }
            }),
            json!({
                "type": "assistant",
                "uuid": "a2",
                "message": {
                    "role": "assistant",
                    "content": [{ "type": "text", "text": "All tests passed!" }]
                }
            }),
        ];
        let body = lines.iter().map(|v| v.to_string()).collect::<Vec<_>>().join("\n");
        fs::write(&fp, body).unwrap();

        let (msgs, cwd, model) = parse_claude_jsonl_messages(&fp);
        assert_eq!(cwd.as_deref(), Some("D:\\demo"));
        assert_eq!(model.as_deref(), Some("claude-sonnet-4-6"));
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[0].role, "user");
        assert_eq!(msgs[1].role, "assistant");
        assert_eq!(msgs[1].content, "All tests passed!");
        assert_eq!(msgs[1].thinking.as_deref(), Some("Check suite"));
        assert_eq!(msgs[1].tool_calls.len(), 1);
        assert_eq!(msgs[1].tool_calls[0].output.as_deref(), Some("All passed"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn decodes_acp_windows_cwd_uri_paths() {
        assert_eq!(
            decode_acp_cwd(Some("/d%3A/huangjunjie/thesis%20proposal")).as_deref(),
            Some("d:\\huangjunjie\\thesis proposal")
        );
    }

    #[test]
    #[ignore = "Manual live smoke test against installed local Antigravity / Codex / Claude binaries (read-only)"]
    fn live_probe_local_clients_read_only() {
        let home = dirs::home_dir().expect("home dir");
        let mgr = Arc::new(AgentSessionManager::new(
            home.join(".codex"),
            home.join(".claude"),
            home.join(".gemini"),
        ));

        let providers = mgr.list_providers();
        for p in &providers {
            println!(
                "[provider] {:?}: available={} desktop_running={} exe={:?}",
                p.provider, p.available, p.desktop_running, p.executable_path
            );
        }
        assert!(providers.iter().any(|p| p.available));

        if providers
            .iter()
            .any(|p| p.provider == AgentProvider::Antigravity && p.available)
        {
            let agy_sessions = mgr
                .list_sessions(AgentProvider::Antigravity, 5)
                .expect("agy list_sessions");
            println!("[agy] listed {} live desktop sessions", agy_sessions.len());
            if let Some(first) = agy_sessions.first() {
                let loaded = mgr
                    .load_session(
                        AgentProvider::Antigravity,
                        first.id.clone(),
                        first.cwd.clone(),
                        AgentPermissionMode::Auto,
                    )
                    .expect("agy load_session");
                println!(
                    "[agy] loaded session={} msgs={} models={} current_model={:?}",
                    loaded.session_id,
                    loaded.messages.len(),
                    loaded.models.len(),
                    loaded.current_model
                );
            }
        }

        if providers
            .iter()
            .any(|p| p.provider == AgentProvider::Codex && p.available)
        {
            let codex_models = mgr
                .list_models(AgentProvider::Codex)
                .expect("codex list_models");
            let codex_sessions = mgr
                .list_sessions(AgentProvider::Codex, 5)
                .expect("codex list_sessions");
            println!(
                "[codex] models={} sessions={}",
                codex_models.len(),
                codex_sessions.len()
            );
            assert!(!codex_models.is_empty());
            if let Some(first) = codex_sessions.first() {
                let loaded = mgr
                    .load_session(
                        AgentProvider::Codex,
                        first.id.clone(),
                        first.cwd.clone(),
                        AgentPermissionMode::Auto,
                    )
                    .expect("codex load_session");
                println!(
                    "[codex] loaded thread={} msgs={} current_model={:?}",
                    loaded.session_id,
                    loaded.messages.len(),
                    loaded.current_model
                );
            }
        }

        if providers
            .iter()
            .any(|p| p.provider == AgentProvider::Claude && p.available)
        {
            let claude_sessions = mgr
                .list_sessions(AgentProvider::Claude, 5)
                .expect("claude list_sessions");
            println!("[claude] sessions={}", claude_sessions.len());
        }

        mgr.shutdown_all();
    }
}
