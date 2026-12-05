//! Native Windows per-user auto-start manager (`HKCU\Software\Microsoft\Windows\CurrentVersion\Run`).
//! Zero administrator privileges required; works for both installed and portable builds.

use serde::Serialize;
use std::path::Path;

use super::paths::normalize_windows_path;

pub const RUN_VALUE_NAME: &str = "PrismStudio";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoStartStatus {
    pub enabled: bool,
    pub supported: bool,
    pub executable_path: String,
    pub registered_command: Option<String>,
    pub is_dev_build: bool,
}

pub fn format_run_command(exe_path: &str) -> String {
    let cleaned = normalize_windows_path(exe_path);
    format!("\"{cleaned}\"")
}

pub fn extract_exe_from_run_command(cmd: &str) -> String {
    let trimmed = cmd.trim();
    if let Some(rest) = trimmed.strip_prefix('"') {
        if let Some(end_quote) = rest.find('"') {
            return normalize_windows_path(&rest[..end_quote]);
        }
    }
    let first = trimmed.split_whitespace().next().unwrap_or(trimmed);
    normalize_windows_path(first)
}

pub fn current_executable_path() -> Result<String, String> {
    let exe = std::env::current_exe().map_err(|e| format!("无法获取当前可执行文件路径：{e}"))?;
    Ok(normalize_windows_path(&exe.to_string_lossy()))
}

#[cfg(windows)]
mod win_reg {
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS};
    use windows::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegDeleteValueW, RegOpenKeyExW, RegQueryValueExW,
        RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_QUERY_VALUE, KEY_SET_VALUE,
        REG_OPTION_NON_VOLATILE, REG_SZ, REG_VALUE_TYPE,
    };

    const RUN_SUBKEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";

    struct RegKeyGuard(HKEY);
    impl Drop for RegKeyGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                unsafe {
                    let _ = RegCloseKey(self.0);
                }
            }
        }
    }

    pub fn read_run_value(value_name: &str) -> Result<Option<String>, String> {
        let subkey = HSTRING::from(RUN_SUBKEY);
        let name = HSTRING::from(value_name);
        let mut hkey = HKEY::default();
        let open_err = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                PCWSTR(subkey.as_ptr()),
                Some(0),
                KEY_QUERY_VALUE,
                &mut hkey,
            )
        };
        if open_err == ERROR_FILE_NOT_FOUND {
            return Ok(None);
        }
        if open_err != ERROR_SUCCESS {
            return Err(format!("读取开机自启注册表失败（错误码 {}）", open_err.0));
        }
        let _guard = RegKeyGuard(hkey);

        let mut val_type = REG_VALUE_TYPE(0);
        let mut byte_len: u32 = 0;
        let probe_err = unsafe {
            RegQueryValueExW(
                hkey,
                PCWSTR(name.as_ptr()),
                None,
                Some(&mut val_type),
                None,
                Some(&mut byte_len),
            )
        };
        if probe_err == ERROR_FILE_NOT_FOUND {
            return Ok(None);
        }
        if probe_err != ERROR_SUCCESS {
            return Err(format!("查询开机自启项失败（错误码 {}）", probe_err.0));
        }
        if byte_len == 0 {
            return Ok(None);
        }

        let mut buf = vec![0u8; byte_len as usize];
        let read_err = unsafe {
            RegQueryValueExW(
                hkey,
                PCWSTR(name.as_ptr()),
                None,
                Some(&mut val_type),
                Some(buf.as_mut_ptr()),
                Some(&mut byte_len),
            )
        };
        if read_err != ERROR_SUCCESS {
            return Err(format!("读取开机自启路径失败（错误码 {}）", read_err.0));
        }

        let u16_len = (byte_len as usize) / 2;
        let mut wide = Vec::with_capacity(u16_len);
        for chunk in buf[..u16_len * 2].chunks_exact(2) {
            wide.push(u16::from_le_bytes([chunk[0], chunk[1]]));
        }
        while wide.last() == Some(&0) {
            wide.pop();
        }
        let s = String::from_utf16_lossy(&wide).trim().to_string();
        if s.is_empty() {
            Ok(None)
        } else {
            Ok(Some(s))
        }
    }

    pub fn write_run_value(value_name: &str, command: &str) -> Result<(), String> {
        let subkey = HSTRING::from(RUN_SUBKEY);
        let name = HSTRING::from(value_name);
        let mut hkey = HKEY::default();
        let create_err = unsafe {
            RegCreateKeyExW(
                HKEY_CURRENT_USER,
                PCWSTR(subkey.as_ptr()),
                Some(0),
                PCWSTR::null(),
                REG_OPTION_NON_VOLATILE,
                KEY_SET_VALUE,
                None,
                &mut hkey,
                None,
            )
        };
        if create_err != ERROR_SUCCESS {
            return Err(format!("打开开机自启注册表项失败（错误码 {}）", create_err.0));
        }
        let _guard = RegKeyGuard(hkey);

        let wide: Vec<u16> = command.encode_utf16().chain(std::iter::once(0)).collect();
        let bytes: Vec<u8> = wide.iter().flat_map(|w| w.to_le_bytes()).collect();
        let set_err = unsafe {
            RegSetValueExW(hkey, PCWSTR(name.as_ptr()), Some(0), REG_SZ, Some(&bytes))
        };
        if set_err != ERROR_SUCCESS {
            return Err(format!("写入开机自启配置失败（错误码 {}）", set_err.0));
        }
        Ok(())
    }

    pub fn delete_run_value(value_name: &str) -> Result<(), String> {
        let subkey = HSTRING::from(RUN_SUBKEY);
        let name = HSTRING::from(value_name);
        let mut hkey = HKEY::default();
        let open_err = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                PCWSTR(subkey.as_ptr()),
                Some(0),
                KEY_SET_VALUE,
                &mut hkey,
            )
        };
        if open_err == ERROR_FILE_NOT_FOUND {
            return Ok(());
        }
        if open_err != ERROR_SUCCESS {
            return Err(format!("打开开机自启注册表项失败（错误码 {}）", open_err.0));
        }
        let _guard = RegKeyGuard(hkey);

        let del_err = unsafe { RegDeleteValueW(hkey, PCWSTR(name.as_ptr())) };
        if del_err != ERROR_SUCCESS && del_err != ERROR_FILE_NOT_FOUND {
            return Err(format!("移除开机自启配置失败（错误码 {}）", del_err.0));
        }
        Ok(())
    }
}

