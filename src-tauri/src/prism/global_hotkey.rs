//! Native Windows global hotkey (boss-key summon) using Win32 RegisterHotKey on a dedicated message thread.
//! Zero extra crates required; idles at 0% CPU on GetMessageW and supports live reconfiguration.

use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalHotkeyStatus {
    pub enabled: bool,
    pub shortcut: String,
    pub registered: bool,
    pub error: Option<String>,
}

/// Parses a normalized shortcut string like `"Ctrl+Alt+Space"`, `"Alt+Q"`, `"Ctrl+Shift+P"`, `"F10"`
/// into Win32 `(modifiers, virtual_key_code)`.
pub fn parse_windows_hotkey(shortcut: &str) -> Result<(u32, u32), String> {
    let trimmed = shortcut.trim();
    if trimmed.is_empty() {
        return Err("全局快捷键不能为空".to_string());
    }

    // Win32 MOD_* constants (MOD_ALT=1, MOD_CONTROL=2, MOD_SHIFT=4, MOD_NOREPEAT=0x4000)
    const MOD_ALT: u32 = 0x0001;
    const MOD_CONTROL: u32 = 0x0002;
    const MOD_SHIFT: u32 = 0x0004;
    const MOD_NOREPEAT: u32 = 0x4000;

    let mut mods: u32 = MOD_NOREPEAT;
    let mut vk: Option<u32> = None;

    for raw_part in trimmed.split('+') {
        let part = raw_part.trim();
        if part.is_empty() {
            continue;
        }
        let lower = part.to_ascii_lowercase();
        match lower.as_str() {
            "ctrl" | "control" | "mod" => mods |= MOD_CONTROL,
            "alt" | "option" => mods |= MOD_ALT,
            "shift" => mods |= MOD_SHIFT,
            "space" => vk = Some(0x20),
            "tab" => vk = Some(0x09),
            "enter" | "return" => vk = Some(0x0D),
            "esc" | "escape" => vk = Some(0x1B),
            "arrowleft" | "left" => vk = Some(0x25),
            "arrowup" | "up" => vk = Some(0x26),
            "arrowright" | "right" => vk = Some(0x27),
            "arrowdown" | "down" => vk = Some(0x28),
            "`" | "backquote" => vk = Some(0xC0),
            "," | "comma" => vk = Some(0xBC),
            "." | "period" => vk = Some(0xBE),
            "/" | "slash" => vk = Some(0xBF),
            "\\" | "backslash" => vk = Some(0xDC),
            "-" | "minus" => vk = Some(0xBD),
            "=" | "equal" | "+" => vk = Some(0xBB),
            _ if lower.starts_with('f') && lower.len() <= 3 => {
                if let Ok(n) = lower[1..].parse::<u32>() {
                    if (1..=12).contains(&n) {
                        vk = Some(0x70 + (n - 1));
                    } else {
                        return Err(format!("不支持的功能键：{part}"));
                    }
                } else {
                    return Err(format!("无法识别的按键：{part}"));
                }
            }
            _ if part.len() == 1 => {
                let ch = part.as_bytes()[0].to_ascii_uppercase();
                if ch.is_ascii_uppercase() || ch.is_ascii_digit() {
                    vk = Some(ch as u32);
                } else {
                    return Err(format!("无法识别的全局按键：{part}"));
                }
            }
            _ => return Err(format!("无法识别的全局按键：{part}")),
        }
    }

    let Some(key_code) = vk else {
        return Err("全局快捷键必须包含主键（如 Space、Q、P、F1~F12）".to_string());
    };

    let has_mod = (mods & (MOD_ALT | MOD_CONTROL)) != 0;
    let is_fn = (0x70..=0x7B).contains(&key_code);
    if !has_mod && !is_fn {
        return Err("全局快捷键需包含 Ctrl 或 Alt（或使用 F1～F12）".to_string());
    }

    Ok((mods, key_code))
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::sync::mpsc;
    use windows::Win32::Foundation::{LPARAM, WPARAM};
    use windows::Win32::System::Threading::GetCurrentThreadId;
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        RegisterHotKey, UnregisterHotKey, HOT_KEY_MODIFIERS,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        GetMessageW, PeekMessageW, PostThreadMessageW, MSG, PM_NOREMOVE, WM_APP, WM_HOTKEY,
    };

    const HOTKEY_ID: i32 = 0x5052; // 'PR'
    const WM_RECONFIG: u32 = WM_APP + 11;

    struct ReconfigReq {
        enabled: bool,
        shortcut: String,
        reply: mpsc::Sender<GlobalHotkeyStatus>,
    }

    pub struct GlobalHotkeyManager {
        thread_id: Mutex<Option<u32>>,
        pending: Arc<Mutex<Option<ReconfigReq>>>,
        status: Arc<Mutex<GlobalHotkeyStatus>>,
    }

    impl Default for GlobalHotkeyManager {
        fn default() -> Self {
            Self {
                thread_id: Mutex::new(None),
                pending: Arc::new(Mutex::new(None)),
                status: Arc::new(Mutex::new(GlobalHotkeyStatus {
                    enabled: false,
                    shortcut: "Ctrl+Alt+Space".to_string(),
                    registered: false,
                    error: None,
                })),
            }
        }
    }

    impl GlobalHotkeyManager {
        pub fn start<F>(&self, initial_enabled: bool, initial_shortcut: String, on_trigger: F)
        where
            F: Fn() + Send + Sync + 'static,
        {
            let mut tid_guard = self.thread_id.lock().unwrap_or_else(|e| e.into_inner());
            if tid_guard.is_some() {
                return;
            }

            let pending_clone = Arc::clone(&self.pending);
            let status_clone = Arc::clone(&self.status);
            let (ready_tx, ready_rx) = mpsc::channel::<u32>();

            let _ = std::thread::Builder::new()
                .name("prism-global-hotkey".into())
                .spawn(move || unsafe {
                    // Force message queue creation before signaling thread ID
                    let mut msg = MSG::default();
                    let _ = PeekMessageW(&mut msg, None, 0, 0, PM_NOREMOVE);
                    let tid = GetCurrentThreadId();
                    let _ = ready_tx.send(tid);

                    let mut is_registered = false;
                    let apply_config = |enabled: bool,
                                        shortcut: &str,
                                        registered: &mut bool|
                     -> GlobalHotkeyStatus {
                        if *registered {
                            let _ = UnregisterHotKey(None, HOTKEY_ID);
                            *registered = false;
                        }
                        if !enabled || shortcut.trim().is_empty() {
                            return GlobalHotkeyStatus {
                                enabled: false,
                                shortcut: shortcut.to_string(),
                                registered: false,
                                error: None,
                            };
                        }
                        match parse_windows_hotkey(shortcut) {
                            Ok((mods, vk)) => {
                                let res = RegisterHotKey(
                                    None,
                                    HOTKEY_ID,
                                    HOT_KEY_MODIFIERS(mods),
                                    vk,
                                );
                                match res {
                                    Ok(()) => {
                                        *registered = true;
                                        GlobalHotkeyStatus {
                                            enabled: true,
                                            shortcut: shortcut.to_string(),
                                            registered: true,
                                            error: None,
                                        }
                                    }
                                    Err(e) => GlobalHotkeyStatus {
                                        enabled: true,
                                        shortcut: shortcut.to_string(),
                                        registered: false,
                                        error: Some(format!(
                                            "快捷键 {shortcut} 可能已被系统或其他软件占用（{e}）"
                                        )),
                                    },
                                }
                            }
                            Err(err) => GlobalHotkeyStatus {
                                enabled: true,
                                shortcut: shortcut.to_string(),
                                registered: false,
                                error: Some(err),
                            },
                        }
                    };

                    let init_status =
                        apply_config(initial_enabled, &initial_shortcut, &mut is_registered);
                    if let Ok(mut guard) = status_clone.lock() {
                        *guard = init_status;
                    }

                    while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                        if msg.message == WM_HOTKEY && msg.wParam.0 as i32 == HOTKEY_ID {
                            on_trigger();
                        } else if msg.message == WM_RECONFIG {
                            let req = pending_clone
                                .lock()
                                .ok()
                                .and_then(|mut g| g.take());
                            if let Some(req) = req {
                                let st =
                                    apply_config(req.enabled, &req.shortcut, &mut is_registered);
                                if let Ok(mut guard) = status_clone.lock() {
                                    *guard = st.clone();
                                }
                                let _ = req.reply.send(st);
                            }
                        }
                    }

                    if is_registered {
                        let _ = UnregisterHotKey(None, HOTKEY_ID);
                    }
                });

            if let Ok(tid) = ready_rx.recv() {
                *tid_guard = Some(tid);
            }
        }

        pub fn status(&self) -> GlobalHotkeyStatus {
            self.status
                .lock()
                .map(|g| g.clone())
                .unwrap_or(GlobalHotkeyStatus {
                    enabled: false,
                    shortcut: "Ctrl+Alt+Space".to_string(),
                    registered: false,
                    error: None,
                })
        }

        pub fn reconfigure(&self, enabled: bool, shortcut: String) -> GlobalHotkeyStatus {
            let tid = self.thread_id.lock().ok().and_then(|g| *g);
            let Some(tid) = tid else {
                let st = GlobalHotkeyStatus {
                    enabled,
                    shortcut,
                    registered: false,
                    error: None,
                };
                if let Ok(mut g) = self.status.lock() {
                    *g = st.clone();
                }
                return st;
            };

            let (tx, rx) = mpsc::channel();
            if let Ok(mut p) = self.pending.lock() {
                *p = Some(ReconfigReq {
                    enabled,
                    shortcut: shortcut.clone(),
                    reply: tx,
                });
            }
            unsafe {
                let _ = PostThreadMessageW(tid, WM_RECONFIG, WPARAM(0), LPARAM(0));
            }
            rx.recv_timeout(std::time::Duration::from_secs(2))
                .unwrap_or_else(|_| self.status())
        }
    }
}

