//! Native Markdown-to-PDF conversion engine using locally available Chromium/Edge headless printing.
//!
//! Renders a self-contained HTML snapshot (with embedded KaTeX fonts, rendered Mermaid SVGs,
//! highlight.js code styling, and local AssetServer images) into a crisp vector PDF file without
//! flashing any browser or console windows.

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use super::paths::{normalize_windows_path, to_slash_path};

const PDF_RENDER_TIMEOUT_SECS: u64 = 60;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportMarkdownPdfResult {
    pub pdf_path: String,
    pub slash_path: String,
    pub file_name: String,
    pub size_bytes: u64,
    pub engine_name: String,
    pub elapsed_ms: u64,
}

struct TempWorkdir {
    dir: PathBuf,
}

impl TempWorkdir {
    fn create() -> Result<Self, String> {
        let dir = std::env::temp_dir().join(format!("prism-md-pdf-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).map_err(|e| format!("无法创建 PDF 导出临时目录：{e}"))?;
        Ok(Self { dir })
    }
}

impl Drop for TempWorkdir {
    fn drop(&mut self) {
        // Chromium may briefly hold profile files for a few milliseconds after exiting on Windows
        for attempt in 0..4 {
            if fs::remove_dir_all(&self.dir).is_ok() {
                return;
            }
            if attempt < 3 {
                std::thread::sleep(Duration::from_millis(80));
            }
        }
    }
}

#[cfg(windows)]
fn read_app_path_from_registry(exe_name: &str) -> Option<PathBuf> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use windows::core::HSTRING;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE,
        KEY_READ, REG_EXPAND_SZ, REG_SZ, REG_VALUE_TYPE,
    };

    let subkey = format!(r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\{exe_name}");
    for root in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
        let mut hkey = HKEY::default();
        let opened = unsafe {
            RegOpenKeyExW(root, &HSTRING::from(&subkey), Some(0), KEY_READ, &mut hkey).is_ok()
        };
        if !opened {
            continue;
        }
        let mut value_type = REG_VALUE_TYPE::default();
        let mut size_bytes: u32 = 0;
        let query_len = unsafe {
            RegQueryValueExW(
                hkey,
                &HSTRING::new(),
                None,
                Some(&mut value_type),
                None,
                Some(&mut size_bytes),
            )
            .is_ok()
        };
        if query_len && size_bytes >= 2 && (value_type == REG_SZ || value_type == REG_EXPAND_SZ) {
            let mut buf = vec![0u16; (size_bytes as usize + 1) / 2];
            let ok = unsafe {
                RegQueryValueExW(
                    hkey,
                    &HSTRING::new(),
                    None,
                    Some(&mut value_type),
                    Some(buf.as_mut_ptr() as *mut u8),
                    Some(&mut size_bytes),
                )
                .is_ok()
            };
            unsafe {
                let _ = RegCloseKey(hkey);
            }
            if ok {
                let nul_pos = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
                let raw = OsString::from_wide(&buf[..nul_pos])
                    .to_string_lossy()
                    .trim()
                    .trim_matches('"')
                    .to_string();
                if !raw.is_empty() {
                    let candidate = PathBuf::from(&raw);
                    if candidate.is_file() {
                        return Some(candidate);
                    }
                }
            }
        } else {
            unsafe {
                let _ = RegCloseKey(hkey);
            }
        }
    }
    None
}

