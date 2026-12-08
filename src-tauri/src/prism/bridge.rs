use chrono::Local;
use serde::{Deserialize, Serialize};
use std::env;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use uuid::Uuid;

use super::paths::{normalize_windows_path, AppPaths};

pub const BRIDGE_DIR_NAME: &str = "PrismContextBridge";
pub const PRISM_INSTANCE_FILE: &str = "prism-studio.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeInstanceRecord {
    pub app: String,
    pub exe_path: String,
    pub data_root: String,
    pub port: u16,
    pub token: String,
    pub pid: u32,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "kebab-case")]
pub enum PrismBridgeAction {
    #[serde(rename_all = "camelCase")]
    OpenWorkspace {
        path: String,
        /// "new-workspace" | "parallel-root"
        mode: String,
    },
    #[serde(rename_all = "camelCase")]
    OpenFile {
        path: String,
        #[serde(default)]
        line: Option<u32>,
        #[serde(default)]
        project_path: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    OpenCodeSnippet {
        language: String,
        code: String,
        title: String,
        #[serde(default)]
        project_path: Option<String>,
        #[serde(default)]
        auto_run: bool,
    },
    #[serde(rename_all = "camelCase")]
    OpenMarkdownNote {
        title: String,
        markdown: String,
        #[serde(default)]
        project_path: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PrismWireEnvelope {
    token: String,
    kind: String,
    #[serde(default)]
    payload: Option<PrismBridgeAction>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeResponse {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiSessionSummary {
    pub id: String,
    pub title: String,
    pub project_path: Option<String>,
    pub source_kind: String,
    pub message_count: i64,
    pub updated_at: String,
    pub pinned_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiSessionsQueryResult {
    pub available: bool,
    pub vault_running: bool,
    pub total_matched: usize,
    pub sessions: Vec<AiSessionSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiSessionMarkdownPayload {
    pub id: String,
    pub title: String,
    pub project_path: Option<String>,
    pub source_kind: String,
    pub markdown: String,
}

#[derive(Default)]
pub struct PrismBridgeQueue {
    pending: Mutex<Vec<PrismBridgeAction>>,
}

impl PrismBridgeQueue {
    pub fn push(&self, action: PrismBridgeAction) {
        if let Ok(mut guard) = self.pending.lock() {
            guard.push(action);
        }
    }

    pub fn drain(&self) -> Vec<PrismBridgeAction> {
        if let Ok(mut guard) = self.pending.lock() {
            std::mem::take(&mut *guard)
        } else {
            Vec::new()
        }
    }
}

pub fn shared_bridge_dir() -> PathBuf {
    let base = dirs::data_local_dir().unwrap_or_else(env::temp_dir);
    let dir = base.join(BRIDGE_DIR_NAME);
    let _ = fs::create_dir_all(&dir);
    dir
}

fn read_instance_record(filename: &str) -> Option<BridgeInstanceRecord> {
    let path = shared_bridge_dir().join(filename);
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

fn write_instance_record(filename: &str, record: &BridgeInstanceRecord) {
    let path = shared_bridge_dir().join(filename);
    if let Ok(json) = serde_json::to_string_pretty(record) {
        let _ = fs::write(path, json);
    }
}

fn send_json_line<T: Serialize>(
    port: u16,
    payload: &T,
    timeout_ms: u64,
) -> Result<BridgeResponse, String> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let timeout = Duration::from_millis(timeout_ms);
    let mut stream =
        TcpStream::connect_timeout(&addr, timeout).map_err(|e| format!("连接单实例端口失败: {e}"))?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(timeout_ms.max(1500))));
    let _ = stream.set_write_timeout(Some(timeout));

    let mut line = serde_json::to_string(payload).map_err(|e| e.to_string())?;
    line.push('\n');
    stream
        .write_all(line.as_bytes())
        .map_err(|e| format!("发送单实例指令失败: {e}"))?;
    let _ = stream.flush();

    let mut reader = BufReader::new(stream);
    let mut resp_line = String::new();
    reader
        .read_line(&mut resp_line)
        .map_err(|e| format!("读取单实例响应失败: {e}"))?;
    serde_json::from_str::<BridgeResponse>(resp_line.trim())
        .map_err(|e| format!("解析单实例响应失败: {e}"))
}

pub fn focus_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let was_visible = win.is_visible().unwrap_or(false);
        if win.is_minimized().unwrap_or(false) {
            let _ = win.unminimize();
        }
        let _ = win.show();
        if !was_visible && !win.is_maximized().unwrap_or(false) {
            let _ = win.maximize();
        }
        let _ = win.set_focus();
    }
}

fn skip_single_instance_enabled() -> bool {
    ["PRISM_STUDIO_SKIP_SINGLE_INSTANCE", "CONTEXT_VAULT_SKIP_SINGLE_INSTANCE"]
        .iter()
        .any(|key| {
            env::var(key)
                .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
                .unwrap_or(false)
        })
}

fn load_handoff_action(path: &Path) -> Option<PrismBridgeAction> {
    let raw = fs::read_to_string(path).ok()?;
    let _ = fs::remove_file(path);
    serde_json::from_str(&raw).ok()
}

/// Parses CLI args (`--bridge-handoff <file>` or direct file/folder paths).
/// If another instance of PrismStudio is already running (and skip-single-instance is not set),
/// forwards the actions to it, brings it to front, and returns `Err(())` so this process exits cleanly.
pub fn parse_startup_or_forward_to_running_prism() -> Result<Vec<PrismBridgeAction>, ()> {
    let args: Vec<String> = env::args().collect();
    let mut actions = Vec::new();
    let mut i = 1;
    while i < args.len() {
        let arg = &args[i];
        if arg == "--bridge-handoff" && i + 1 < args.len() {
            let p = PathBuf::from(&args[i + 1]);
            if let Some(act) = load_handoff_action(&p) {
                actions.push(act);
            }
            i += 2;
            continue;
        }
        if !arg.starts_with('-') {
            let cleaned = normalize_windows_path(arg);
            let p = PathBuf::from(&cleaned);
            if p.is_dir() {
                actions.push(PrismBridgeAction::OpenWorkspace {
                    path: cleaned,
                    mode: "new-workspace".to_string(),
                });
            } else if p.is_file() {
                actions.push(PrismBridgeAction::OpenFile {
                    path: cleaned,
                    line: None,
                    project_path: None,
                });
            }
        }
        i += 1;
    }

    if !skip_single_instance_enabled() {
        if let Some(record) = read_instance_record(PRISM_INSTANCE_FILE) {
            if record.pid != std::process::id() {
                let mut forwarded_any = false;
                if actions.is_empty() {
                    let ping = PrismWireEnvelope {
                        token: record.token.clone(),
                        kind: "focus".to_string(),
                        payload: None,
                    };
                    if matches!(send_json_line(record.port, &ping, 220), Ok(r) if r.ok) {
                        return Err(());
                    }
                } else {
                    for act in &actions {
                        let env = PrismWireEnvelope {
                            token: record.token.clone(),
                            kind: "dispatch".to_string(),
                            payload: Some(act.clone()),
                        };
                        if matches!(send_json_line(record.port, &env, 300), Ok(r) if r.ok) {
                            forwarded_any = true;
                        }
                    }
                    if forwarded_any {
                        return Err(());
                    }
                }
            }
        }
    }

    Ok(actions)
}

/// Lightweight single-instance listener so external file/folder opens reuse the active window.
pub fn start_single_instance_server(
    app: AppHandle,
    paths: &AppPaths,
    queue: Arc<PrismBridgeQueue>,
) {
    if skip_single_instance_enabled() {
        return;
    }
    let listener = match TcpListener::bind("127.0.0.1:0") {
        Ok(l) => l,
        Err(_) => return,
    };
    let port = match listener.local_addr() {
        Ok(a) => a.port(),
        Err(_) => return,
    };
    let token = Uuid::new_v4().to_string();
    let exe_path = env::current_exe()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();

    write_instance_record(
        PRISM_INSTANCE_FILE,
        &BridgeInstanceRecord {
            app: "prism-studio".to_string(),
            exe_path,
            data_root: paths.data_dir.to_string_lossy().to_string(),
            port,
            token: token.clone(),
            pid: std::process::id(),
            updated_at: Local::now().to_rfc3339(),
        },
    );

    std::thread::spawn(move || {
        for incoming in listener.incoming().flatten() {
            let app_clone = app.clone();
            let queue_clone = queue.clone();
            let expected_token = token.clone();
            std::thread::spawn(move || {
                let _ = incoming.set_read_timeout(Some(Duration::from_millis(2000)));
                let _ = incoming.set_write_timeout(Some(Duration::from_millis(2000)));
                let mut reader = BufReader::new(&incoming);
                let mut line = String::new();
                if reader.read_line(&mut line).is_err() || line.trim().is_empty() {
                    return;
                }
                let resp = match serde_json::from_str::<PrismWireEnvelope>(line.trim()) {
                    Ok(env) if env.token == expected_token => {
                        match env.kind.as_str() {
                            "ping" => BridgeResponse {
                                ok: true,
                                error: None,
                                data: None,
                            },
                            "focus" => {
                                focus_main_window(&app_clone);
                                BridgeResponse {
                                    ok: true,
                                    error: None,
                                    data: None,
                                }
                            }
                            "dispatch" => {
                                if let Some(action) = env.payload {
                                    queue_clone.push(action);
                                    focus_main_window(&app_clone);
                                    let _ = app_clone.emit("prism://bridge-action", ());
                                }
                                BridgeResponse {
                                    ok: true,
                                    error: None,
                                    data: None,
                                }
                            }
                            _ => BridgeResponse {
                                ok: false,
                                error: Some("未知单实例指令".to_string()),
                                data: None,
                            },
                        }
                    }
                    Ok(_) => BridgeResponse {
                        ok: false,
                        error: Some("令牌不匹配".to_string()),
                        data: None,
                    },
                    Err(e) => BridgeResponse {
                        ok: false,
                        error: Some(format!("无效请求: {e}")),
                        data: None,
                    },
                };

                if let Ok(mut json) = serde_json::to_string(&resp) {
                    json.push('\n');
                    let mut writer = incoming;
                    let _ = writer.write_all(json.as_bytes());
                    let _ = writer.flush();
                }
            });
        }
    });
}
