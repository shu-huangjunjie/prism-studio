//! Native Windows ConPTY integrated terminal engine for PrismStudio (VS Code-grade PTY).
//!
//! Uses Win32 `CreatePseudoConsole` / `ResizePseudoConsole` / `ClosePseudoConsole` directly via
//! the `windows` crate so interactive CLI tools (`claude`, `codex`, `ipython`, `vim`, `conda`,
//! `pytest`, `git log`, ANSI truecolor, Tab completion, `Ctrl+C`, cursor movement, progress bars)
//! work identically to VS Code's integrated terminal with zero extra Rust dependencies.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter};

use super::paths::normalize_windows_path;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalProfile {
    pub id: String,
    pub name: String,
    pub shell_kind: String, // "powershell" | "pwsh" | "cmd" | "bash" | "wsl" | "python"
    pub executable: String,
    pub args: Vec<String>,
    pub description: String,
    pub is_default: bool,
    pub env_prepend_paths: Vec<String>,
    pub virtual_env: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSessionInfo {
    pub session_id: String,
    pub profile_id: String,
    pub profile_name: String,
    pub shell_kind: String,
    pub cwd: String,
    pub pid: u32,
    pub cols: u16,
    pub rows: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalOutputEvent {
    pub session_id: String,
    pub stream: String, // "pty" | "stdout" | "stderr" | "system"
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalExitEvent {
    pub session_id: String,
    pub exit_code: Option<u32>,
}

type OutputSink = Arc<dyn Fn(TerminalOutputEvent) + Send + Sync>;
type ExitSink = Arc<dyn Fn(TerminalExitEvent) + Send + Sync>;

/// Discovers installed shells on the local machine (PowerShell 7, Windows PowerShell, CMD,
/// Git Bash, WSL, and detected Python virtual environments) just like VS Code's terminal picker.
pub fn discover_terminal_profiles(workspace_dir: Option<&str>) -> Vec<TerminalProfile> {
    let mut profiles: Vec<TerminalProfile> = Vec::new();

    #[cfg(windows)]
    {
        let local_app = std::env::var("LOCALAPPDATA").unwrap_or_default();
        let program_files =
            std::env::var("ProgramFiles").unwrap_or_else(|_| r"C:\Program Files".to_string());
        let program_files_x86 = std::env::var("ProgramFiles(x86)")
            .unwrap_or_else(|_| r"C:\Program Files (x86)".to_string());

        // 1. PowerShell 7+ (pwsh)
        let pwsh_candidates = [
            PathBuf::from(&program_files).join(r"PowerShell\7\pwsh.exe"),
            PathBuf::from(&program_files).join(r"PowerShell\7-preview\pwsh.exe"),
            PathBuf::from(&local_app).join(r"Microsoft\PowerShell\7\pwsh.exe"),
        ];
        let pwsh_exe = pwsh_candidates
            .into_iter()
            .find(|p| p.is_file())
            .or_else(|| find_in_path("pwsh.exe"));
        if let Some(exe) = pwsh_exe {
            profiles.push(TerminalProfile {
                id: "pwsh".to_string(),
                name: "PowerShell 7".to_string(),
                shell_kind: "pwsh".to_string(),
                executable: normalize_windows_path(&exe.to_string_lossy()),
                args: vec!["-NoLogo".to_string()],
                description: "现代跨平台 PowerShell 7+ (UTF-8 原生支持)".to_string(),
                is_default: true,
                env_prepend_paths: Vec::new(),
                virtual_env: None,
            });
        }

        // 2. Windows PowerShell 5.1
        let win_ps = PathBuf::from(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe");
        let ps_exe = if win_ps.is_file() {
            Some(win_ps)
        } else {
            find_in_path("powershell.exe")
        };
        let has_default = profiles.iter().any(|p| p.is_default);
        if let Some(exe) = ps_exe.clone() {
            profiles.push(TerminalProfile {
                id: "powershell".to_string(),
                name: "PowerShell".to_string(),
                shell_kind: "powershell".to_string(),
                executable: normalize_windows_path(&exe.to_string_lossy()),
                args: vec![
                    "-NoLogo".to_string(),
                    "-NoExit".to_string(),
                    "-Command".to_string(),
                    "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);[Console]::InputEncoding=[Text.UTF8Encoding]::new($false);$OutputEncoding=[Text.UTF8Encoding]::new($false)".to_string(),
                ],
                description: "Windows PowerShell（默认系统 Shell · UTF-8）".to_string(),
                is_default: !has_default,
                env_prepend_paths: Vec::new(),
                virtual_env: None,
            });
        }

        // 3. Command Prompt (CMD)
        let cmd_exe = PathBuf::from(r"C:\Windows\System32\cmd.exe");
        if cmd_exe.is_file() {
            profiles.push(TerminalProfile {
                id: "cmd".to_string(),
                name: "Command Prompt".to_string(),
                shell_kind: "cmd".to_string(),
                executable: normalize_windows_path(&cmd_exe.to_string_lossy()),
                args: vec!["/K".to_string(), "chcp 65001 >nul".to_string()],
                description: "Windows 命令提示符 (CMD · UTF-8)".to_string(),
                is_default: profiles.is_empty(),
                env_prepend_paths: Vec::new(),
                virtual_env: None,
            });
        }

        // 4. Git Bash
        let git_bash_candidates = [
            PathBuf::from(&program_files).join(r"Git\bin\bash.exe"),
            PathBuf::from(&program_files_x86).join(r"Git\bin\bash.exe"),
            PathBuf::from(&local_app).join(r"Programs\Git\bin\bash.exe"),
        ];
        if let Some(exe) = git_bash_candidates.into_iter().find(|p| p.is_file()) {
            profiles.push(TerminalProfile {
                id: "git-bash".to_string(),
                name: "Git Bash".to_string(),
                shell_kind: "bash".to_string(),
                executable: normalize_windows_path(&exe.to_string_lossy()),
                args: vec!["--login".to_string(), "-i".to_string()],
                description: "Git for Windows Bash 环境 (POSIX / SSH)".to_string(),
                is_default: false,
                env_prepend_paths: Vec::new(),
                virtual_env: None,
            });
        }

        // 5. WSL (Windows Subsystem for Linux)
        let wsl_exe = PathBuf::from(r"C:\Windows\System32\wsl.exe");
        if wsl_exe.is_file() {
            profiles.push(TerminalProfile {
                id: "wsl".to_string(),
                name: "WSL".to_string(),
                shell_kind: "wsl".to_string(),
                executable: normalize_windows_path(&wsl_exe.to_string_lossy()),
                args: Vec::new(),
                description: "Windows Subsystem for Linux 默认发行版".to_string(),
                is_default: false,
                env_prepend_paths: Vec::new(),
                virtual_env: None,
            });
        }

        // 6. Auto-activated Python Environment Terminals (PowerShell with env PATH + VIRTUAL_ENV)
        let base_ps = profiles
            .iter()
            .find(|p| p.id == "pwsh" || p.id == "powershell")
            .map(|p| p.executable.clone());
        if let Some(shell_exe) = base_ps {
            let py_runtimes: Vec<_> = super::runner::discover_runtimes(workspace_dir)
                .into_iter()
                .filter(|r| r.language == "python")
                .take(4)
                .collect();
            for (idx, rt) in py_runtimes.into_iter().enumerate() {
                let py_path = Path::new(&rt.executable);
                let Some(py_dir) = py_path.parent() else {
                    continue;
                };
                // If exe is in `<venv>\Scripts\python.exe`, env root is parent of Scripts
                let env_root = if py_dir
                    .file_name()
                    .and_then(|n| n.to_str())
                    .map(|n| n.eq_ignore_ascii_case("scripts"))
                    .unwrap_or(false)
                {
                    py_dir.parent().unwrap_or(py_dir)
                } else {
                    py_dir
                };
                let mut prepend = Vec::new();
                for sub in [
                    env_root.to_path_buf(),
                    env_root.join("Scripts"),
                    env_root.join(r"Library\bin"),
                    env_root.join(r"Library\usr\bin"),
                ] {
                    if sub.is_dir() {
                        prepend.push(normalize_windows_path(&sub.to_string_lossy()));
                    }
                }
                let short_label = rt.label.replace("Python · ", "");
                let py_args = if shell_exe.to_ascii_lowercase().ends_with("powershell.exe") {
                    vec![
                        "-NoLogo".to_string(),
                        "-NoExit".to_string(),
                        "-Command".to_string(),
                        "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);[Console]::InputEncoding=[Text.UTF8Encoding]::new($false);$OutputEncoding=[Text.UTF8Encoding]::new($false)".to_string(),
                    ]
                } else {
                    vec!["-NoLogo".to_string()]
                };
                profiles.push(TerminalProfile {
                    id: format!("python-{idx}"),
                    name: format!("Python · {short_label}"),
                    shell_kind: "python".to_string(),
                    executable: shell_exe.clone(),
                    args: py_args,
                    description: format!("自动激活环境：{}", rt.executable),
                    is_default: false,
                    env_prepend_paths: prepend,
                    virtual_env: Some(normalize_windows_path(&env_root.to_string_lossy())),
                });
            }
        }
    }

    #[cfg(not(windows))]
    {
        let _ = workspace_dir;
        profiles.push(TerminalProfile {
            id: "sh".to_string(),
            name: "Shell".to_string(),
            shell_kind: "bash".to_string(),
            executable: "/bin/sh".to_string(),
            args: Vec::new(),
            description: "POSIX Shell".to_string(),
            is_default: true,
            env_prepend_paths: Vec::new(),
            virtual_env: None,
        });
    }

    profiles
}

#[cfg(windows)]
fn find_in_path(exe_name: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(exe_name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

/// Decodes streaming UTF-8 bytes without corrupting multi-byte CJK/emoji characters split across
/// read buffers. Incomplete trailing UTF-8 sequences (1..=3 bytes) are preserved in `pending`.
pub fn drain_utf8_stream_chunk(pending: &mut Vec<u8>, incoming: &[u8]) -> String {
    pending.extend_from_slice(incoming);
    if pending.is_empty() {
        return String::new();
    }

    let mut out = String::new();
    let mut consumed = 0usize;

    while consumed < pending.len() {
        match std::str::from_utf8(&pending[consumed..]) {
            Ok(valid) => {
                out.push_str(valid);
                consumed = pending.len();
            }
            Err(err) => {
                let valid_up_to = err.valid_up_to();
                if valid_up_to > 0 {
                    if let Ok(valid) =
                        std::str::from_utf8(&pending[consumed..consumed + valid_up_to])
                    {
                        out.push_str(valid);
                    }
                    consumed += valid_up_to;
                }
                match err.error_len() {
                    // Incomplete multi-byte UTF-8 sequence at end of buffer: hold for next read!
                    None => break,
                    // Genuine non-UTF-8 byte(s) (e.g. legacy GBK console output): decode cleanly
                    Some(bad_len) => {
                        let bad_slice = &pending[consumed..consumed + bad_len];
                        let (cow, _, _) = encoding_rs::GBK.decode(bad_slice);
                        out.push_str(&cow);
                        consumed += bad_len;
                    }
                }
            }
        }
    }

    if consumed > 0 {
        pending.drain(..consumed);
    }
    out
}

pub fn decode_terminal_bytes(bytes: &[u8]) -> String {
    if let Ok(utf8) = std::str::from_utf8(bytes) {
        return utf8.to_string();
    }
    let (decoded, _, _) = encoding_rs::GBK.decode(bytes);
    decoded.into_owned()
}

#[cfg(windows)]
mod win_conpty {
    use super::*;
    use std::ffi::c_void;
    use std::mem::{size_of, zeroed};
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::process::CommandExt;
    use std::process::Command;
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::{CloseHandle, HANDLE, STILL_ACTIVE};
    use windows::Win32::Storage::FileSystem::{ReadFile, WriteFile};
    use windows::Win32::System::Console::{
        ClosePseudoConsole, CreatePseudoConsole, ResizePseudoConsole, COORD, HPCON,
    };
    use windows::Win32::System::Pipes::CreatePipe;
    use windows::Win32::System::Threading::{
        CreateProcessW, DeleteProcThreadAttributeList, GetExitCodeProcess,
        InitializeProcThreadAttributeList, TerminateProcess, UpdateProcThreadAttribute,
        WaitForSingleObject, CREATE_UNICODE_ENVIRONMENT, EXTENDED_STARTUPINFO_PRESENT, INFINITE,
        LPPROC_THREAD_ATTRIBUTE_LIST, PROCESS_INFORMATION, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
        STARTF_USESTDHANDLES, STARTUPINFOEXW,
    };

    const CREATE_NO_WINDOW: u32 = 0x08000000;

    /// Raw Win32 handles for a live ConPTY terminal session.
    /// Safety: Win32 kernel handles (`HANDLE`, `HPCON`) are process-global integers safe to move
    /// and access across threads when synchronized by `Mutex`.
    pub struct ConPtySession {
        hpc: isize,
        input_write: isize,
        process_handle: isize,
        pub pid: u32,
        closed: bool,
    }

    unsafe impl Send for ConPtySession {}
    unsafe impl Sync for ConPtySession {}

    fn quote_win_arg(arg: &str) -> String {
        if arg.is_empty() {
            return "\"\"".to_string();
        }
        if !arg.chars().any(|c| c == ' ' || c == '\t' || c == '"') {
            return arg.to_string();
        }
        let mut out = String::with_capacity(arg.len() + 2);
        out.push('"');
        let mut backslashes = 0usize;
        for ch in arg.chars() {
            if ch == '\\' {
                backslashes += 1;
            } else if ch == '"' {
                for _ in 0..(backslashes * 2 + 1) {
                    out.push('\\');
                }
                out.push('"');
                backslashes = 0;
            } else {
                for _ in 0..backslashes {
                    out.push('\\');
                }
                backslashes = 0;
                out.push(ch);
            }
        }
        for _ in 0..(backslashes * 2) {
            out.push('\\');
        }
        out.push('"');
        out
    }

    fn build_command_line(profile: &TerminalProfile) -> String {
        let mut parts = Vec::with_capacity(1 + profile.args.len());
        parts.push(quote_win_arg(&profile.executable));
        if profile.shell_kind == "cmd" {
            // cmd.exe `/K chcp 65001 >nul` expects raw command text after `/K`
            for arg in &profile.args {
                parts.push(arg.clone());
            }
        } else {
            for arg in &profile.args {
                parts.push(quote_win_arg(arg));
            }
        }
        parts.join(" ")
    }

    fn build_unicode_env_block(profile: &TerminalProfile) -> Vec<u16> {
        let mut entries: Vec<(String, String)> = std::env::vars_os()
            .filter_map(|(k, v)| {
                let ks = k.to_str()?.to_string();
                if ks.is_empty() {
                    return None;
                }
                Some((ks, v.to_string_lossy().into_owned()))
            })
            .collect();

        let mut set_env = |key: &str, value: String| {
            if let Some(existing) = entries
                .iter_mut()
                .find(|(k, _)| k.eq_ignore_ascii_case(key))
            {
                existing.1 = value;
            } else {
                entries.push((key.to_string(), value));
            }
        };

        set_env("TERM", "xterm-256color".to_string());
        set_env("COLORTERM", "truecolor".to_string());
        set_env("TERM_PROGRAM", "PrismStudio".to_string());
        set_env("TERM_PROGRAM_VERSION", env!("CARGO_PKG_VERSION").to_string());
        set_env("PYTHONUTF8", "1".to_string());
        set_env("PYTHONIOENCODING", "utf-8".to_string());

        if let Some(ref venv) = profile.virtual_env {
            set_env("VIRTUAL_ENV", venv.clone());
        }

        if !profile.env_prepend_paths.is_empty() {
            let prefix = profile.env_prepend_paths.join(";");
            if let Some(path_entry) = entries
                .iter_mut()
                .find(|(k, _)| k.eq_ignore_ascii_case("PATH"))
            {
                path_entry.1 = format!("{prefix};{}", path_entry.1);
            } else {
                entries.push(("PATH".to_string(), prefix));
            }
        }

        // Win32 CreateProcessW requires environment variables sorted case-insensitively by name
        entries.sort_by(|a, b| a.0.to_ascii_uppercase().cmp(&b.0.to_ascii_uppercase()));

        let mut block: Vec<u16> = Vec::with_capacity(8192);
        for (k, v) in entries {
            block.extend(std::ffi::OsStr::new(&k).encode_wide());
            block.push(b'=' as u16);
            block.extend(std::ffi::OsStr::new(&v).encode_wide());
            block.push(0);
        }
        block.push(0);
        block
    }

    impl ConPtySession {
        pub fn spawn(
            session_id: String,
            profile: &TerminalProfile,
            cwd: &str,
            cols: u16,
            rows: u16,
            on_output: OutputSink,
            on_exit: ExitSink,
            sessions_map: Arc<Mutex<HashMap<String, Arc<Mutex<ConPtySession>>>>>,
        ) -> Result<Self, String> {
            let safe_cols = cols.clamp(20, 400);
            let safe_rows = rows.clamp(5, 200);

            unsafe {
                let mut pty_in_read = HANDLE::default();
                let mut pty_in_write = HANDLE::default();
                let mut pty_out_read = HANDLE::default();
                let mut pty_out_write = HANDLE::default();

                CreatePipe(&mut pty_in_read, &mut pty_in_write, None, 0)
                    .map_err(|e| format!("创建 ConPTY 输入管道失败：{e}"))?;
                if let Err(e) = CreatePipe(&mut pty_out_read, &mut pty_out_write, None, 0) {
                    let _ = CloseHandle(pty_in_read);
                    let _ = CloseHandle(pty_in_write);
                    return Err(format!("创建 ConPTY 输出管道失败：{e}"));
                }

                let coord = COORD {
                    X: safe_cols as i16,
                    Y: safe_rows as i16,
                };
                let hpc = match CreatePseudoConsole(coord, pty_in_read, pty_out_write, 0) {
                    Ok(h) => h,
                    Err(e) => {
                        let _ = CloseHandle(pty_in_read);
                        let _ = CloseHandle(pty_in_write);
                        let _ = CloseHandle(pty_out_read);
                        let _ = CloseHandle(pty_out_write);
                        return Err(format!("初始化 Windows ConPTY 失败：{e}"));
                    }
                };

                // Close parent-side copies handed to ConPTY so EOF propagates cleanly on shell exit
                let _ = CloseHandle(pty_in_read);
                let _ = CloseHandle(pty_out_write);

                // Prepare STARTUPINFOEXW with PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE
                let mut attr_size: usize = 0;
                let _ = InitializeProcThreadAttributeList(None, 1, None, &mut attr_size);
                let words = (attr_size + size_of::<usize>() - 1) / size_of::<usize>();
                let mut attr_buf: Vec<usize> = vec![0; words.max(1)];
                let attr_list = LPPROC_THREAD_ATTRIBUTE_LIST(attr_buf.as_mut_ptr() as *mut c_void);

                if let Err(e) =
                    InitializeProcThreadAttributeList(Some(attr_list), 1, None, &mut attr_size)
                {
                    ClosePseudoConsole(hpc);
                    let _ = CloseHandle(pty_in_write);
                    let _ = CloseHandle(pty_out_read);
                    return Err(format!("初始化进程属性列表失败：{e}"));
                }

                if let Err(e) = UpdateProcThreadAttribute(
                    attr_list,
                    0,
                    PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE as usize,
                    Some(hpc.0 as *const c_void),
                    size_of::<HPCON>(),
                    None,
                    None,
                ) {
                    DeleteProcThreadAttributeList(attr_list);
                    ClosePseudoConsole(hpc);
                    let _ = CloseHandle(pty_in_write);
                    let _ = CloseHandle(pty_out_read);
                    return Err(format!("绑定 ConPTY 到进程属性失败：{e}"));
                }

                let mut si_ex: STARTUPINFOEXW = zeroed();
                si_ex.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
                // Critical Win32 ConPTY safeguard (same as VS Code's node-pty):
                // Null out standard handles with STARTF_USESTDHANDLES so child shells NEVER
                // inherit redirected stdio pipes from a parent process, and instead bind their
                // CONIN$/CONOUT$ cleanly to the PseudoConsole.
                si_ex.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
                si_ex.StartupInfo.hStdInput = HANDLE::default();
                si_ex.StartupInfo.hStdOutput = HANDLE::default();
                si_ex.StartupInfo.hStdError = HANDLE::default();
                si_ex.lpAttributeList = attr_list;

                let cmd_line = build_command_line(profile);
                let mut cmd_wide: Vec<u16> = std::ffi::OsStr::new(&cmd_line)
                    .encode_wide()
                    .chain(std::iter::once(0))
                    .collect();
                let cwd_wide: Vec<u16> = std::ffi::OsStr::new(cwd)
                    .encode_wide()
                    .chain(std::iter::once(0))
                    .collect();
                let env_block = build_unicode_env_block(profile);

                let mut proc_info: PROCESS_INFORMATION = zeroed();
                let create_res = CreateProcessW(
                    PCWSTR::null(),
                    Some(PWSTR(cmd_wide.as_mut_ptr())),
                    None,
                    None,
                    false,
                    EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
                    Some(env_block.as_ptr() as *const c_void),
                    PCWSTR(cwd_wide.as_ptr()),
                    &si_ex.StartupInfo,
                    &mut proc_info,
                );

                DeleteProcThreadAttributeList(attr_list);

                if let Err(e) = create_res {
                    ClosePseudoConsole(hpc);
                    let _ = CloseHandle(pty_in_write);
                    let _ = CloseHandle(pty_out_read);
                    return Err(format!("启动终端进程失败（{}）：{e}", profile.name));
                }

                let _ = CloseHandle(proc_info.hThread);

                // Spawn ConPTY output reader thread
                let read_handle_raw = pty_out_read.0 as isize;
                let reader_sid = session_id.clone();
                let _ = std::thread::Builder::new()
                    .name(format!("prism-conpty-read-{}", proc_info.dwProcessId))
                    .spawn(move || {
                        let read_h = HANDLE(read_handle_raw as *mut c_void);
                        let mut buf = [0u8; 4096];
                        let mut pending_utf8: Vec<u8> = Vec::with_capacity(16);
                        loop {
                            let mut bytes_read: u32 = 0;
                            let ok = ReadFile(
                                read_h,
                                Some(&mut buf),
                                Some(&mut bytes_read),
                                None,
                            );
                            if ok.is_err() || bytes_read == 0 {
                                break;
                            }
                            let text = drain_utf8_stream_chunk(
                                &mut pending_utf8,
                                &buf[..bytes_read as usize],
                            );
                            if !text.is_empty() {
                                (on_output)(TerminalOutputEvent {
                                    session_id: reader_sid.clone(),
                                    stream: "pty".to_string(),
                                    text,
                                });
                            }
                        }
                        if !pending_utf8.is_empty() {
                            let tail = decode_terminal_bytes(&pending_utf8);
                            if !tail.is_empty() {
                                (on_output)(TerminalOutputEvent {
                                    session_id: reader_sid,
                                    stream: "pty".to_string(),
                                    text: tail,
                                });
                            }
                        }
                        let _ = CloseHandle(read_h);
                    });

                // Spawn child exit watcher thread so `exit` in shell updates UI and frees ConPTY
                let wait_proc_raw = proc_info.hProcess.0 as isize;
                let wait_sid = session_id;
                let wait_pid = proc_info.dwProcessId;
                let _ = std::thread::Builder::new()
                    .name(format!("prism-conpty-wait-{wait_pid}"))
                    .spawn(move || {
                        let proc_h = HANDLE(wait_proc_raw as *mut c_void);
                        WaitForSingleObject(proc_h, INFINITE);
                        let mut exit_code: u32 = 0;
                        let code_opt = if GetExitCodeProcess(proc_h, &mut exit_code).is_ok()
                            && exit_code != STILL_ACTIVE.0 as u32
                        {
                            Some(exit_code)
                        } else {
                            None
                        };

                        // Clean up the session if still registered
                        let removed = sessions_map
                            .lock()
                            .ok()
                            .and_then(|mut map| map.remove(&wait_sid));
                        if let Some(sess_arc) = removed {
                            if let Ok(mut sess) = sess_arc.lock() {
                                sess.close_handles_only();
                            }
                        }

                        (on_exit)(TerminalExitEvent {
                            session_id: wait_sid,
                            exit_code: code_opt,
                        });
                    });

                Ok(Self {
                    hpc: hpc.0,
                    input_write: pty_in_write.0 as isize,
                    process_handle: proc_info.hProcess.0 as isize,
                    pid: proc_info.dwProcessId,
                    closed: false,
                })
            }
        }

        pub fn write_raw(&mut self, data: &[u8]) -> Result<(), String> {
            if self.closed {
                return Err("终端会话已关闭".to_string());
            }
            if data.is_empty() {
                return Ok(());
            }
            unsafe {
                let h = HANDLE(self.input_write as *mut c_void);
                let mut offset = 0usize;
                while offset < data.len() {
                    let mut written: u32 = 0;
                    WriteFile(h, Some(&data[offset..]), Some(&mut written), None)
                        .map_err(|e| format!("写入终端输入失败：{e}"))?;
                    if written == 0 {
                        break;
                    }
                    offset += written as usize;
                }
            }
            Ok(())
        }

        pub fn resize(&mut self, cols: u16, rows: u16) -> Result<(), String> {
            if self.closed {
                return Ok(());
            }
            let safe_cols = cols.clamp(20, 400);
            let safe_rows = rows.clamp(5, 200);
            unsafe {
                ResizePseudoConsole(
                    HPCON(self.hpc),
                    COORD {
                        X: safe_cols as i16,
                        Y: safe_rows as i16,
                    },
                )
                .map_err(|e| format!("调整终端尺寸失败：{e}"))
            }
        }

        pub fn close_handles_only(&mut self) {
            if self.closed {
                return;
            }
            self.closed = true;
            unsafe {
                if self.input_write != 0 {
                    let _ = CloseHandle(HANDLE(self.input_write as *mut c_void));
                    self.input_write = 0;
                }
                if self.hpc != 0 {
                    ClosePseudoConsole(HPCON(self.hpc));
                    self.hpc = 0;
                }
                if self.process_handle != 0 {
                    let _ = CloseHandle(HANDLE(self.process_handle as *mut c_void));
                    self.process_handle = 0;
                }
            }
        }

        pub fn terminate(&mut self) {
            if self.closed {
                return;
            }
            let pid = self.pid;
            let _ = Command::new("taskkill.exe")
                .args(["/F", "/T", "/PID", &pid.to_string()])
                .creation_flags(CREATE_NO_WINDOW)
                .status();
            unsafe {
                if self.process_handle != 0 {
                    let _ = TerminateProcess(HANDLE(self.process_handle as *mut c_void), 1);
                }
            }
            self.close_handles_only();
        }
    }

    impl Drop for ConPtySession {
        fn drop(&mut self) {
            self.terminate();
        }
    }
}

#[derive(Default)]
pub struct InteractiveTerminalManager {
    #[cfg(windows)]
    sessions: Arc<Mutex<HashMap<String, Arc<Mutex<win_conpty::ConPtySession>>>>>,
    #[cfg(not(windows))]
    sessions: Arc<Mutex<HashMap<String, ()>>>,
}

impl InteractiveTerminalManager {
    pub fn start_session(
        &self,
        app: AppHandle,
        cwd: Option<String>,
        profile_id: Option<String>,
        cols: Option<u16>,
        rows: Option<u16>,
    ) -> Result<TerminalSessionInfo, String> {
        let app_out = app.clone();
        let on_output: OutputSink = Arc::new(move |evt| {
            let _ = app_out.emit("prism-terminal-output", evt);
        });
        let on_exit: ExitSink = Arc::new(move |evt| {
            let _ = app.emit("prism-terminal-exit", evt);
        });
        self.start_session_internal(cwd, profile_id, cols, rows, on_output, on_exit)
    }

    pub fn start_session_internal(
        &self,
        cwd: Option<String>,
        profile_id: Option<String>,
        cols: Option<u16>,
        rows: Option<u16>,
        on_output: OutputSink,
        on_exit: ExitSink,
    ) -> Result<TerminalSessionInfo, String> {
        let resolved_cwd = cwd
            .map(|p| normalize_windows_path(&p))
            .filter(|p| Path::new(p).is_dir())
            .unwrap_or_else(|| {
                dirs::home_dir()
                    .or_else(|| std::env::current_dir().ok())
                    .map(|p| normalize_windows_path(&p.to_string_lossy()))
                    .unwrap_or_else(|| ".".to_string())
            });

        let profiles = discover_terminal_profiles(Some(&resolved_cwd));
        let selected = profile_id
            .as_deref()
            .and_then(|req_id| {
                profiles
                    .iter()
                    .find(|p| p.id.eq_ignore_ascii_case(req_id))
                    .cloned()
            })
            .or_else(|| profiles.iter().find(|p| p.is_default).cloned())
            .or_else(|| profiles.into_iter().next())
            .ok_or_else(|| "未找到可用的本地终端 Shell".to_string())?;

        let init_cols = cols.unwrap_or(100).clamp(20, 400);
        let init_rows = rows.unwrap_or(24).clamp(5, 200);
        let session_id = format!("term-{}", uuid::Uuid::new_v4().simple());

        #[cfg(windows)]
        {
            let sess = win_conpty::ConPtySession::spawn(
                session_id.clone(),
                &selected,
                &resolved_cwd,
                init_cols,
                init_rows,
                on_output,
                on_exit,
                Arc::clone(&self.sessions),
            )?;
            let pid = sess.pid;
            self.sessions
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(session_id.clone(), Arc::new(Mutex::new(sess)));

            Ok(TerminalSessionInfo {
                session_id,
                profile_id: selected.id,
                profile_name: selected.name,
                shell_kind: selected.shell_kind,
                cwd: resolved_cwd,
                pid,
                cols: init_cols,
                rows: init_rows,
            })
        }

        #[cfg(not(windows))]
        {
            let _ = (on_output, on_exit, selected, init_cols, init_rows, session_id);
            Err("当前仅支持 Windows ConPTY 集成终端".to_string())
        }
    }

    pub fn write_input(&self, session_id: &str, input: &str) -> Result<(), String> {
        #[cfg(windows)]
        {
            let sess_arc = self
                .sessions
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(session_id)
                .cloned()
                .ok_or_else(|| "终端会话已关闭，请新建或重启终端".to_string())?;
            let mut guard = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
            guard.write_raw(input.as_bytes())
        }
        #[cfg(not(windows))]
        {
            let _ = (session_id, input);
            Err("当前仅支持 Windows ConPTY 集成终端".to_string())
        }
    }

    pub fn resize(&self, session_id: &str, cols: u16, rows: u16) -> Result<(), String> {
        #[cfg(windows)]
        {
            let Some(sess_arc) = self
                .sessions
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(session_id)
                .cloned()
            else {
                return Ok(());
            };
            let mut guard = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
            guard.resize(cols, rows)
        }
        #[cfg(not(windows))]
        {
            let _ = (session_id, cols, rows);
            Ok(())
        }
    }

    pub fn stop_session(&self, session_id: &str) -> Result<(), String> {
        #[cfg(windows)]
        {
            let removed = self
                .sessions
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(session_id);
            if let Some(sess_arc) = removed {
                let mut guard = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
                guard.terminate();
            }
            Ok(())
        }
        #[cfg(not(windows))]
        {
            let _ = session_id;
            Ok(())
        }
    }

    pub fn stop_all(&self) {
        #[cfg(windows)]
        {
            let all: Vec<_> = self
                .sessions
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .drain()
                .map(|(_, s)| s)
                .collect();
            for sess_arc in all {
                let mut guard = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
                guard.terminate();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    #[test]
    fn utf8_stream_decoder_preserves_split_multibyte_chinese_and_emoji() {
        let original = "棱镜工坊 PrismStudio 🚀 终端输出";
        let bytes = original.as_bytes();
        let mut pending = Vec::new();
        let mut reconstructed = String::new();
        // Feed 2 bytes at a time to deliberately split 3-byte Chinese & 4-byte emoji chars
        for chunk in bytes.chunks(2) {
            reconstructed.push_str(&drain_utf8_stream_chunk(&mut pending, chunk));
        }
        assert!(pending.is_empty());
        assert_eq!(reconstructed, original);
    }

    #[test]
    fn discovers_windows_terminal_profiles() {
        let profiles = discover_terminal_profiles(None);
        assert!(!profiles.is_empty(), "should discover at least one shell");
        #[cfg(windows)]
        {
            assert!(
                profiles.iter().any(|p| p.id == "powershell" || p.id == "pwsh"),
                "PowerShell profile must be discovered"
            );
            assert!(
                profiles.iter().any(|p| p.id == "cmd"),
                "CMD profile must be discovered"
            );
            assert!(
                profiles.iter().any(|p| p.is_default),
                "Exactly one profile should be marked default"
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn conpty_runs_command_resizes_and_emits_exit() {
        let mgr = InteractiveTerminalManager::default();
        let (out_tx, out_rx) = mpsc::channel::<String>();
        let (exit_tx, exit_rx) = mpsc::channel::<Option<u32>>();

        let info = mgr
            .start_session_internal(
                None,
                Some("cmd".to_string()),
                Some(90),
                Some(24),
                Arc::new(move |evt| {
                    let _ = out_tx.send(evt.text);
                }),
                Arc::new(move |evt| {
                    let _ = exit_tx.send(evt.exit_code);
                }),
            )
            .expect("spawn Windows ConPTY cmd.exe session");

        assert!(info.pid > 0);
        assert_eq!(info.shell_kind, "cmd");

        mgr.resize(&info.session_id, 110, 32)
            .expect("resize ConPTY");

        // Wait briefly for initial ConPTY prompt output before typing
        let prompt_deadline = Instant::now() + Duration::from_secs(4);
        let mut combined = String::new();
        while Instant::now() < prompt_deadline {
            if let Ok(chunk) = out_rx.recv_timeout(Duration::from_millis(150)) {
                combined.push_str(&chunk);
                if combined.contains('>') {
                    break;
                }
            }
        }

        mgr.write_input(&info.session_id, "echo PRISM_CONPTY_HELLO\r")
            .expect("write echo command");

        let deadline = Instant::now() + Duration::from_secs(8);
        while Instant::now() < deadline {
            if let Ok(chunk) = out_rx.recv_timeout(Duration::from_millis(200)) {
                combined.push_str(&chunk);
                if combined.contains("PRISM_CONPTY_HELLO") {
                    break;
                }
            }
        }
        assert!(
            combined.contains("PRISM_CONPTY_HELLO"),
            "Expected ConPTY output to contain marker, got: {combined:?}"
        );

        mgr.write_input(&info.session_id, "exit 0\r")
            .expect("send exit command");
        let exit_code = exit_rx
            .recv_timeout(Duration::from_secs(6))
            .expect("expected ConPTY exit event");
        assert_eq!(exit_code, Some(0));
    }

    #[cfg(windows)]
    #[test]
    fn conpty_powershell_executes_utf8_and_exits() {
        let mgr = InteractiveTerminalManager::default();
        let (out_tx, out_rx) = mpsc::channel::<String>();
        let (exit_tx, exit_rx) = mpsc::channel::<Option<u32>>();

        let info = mgr
            .start_session_internal(
                None,
                Some("powershell".to_string()),
                Some(100),
                Some(26),
                Arc::new(move |evt| {
                    let _ = out_tx.send(evt.text);
                }),
                Arc::new(move |evt| {
                    let _ = exit_tx.send(evt.exit_code);
                }),
            )
            .expect("spawn Windows ConPTY PowerShell session");

        assert!(info.pid > 0);
        assert_eq!(info.shell_kind, "powershell");

        // Wait for PowerShell prompt (`PS ...>`)
        let prompt_deadline = Instant::now() + Duration::from_secs(6);
        let mut combined = String::new();
        while Instant::now() < prompt_deadline {
            if let Ok(chunk) = out_rx.recv_timeout(Duration::from_millis(150)) {
                combined.push_str(&chunk);
                if combined.contains("PS ") && combined.contains('>') {
                    break;
                }
            }
        }

        mgr.write_input(&info.session_id, "Write-Output 'PRISM_PS_UTF8_棱镜'\r")
            .expect("write PowerShell command");

        let deadline = Instant::now() + Duration::from_secs(8);
        while Instant::now() < deadline {
            if let Ok(chunk) = out_rx.recv_timeout(Duration::from_millis(200)) {
                combined.push_str(&chunk);
                if combined.contains("PRISM_PS_UTF8_棱镜") {
                    break;
                }
            }
        }
        assert!(
            combined.contains("PRISM_PS_UTF8_棱镜"),
            "Expected PowerShell ConPTY UTF-8 output, got: {combined:?}"
        );

        mgr.write_input(&info.session_id, "exit 0\r")
            .expect("send PowerShell exit");
        let exit_code = exit_rx
            .recv_timeout(Duration::from_secs(6))
            .expect("expected PowerShell exit event");
        assert_eq!(exit_code, Some(0));
    }
}