/// Discovers a locally installed Chromium-based browser capable of high-fidelity `--print-to-pdf`.
pub fn find_chromium_pdf_engine() -> Result<(PathBuf, &'static str), String> {
    #[cfg(windows)]
    {
        let local_app_data = std::env::var("LOCALAPPDATA").unwrap_or_default();
        let program_files =
            std::env::var("ProgramFiles").unwrap_or_else(|_| r"C:\Program Files".to_string());
        let program_files_x86 = std::env::var("ProgramFiles(x86)")
            .unwrap_or_else(|_| r"C:\Program Files (x86)".to_string());

        let static_candidates: Vec<(PathBuf, &'static str)> = vec![
            (
                PathBuf::from(&program_files_x86)
                    .join(r"Microsoft\Edge\Application\msedge.exe"),
                "Microsoft Edge",
            ),
            (
                PathBuf::from(&program_files).join(r"Microsoft\Edge\Application\msedge.exe"),
                "Microsoft Edge",
            ),
            (
                PathBuf::from(&local_app_data).join(r"Microsoft\Edge\Application\msedge.exe"),
                "Microsoft Edge",
            ),
            (
                PathBuf::from(&program_files).join(r"Google\Chrome\Application\chrome.exe"),
                "Google Chrome",
            ),
            (
                PathBuf::from(&program_files_x86).join(r"Google\Chrome\Application\chrome.exe"),
                "Google Chrome",
            ),
            (
                PathBuf::from(&local_app_data).join(r"Google\Chrome\Application\chrome.exe"),
                "Google Chrome",
            ),
            (
                PathBuf::from(&program_files)
                    .join(r"BraveSoftware\Brave-Browser\Application\brave.exe"),
                "Brave",
            ),
            (
                PathBuf::from(&local_app_data)
                    .join(r"BraveSoftware\Brave-Browser\Application\brave.exe"),
                "Brave",
            ),
            (
                PathBuf::from(&program_files_x86)
                    .join(r"Microsoft\Edge Beta\Application\msedge.exe"),
                "Microsoft Edge Beta",
            ),
            (
                PathBuf::from(&local_app_data).join(r"Microsoft\Edge SxS\Application\msedge.exe"),
                "Microsoft Edge Canary",
            ),
        ];

        for (path, label) in static_candidates {
            if path.is_file() {
                return Ok((path, label));
            }
        }

        if let Some(p) = read_app_path_from_registry("msedge.exe") {
            return Ok((p, "Microsoft Edge"));
        }
        if let Some(p) = read_app_path_from_registry("chrome.exe") {
            return Ok((p, "Google Chrome"));
        }
        if let Some(p) = read_app_path_from_registry("brave.exe") {
            return Ok((p, "Brave"));
        }

        Err(
            "未在本机找到 Microsoft Edge 或 Google Chrome 浏览器，无法直接生成 PDF。可改用「系统打印」另存为 PDF。"
                .to_string(),
        )
    }

    #[cfg(not(windows))]
    {
        for (bin, label) in [
            ("google-chrome", "Google Chrome"),
            ("chromium", "Chromium"),
            ("microsoft-edge", "Microsoft Edge"),
        ] {
            let p = PathBuf::from(format!("/usr/bin/{bin}"));
            if p.is_file() {
                return Ok((p, label));
            }
        }
        Err("未找到可用的 Chromium/Edge 无头打印引擎".to_string())
    }
}

/// Converts a local filesystem path into a properly percent-encoded `file:///` URI.
pub fn path_to_file_uri(path: &Path) -> String {
    let normalized = to_slash_path(path);
    let trimmed = normalized.trim_start_matches('/');
    let mut encoded = String::with_capacity(trimmed.len() + 16);
    encoded.push_str("file:///");
    for (idx, b) in trimmed.bytes().enumerate() {
        // Keep drive letter colon like `C:` unencoded
        if idx == 1 && b == b':' {
            encoded.push(':');
            continue;
        }
        let is_unreserved = b.is_ascii_alphanumeric()
            || matches!(b, b'/' | b'-' | b'_' | b'.' | b'~');
        if is_unreserved {
            encoded.push(b as char);
        } else {
            encoded.push_str(&format!("%{:02X}", b));
        }
    }
    encoded
}

fn ensure_pdf_extension(raw_path: &str) -> PathBuf {
    let cleaned = normalize_windows_path(raw_path);
    let path = PathBuf::from(&cleaned);
    let has_pdf_ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("pdf"))
        .unwrap_or(false);
    if has_pdf_ext {
        path
    } else {
        PathBuf::from(format!("{cleaned}.pdf"))
    }
}