#[cfg(not(windows))]
mod platform {
    use super::*;

    #[derive(Default)]
    pub struct GlobalHotkeyManager {
        status: Mutex<GlobalHotkeyStatus>,
    }

    impl GlobalHotkeyManager {
        pub fn start<F>(&self, initial_enabled: bool, initial_shortcut: String, _on_trigger: F)
        where
            F: Fn() + Send + Sync + 'static,
        {
            if let Ok(mut g) = self.status.lock() {
                *g = GlobalHotkeyStatus {
                    enabled: initial_enabled,
                    shortcut: initial_shortcut,
                    registered: false,
                    error: None,
                };
            }
        }

        pub fn status(&self) -> GlobalHotkeyStatus {
            self.status.lock().map(|g| g.clone()).unwrap_or(GlobalHotkeyStatus {
                enabled: false,
                shortcut: "Ctrl+Alt+Space".to_string(),
                registered: false,
                error: None,
            })
        }

        pub fn reconfigure(&self, enabled: bool, shortcut: String) -> GlobalHotkeyStatus {
            GlobalHotkeyStatus {
                enabled,
                shortcut,
                registered: false,
                error: Some("仅 Windows 支持系统全局热键".to_string()),
            }
        }
    }
}

pub use platform::GlobalHotkeyManager;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_valid_global_hotkeys_and_rejects_unsafe_ones() {
        let (mods, vk) = parse_windows_hotkey("Ctrl+Alt+Space").expect("valid");
        assert_eq!(mods & 0x0003, 0x0003); // MOD_ALT | MOD_CONTROL
        assert_eq!(vk, 0x20);

        let (mods2, vk2) = parse_windows_hotkey("Alt+Q").expect("valid");
        assert_eq!(mods2 & 0x0001, 0x0001);
        assert_eq!(vk2, b'Q' as u32);

        let (_, vk3) = parse_windows_hotkey("F10").expect("valid");
        assert_eq!(vk3, 0x79);

        assert!(parse_windows_hotkey("A").is_err());
        assert!(parse_windows_hotkey("").is_err());
    }
}
