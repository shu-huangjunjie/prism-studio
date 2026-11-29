//! In-place self-updater for Windows Portable builds (`PrismStudio.exe` next to `./data`).
//! Reuses the same GitHub Releases update notification flow (`latest.json`), then downloads
//! the architecture-matched portable ZIP, verifies SHA-256 + PE machine header, atomically
//! stages `PrismStudio.exe.new`, swaps it after process exit, and relaunches while keeping
//! `./data` completely untouched.

use serde::Serialize;
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Emitter, WebviewWindow};

pub const PORTABLE_UPDATE_PROGRESS_EVENT: &str = "portable-update-progress";
const DEFAULT_REPO_SLUG: &str = "shu-huangjunjie/prism-studio";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppRuntimeInfo {
    pub is_portable: bool,
    pub arch: String,
    pub exe_path: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PortableUpdateProgressEvent {
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub percent: Option<u8>,
}

pub fn current_windows_arch() -> &'static str {
    #[cfg(target_arch = "aarch64")]
    {
        "arm64"
    }
    #[cfg(not(target_arch = "aarch64"))]
    {
        "x64"
    }
}

pub fn expected_pe_machine_for_arch(arch: &str) -> u16 {
    if arch.eq_ignore_ascii_case("arm64") {
        0xaa64
    } else {
        0x8664
    }
}

pub fn read_pe_machine_from_bytes(bytes: &[u8]) -> Result<u16, String> {
    if bytes.len() < 0x40 || &bytes[0..2] != b"MZ" {
        return Err("无效的 Windows 可执行文件（缺少 MZ 头）".into());
    }
    let pe_offset = u32::from_le_bytes([bytes[0x3c], bytes[0x3d], bytes[0x3e], bytes[0x3f]]) as usize;
    if bytes.len() < pe_offset + 6 || &bytes[pe_offset..pe_offset + 4] != b"PE\0\0" {
        return Err("无效的 Windows 可执行文件（缺少 PE 头）".into());
    }
    Ok(u16::from_le_bytes([bytes[pe_offset + 4], bytes[pe_offset + 5]]))
}

pub fn parse_sha256_for_asset(sums_content: &str, asset_name: &str) -> Option<String> {
    for line in sums_content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let hash = parts.next()?;
        let name = parts.next()?;
        let clean_name = name.trim_start_matches('*');
        if clean_name.eq_ignore_ascii_case(asset_name)
            && hash.len() == 64
            && hash.chars().all(|c| c.is_ascii_hexdigit())
        {
            return Some(hash.to_ascii_lowercase());
        }
    }
    None
}