fn verify_pdf_file(path: &Path) -> Result<u64, String> {
    let meta = fs::metadata(path).map_err(|_| "未生成有效 PDF 文件".to_string())?;
    if meta.len() < 32 {
        return Err("生成的 PDF 文件内容异常（体积过小）".to_string());
    }
    let mut file = fs::File::open(path).map_err(|e| format!("无法校验 PDF 文件：{e}"))?;
    let mut header = [0u8; 5];
    file.read_exact(&mut header)
        .map_err(|e| format!("读取 PDF 文件头失败：{e}"))?;
    if &header != b"%PDF-" {
        return Err("生成的文件不是有效的 PDF 格式".to_string());
    }
    Ok(meta.len())
}

fn run_headless_print(
    browser_exe: &Path,
    headless_flag: &str,
    profile_dir: &Path,
    html_uri: &str,
    temp_pdf_path: &Path,
) -> Result<(), String> {
    if temp_pdf_path.exists() {
        let _ = fs::remove_file(temp_pdf_path);
    }
    let _ = fs::create_dir_all(profile_dir);

    let mut cmd = Command::new(browser_exe);
    cmd.arg(headless_flag)
        .arg("--disable-gpu")
        .arg("--no-first-run")
        .arg("--no-default-browser-check")
        .arg("--disable-extensions")
        .arg("--disable-background-networking")
        .arg("--disable-sync")
        .arg("--disable-translate")
        .arg("--metrics-recording-only")
        .arg("--mute-audio")
        .arg("--allow-file-access-from-files")
        .arg(format!("--user-data-dir={}", profile_dir.display()))
        .arg("--no-pdf-header-footer")
        .arg(format!("--print-to-pdf={}", temp_pdf_path.display()))
        .arg(html_uri)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("无法启动 PDF 渲染引擎（{}）：{e}", browser_exe.display()))?;

    let deadline = Instant::now() + Duration::from_secs(PDF_RENDER_TIMEOUT_SECS);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!(
                        "PDF 导出超时（超过 {} 秒），请检查文档内是否存在无法访问的远程图片链接。",
                        PDF_RENDER_TIMEOUT_SECS
                    ));
                }
                std::thread::sleep(Duration::from_millis(40));
            }
            Err(e) => {
                let _ = child.kill();
                return Err(format!("等待 PDF 渲染引擎时发生错误：{e}"));
            }
        }
    };

    let mut stderr_buf = String::new();
    if let Some(mut stderr) = child.stderr.take() {
        let _ = stderr.read_to_string(&mut stderr_buf);
    }

    if verify_pdf_file(temp_pdf_path).is_ok() {
        return Ok(());
    }

    let snippet: String = stderr_buf
        .lines()
        .filter(|l| !l.trim().is_empty())
        .take(3)
        .collect::<Vec<_>>()
        .join(" | ");
    if snippet.is_empty() {
        Err(format!("PDF 渲染引擎未能输出有效 PDF（退出码：{status}）"))
    } else {
        Err(format!("PDF 渲染失败（{status}）：{snippet}"))
    }
}

