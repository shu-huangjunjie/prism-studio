//! Windows Explorer right-click context menu integration under HKCU\Software\Classes.
//! Requires zero UAC administrator elevation and works for both installed and portable builds.

use serde::{Deserialize, Serialize};
use std::path::Path;

use super::paths::normalize_windows_path;

const FILE_SHELL_KEY: &str = r"Software\Classes\*\shell\PrismStudio";
const DIR_SHELL_KEY: &str = r"Software\Classes\Directory\shell\PrismStudio";
const DIR_BG_SHELL_KEY: &str = r"Software\Classes\Directory\Background\shell\PrismStudio";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextMenuStatus {
    pub enabled: bool,
    pub supported: bool,
    pub executable_path: String,
    pub is_dev_build: bool,
}

fn current_executable_path() -> Result<String, String> {
    let exe = std::env::current_exe().map_err(|e| format!("无法获取当前程序路径：{e}"))?;
    Ok(normalize_windows_path(&exe.to_string_lossy()))
}

pub fn format_context_command(exe_path: &str, arg_placeholder: &str) -> String {
    let clean = normalize_windows_path(exe_path);
    format!("\"{clean}\" \"{arg_placeholder}\"")
}

#[cfg(windows)]
fn write_reg_sz(subkey: &str, value_name: Option<&str>, value: &str) -> Result<(), String> {
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_SET_VALUE,
        REG_OPTION_NON_VOLATILE, REG_SZ,
    };

    let key_h = HSTRING::from(subkey);
    let mut handle = HKEY::default();
    let status = unsafe {
        RegCreateKeyExW(
            HKEY_CURRENT_USER,
            &key_h,
            Some(0),
            None,
            REG_OPTION_NON_VOLATILE,
            KEY_SET_VALUE,
            None,
            &mut handle,
            None,
        )
    };
    if status.0 != 0 {
        return Err(format!("无法创建注册表项 {subkey}（错误码 {}）", status.0));
    }

    let wide: Vec<u16> = value.encode_utf16().chain(std::iter::once(0)).collect();
    let bytes = unsafe {
        std::slice::from_raw_parts(wide.as_ptr() as *const u8, wide.len() * std::mem::size_of::<u16>())
    };
    let val_h = value_name.map(HSTRING::from);
    let val_ptr = val_h
        .as_ref()
        .map(|h| PCWSTR(h.as_ptr()))
        .unwrap_or(PCWSTR::null());

    let set_status = unsafe { RegSetValueExW(handle, val_ptr, Some(0), REG_SZ, Some(bytes)) };
    unsafe {
        let _ = RegCloseKey(handle);
    }
    if set_status.0 != 0 {
        return Err(format!("写入右键菜单注册表失败（错误码 {}）", set_status.0));
    }
    Ok(())
}

#[cfg(windows)]
fn reg_key_exists(subkey: &str) -> bool {
    use windows::core::HSTRING;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, HKEY, HKEY_CURRENT_USER, KEY_READ,
    };
    let key_h = HSTRING::from(subkey);
    let mut handle = HKEY::default();
    let status =
        unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, &key_h, Some(0), KEY_READ, &mut handle) };
    if status.0 == 0 {
        unsafe {
            let _ = RegCloseKey(handle);
        }
        true
    } else {
        false
    }
}

#[cfg(windows)]
fn delete_shell_entry(base_key: &str) {
    use windows::core::HSTRING;
    use windows::Win32::System::Registry::{RegDeleteKeyW, HKEY_CURRENT_USER};

    let cmd_key = format!(r"{base_key}\command");
    let cmd_h = HSTRING::from(&cmd_key);
    let base_h = HSTRING::from(base_key);
    unsafe {
        let _ = RegDeleteKeyW(HKEY_CURRENT_USER, &cmd_h);
        let _ = RegDeleteKeyW(HKEY_CURRENT_USER, &base_h);
    }
}