pub fn compute_file_sha256_hex(path: &Path) -> Result<String, String> {
    let mut file = std::fs::File::open(path).map_err(|e| format!("无法打开下载文件校验：{e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("读取下载文件校验失败：{e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    Ok(digest.iter().map(|b| format!("{b:02x}")).collect())
}

pub fn extract_portable_exe_from_zip(
    zip_path: &Path,
    dest_exe: &Path,
    expected_arch: &str,
) -> Result<(), String> {
    let file = std::fs::File::open(zip_path).map_err(|e| format!("无法打开便携更新包：{e}"))?;
    let mut archive =
        zip::ZipArchive::new(file).map_err(|e| format!("便携更新包 ZIP 格式无效：{e}"))?;

    let mut exe_bytes: Option<Vec<u8>> = None;
    for idx in 0..archive.len() {
        let mut entry = archive
            .by_index(idx)
            .map_err(|e| format!("读取压缩包条目失败：{e}"))?;
        if entry.is_dir() {
            continue;
        }
        let entry_name = entry.name().replace('\\', "/");
        let file_name = entry_name.rsplit('/').next().unwrap_or("");
        if file_name.eq_ignore_ascii_case("PrismStudio.exe") {
            let mut buf = Vec::with_capacity(entry.size() as usize);
            entry
                .read_to_end(&mut buf)
                .map_err(|e| format!("解压 PrismStudio.exe 失败：{e}"))?;
            exe_bytes = Some(buf);
            break;
        }
    }

    let bytes = exe_bytes
        .ok_or_else(|| "便携更新包中未找到 PrismStudio.exe，已中止更新".to_string())?;

    let actual_machine = read_pe_machine_from_bytes(&bytes)?;
    let expected_machine = expected_pe_machine_for_arch(expected_arch);
    if actual_machine != expected_machine {
        return Err(format!(
            "便携更新包架构不匹配：期望 {} (0x{:04x})，实际 0x{:04x}",
            expected_arch, expected_machine, actual_machine
        ));
    }

    if let Some(parent) = dest_exe.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("无法访问便携目录：{e}"))?;
    }
    std::fs::write(dest_exe, &bytes).map_err(|e| format!("写入新版本可执行文件失败：{e}"))?;
    Ok(())
}

pub fn download_and_stage_portable_update(
    window: &WebviewWindow,
    version: &str,
    repo_slug: Option<&str>,
) -> Result<(PathBuf, PathBuf, PathBuf), String> {
    let clean_ver = version.trim().trim_start_matches(['v', 'V']);
    if clean_ver.is_empty()
        || !clean_ver
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-'))
    {
        return Err(format!("无效的目标版本号：{version}"));
    }

    let repo = repo_slug
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_REPO_SLUG);
    let arch = current_windows_arch();
    let zip_name = format!("PrismStudio-{clean_ver}-Windows-{arch}-portable.zip");
    let sums_url = format!(
        "https://github.com/{repo}/releases/download/v{clean_ver}/SHA256SUMS-{clean_ver}.txt"
    );
    let zip_url = format!(
        "https://github.com/{repo}/releases/download/v{clean_ver}/{zip_name}"
    );

    // 1. Fetch official SHA256SUMS manifest for integrity verification
    let sums_resp = crate::services::win_http::request("GET", &sums_url, &[], None)?;
    if !(200..300).contains(&sums_resp.status) {
        return Err(format!(
            "获取便携版校验清单失败（HTTP {}），请确认该版本已发布便携包。",
            sums_resp.status
        ));
    }
    let expected_sha256 = parse_sha256_for_asset(&sums_resp.text(), &zip_name).ok_or_else(|| {
        format!("SHA256SUMS-{clean_ver}.txt 中未找到 {zip_name} 的校验值，已中止更新。")
    })?;

    // 2. Stream portable ZIP to temp directory with live progress events
    let temp_zip = std::env::temp_dir().join(format!(
        "prismstudio-portable-update-{}-{}-{}.zip",
        clean_ver,
        arch,
        std::process::id()
    ));

    let emit_win = window.clone();
    let dl_res = crate::services::win_http::download_to_file_with_progress(
        &zip_url,
        &temp_zip,
        move |downloaded_bytes, total_bytes| {
            let percent = total_bytes.and_then(|tot| {
                if tot > 0 {
                    Some(((downloaded_bytes.saturating_mul(100) / tot).min(100)) as u8)
                } else {
                    None
                }
            });
            let _ = emit_win.emit(
                PORTABLE_UPDATE_PROGRESS_EVENT,
                PortableUpdateProgressEvent {
                    downloaded_bytes,
                    total_bytes,
                    percent,
                },
            );
        },
    );

    if let Err(e) = dl_res {
        let _ = std::fs::remove_file(&temp_zip);
        return Err(e);
    }

    // 3. Verify SHA-256 checksum before extracting
    let actual_sha256 = compute_file_sha256_hex(&temp_zip)?;
    if !actual_sha256.eq_ignore_ascii_case(&expected_sha256) {
        let _ = std::fs::remove_file(&temp_zip);
        return Err("便携更新包 SHA-256 校验失败，文件可能已损坏，已自动中止更新。".into());
    }

    // 4. Extract new PrismStudio.exe next to current executable (keeping ./data untouched)
    let current_exe =
        std::env::current_exe().map_err(|e| format!("无法获取当前程序路径：{e}"))?;
    let exe_dir = current_exe
        .parent()
        .ok_or_else(|| "无法确定便携程序所在目录".to_string())?;
    let staged_exe = exe_dir.join("PrismStudio.exe.new");

    if let Err(e) = extract_portable_exe_from_zip(&temp_zip, &staged_exe, arch) {
        let _ = std::fs::remove_file(&temp_zip);
        let _ = std::fs::remove_file(&staged_exe);
        return Err(e);
    }

    Ok((current_exe, staged_exe, temp_zip))
}