pub fn get_status() -> Result<AutoStartStatus, String> {
    let executable_path = current_executable_path()?;
    #[cfg(windows)]
    {
        let mut registered_command = win_reg::read_run_value(RUN_VALUE_NAME)?;
        // Self-heal stale release path if user moved portable folder or reinstalled.
        if !cfg!(debug_assertions) {
            if let Some(ref cmd) = registered_command {
                let reg_exe = extract_exe_from_run_command(cmd);
                if !reg_exe.is_empty()
                    && !Path::new(&reg_exe).is_file()
                    && Path::new(&executable_path).is_file()
                {
                    let healed = format_run_command(&executable_path);
                    if win_reg::write_run_value(RUN_VALUE_NAME, &healed).is_ok() {
                        registered_command = Some(healed);
                    }
                }
            }
        }
        let enabled = registered_command.is_some();
        Ok(AutoStartStatus {
            enabled,
            supported: true,
            executable_path,
            registered_command,
            is_dev_build: cfg!(debug_assertions),
        })
    }
    #[cfg(not(windows))]
    {
        let _ = Path::new(&executable_path);
        Ok(AutoStartStatus {
            enabled: false,
            supported: false,
            executable_path,
            registered_command: None,
            is_dev_build: cfg!(debug_assertions),
        })
    }
}

pub fn set_enabled(enabled: bool) -> Result<AutoStartStatus, String> {
    let executable_path = current_executable_path()?;
    #[cfg(windows)]
    {
        if enabled {
            if !Path::new(&executable_path).is_file() {
                return Err(format!("当前可执行文件不存在：{}", executable_path));
            }
            let cmd = format_run_command(&executable_path);
            win_reg::write_run_value(RUN_VALUE_NAME, &cmd)?;
        } else {
            win_reg::delete_run_value(RUN_VALUE_NAME)?;
        }
        get_status()
    }
    #[cfg(not(windows))]
    {
        let _ = (enabled, executable_path);
        Err("当前仅支持 Windows 开机自启动".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_and_extracts_quoted_windows_run_command() {
        let exe = r"C:\Users\huangjunjie\AppData\Local\PrismStudio\PrismStudio.exe";
        let cmd = format_run_command(exe);
        assert_eq!(cmd, format!("\"{exe}\""));
        assert_eq!(extract_exe_from_run_command(&cmd), exe);
        assert_eq!(
            extract_exe_from_run_command(r#""D:\My Tools\Prism Studio\PrismStudio.exe" --minimized"#),
            r"D:\My Tools\Prism Studio\PrismStudio.exe"
        );
    }

    #[cfg(windows)]
    #[test]
    fn hkcu_run_registry_roundtrip_and_cleanup() {
        let test_name = format!("PrismStudio_UnitTest_{}", uuid::Uuid::new_v4());
        let expected_cmd = format_run_command(r"D:\Test Folder\PrismStudio.exe");

        assert_eq!(win_reg::read_run_value(&test_name).unwrap(), None);
        win_reg::write_run_value(&test_name, &expected_cmd).unwrap();
        assert_eq!(
            win_reg::read_run_value(&test_name).unwrap().as_deref(),
            Some(expected_cmd.as_str())
        );
        win_reg::delete_run_value(&test_name).unwrap();
        assert_eq!(win_reg::read_run_value(&test_name).unwrap(), None);
        // Deleting a second time must be idempotent
        win_reg::delete_run_value(&test_name).unwrap();
    }
}