#[cfg(windows)]
pub fn get_status() -> Result<ContextMenuStatus, String> {
    let exe_path = current_executable_path()?;
    let enabled = reg_key_exists(&format!(r"{FILE_SHELL_KEY}\command"))
        && reg_key_exists(&format!(r"{DIR_SHELL_KEY}\command"));
    Ok(ContextMenuStatus {
        enabled,
        supported: true,
        executable_path: exe_path,
        is_dev_build: cfg!(debug_assertions),
    })
}

#[cfg(windows)]
pub fn set_enabled(enabled: bool) -> Result<ContextMenuStatus, String> {
    let exe_path = current_executable_path()?;
    if enabled {
        if !Path::new(&exe_path).is_file() {
            return Err(format!("当前程序路径无效：{exe_path}"));
        }
        let icon_val = format!("\"{exe_path}\",0");

        write_reg_sz(FILE_SHELL_KEY, None, "用棱镜工坊 PrismStudio 打开")?;
        write_reg_sz(FILE_SHELL_KEY, Some("Icon"), &icon_val)?;
        write_reg_sz(
            &format!(r"{FILE_SHELL_KEY}\command"),
            None,
            &format_context_command(&exe_path, "%1"),
        )?;

        write_reg_sz(DIR_SHELL_KEY, None, "用棱镜工坊 PrismStudio 打开工作区")?;
        write_reg_sz(DIR_SHELL_KEY, Some("Icon"), &icon_val)?;
        write_reg_sz(
            &format!(r"{DIR_SHELL_KEY}\command"),
            None,
            &format_context_command(&exe_path, "%1"),
        )?;

        write_reg_sz(DIR_BG_SHELL_KEY, None, "在此处打开棱镜工坊 PrismStudio")?;
        write_reg_sz(DIR_BG_SHELL_KEY, Some("Icon"), &icon_val)?;
        write_reg_sz(
            &format!(r"{DIR_BG_SHELL_KEY}\command"),
            None,
            &format_context_command(&exe_path, "%V"),
        )?;
    } else {
        delete_shell_entry(FILE_SHELL_KEY);
        delete_shell_entry(DIR_SHELL_KEY);
        delete_shell_entry(DIR_BG_SHELL_KEY);
    }

    Ok(ContextMenuStatus {
        enabled,
        supported: true,
        executable_path: exe_path,
        is_dev_build: cfg!(debug_assertions),
    })
}

#[cfg(not(windows))]
pub fn get_status() -> Result<ContextMenuStatus, String> {
    Ok(ContextMenuStatus {
        enabled: false,
        supported: false,
        executable_path: String::new(),
        is_dev_build: cfg!(debug_assertions),
    })
}

#[cfg(not(windows))]
pub fn set_enabled(_enabled: bool) -> Result<ContextMenuStatus, String> {
    Err("仅 Windows 支持资源管理器右键菜单集成".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_context_menu_commands_with_proper_quotes() {
        assert_eq!(
            format_context_command(r"C:\Program Files\PrismStudio\prism-studio.exe", "%1"),
            "\"C:\\Program Files\\PrismStudio\\prism-studio.exe\" \"%1\""
        );
        assert_eq!(
            format_context_command(r"D:/Apps/PrismStudio.exe", "%V"),
            "\"D:\\Apps\\PrismStudio.exe\" \"%V\""
        );
    }

    #[cfg(windows)]
    #[test]
    fn hkcu_context_menu_registry_roundtrip_on_isolated_key() {
        let test_key = format!(
            r"Software\PrismStudioTestContextMenu_{}",
            uuid::Uuid::new_v4().simple()
        );
        write_reg_sz(&test_key, None, "Test Entry").expect("write root");
        write_reg_sz(&format!(r"{test_key}\command"), None, "\"C:\\a.exe\" \"%1\"")
            .expect("write cmd");
        assert!(reg_key_exists(&format!(r"{test_key}\command")));
        delete_shell_entry(&test_key);
        assert!(!reg_key_exists(&test_key));
    }
}