#[cfg(windows)]
pub fn launch_swap_helper_and_exit(
    app: AppHandle,
    current_exe: PathBuf,
    staged_exe: PathBuf,
    temp_zip: PathBuf,
) -> Result<(), String> {
    use std::os::windows::process::CommandExt;

    let pid = std::process::id();
    let script_path = std::env::temp_dir().join(format!("prism-portable-swap-{pid}.ps1"));
    let script_body = r#"$ErrorActionPreference = 'SilentlyContinue'
$targetPid = [int]$env:PRISM_UPD_PID
$curExe = $env:PRISM_UPD_CUR
$newExe = $env:PRISM_UPD_NEW
$tmpZip = $env:PRISM_UPD_ZIP
$selfScript = $MyInvocation.MyCommand.Path

for ($i = 0; $i -lt 150; $i++) {
    if (-not (Get-Process -Id $targetPid -ErrorAction SilentlyContinue)) { break }
    Start-Sleep -Milliseconds 200
}

$swapped = $false
for ($j = 0; $j -lt 30; $j++) {
    try {
        Move-Item -LiteralPath $newExe -Destination $curExe -Force -ErrorAction Stop
        $swapped = $true
        break
    } catch {
        Start-Sleep -Milliseconds 200
    }
}

if ($tmpZip -and (Test-Path -LiteralPath $tmpZip)) {
    Remove-Item -LiteralPath $tmpZip -Force -ErrorAction SilentlyContinue
}

if ($swapped -and (Test-Path -LiteralPath $curExe)) {
    $workDir = Split-Path -Parent $curExe
    Start-Process -FilePath $curExe -WorkingDirectory $workDir
}

if ($selfScript -and (Test-Path -LiteralPath $selfScript)) {
    Remove-Item -LiteralPath $selfScript -Force -ErrorAction SilentlyContinue
}
"#;

    // Write UTF-8 with BOM so Windows PowerShell 5.1 reads paths cleanly.
    let mut bytes = vec![0xEF, 0xBB, 0xBF];
    bytes.extend_from_slice(script_body.as_bytes());
    std::fs::write(&script_path, bytes)
        .map_err(|e| format!("无法写入便携更新替换脚本：{e}"))?;

    std::process::Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
        ])
        .arg(&script_path)
        .env("PRISM_UPD_PID", pid.to_string())
        .env("PRISM_UPD_CUR", &current_exe)
        .env("PRISM_UPD_NEW", &staged_exe)
        .env("PRISM_UPD_ZIP", &temp_zip)
        .creation_flags(0x08000000)
        .spawn()
        .map_err(|e| format!("无法启动便携更新替换进程：{e}"))?;

    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(160));
        app.exit(0);
    });

    Ok(())
}

#[cfg(not(windows))]
pub fn launch_swap_helper_and_exit(
    _app: AppHandle,
    _current_exe: PathBuf,
    _staged_exe: PathBuf,
    _temp_zip: PathBuf,
) -> Result<(), String> {
    Err("仅支持 Windows 便携版原地更新".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn parses_sha256sums_lines_case_insensitively() {
        let sample = "\
0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef  PrismStudio-1.0.1-Windows-x64-setup.exe
ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789  *PrismStudio-1.0.1-Windows-arm64-portable.zip
";
        assert_eq!(
            parse_sha256_for_asset(sample, "PrismStudio-1.0.1-Windows-arm64-portable.zip")
                .as_deref(),
            Some("abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789")
        );
        assert!(parse_sha256_for_asset(sample, "missing.zip").is_none());
    }

    #[test]
    fn extracts_and_validates_pe_architecture_from_portable_zip() {
        let tmp_dir = std::env::temp_dir().join(format!(
            "prism_portable_updater_test_{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let zip_path = tmp_dir.join("portable.zip");
        let out_exe = tmp_dir.join("PrismStudio.exe.new");

        // Build minimal synthetic PE header with ARM64 machine (0xaa64)
        let mut fake_pe = vec![0u8; 0x90];
        fake_pe[0..2].copy_from_slice(b"MZ");
        fake_pe[0x3c..0x40].copy_from_slice(&0x80u32.to_le_bytes());
        fake_pe[0x80..0x84].copy_from_slice(b"PE\0\0");
        fake_pe[0x84..0x86].copy_from_slice(&0xaa64u16.to_le_bytes());

        {
            let f = std::fs::File::create(&zip_path).unwrap();
            let mut zw = zip::ZipWriter::new(f);
            let opts = zip::write::SimpleFileOptions::default();
            zw.start_file("PrismStudio/PrismStudio.exe", opts).unwrap();
            zw.write_all(&fake_pe).unwrap();
            zw.finish().unwrap();
        }

        // Matching arch succeeds
        extract_portable_exe_from_zip(&zip_path, &out_exe, "arm64").expect("arm64 must match");
        assert!(out_exe.is_file());

        // Mismatched arch fails
        let wrong_out = tmp_dir.join("wrong.exe");
        let err = extract_portable_exe_from_zip(&zip_path, &wrong_out, "x64")
            .expect_err("x64 must reject arm64 PE");
        assert!(err.contains("架构不匹配"));

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }
}
