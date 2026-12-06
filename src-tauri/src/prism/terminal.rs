//! Persistent interactive PowerShell / shell session manager for the integrated ConsoleDrawer.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter};

use super::paths::normalize_windows_path;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalOutputEvent {
    pub session_id: String,
    pub stream: String, // "stdout" | "stderr" | "system"
    pub text: String,
}

struct TerminalHandle {
    child: Child,
    stdin: ChildStdin,
}

#[derive(Default)]
pub struct InteractiveTerminalManager {
    sessions: Mutex<HashMap<String, TerminalHandle>>,
}

impl InteractiveTerminalManager {
    pub fn start_session(&self, app: AppHandle, cwd: Option<String>) -> Result<String, String> {
        let session_id = format!("term-{}", uuid::Uuid::new_v4().simple());
        let resolved_cwd = cwd
            .map(|p| normalize_windows_path(&p))
            .filter(|p| Path::new(p).is_dir())
            .unwrap_or_else(|| {
                std::env::current_dir()
                    .map(|p| normalize_windows_path(&p.to_string_lossy()))
                    .unwrap_or_else(|_| ".".to_string())
            });

        #[cfg(windows)]
        let mut cmd = {
            use std::os::windows::process::CommandExt;
            let mut c = Command::new("powershell.exe");
            c.args(["-NoLogo", "-NoProfile", "-NoExit", "-Command", "-"]);
            c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
            c
        };

        #[cfg(not(windows))]
        let mut cmd = {
            let mut c = Command::new("sh");
            c
        };

        cmd.current_dir(&resolved_cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("无法启动交互式终端：{e}"))?;

        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| "无法打开终端标准输入管道".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "无法打开终端标准输出管道".to_string())?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| "无法打开终端错误输出管道".to_string())?;

        // Configure UTF-8 console encoding cleanly on Windows PowerShell
        #[cfg(windows)]
        {
            let init_cmd = "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); \
                            [Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false); \
                            $OutputEncoding = [System.Text.UTF8Encoding]::new($false); \
                            Write-Output ('[PrismStudio 终端已就绪] 工作目录: ' + (Get-Location).Path)\r\n";
            let _ = stdin.write_all(init_cmd.as_bytes());
            let _ = stdin.flush();
        }

        spawn_stream_reader(app.clone(), session_id.clone(), "stdout", stdout);
        spawn_stream_reader(app, session_id.clone(), "stderr", stderr);

        let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        guard.insert(session_id.clone(), TerminalHandle { child, stdin });

        Ok(session_id)
    }

    pub fn write_input(&self, session_id: &str, input: &str) -> Result<(), String> {
        let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let Some(handle) = guard.get_mut(session_id) else {
            return Err("交互式终端会话已关闭，请重新启动终端".to_string());
        };
        let payload = if input.ends_with('\n') {
            input.to_string()
        } else {
            format!("{input}\r\n")
        };
        handle
            .stdin
            .write_all(payload.as_bytes())
            .map_err(|e| format!("写入终端命令失败：{e}"))?;
        handle
            .stdin
            .flush()
            .map_err(|e| format!("刷新终端输入失败：{e}"))
    }

    pub fn stop_session(&self, session_id: &str) -> Result<(), String> {
        let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(mut handle) = guard.remove(session_id) {
            let _ = handle.child.kill();
            let _ = handle.child.wait();
        }
        Ok(())
    }

    pub fn stop_all(&self) {
        let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        for (_, mut handle) in guard.drain() {
            let _ = handle.child.kill();
            let _ = handle.child.wait();
        }
    }
}

fn spawn_stream_reader<R: Read + Send + 'static>(
    app: AppHandle,
    session_id: String,
    stream_name: &'static str,
    mut reader: R,
) {
    let _ = std::thread::Builder::new()
        .name(format!("prism-term-{stream_name}"))
        .spawn(move || {
            let mut buf = [0u8; 4096];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        let text = decode_terminal_bytes(&buf[..n]);
                        let _ = app.emit(
                            "prism-terminal-output",
                            TerminalOutputEvent {
                                session_id: session_id.clone(),
                                stream: stream_name.to_string(),
                                text,
                            },
                        );
                    }
                    Err(_) => break,
                }
            }
        });
}

pub fn decode_terminal_bytes(bytes: &[u8]) -> String {
    if let Ok(utf8) = std::str::from_utf8(bytes) {
        return utf8.to_string();
    }
    let (decoded, _, _) = encoding_rs::GBK.decode(bytes);
    decoded.into_owned()
}