/// Converts a self-contained HTML document into a PDF file at `output_pdf_path`.
pub fn export_html_to_pdf(
    html_document: &str,
    output_pdf_path: &str,
) -> Result<ExportMarkdownPdfResult, String> {
    if html_document.trim().is_empty() {
        return Err("Markdown 渲染内容为空，无法导出 PDF".to_string());
    }
    let trimmed_out = output_pdf_path.trim();
    if trimmed_out.is_empty() {
        return Err("请指定有效的 PDF 导出保存路径".to_string());
    }

    let started = Instant::now();
    let (browser_exe, engine_name) = find_chromium_pdf_engine()?;
    let final_pdf_path = ensure_pdf_extension(trimmed_out);
    if let Some(parent) = final_pdf_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| format!("无法创建目标文件夹：{e}"))?;
        }
    }

    let workdir = TempWorkdir::create()?;
    let html_path = workdir.dir.join("document.html");
    let temp_pdf_path = workdir.dir.join("output.pdf");
    let profile_dir = workdir.dir.join("profile");

    fs::write(&html_path, html_document.as_bytes())
        .map_err(|e| format!("写入临时 HTML 文件失败：{e}"))?;
    let html_uri = path_to_file_uri(&html_path);

    if let Err(primary_err) = run_headless_print(
        &browser_exe,
        "--headless=new",
        &profile_dir,
        &html_uri,
        &temp_pdf_path,
    ) {
        let fallback_profile = workdir.dir.join("profile_legacy");
        if run_headless_print(
            &browser_exe,
            "--headless",
            &fallback_profile,
            &html_uri,
            &temp_pdf_path,
        )
        .is_err()
        {
            return Err(primary_err);
        }
    }

    let size_bytes = verify_pdf_file(&temp_pdf_path)?;

    fs::copy(&temp_pdf_path, &final_pdf_path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::PermissionDenied || e.raw_os_error() == Some(32) {
            format!(
                "无法写入目标 PDF 文件（{}），文件可能正被其他 PDF 阅读器占用，请关闭后重试或另存为新文件名。",
                final_pdf_path.display()
            )
        } else {
            format!("保存 PDF 文件失败：{e}")
        }
    })?;

    let cleaned_path = normalize_windows_path(&final_pdf_path.to_string_lossy());
    let slash_path = to_slash_path(&final_pdf_path);
    let file_name = final_pdf_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("document.pdf")
        .to_string();

    Ok(ExportMarkdownPdfResult {
        pdf_path: cleaned_path,
        slash_path,
        file_name,
        size_bytes,
        engine_name: engine_name.to_string(),
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_windows_paths_with_spaces_and_unicode_to_file_uri() {
        let p = Path::new(r"C:\Users\黄俊杰\My Docs\a#b (1).html");
        let uri = path_to_file_uri(p);
        assert!(uri.starts_with("file:///C:/Users/"));
        assert!(uri.contains("My%20Docs"));
        assert!(uri.contains("a%23b%20%281%29.html"));
        assert!(!uri.contains(' '));
        assert!(!uri.contains('#'));
    }

    #[test]
    fn appends_pdf_extension_when_missing_and_preserves_existing() {
        let p1 = ensure_pdf_extension(r"D:\papers\chapter1");
        assert_eq!(p1.to_string_lossy(), r"D:\papers\chapter1.pdf");

        let p2 = ensure_pdf_extension(r"D:\papers\chapter1.PDF");
        assert_eq!(p2.to_string_lossy(), r"D:\papers\chapter1.PDF");
    }

    #[test]
    fn exports_real_html_to_valid_pdf_with_local_chromium_engine() {
        if find_chromium_pdf_engine().is_err() {
            return;
        }
        let tmp_dir = std::env::temp_dir().join(format!(
            "prism_md_pdf_unit_test_{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&tmp_dir).expect("create test dir");
        let out_pdf = tmp_dir.join("中文论文测试 (v1).pdf");

        let html = r#"<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
@page { size: A4 portrait; margin: 18mm; }
body { font-family: "Microsoft YaHei", sans-serif; color: #0f172a; }
</style>
</head>
<body>
<h1>Markdown 转 PDF 单元测试</h1>
<p>验证中文内容、特殊文件名与 %PDF- 文件头完整性。</p>
</body>
</html>"#;

        let res = export_html_to_pdf(html, &out_pdf.to_string_lossy())
            .expect("export HTML to PDF via local Chromium/Edge");
        assert!(res.size_bytes > 1000, "PDF should be non-trivial size");
        assert_eq!(res.file_name, "中文论文测试 (v1).pdf");
        assert!(Path::new(&res.pdf_path).is_file());

        let bytes = fs::read(&res.pdf_path).expect("read generated pdf");
        assert!(bytes.starts_with(b"%PDF-"), "valid PDF header required");

        let _ = fs::remove_dir_all(&tmp_dir);
    }
}
