//! Universal Office Document Engine for PrismStudio.
//!
//! Two-tier architecture delivering both 100%-fidelity visual viewing and zero-dependency instant preview:
//! 1. **High-Fidelity PDF Conversion + Content-Addressed Disk Cache**:
//!    Automatically leverages locally installed Microsoft Office COM, WPS Office COM, or LibreOffice
//!    headless (`soffice`) to export `.pptx`/`.ppt`/`.docx`/`.doc`/`.xlsx`/`.xls`/`.rtf`/`.wps`/`.et`/
//!    `.dps`/`.odp`/`.odt`/`.ods` to crisp PDFs cached under `<data_dir>/office-cache/`.
//!    Subsequent opens hit the cache in <5 ms and automatically invalidate when file size or mtime changes.
//! 2. **Pure-Rust Zero-Dependency Structured Preview**:
//!    Parses `.xlsx`/`.xlsm`/`.ods` into interactive multi-sheet data grids, `.pptx`/`.pptm`/`.ppsx`/
//!    `.odp` into slide cards + tables + speaker notes + extracted media, `.docx`/`.docm`/`.odt` into
//!    structured headings/paragraphs/tables/images, and `.rtf` into clean readable text.

use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zip::ZipArchive;

use super::paths::{normalize_windows_path, to_slash_path};

const CACHE_MAX_FILES: usize = 60;
const CACHE_MAX_BYTES: u64 = 512 * 1024 * 1024; // 512 MiB
const COM_TIMEOUT_SECS: u64 = 180;
const MAX_TEMP_COPY_BYTES: u64 = 280 * 1024 * 1024;

const MAX_SHEET_ROWS: usize = 600;
const MAX_SHEET_COLS: usize = 64;
const MAX_SLIDES: usize = 200;
const MAX_DOC_BLOCKS: usize = 1500;
const MAX_MEDIA_FILES_PER_DOC: usize = 40;
const MAX_SINGLE_MEDIA_BYTES: u64 = 6 * 1024 * 1024;
const MAX_XML_ENTRY_BYTES: u64 = 24 * 1024 * 1024;

static CONVERSION_LOCKS: OnceLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> = OnceLock::new();
static DETECTED_ENGINES: OnceLock<OfficeEnginesInfo> = OnceLock::new();

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficeEnginesInfo {
    pub has_ms_powerpoint: bool,
    pub has_ms_word: bool,
    pub has_ms_excel: bool,
    pub wps_ppt_prog_id: Option<String>,
    pub wps_word_prog_id: Option<String>,
    pub wps_excel_prog_id: Option<String>,
    pub libreoffice_path: Option<String>,
}

impl OfficeEnginesInfo {
    pub fn has_any_pdf_engine_for(&self, category: &str) -> bool {
        if self.libreoffice_path.is_some() {
            return true;
        }
        match category {
            "presentation" => self.has_ms_powerpoint || self.wps_ppt_prog_id.is_some(),
            "document" => self.has_ms_word || self.wps_word_prog_id.is_some(),
            "spreadsheet" => self.has_ms_excel || self.wps_excel_prog_id.is_some(),
            _ => false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficeCacheStats {
    pub cache_dir: String,
    pub pdf_count: usize,
    pub total_bytes: u64,
}

pub fn get_office_cache_stats(data_dir: &Path) -> OfficeCacheStats {
    let cache_dir = data_dir.join("office-cache");
    let mut pdf_count = 0usize;
    let mut total_bytes = 0u64;
    if cache_dir.is_dir() {
        collect_cache_dir_stats(&cache_dir, &mut pdf_count, &mut total_bytes);
    }
    OfficeCacheStats {
        cache_dir: normalize_windows_path(&cache_dir.to_string_lossy()),
        pdf_count,
        total_bytes,
    }
}

fn collect_cache_dir_stats(dir: &Path, pdf_count: &mut usize, total_bytes: &mut u64) {
    let Ok(rd) = fs::read_dir(dir) else {
        return;
    };
    for entry in rd.flatten() {
        let p = entry.path();
        if p.is_dir() {
            collect_cache_dir_stats(&p, pdf_count, total_bytes);
        } else if let Ok(meta) = entry.metadata() {
            *total_bytes = total_bytes.saturating_add(meta.len());
            if p.extension().and_then(|e| e.to_str()) == Some("pdf") {
                *pdf_count += 1;
            }
        }
    }
}

pub fn clear_office_preview_cache(data_dir: &Path) -> Result<OfficeCacheStats, String> {
    let cache_dir = data_dir.join("office-cache");
    if cache_dir.is_dir() {
        let entries = fs::read_dir(&cache_dir)
            .map_err(|e| format!("读取办公预览缓存目录失败：{e}"))?;
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                let _ = fs::remove_dir_all(&p);
            } else {
                let _ = fs::remove_file(&p);
            }
        }
    }
    Ok(get_office_cache_stats(data_dir))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficePdfPreviewPayload {
    pub source_path: String,
    pub pdf_path: String,
    pub pdf_slash_path: String,
    pub pdf_size_bytes: u64,
    pub engine: String,
    pub from_cache: bool,
    pub conversion_ms: u64,
    pub category: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficeSlideItem {
    pub index: usize,
    pub title: String,
    pub paragraphs: Vec<String>,
    pub tables: Vec<Vec<Vec<String>>>,
    pub notes: String,
    pub images: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficeDocBlock {
    pub kind: String, // "heading" | "paragraph" | "table" | "image"
    pub level: Option<u8>,
    pub text: Option<String>,
    pub rows: Option<Vec<Vec<String>>>,
    pub image_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficeSheetData {
    pub name: String,
    pub total_rows: usize,
    pub total_cols: usize,
    pub rows: Vec<Vec<String>>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficeStructuredPreview {
    pub source_path: String,
    pub extension: String,
    pub category: String,
    pub title: Option<String>,
    pub slides: Vec<OfficeSlideItem>,
    pub blocks: Vec<OfficeDocBlock>,
    pub sheets: Vec<OfficeSheetData>,
    pub warnings: Vec<String>,
    pub truncated: bool,
}

#[derive(Debug, Serialize, Deserialize)]
struct CacheMeta {
    engine: String,
}

pub fn office_category(ext_lower: &str) -> Option<&'static str> {
    match ext_lower {
        "ppt" | "pptx" | "pptm" | "pps" | "ppsx" | "ppsm" | "pot" | "potx" | "potm" | "odp"
        | "dps" => Some("presentation"),
        "doc" | "docx" | "docm" | "dot" | "dotx" | "rtf" | "odt" | "wps" => Some("document"),
        "xls" | "xlsx" | "xlsm" | "xlsb" | "xlt" | "xltx" | "ods" | "et" => Some("spreadsheet"),
        _ => None,
    }
}

pub fn is_office_extension(ext_lower: &str) -> bool {
    office_category(ext_lower).is_some()
}

pub fn supports_structured_preview(ext_lower: &str) -> bool {
    matches!(
        ext_lower,
        "pptx" | "pptm" | "ppsx" | "ppsm" | "potx" | "potm" | "odp"
            | "docx" | "docm" | "dotx" | "odt" | "rtf"
            | "xlsx" | "xlsm" | "xltx" | "ods"
    )
}

pub fn detect_office_engines() -> OfficeEnginesInfo {
    DETECTED_ENGINES
        .get_or_init(detect_office_engines_uncached)
        .clone()
}

fn detect_office_engines_uncached() -> OfficeEnginesInfo {
    let has_ms_powerpoint = com_prog_id_exists("PowerPoint.Application");
    let has_ms_word = com_prog_id_exists("Word.Application");
    let has_ms_excel = com_prog_id_exists("Excel.Application");

    let wps_ppt_prog_id = ["KWPP.Application", "WPP.Application"]
        .into_iter()
        .find(|p| com_prog_id_exists(p))
        .map(str::to_string);
    let wps_word_prog_id = ["KWPS.Application", "WPS.Application"]
        .into_iter()
        .find(|p| com_prog_id_exists(p))
        .map(str::to_string);
    let wps_excel_prog_id = ["KET.Application", "ET.Application"]
        .into_iter()
        .find(|p| com_prog_id_exists(p))
        .map(str::to_string);

    let libreoffice_path = find_libreoffice_exe();

    OfficeEnginesInfo {
        has_ms_powerpoint,
        has_ms_word,
        has_ms_excel,
        wps_ppt_prog_id,
        wps_word_prog_id,
        wps_excel_prog_id,
        libreoffice_path,
    }
}

#[cfg(windows)]
fn com_prog_id_exists(prog_id: &str) -> bool {
    use windows::core::HSTRING;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, HKEY, HKEY_CLASSES_ROOT, KEY_READ,
    };

    let subkey = HSTRING::from(prog_id);
    let mut handle = HKEY::default();
    let status = unsafe { RegOpenKeyExW(HKEY_CLASSES_ROOT, &subkey, Some(0), KEY_READ, &mut handle) };
    if status.0 == 0 {
        unsafe {
            let _ = RegCloseKey(handle);
        }
        true
    } else {
        false
    }
}

#[cfg(not(windows))]
fn com_prog_id_exists(_prog_id: &str) -> bool {
    false
}

fn find_libreoffice_exe() -> Option<String> {
    let candidates = [
        r"C:\Program Files\LibreOffice\program\soffice.exe",
        r"C:\Program Files (x86)\LibreOffice\program\soffice.exe",
    ];
    for c in candidates {
        if Path::new(c).is_file() {
            return Some(c.to_string());
        }
    }
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            for bin in ["soffice.exe", "soffice.com", "soffice"] {
                let candidate = dir.join(bin);
                if candidate.is_file() {
                    return Some(normalize_windows_path(&candidate.to_string_lossy()));
                }
            }
        }
    }
    None
}

pub fn cache_key_for_file(canonical_path: &Path, size_bytes: u64, modified_ms: u128) -> String {
    let norm = normalize_windows_path(&canonical_path.to_string_lossy()).to_ascii_lowercase();
    let mut hasher = Sha256::new();
    hasher.update(format!("{norm}|{size_bytes}|{modified_ms}|office-pdf-v1").as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(24);
    for byte in &digest[..12] {
        hex.push_str(&format!("{byte:02x}"));
    }
    hex
}

fn modified_ms_of(meta: &fs::Metadata) -> u128 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn file_lock_for_key(key: &str) -> Arc<Mutex<()>> {
    let map = CONVERSION_LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(|e| e.into_inner());
    Arc::clone(
        guard
            .entry(key.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(()))),
    )
}

fn is_valid_pdf_file(path: &Path) -> bool {
    let Ok(mut f) = File::open(path) else {
        return false;
    };
    let Ok(meta) = f.metadata() else {
        return false;
    };
    if meta.len() < 128 {
        return false;
    }
    let mut header = [0u8; 5];
    if f.read_exact(&mut header).is_err() {
        return false;
    }
    &header == b"%PDF-"
}

#[derive(Debug, Clone)]
enum PdfBackend {
    Com { prog_id: String, label: String },
    LibreOffice { exe_path: String },
}

fn candidate_backends(ext_lower: &str, category: &str, engines: &OfficeEnginesInfo) -> Vec<PdfBackend> {
    let mut out = Vec::new();
    let is_wps_native = matches!(ext_lower, "wps" | "et" | "dps");
    let is_odf = matches!(ext_lower, "odt" | "odp" | "ods");

    let push_ms = |v: &mut Vec<PdfBackend>| match category {
        "presentation" if engines.has_ms_powerpoint => v.push(PdfBackend::Com {
            prog_id: "PowerPoint.Application".to_string(),
            label: "Microsoft PowerPoint".to_string(),
        }),
        "document" if engines.has_ms_word => v.push(PdfBackend::Com {
            prog_id: "Word.Application".to_string(),
            label: "Microsoft Word".to_string(),
        }),
        "spreadsheet" if engines.has_ms_excel => v.push(PdfBackend::Com {
            prog_id: "Excel.Application".to_string(),
            label: "Microsoft Excel".to_string(),
        }),
        _ => {}
    };

    let push_wps = |v: &mut Vec<PdfBackend>| match category {
        "presentation" => {
            if let Some(pid) = &engines.wps_ppt_prog_id {
                v.push(PdfBackend::Com {
                    prog_id: pid.clone(),
                    label: "WPS 演示".to_string(),
                });
            }
        }
        "document" => {
            if let Some(pid) = &engines.wps_word_prog_id {
                v.push(PdfBackend::Com {
                    prog_id: pid.clone(),
                    label: "WPS 文字".to_string(),
                });
            }
        }
        "spreadsheet" => {
            if let Some(pid) = &engines.wps_excel_prog_id {
                v.push(PdfBackend::Com {
                    prog_id: pid.clone(),
                    label: "WPS 表格".to_string(),
                });
            }
        }
        _ => {}
    };

    let push_lo = |v: &mut Vec<PdfBackend>| {
        if let Some(exe) = &engines.libreoffice_path {
            v.push(PdfBackend::LibreOffice {
                exe_path: exe.clone(),
            });
        }
    };

    if is_wps_native {
        push_wps(&mut out);
        push_lo(&mut out);
        push_ms(&mut out);
    } else if is_odf {
        push_lo(&mut out);
        push_ms(&mut out);
        push_wps(&mut out);
    } else {
        push_ms(&mut out);
        push_wps(&mut out);
        push_lo(&mut out);
    }

    out
}

pub fn prepare_office_pdf_preview(
    data_dir: &Path,
    file_path: &str,
    force_refresh: bool,
) -> Result<OfficePdfPreviewPayload, String> {
    let normalized_src = normalize_windows_path(file_path);
    let src_path = PathBuf::from(&normalized_src);
    if !src_path.is_file() {
        return Err(format!("办公文档不存在：{normalized_src}"));
    }

    let ext = src_path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let Some(category) = office_category(&ext) else {
        return Err(format!("不支持的办公文档格式：.{ext}"));
    };

    let meta = fs::metadata(&src_path).map_err(|e| format!("读取文档属性失败：{e}"))?;
    let size_bytes = meta.len();
    let modified_ms = modified_ms_of(&meta);
    let canon = fs::canonicalize(&src_path).unwrap_or_else(|_| src_path.clone());
    let key = cache_key_for_file(&canon, size_bytes, modified_ms);

    let cache_dir = data_dir.join("office-cache");
    fs::create_dir_all(&cache_dir).map_err(|e| format!("创建办公预览缓存目录失败：{e}"))?;

    let pdf_path = cache_dir.join(format!("{key}.pdf"));
    let meta_path = cache_dir.join(format!("{key}.meta.json"));

    let lock = file_lock_for_key(&key);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());

    // Fast path: cache hit
    if !force_refresh && is_valid_pdf_file(&pdf_path) {
        let pdf_size = fs::metadata(&pdf_path).map(|m| m.len()).unwrap_or(0);
        let engine = fs::read_to_string(&meta_path)
            .ok()
            .and_then(|s| serde_json::from_str::<CacheMeta>(&s).ok())
            .map(|m| m.engine)
            .unwrap_or_else(|| "本地缓存".to_string());
        return Ok(OfficePdfPreviewPayload {
            source_path: normalized_src,
            pdf_path: normalize_windows_path(&pdf_path.to_string_lossy()),
            pdf_slash_path: to_slash_path(&pdf_path),
            pdf_size_bytes: pdf_size,
            engine,
            from_cache: true,
            conversion_ms: 0,
            category: category.to_string(),
        });
    }

    let engines = detect_office_engines();
    let backends = candidate_backends(&ext, category, &engines);
    if backends.is_empty() {
        return Err(
            "本机未检测到 Microsoft Office、WPS Office 或 LibreOffice，无法生成高清 PDF 版式；请切换到「结构速览」或安装任一办公套件后重试。"
                .to_string(),
        );
    }

    let started = Instant::now();
    let tmp_pdf = cache_dir.join(format!("{key}.tmp.{}.pdf", std::process::id()));
    let pid_file = cache_dir.join(format!("{key}.tmp.{}.pid", std::process::id()));
    let mut errors = Vec::new();
    let mut winning_engine: Option<String> = None;

    for backend in backends {
        let _ = fs::remove_file(&tmp_pdf);
        let _ = fs::remove_file(&pid_file);

        let attempt = match &backend {
            PdfBackend::Com { prog_id, label } => {
                convert_via_windows_com(&normalized_src, &tmp_pdf, &pid_file, category, prog_id)
                    .or_else(|first_err| {
                        // Retry once on an unlocked temporary copy if the original file is exclusively locked by another app
                        if size_bytes <= MAX_TEMP_COPY_BYTES {
                            let tmp_dir = cache_dir.join("tmp");
                            let _ = fs::create_dir_all(&tmp_dir);
                            let tmp_copy =
                                tmp_dir.join(format!("copy-{}-{}.{ext}", std::process::id(), key));
                            if fs::copy(&src_path, &tmp_copy).is_ok() {
                                let copy_str = normalize_windows_path(&tmp_copy.to_string_lossy());
                                let retry = convert_via_windows_com(
                                    &copy_str,
                                    &tmp_pdf,
                                    &pid_file,
                                    category,
                                    prog_id,
                                );
                                let _ = fs::remove_file(&tmp_copy);
                                return retry.map_err(|e2| format!("{first_err}；副本重试失败：{e2}"));
                            }
                        }
                        Err(first_err)
                    })
                    .map(|()| label.clone())
            }
            PdfBackend::LibreOffice { exe_path } => {
                convert_via_libreoffice(exe_path, &normalized_src, &tmp_pdf, &cache_dir)
                    .map(|()| "LibreOffice".to_string())
            }
        };

        let _ = fs::remove_file(&pid_file);

        match attempt {
            Ok(label) if is_valid_pdf_file(&tmp_pdf) => {
                winning_engine = Some(label);
                break;
            }
            Ok(label) => {
                errors.push(format!("{label} 未生成有效 PDF 文件"));
                let _ = fs::remove_file(&tmp_pdf);
            }
            Err(err) => {
                errors.push(err);
                let _ = fs::remove_file(&tmp_pdf);
            }
        }
    }

    let Some(engine_label) = winning_engine else {
        return Err(format!(
            "高清原版渲染失败（{}）",
            errors.join(" | ")
        ));
    };

    if pdf_path.exists() {
        let _ = fs::remove_file(&pdf_path);
    }
    fs::rename(&tmp_pdf, &pdf_path).map_err(|e| format!("写入预览缓存失败：{e}"))?;

    if let Ok(meta_json) = serde_json::to_string(&CacheMeta {
        engine: engine_label.clone(),
    }) {
        let _ = fs::write(&meta_path, meta_json);
    }

    prune_pdf_cache(&cache_dir, &pdf_path);

    let pdf_size = fs::metadata(&pdf_path).map(|m| m.len()).unwrap_or(0);
    Ok(OfficePdfPreviewPayload {
        source_path: normalized_src,
        pdf_path: normalize_windows_path(&pdf_path.to_string_lossy()),
        pdf_slash_path: to_slash_path(&pdf_path),
        pdf_size_bytes: pdf_size,
        engine: engine_label,
        from_cache: false,
        conversion_ms: started.elapsed().as_millis() as u64,
        category: category.to_string(),
    })
}

fn prune_pdf_cache(cache_dir: &Path, keep_path: &Path) {
    let Ok(entries) = fs::read_dir(cache_dir) else {
        return;
    };
    let mut pdfs: Vec<(PathBuf, u64, SystemTime)> = Vec::new();
    let mut total_bytes: u64 = 0;

    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("pdf") {
            continue;
        }
        if let Ok(meta) = entry.metadata() {
            let len = meta.len();
            let modified = meta.modified().unwrap_or(UNIX_EPOCH);
            total_bytes = total_bytes.saturating_add(len);
            pdfs.push((path, len, modified));
        }
    }

    if pdfs.len() <= CACHE_MAX_FILES && total_bytes <= CACHE_MAX_BYTES {
        return;
    }

    // Evict oldest first
    pdfs.sort_by_key(|(_, _, modified)| *modified);
    let mut remaining_count = pdfs.len();
    for (path, len, _) in pdfs {
        if remaining_count <= CACHE_MAX_FILES && total_bytes <= CACHE_MAX_BYTES {
            break;
        }
        if path == keep_path {
            continue;
        }
        let _ = fs::remove_file(&path);
        let meta_file = path.with_extension("meta.json");
        let _ = fs::remove_file(&meta_file);
        remaining_count = remaining_count.saturating_sub(1);
        total_bytes = total_bytes.saturating_sub(len);
    }
}

#[cfg(windows)]
fn convert_via_windows_com(
    src_path: &str,
    dst_pdf: &Path,
    pid_file: &Path,
    category: &str,
    prog_id: &str,
) -> Result<(), String> {
    use std::os::windows::process::CommandExt;

    // Native Win32 STA IDispatch via Windows Script Host (cscript.exe) avoids .NET CLR COM RCW
    // marshaling deadlocks on Windows 11 ARM64 emulation and starts in ~15 ms with full Unicode env support.
    const VBS_SCRIPT: &str = r#"Option Explicit

Function GetProcessIdSet(names)
  Dim dict, svc, item, nm, query, parts, i
  Set dict = CreateObject("Scripting.Dictionary")
  On Error Resume Next
  Set svc = GetObject("winmgmts:\\.\root\cimv2")
  If Not svc Is Nothing Then
    parts = ""
    For i = 0 To UBound(names)
      If i > 0 Then parts = parts & " OR "
      parts = parts & "Name='" & names(i) & "'"
    Next
    query = "SELECT ProcessId FROM Win32_Process WHERE " & parts
    For Each item In svc.ExecQuery(query)
      dict(CStr(item.ProcessId)) = True
    Next
  End If
  On Error GoTo 0
  Set GetProcessIdSet = dict
End Function

Sub RecordAddedPids(pidFile, names, beforeDict)
  If Len(pidFile) = 0 Then Exit Sub
  Dim afterDict, k, added, fso, ts
  Set afterDict = GetProcessIdSet(names)
  added = ""
  For Each k In afterDict.Keys
    If Not beforeDict.Exists(k) Then
      If Len(added) > 0 Then added = added & ","
      added = added & k
    End If
  Next
  If Len(added) > 0 Then
    On Error Resume Next
    Set fso = CreateObject("Scripting.FileSystemObject")
    Set ts = fso.CreateTextFile(pidFile, True, False)
    ts.Write added
    ts.Close
    On Error GoTo 0
  End If
End Sub

Dim sh, env, src, dst, cat, progId, pidFile
Set sh = CreateObject("WScript.Shell")
Set env = sh.Environment("PROCESS")
src = env("PRISM_OFFICE_SRC")
dst = env("PRISM_OFFICE_DST")
cat = env("PRISM_OFFICE_CAT")
progId = env("PRISM_OFFICE_PROGID")
pidFile = env("PRISM_OFFICE_PIDFILE")

Dim fso, normSrc
Set fso = CreateObject("Scripting.FileSystemObject")
normSrc = LCase(fso.GetAbsolutePathName(src))

Dim app, doc, errNum, errDesc
Set app = Nothing
Set doc = Nothing
errNum = 0
errDesc = ""

If cat = "presentation" Then
  Dim pptNames, beforePpt, wasRunning, openedByUs, existing, exPath
  pptNames = Array("POWERPNT.EXE", "wpp.exe")
  Set beforePpt = GetProcessIdSet(pptNames)
  wasRunning = (beforePpt.Count > 0)

  On Error Resume Next
  Set app = CreateObject(progId)
  If Err.Number <> 0 Then
    errNum = Err.Number : errDesc = "CreateObject(" & progId & "): " & Err.Description
    Err.Clear
  Else
    If Not wasRunning Then RecordAddedPids pidFile, pptNames, beforePpt
    openedByUs = True
    For Each existing In app.Presentations
      exPath = ""
      exPath = LCase(fso.GetAbsolutePathName(CStr(existing.FullName)))
      If Err.Number = 0 And exPath = normSrc Then
        Set doc = existing
        openedByUs = False
        Exit For
      End If
      Err.Clear
    Next
    If doc Is Nothing Then
      ' Open(FileName, ReadOnly=-1, Untitled=0, WithWindow=0)
      Set doc = app.Presentations.Open(src, -1, 0, 0)
      If Err.Number <> 0 Then
        errNum = Err.Number : errDesc = "Presentations.Open: " & Err.Description
        Err.Clear
      End If
    End If
    If errNum = 0 And Not doc Is Nothing Then
      ' ppFixedFormatTypePDF = 2, ppFixedFormatIntentScreen = 1
      doc.ExportAsFixedFormat dst, 2, 1
      If Err.Number <> 0 Then
        Err.Clear
        ' Fallback: ppSaveAsPDF = 32
        doc.SaveAs dst, 32
        If Err.Number <> 0 Then
          errNum = Err.Number : errDesc = "Presentation export failed: " & Err.Description
          Err.Clear
        End If
      End If
    End If
    If openedByUs And Not doc Is Nothing Then doc.Close
    Err.Clear
    If Not wasRunning Then
      If app.Presentations.Count = 0 Then app.Quit
    End If
    Err.Clear
  End If
  On Error GoTo 0

ElseIf cat = "document" Then
  Dim wordNames, beforeWord
  wordNames = Array("WINWORD.EXE", "wps.exe")
  Set beforeWord = GetProcessIdSet(wordNames)

  On Error Resume Next
  Set app = CreateObject(progId)
  If Err.Number <> 0 Then
    errNum = Err.Number : errDesc = "CreateObject(" & progId & "): " & Err.Description
    Err.Clear
  Else
    RecordAddedPids pidFile, wordNames, beforeWord
    app.Visible = False : Err.Clear
    app.DisplayAlerts = 0 : Err.Clear
    app.AutomationSecurity = 3 : Err.Clear
    app.ScreenUpdating = False : Err.Clear
    app.Options.UpdateFieldsAtPrint = False : Err.Clear
    app.Options.UpdateLinksAtPrint = False : Err.Clear

    Set doc = app.Documents.Open(src, False, True, False)
    If Err.Number <> 0 Then
      errNum = Err.Number : errDesc = "Documents.Open: " & Err.Description
      Err.Clear
    End If
    If errNum = 0 And Not doc Is Nothing Then
      ' wdExportFormatPDF=17, OptimizeFor=1(OnScreen), CreateBookmarks=1(Heading), DocStructureTags=False, BitmapMissingFonts=False
      doc.ExportAsFixedFormat dst, 17, False, 1, 0, 1, 1, 0, False, False, 1, False, False, False
      If Err.Number <> 0 Then
        Err.Clear
        doc.ExportAsFixedFormat dst, 17
        If Err.Number <> 0 Then
          Err.Clear
          doc.SaveAs2 dst, 17
          If Err.Number <> 0 Then
            errNum = Err.Number : errDesc = "Word export failed: " & Err.Description
            Err.Clear
          End If
        End If
      End If
    End If
    If Not doc Is Nothing Then doc.Close 0
    Err.Clear
    app.Quit 0
    Err.Clear
  End If
  On Error GoTo 0

ElseIf cat = "spreadsheet" Then
  Dim xlNames, beforeXl, ws
  xlNames = Array("EXCEL.EXE", "et.exe")
  Set beforeXl = GetProcessIdSet(xlNames)

  On Error Resume Next
  Set app = CreateObject(progId)
  If Err.Number <> 0 Then
    errNum = Err.Number : errDesc = "CreateObject(" & progId & "): " & Err.Description
    Err.Clear
  Else
    RecordAddedPids pidFile, xlNames, beforeXl
    app.Visible = False : Err.Clear
    app.DisplayAlerts = False : Err.Clear
    app.ScreenUpdating = False : Err.Clear
    app.AskToUpdateLinks = False : Err.Clear
    app.AutomationSecurity = 3 : Err.Clear

    Set doc = app.Workbooks.Open(src, 0, True)
    If Err.Number <> 0 Then
      errNum = Err.Number : errDesc = "Workbooks.Open: " & Err.Description
      Err.Clear
    End If
    If errNum = 0 And Not doc Is Nothing Then
      For Each ws In doc.Worksheets
        If ws.Visible = -1 Then
          If ws.UsedRange.Columns.Count > 6 Then
            ws.PageSetup.Orientation = 2
            ws.PageSetup.Zoom = False
            ws.PageSetup.FitToPagesWide = 1
            ws.PageSetup.FitToPagesTall = False
          End If
        End If
        Err.Clear
      Next
      ' xlTypePDF = 0, xlQualityStandard = 0
      doc.ExportAsFixedFormat 0, dst, 0, True, False
      If Err.Number <> 0 Then
        Err.Clear
        doc.ExportAsFixedFormat 0, dst
        If Err.Number <> 0 Then
          errNum = Err.Number : errDesc = "Excel export failed: " & Err.Description
          Err.Clear
        End If
      End If
    End If
    If Not doc Is Nothing Then doc.Close False
    Err.Clear
    app.Quit
    Err.Clear
  End If
  On Error GoTo 0

Else
  errNum = 1
  errDesc = "Unsupported category: " & cat
End If

If errNum <> 0 Then
  WScript.StdErr.WriteLine errDesc
  WScript.Quit 1
End If
WScript.Quit 0
"#;

    let script_path = dst_pdf
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join("prism-office-export-v1.vbs");
    // Write script atomically once (or refresh if missing/changed)
    let needs_write = fs::read_to_string(&script_path)
        .map(|existing| existing != VBS_SCRIPT)
        .unwrap_or(true);
    if needs_write {
        let tmp_script = script_path.with_extension(format!("vbs.tmp.{}", std::process::id()));
        fs::write(&tmp_script, VBS_SCRIPT.as_bytes())
            .map_err(|e| format!("无法写入 Office 导出脚本：{e}"))?;
        let _ = fs::rename(&tmp_script, &script_path).or_else(|_| {
            let r = fs::copy(&tmp_script, &script_path).map(|_| ());
            let _ = fs::remove_file(&tmp_script);
            r
        });
    }

    let dst_str = normalize_windows_path(&dst_pdf.to_string_lossy());
    let pid_str = normalize_windows_path(&pid_file.to_string_lossy());

    let mut child = Command::new("cscript.exe")
        .args(["//NoLogo", "//B"])
        .arg(&script_path)
        .env("PRISM_OFFICE_SRC", src_path)
        .env("PRISM_OFFICE_DST", &dst_str)
        .env("PRISM_OFFICE_CAT", category)
        .env("PRISM_OFFICE_PROGID", prog_id)
        .env("PRISM_OFFICE_PIDFILE", &pid_str)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
        .spawn()
        .map_err(|e| format!("无法启动本地 Office 转换辅助进程：{e}"))?;

    let deadline = Instant::now() + Duration::from_secs(COM_TIMEOUT_SECS);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let output = child
                    .wait_with_output()
                    .map_err(|e| format!("读取转换进程输出失败：{e}"))?;
                if status.success() {
                    return Ok(());
                }
                let stderr = decode_windows_output(&output.stderr).trim().to_string();
                let stdout = decode_windows_output(&output.stdout).trim().to_string();
                let detail = if !stderr.is_empty() { stderr } else { stdout };
                return Err(format!("{prog_id} 导出失败：{detail}"));
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    kill_recorded_office_pids(pid_file);
                    return Err(format!(
                        "{prog_id} 渲染超时（超过 {COM_TIMEOUT_SECS} 秒），已安全终止后台任务"
                    ));
                }
                std::thread::sleep(Duration::from_millis(120));
            }
            Err(e) => {
                let _ = child.kill();
                kill_recorded_office_pids(pid_file);
                return Err(format!("等待 {prog_id} 转换失败：{e}"));
            }
        }
    }
}

#[cfg(windows)]
fn decode_windows_output(bytes: &[u8]) -> String {
    if let Ok(utf8) = std::str::from_utf8(bytes) {
        return utf8.to_string();
    }
    let (decoded, _, _) = encoding_rs::GBK.decode(bytes);
    decoded.into_owned()
}

#[cfg(windows)]
fn kill_recorded_office_pids(pid_file: &Path) {
    use std::os::windows::process::CommandExt;
    let Ok(raw) = fs::read_to_string(pid_file) else {
        return;
    };
    for part in raw.split(',') {
        if let Ok(pid) = part.trim().parse::<u32>() {
            let _ = Command::new("taskkill.exe")
                .args(["/PID", &pid.to_string(), "/F"])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(0x0800_0000)
                .status();
        }
    }
}

#[cfg(not(windows))]
fn convert_via_windows_com(
    _src_path: &str,
    _dst_pdf: &Path,
    _pid_file: &Path,
    _category: &str,
    prog_id: &str,
) -> Result<(), String> {
    Err(format!("非 Windows 平台不支持 COM 引擎 {prog_id}"))
}

fn convert_via_libreoffice(
    soffice_exe: &str,
    src_path: &str,
    dst_pdf: &Path,
    cache_dir: &Path,
) -> Result<(), String> {
    let run_id = format!("lo-{}-{}", std::process::id(), uuid::Uuid::new_v4().simple());
    let out_dir = cache_dir.join(&run_id);
    let profile_dir = out_dir.join("profile");
    fs::create_dir_all(&profile_dir).map_err(|e| format!("创建 LibreOffice 临时目录失败：{e}"))?;

    let profile_url = format!("file:///{}", to_slash_path(&profile_dir).trim_start_matches('/'));
    let mut cmd = Command::new(soffice_exe);
    cmd.args([
        "--headless",
        "--nologo",
        "--nodefault",
        "--norestore",
        "--nolockcheck",
        &format!("-env:UserInstallation={profile_url}"),
        "--convert-to",
        "pdf",
        "--outdir",
    ])
    .arg(&out_dir)
    .arg(src_path)
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("无法启动 LibreOffice：{e}"))?;

    let deadline = Instant::now() + Duration::from_secs(COM_TIMEOUT_SECS);
    let result = loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let output = child
                    .wait_with_output()
                    .map_err(|e| format!("读取 LibreOffice 输出失败：{e}"))?;
                if !status.success() {
                    let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
                    break Err(format!("LibreOffice 转换失败：{err}"));
                }
                let generated = fs::read_dir(&out_dir)
                    .ok()
                    .and_then(|rd| {
                        rd.flatten()
                            .map(|e| e.path())
                            .find(|p| p.extension().and_then(|e| e.to_str()) == Some("pdf"))
                    });
                match generated {
                    Some(pdf) => {
                        if dst_pdf.exists() {
                            let _ = fs::remove_file(dst_pdf);
                        }
                        break fs::rename(&pdf, dst_pdf)
                            .or_else(|_| fs::copy(&pdf, dst_pdf).map(|_| ()))
                            .map_err(|e| format!("移动 LibreOffice PDF 失败：{e}"));
                    }
                    None => break Err("LibreOffice 未输出 PDF 文件".to_string()),
                }
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break Err("LibreOffice 转换超时".to_string());
                }
                std::thread::sleep(Duration::from_millis(120));
            }
            Err(e) => {
                let _ = child.kill();
                break Err(format!("等待 LibreOffice 进程失败：{e}"));
            }
        }
    };

    let _ = fs::remove_dir_all(&out_dir);
    result
}

// ============================================================================
// Pure-Rust Zero-Dependency Structured Office Preview (XLSX / PPTX / DOCX / ODF / RTF)
// ============================================================================

pub fn read_office_structured_preview(
    data_dir: &Path,
    file_path: &str,
) -> Result<OfficeStructuredPreview, String> {
    let normalized_src = normalize_windows_path(file_path);
    let src_path = PathBuf::from(&normalized_src);
    if !src_path.is_file() {
        return Err(format!("办公文档不存在：{normalized_src}"));
    }

    let ext = src_path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let Some(category) = office_category(&ext) else {
        return Err(format!("不支持的办公文档格式：.{ext}"));
    };

    let meta = fs::metadata(&src_path).map_err(|e| format!("读取文档属性失败：{e}"))?;
    let canon = fs::canonicalize(&src_path).unwrap_or_else(|_| src_path.clone());
    let doc_key = cache_key_for_file(&canon, meta.len(), modified_ms_of(&meta));
    let media_dir = data_dir.join("office-cache").join("media").join(&doc_key);

    let title_fallback = src_path
        .file_stem()
        .and_then(|s| s.to_str())
        .map(str::to_string);

    match ext.as_str() {
        "xlsx" | "xlsm" | "xltx" => parse_xlsx_preview(&src_path, &normalized_src, &ext, title_fallback),
        "ods" => parse_ods_preview(&src_path, &normalized_src, &ext, title_fallback),
        "pptx" | "pptm" | "ppsx" | "ppsm" | "potx" | "potm" => {
            parse_pptx_preview(&src_path, &normalized_src, &ext, title_fallback, &media_dir)
        }
        "odp" => parse_odp_preview(&src_path, &normalized_src, &ext, title_fallback),
        "docx" | "docm" | "dotx" => {
            parse_docx_preview(&src_path, &normalized_src, &ext, title_fallback, &media_dir)
        }
        "odt" => parse_odt_preview(&src_path, &normalized_src, &ext, title_fallback),
        "rtf" => parse_rtf_preview(&src_path, &normalized_src, &ext, title_fallback),
        _ => Ok(OfficeStructuredPreview {
            source_path: normalized_src,
            extension: ext.clone(),
            category: category.to_string(),
            title: title_fallback,
            slides: Vec::new(),
            blocks: Vec::new(),
            sheets: Vec::new(),
            warnings: vec![format!(
                ".{ext} 属于二进制旧版/专有办公格式，请使用「高清原版 (PDF)」视图进行完整预览。"
            )],
            truncated: false,
        }),
    }
}

fn open_zip(path: &Path) -> Result<ZipArchive<File>, String> {
    let file = File::open(path).map_err(|e| format!("无法打开办公文档：{e}"))?;
    ZipArchive::new(file).map_err(|e| format!("文件不是有效的 OpenXML/ODF 压缩文档：{e}"))
}

fn read_zip_text(archive: &mut ZipArchive<File>, entry_name: &str) -> Option<String> {
    let entry = archive.by_name(entry_name).ok()?;
    if entry.size() > MAX_XML_ENTRY_BYTES {
        return None;
    }
    let mut buf = Vec::with_capacity(entry.size().min(1024 * 1024) as usize);
    let mut limited = entry.take(MAX_XML_ENTRY_BYTES);
    limited.read_to_end(&mut buf).ok()?;
    Some(String::from_utf8_lossy(&buf).into_owned())
}

fn extract_media_entry(
    archive: &mut ZipArchive<File>,
    zip_path: &str,
    media_dir: &Path,
    extracted_count: &mut usize,
) -> Option<String> {
    if *extracted_count >= MAX_MEDIA_FILES_PER_DOC {
        return None;
    }
    let ext = Path::new(zip_path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if !matches!(
        ext.as_str(),
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "svg"
    ) {
        return None;
    }
    let file_name = Path::new(zip_path)
        .file_name()
        .and_then(|n| n.to_str())?
        .to_string();
    let dst = media_dir.join(&file_name);
    if dst.is_file() {
        *extracted_count += 1;
        return Some(normalize_windows_path(&dst.to_string_lossy()));
    }
    let mut entry = archive.by_name(zip_path).ok()?;
    if entry.size() == 0 || entry.size() > MAX_SINGLE_MEDIA_BYTES {
        return None;
    }
    fs::create_dir_all(media_dir).ok()?;
    let mut bytes = Vec::with_capacity(entry.size() as usize);
    entry.read_to_end(&mut bytes).ok()?;
    fs::write(&dst, &bytes).ok()?;
    *extracted_count += 1;
    Some(normalize_windows_path(&dst.to_string_lossy()))
}

// ── XLSX Parser ─────────────────────────────────────────────────────────────

fn parse_xlsx_preview(
    src_path: &Path,
    normalized_src: &str,
    ext: &str,
    title: Option<String>,
) -> Result<OfficeStructuredPreview, String> {
    let mut archive = open_zip(src_path)?;
    let shared_strings = read_zip_text(&mut archive, "xl/sharedStrings.xml")
        .map(|xml| parse_xlsx_shared_strings(&xml))
        .unwrap_or_default();

    let workbook_xml = read_zip_text(&mut archive, "xl/workbook.xml")
        .ok_or_else(|| "缺少 xl/workbook.xml，无法解析工作簿结构".to_string())?;
    let rels_map = read_zip_text(&mut archive, "xl/_rels/workbook.xml.rels")
        .map(|xml| parse_rels_map(&xml))
        .unwrap_or_default();

    let mut sheet_entries: Vec<(String, String)> = Vec::new();
    for tag in iter_open_tags(&workbook_xml, "sheet") {
        let name = xml_attr(&tag.attrs, "name").unwrap_or_else(|| format!("Sheet{}", sheet_entries.len() + 1));
        let rid = xml_attr(&tag.attrs, "r:id").or_else(|| xml_attr(&tag.attrs, "id"));
        if let Some(target) = rid.and_then(|id| rels_map.get(&id)) {
            let resolved = resolve_zip_rel_path("xl", target);
            sheet_entries.push((name, resolved));
        }
    }

    // Fallback: discover xl/worksheets/sheet*.xml directly
    if sheet_entries.is_empty() {
        let mut names: Vec<String> = (0..archive.len())
            .filter_map(|i| archive.by_index(i).ok().map(|f| f.name().to_string()))
            .filter(|n| n.starts_with("xl/worksheets/sheet") && n.ends_with(".xml"))
            .collect();
        names.sort_by_key(|n| extract_trailing_number(n));
        for (idx, path) in names.into_iter().enumerate() {
            sheet_entries.push((format!("Sheet{}", idx + 1), path));
        }
    }

    let mut sheets = Vec::new();
    let mut any_truncated = false;
    let mut warnings = Vec::new();

    for (sheet_name, zip_entry_path) in sheet_entries {
        if let Some(sheet_xml) = read_zip_text(&mut archive, &zip_entry_path) {
            let sheet = parse_xlsx_worksheet(&sheet_name, &sheet_xml, &shared_strings);
            if sheet.truncated {
                any_truncated = true;
            }
            sheets.push(sheet);
        } else {
            warnings.push(format!("工作表「{sheet_name}」体积过大或不可读取，建议切换至高清 PDF 视图。"));
        }
    }

    Ok(OfficeStructuredPreview {
        source_path: normalized_src.to_string(),
        extension: ext.to_string(),
        category: "spreadsheet".to_string(),
        title,
        slides: Vec::new(),
        blocks: Vec::new(),
        sheets,
        warnings,
        truncated: any_truncated,
    })
}

fn parse_xlsx_shared_strings(xml: &str) -> Vec<String> {
    let mut out = Vec::new();
    for inner in iter_element_inners(xml, "si") {
        let text = collect_tag_texts(inner, &["t"]);
        out.push(text);
    }
    out
}

fn parse_xlsx_worksheet(name: &str, xml: &str, shared_strings: &[String]) -> OfficeSheetData {
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut total_rows: usize = 0;
    let mut total_cols: usize = 0;
    let mut truncated = false;

    for row_elem in iter_elements(xml, "row") {
        total_rows += 1;
        if rows.len() >= MAX_SHEET_ROWS {
            truncated = true;
            continue;
        }
        let mut cells: Vec<String> = Vec::new();
        let mut auto_col: usize = 0;

        for cell in iter_elements(row_elem.inner, "c") {
            let cell_ref = xml_attr(&cell.attrs, "r");
            let col_idx = cell_ref
                .as_deref()
                .and_then(parse_xlsx_col_index)
                .unwrap_or(auto_col);
            auto_col = col_idx + 1;
            total_cols = total_cols.max(col_idx + 1);

            if col_idx >= MAX_SHEET_COLS {
                truncated = true;
                continue;
            }

            let cell_type = xml_attr(&cell.attrs, "t").unwrap_or_default();
            let value = match cell_type.as_str() {
                "s" => {
                    let raw = first_element_text(cell.inner, "v").unwrap_or_default();
                    raw.trim()
                        .parse::<usize>()
                        .ok()
                        .and_then(|idx| shared_strings.get(idx))
                        .cloned()
                        .unwrap_or_default()
                }
                "inlineStr" => collect_tag_texts(cell.inner, &["t"]),
                "b" => {
                    let raw = first_element_text(cell.inner, "v").unwrap_or_default();
                    if raw.trim() == "1" {
                        "TRUE".to_string()
                    } else {
                        "FALSE".to_string()
                    }
                }
                _ => first_element_text(cell.inner, "v")
                    .map(|s| unescape_xml(&s))
                    .unwrap_or_default(),
            };

            if cells.len() <= col_idx {
                cells.resize(col_idx + 1, String::new());
            }
            cells[col_idx] = value;
        }

        // Trim trailing empty cells on this row
        while cells.last().is_some_and(|s| s.is_empty()) {
            cells.pop();
        }
        rows.push(cells);
    }

    // Trim trailing completely empty rows
    while rows.last().is_some_and(|r| r.is_empty()) {
        rows.pop();
    }

    let capped_cols = total_cols.min(MAX_SHEET_COLS);
    for row in &mut rows {
        if row.len() < capped_cols {
            row.resize(capped_cols, String::new());
        }
    }

    OfficeSheetData {
        name: name.to_string(),
        total_rows,
        total_cols,
        rows,
        truncated,
    }
}

// ── ODS Parser ──────────────────────────────────────────────────────────────

fn parse_ods_preview(
    src_path: &Path,
    normalized_src: &str,
    ext: &str,
    title: Option<String>,
) -> Result<OfficeStructuredPreview, String> {
    let mut archive = open_zip(src_path)?;
    let content_xml = read_zip_text(&mut archive, "content.xml")
        .ok_or_else(|| "缺少 content.xml，无法解析 ODS 表格".to_string())?;

    let mut sheets = Vec::new();
    let mut any_truncated = false;

    for table in iter_elements(&content_xml, "table:table") {
        let name = xml_attr(&table.attrs, "table:name")
            .unwrap_or_else(|| format!("Sheet{}", sheets.len() + 1));
        let mut rows: Vec<Vec<String>> = Vec::new();
        let mut total_rows = 0usize;
        let mut total_cols = 0usize;
        let mut truncated = false;

        for row_el in iter_elements(table.inner, "table:table-row") {
            let row_repeat = xml_attr(&row_el.attrs, "table:number-rows-repeated")
                .and_then(|s| s.parse::<usize>().ok())
                .unwrap_or(1)
                .min(200);
            let mut cells = Vec::new();
            for cell in iter_elements(row_el.inner, "table:table-cell") {
                let col_repeat = xml_attr(&cell.attrs, "table:number-columns-repeated")
                    .and_then(|s| s.parse::<usize>().ok())
                    .unwrap_or(1);
                let text = collect_tag_texts(cell.inner, &["text:p", "text:span"]);
                if text.is_empty() && col_repeat > 64 {
                    break;
                }
                let count = col_repeat.min(MAX_SHEET_COLS.saturating_sub(cells.len()));
                for _ in 0..count {
                    cells.push(text.clone());
                }
                if cells.len() >= MAX_SHEET_COLS {
                    truncated = true;
                    break;
                }
            }
            while cells.last().is_some_and(|c| c.is_empty()) {
                cells.pop();
            }
            if cells.is_empty() && row_repeat > 16 {
                continue;
            }
            total_cols = total_cols.max(cells.len());
            for _ in 0..row_repeat {
                total_rows += 1;
                if rows.len() < MAX_SHEET_ROWS {
                    rows.push(cells.clone());
                } else {
                    truncated = true;
                }
            }
        }
        while rows.last().is_some_and(|r| r.is_empty()) {
            rows.pop();
        }
        let width = total_cols.min(MAX_SHEET_COLS);
        for r in &mut rows {
            if r.len() < width {
                r.resize(width, String::new());
            }
        }
        if truncated {
            any_truncated = true;
        }
        sheets.push(OfficeSheetData {
            name,
            total_rows,
            total_cols,
            rows,
            truncated,
        });
    }

    Ok(OfficeStructuredPreview {
        source_path: normalized_src.to_string(),
        extension: ext.to_string(),
        category: "spreadsheet".to_string(),
        title,
        slides: Vec::new(),
        blocks: Vec::new(),
        sheets,
        warnings: Vec::new(),
        truncated: any_truncated,
    })
}

// ── PPTX Parser ─────────────────────────────────────────────────────────────

fn parse_pptx_preview(
    src_path: &Path,
    normalized_src: &str,
    ext: &str,
    title: Option<String>,
    media_dir: &Path,
) -> Result<OfficeStructuredPreview, String> {
    let mut archive = open_zip(src_path)?;

    // Resolve exact slide order from presentation.xml + presentation.xml.rels
    let mut slide_paths: Vec<String> = Vec::new();
    if let (Some(pres_xml), Some(rels_xml)) = (
        read_zip_text(&mut archive, "ppt/presentation.xml"),
        read_zip_text(&mut archive, "ppt/_rels/presentation.xml.rels"),
    ) {
        let rels = parse_rels_map(&rels_xml);
        for tag in iter_open_tags(&pres_xml, "p:sldId") {
            if let Some(rid) = xml_attr(&tag.attrs, "r:id").or_else(|| xml_attr(&tag.attrs, "id")) {
                if let Some(target) = rels.get(&rid) {
                    slide_paths.push(resolve_zip_rel_path("ppt", target));
                }
            }
        }
    }

    if slide_paths.is_empty() {
        let mut names: Vec<String> = (0..archive.len())
            .filter_map(|i| archive.by_index(i).ok().map(|f| f.name().to_string()))
            .filter(|n| n.starts_with("ppt/slides/slide") && n.ends_with(".xml"))
            .collect();
        names.sort_by_key(|n| extract_trailing_number(n));
        slide_paths = names;
    }

    let truncated = slide_paths.len() > MAX_SLIDES;
    let mut slides = Vec::new();
    let mut extracted_media_count = 0usize;

    for (idx, slide_zip_path) in slide_paths.into_iter().take(MAX_SLIDES).enumerate() {
        let Some(slide_xml) = read_zip_text(&mut archive, &slide_zip_path) else {
            continue;
        };

        let mut slide_title = String::new();
        let mut paragraphs = Vec::new();

        for sp in iter_elements(&slide_xml, "p:sp") {
            let is_title_ph = sp.inner.contains("type=\"title\"")
                || sp.inner.contains("type=\"ctrTitle\"")
                || sp.inner.contains("type='title'")
                || sp.inner.contains("type='ctrTitle'");

            let mut shape_lines = Vec::new();
            for p_inner in iter_element_inners(sp.inner, "a:p") {
                let line = collect_tag_texts(p_inner, &["a:t"]).trim().to_string();
                if !line.is_empty() {
                    shape_lines.push(line);
                }
            }
            if shape_lines.is_empty() {
                continue;
            }
            if is_title_ph && slide_title.is_empty() {
                slide_title = shape_lines.join(" ");
            } else {
                paragraphs.extend(shape_lines);
            }
        }

        // Tables inside slides
        let mut tables = Vec::new();
        for tbl_inner in iter_element_inners(&slide_xml, "a:tbl") {
            let mut rows = Vec::new();
            for tr_inner in iter_element_inners(tbl_inner, "a:tr") {
                let mut cells = Vec::new();
                for tc_inner in iter_element_inners(tr_inner, "a:tc") {
                    let cell_text = iter_element_inners(tc_inner, "a:p")
                        .map(|p| collect_tag_texts(p, &["a:t"]).trim().to_string())
                        .filter(|s| !s.is_empty())
                        .collect::<Vec<_>>()
                        .join("\n");
                    cells.push(cell_text);
                }
                if !cells.is_empty() {
                    rows.push(cells);
                }
            }
            if !rows.is_empty() {
                tables.push(rows);
            }
        }

        if slide_title.is_empty() && !paragraphs.is_empty() {
            let candidate = paragraphs[0].clone();
            if candidate.chars().count() <= 80 {
                slide_title = candidate;
                paragraphs.remove(0);
            }
        }
        if slide_title.is_empty() {
            slide_title = format!("第 {} 页", idx + 1);
        }

        // Parse slide rels for speaker notes & embedded images
        let slide_file_name = Path::new(&slide_zip_path)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("");
        let rels_zip_path = format!("ppt/slides/_rels/{slide_file_name}.rels");
        let mut notes = String::new();
        let mut images = Vec::new();
        let mut seen_media = HashSet::new();

        if let Some(rels_xml) = read_zip_text(&mut archive, &rels_zip_path) {
            let rels = parse_rels_map(&rels_xml);
            for target in rels.values() {
                let resolved = resolve_zip_rel_path("ppt/slides", target);
                if resolved.contains("notesSlides/") && resolved.ends_with(".xml") {
                    if let Some(notes_xml) = read_zip_text(&mut archive, &resolved) {
                        let note_lines: Vec<String> = iter_element_inners(&notes_xml, "a:p")
                            .map(|p| collect_tag_texts(p, &["a:t"]).trim().to_string())
                            .filter(|s| !s.is_empty())
                            .collect();
                        notes = note_lines.join("\n");
                    }
                } else if resolved.contains("media/") && seen_media.insert(resolved.clone()) {
                    if let Some(local_img) = extract_media_entry(
                        &mut archive,
                        &resolved,
                        media_dir,
                        &mut extracted_media_count,
                    ) {
                        images.push(local_img);
                    }
                }
            }
        }

        slides.push(OfficeSlideItem {
            index: idx + 1,
            title: slide_title,
            paragraphs,
            tables,
            notes,
            images,
        });
    }

    Ok(OfficeStructuredPreview {
        source_path: normalized_src.to_string(),
        extension: ext.to_string(),
        category: "presentation".to_string(),
        title,
        slides,
        blocks: Vec::new(),
        sheets: Vec::new(),
        warnings: Vec::new(),
        truncated,
    })
}

fn parse_odp_preview(
    src_path: &Path,
    normalized_src: &str,
    ext: &str,
    title: Option<String>,
) -> Result<OfficeStructuredPreview, String> {
    let mut archive = open_zip(src_path)?;
    let content_xml = read_zip_text(&mut archive, "content.xml")
        .ok_or_else(|| "缺少 content.xml，无法解析 ODP 演示文稿".to_string())?;
    let mut slides = Vec::new();
    let mut truncated = false;

    for (idx, page) in iter_elements(&content_xml, "draw:page").enumerate() {
        if slides.len() >= MAX_SLIDES {
            truncated = true;
            break;
        }
        let mut paragraphs: Vec<String> = iter_element_inners(page.inner, "text:p")
            .map(|p| strip_xml_tags(p).trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        let slide_title = if !paragraphs.is_empty() && paragraphs[0].chars().count() <= 80 {
            paragraphs.remove(0)
        } else {
            xml_attr(&page.attrs, "draw:name").unwrap_or_else(|| format!("第 {} 页", idx + 1))
        };
        slides.push(OfficeSlideItem {
            index: idx + 1,
            title: slide_title,
            paragraphs,
            tables: Vec::new(),
            notes: String::new(),
            images: Vec::new(),
        });
    }

    Ok(OfficeStructuredPreview {
        source_path: normalized_src.to_string(),
        extension: ext.to_string(),
        category: "presentation".to_string(),
        title,
        slides,
        blocks: Vec::new(),
        sheets: Vec::new(),
        warnings: Vec::new(),
        truncated,
    })
}

// ── DOCX / ODT / RTF Parsers ────────────────────────────────────────────────

fn parse_docx_preview(
    src_path: &Path,
    normalized_src: &str,
    ext: &str,
    title: Option<String>,
    media_dir: &Path,
) -> Result<OfficeStructuredPreview, String> {
    let mut archive = open_zip(src_path)?;
    let doc_xml = read_zip_text(&mut archive, "word/document.xml")
        .ok_or_else(|| "缺少 word/document.xml，无法解析 Word 文档".to_string())?;
    let rels_map = read_zip_text(&mut archive, "word/_rels/document.xml.rels")
        .map(|xml| parse_rels_map(&xml))
        .unwrap_or_default();

    let body = iter_element_inners(&doc_xml, "w:body").next().unwrap_or(&doc_xml);
    let mut blocks = Vec::new();
    let mut truncated = false;
    let mut extracted_media_count = 0usize;

    let mut pos = 0usize;
    let bytes = body.as_bytes();
    while pos < bytes.len() {
        let Some(rel_lt) = body[pos..].find('<') else {
            break;
        };
        pos += rel_lt;

        if body[pos..].starts_with("<w:p") && is_tag_boundary(body, pos + 4) {
            if let Some((elem, next_pos)) = consume_element(body, pos, "w:p") {
                pos = next_pos;
                if blocks.len() >= MAX_DOC_BLOCKS {
                    truncated = true;
                    break;
                }
                // Check embedded images inside paragraph
                for blip in iter_open_tags(elem.inner, "a:blip") {
                    if let Some(rid) = xml_attr(&blip.attrs, "r:embed") {
                        if let Some(target) = rels_map.get(&rid) {
                            let resolved = resolve_zip_rel_path("word", target);
                            if let Some(local_img) = extract_media_entry(
                                &mut archive,
                                &resolved,
                                media_dir,
                                &mut extracted_media_count,
                            ) {
                                blocks.push(OfficeDocBlock {
                                    kind: "image".to_string(),
                                    level: None,
                                    text: None,
                                    rows: None,
                                    image_path: Some(local_img),
                                });
                            }
                        }
                    }
                }
                let text = collect_docx_paragraph_text(elem.inner);
                if !text.is_empty() {
                    let heading_level = detect_docx_heading_level(elem.inner);
                    if let Some(lvl) = heading_level {
                        blocks.push(OfficeDocBlock {
                            kind: "heading".to_string(),
                            level: Some(lvl),
                            text: Some(text),
                            rows: None,
                            image_path: None,
                        });
                    } else {
                        blocks.push(OfficeDocBlock {
                            kind: "paragraph".to_string(),
                            level: None,
                            text: Some(text),
                            rows: None,
                            image_path: None,
                        });
                    }
                }
                continue;
            }
        } else if body[pos..].starts_with("<w:tbl") && is_tag_boundary(body, pos + 6) {
            if let Some((elem, next_pos)) = consume_element(body, pos, "w:tbl") {
                pos = next_pos;
                if blocks.len() >= MAX_DOC_BLOCKS {
                    truncated = true;
                    break;
                }
                let mut rows = Vec::new();
                for tr_inner in iter_element_inners(elem.inner, "w:tr") {
                    let mut cells = Vec::new();
                    for tc_inner in iter_element_inners(tr_inner, "w:tc") {
                        let cell_text = iter_element_inners(tc_inner, "w:p")
                            .map(collect_docx_paragraph_text)
                            .filter(|s| !s.is_empty())
                            .collect::<Vec<_>>()
                            .join("\n");
                        cells.push(cell_text);
                    }
                    if !cells.is_empty() {
                        rows.push(cells);
                    }
                }
                if !rows.is_empty() {
                    blocks.push(OfficeDocBlock {
                        kind: "table".to_string(),
                        level: None,
                        text: None,
                        rows: Some(rows),
                        image_path: None,
                    });
                }
                continue;
            }
        }

        pos += 1;
    }

    Ok(OfficeStructuredPreview {
        source_path: normalized_src.to_string(),
        extension: ext.to_string(),
        category: "document".to_string(),
        title,
        slides: Vec::new(),
        blocks,
        sheets: Vec::new(),
        warnings: Vec::new(),
        truncated,
    })
}

fn collect_docx_paragraph_text(p_inner: &str) -> String {
    let mut out = String::new();
    let mut pos = 0usize;
    while pos < p_inner.len() {
        let Some(rel_lt) = p_inner[pos..].find('<') else {
            break;
        };
        pos += rel_lt;
        if p_inner[pos..].starts_with("<w:t") && is_tag_boundary(p_inner, pos + 4) {
            if let Some((elem, next_pos)) = consume_element(p_inner, pos, "w:t") {
                out.push_str(&unescape_xml(elem.inner));
                pos = next_pos;
                continue;
            }
        } else if p_inner[pos..].starts_with("<w:tab") && is_tag_boundary(p_inner, pos + 6) {
            out.push('\t');
            if let Some(gt) = p_inner[pos..].find('>') {
                pos += gt + 1;
                continue;
            }
        } else if (p_inner[pos..].starts_with("<w:br") && is_tag_boundary(p_inner, pos + 5))
            || (p_inner[pos..].starts_with("<w:cr") && is_tag_boundary(p_inner, pos + 5))
        {
            out.push('\n');
            if let Some(gt) = p_inner[pos..].find('>') {
                pos += gt + 1;
                continue;
            }
        }
        pos += 1;
    }
    out.trim().to_string()
}

fn detect_docx_heading_level(p_inner: &str) -> Option<u8> {
    let tag = iter_open_tags(p_inner, "w:pStyle").next()?;
    let val = xml_attr(&tag.attrs, "w:val")
        .or_else(|| xml_attr(&tag.attrs, "val"))?
        .trim()
        .to_string();
    let lower = val.to_ascii_lowercase();
    if lower == "title" {
        return Some(1);
    }
    if lower == "subtitle" {
        return Some(2);
    }
    if let Some(rest) = lower.strip_prefix("heading") {
        if let Ok(n) = rest.trim().parse::<u8>() {
            return Some(n.clamp(1, 6));
        }
    }
    if let Some(rest) = val.strip_prefix("标题") {
        if let Ok(n) = rest.trim().parse::<u8>() {
            return Some(n.clamp(1, 6));
        }
    }
    if lower.len() == 1 && lower.as_bytes()[0].is_ascii_digit() {
        let n = lower.as_bytes()[0] - b'0';
        if (1..=6).contains(&n) {
            return Some(n);
        }
    }
    None
}

fn parse_odt_preview(
    src_path: &Path,
    normalized_src: &str,
    ext: &str,
    title: Option<String>,
) -> Result<OfficeStructuredPreview, String> {
    let mut archive = open_zip(src_path)?;
    let content_xml = read_zip_text(&mut archive, "content.xml")
        .ok_or_else(|| "缺少 content.xml，无法解析 ODT 文档".to_string())?;
    let body = iter_element_inners(&content_xml, "office:text")
        .next()
        .unwrap_or(&content_xml);

    let mut blocks = Vec::new();
    let mut truncated = false;
    let mut pos = 0usize;

    while pos < body.len() {
        let Some(rel_lt) = body[pos..].find('<') else {
            break;
        };
        pos += rel_lt;
        if body[pos..].starts_with("<text:h") && is_tag_boundary(body, pos + 7) {
            if let Some((elem, next_pos)) = consume_element(body, pos, "text:h") {
                pos = next_pos;
                let text = strip_xml_tags(elem.inner).trim().to_string();
                if !text.is_empty() {
                    let level = xml_attr(&elem.attrs, "text:outline-level")
                        .and_then(|s| s.parse::<u8>().ok())
                        .unwrap_or(1)
                        .clamp(1, 6);
                    blocks.push(OfficeDocBlock {
                        kind: "heading".to_string(),
                        level: Some(level),
                        text: Some(text),
                        rows: None,
                        image_path: None,
                    });
                }
                if blocks.len() >= MAX_DOC_BLOCKS {
                    truncated = true;
                    break;
                }
                continue;
            }
        } else if body[pos..].starts_with("<text:p") && is_tag_boundary(body, pos + 7) {
            if let Some((elem, next_pos)) = consume_element(body, pos, "text:p") {
                pos = next_pos;
                let text = strip_xml_tags(elem.inner).trim().to_string();
                if !text.is_empty() {
                    blocks.push(OfficeDocBlock {
                        kind: "paragraph".to_string(),
                        level: None,
                        text: Some(text),
                        rows: None,
                        image_path: None,
                    });
                }
                if blocks.len() >= MAX_DOC_BLOCKS {
                    truncated = true;
                    break;
                }
                continue;
            }
        }
        pos += 1;
    }

    Ok(OfficeStructuredPreview {
        source_path: normalized_src.to_string(),
        extension: ext.to_string(),
        category: "document".to_string(),
        title,
        slides: Vec::new(),
        blocks,
        sheets: Vec::new(),
        warnings: Vec::new(),
        truncated,
    })
}

fn parse_rtf_preview(
    src_path: &Path,
    normalized_src: &str,
    ext: &str,
    title: Option<String>,
) -> Result<OfficeStructuredPreview, String> {
    let mut f = File::open(src_path).map_err(|e| format!("无法打开 RTF 文档：{e}"))?;
    let mut raw = Vec::new();
    f.by_ref()
        .take(4 * 1024 * 1024)
        .read_to_end(&mut raw)
        .map_err(|e| format!("读取 RTF 文档失败：{e}"))?;
    let text = extract_rtf_plain_text(&raw);
    let mut blocks = Vec::new();
    for line in text.lines() {
        let trimmed = line.trim();
        if !trimmed.is_empty() {
            blocks.push(OfficeDocBlock {
                kind: "paragraph".to_string(),
                level: None,
                text: Some(trimmed.to_string()),
                rows: None,
                image_path: None,
            });
            if blocks.len() >= MAX_DOC_BLOCKS {
                break;
            }
        }
    }

    Ok(OfficeStructuredPreview {
        source_path: normalized_src.to_string(),
        extension: ext.to_string(),
        category: "document".to_string(),
        title,
        slides: Vec::new(),
        blocks,
        sheets: Vec::new(),
        warnings: Vec::new(),
        truncated: false,
    })
}

pub fn extract_rtf_plain_text(bytes: &[u8]) -> String {
    let mut out = String::new();
    let mut hex_buf: Vec<u8> = Vec::new();
    let mut skip_stack: Vec<bool> = Vec::new();
    let mut uc_skip: usize = 1;
    let mut i = 0usize;

    let flush_hex = |buf: &mut Vec<u8>, out: &mut String| {
        if !buf.is_empty() {
            let (decoded, _, _) = encoding_rs::GBK.decode(buf);
            out.push_str(&decoded);
            buf.clear();
        }
    };

    while i < bytes.len() {
        let b = bytes[i];
        let skipping = skip_stack.last().copied().unwrap_or(false);
        match b {
            b'{' => {
                flush_hex(&mut hex_buf, &mut out);
                skip_stack.push(skipping);
                i += 1;
            }
            b'}' => {
                flush_hex(&mut hex_buf, &mut out);
                skip_stack.pop();
                i += 1;
            }
            b'\r' | b'\n' => {
                i += 1;
            }
            b'\\' => {
                i += 1;
                if i >= bytes.len() {
                    break;
                }
                let next = bytes[i];
                if next == b'\'' && i + 2 < bytes.len() {
                    if let (Some(hi), Some(lo)) = (hex_nibble(bytes[i + 1]), hex_nibble(bytes[i + 2])) {
                        if !skipping {
                            hex_buf.push((hi << 4) | lo);
                        }
                        i += 3;
                        continue;
                    }
                }
                flush_hex(&mut hex_buf, &mut out);
                match next {
                    b'\\' | b'{' | b'}' => {
                        if !skipping {
                            out.push(next as char);
                        }
                        i += 1;
                    }
                    b'*' => {
                        if let Some(top) = skip_stack.last_mut() {
                            *top = true;
                        }
                        i += 1;
                    }
                    b'~' => {
                        if !skipping {
                            out.push(' ');
                        }
                        i += 1;
                    }
                    b'\r' | b'\n' => {
                        if !skipping {
                            out.push('\n');
                        }
                        i += 1;
                    }
                    c if c.is_ascii_alphabetic() => {
                        let start = i;
                        while i < bytes.len() && bytes[i].is_ascii_alphabetic() {
                            i += 1;
                        }
                        let word = std::str::from_utf8(&bytes[start..i]).unwrap_or("");
                        let num_start = i;
                        if i < bytes.len() && bytes[i] == b'-' {
                            i += 1;
                        }
                        while i < bytes.len() && bytes[i].is_ascii_digit() {
                            i += 1;
                        }
                        let param: Option<i32> = if i > num_start {
                            std::str::from_utf8(&bytes[num_start..i])
                                .ok()
                                .and_then(|s| s.parse().ok())
                        } else {
                            None
                        };
                        if i < bytes.len() && bytes[i] == b' ' {
                            i += 1;
                        }

                        match word {
                            "fonttbl" | "colortbl" | "stylesheet" | "info" | "pict" | "object"
                            | "header" | "footer" | "listtable" | "listoverridetable" => {
                                if let Some(top) = skip_stack.last_mut() {
                                    *top = true;
                                }
                            }
                            "uc" => {
                                if let Some(n) = param {
                                    uc_skip = n.max(0) as usize;
                                }
                            }
                            "u" => {
                                if let Some(raw_code) = param {
                                    let code_u16 = if raw_code < 0 {
                                        (raw_code + 65536) as u32
                                    } else {
                                        raw_code as u32
                                    };
                                    if !skipping {
                                        if let Some(ch) = char::from_u32(code_u16) {
                                            out.push(ch);
                                        }
                                    }
                                    // Skip fallback ANSI replacement chars following \uN
                                    let mut skipped = 0;
                                    while skipped < uc_skip && i < bytes.len() {
                                        if bytes[i] == b'\\' && i + 3 < bytes.len() && bytes[i + 1] == b'\'' {
                                            i += 4;
                                        } else if bytes[i] == b'{' || bytes[i] == b'}' {
                                            break;
                                        } else {
                                            i += 1;
                                        }
                                        skipped += 1;
                                    }
                                }
                            }
                            "par" | "line" => {
                                if !skipping {
                                    out.push('\n');
                                }
                            }
                            "tab" => {
                                if !skipping {
                                    out.push('\t');
                                }
                            }
                            _ => {}
                        }
                    }
                    _ => {
                        i += 1;
                    }
                }
            }
            _ => {
                flush_hex(&mut hex_buf, &mut out);
                if !skipping && b >= 0x20 {
                    out.push(b as char);
                }
                i += 1;
            }
        }
    }
    flush_hex(&mut hex_buf, &mut out);
    out
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

// ============================================================================
// Lightweight Zero-Dependency XML Scanner Helpers
// ============================================================================

struct XmlElement<'a> {
    attrs: &'a str,
    inner: &'a str,
}

struct XmlOpenTag<'a> {
    attrs: &'a str,
}

fn is_tag_boundary(xml: &str, idx: usize) -> bool {
    match xml.as_bytes().get(idx) {
        None => true,
        Some(b) => matches!(b, b' ' | b'\t' | b'\r' | b'\n' | b'>' | b'/'),
    }
}

fn find_tag_end(xml: &str, start: usize) -> Option<usize> {
    let bytes = xml.as_bytes();
    let mut i = start;
    let mut quote: u8 = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if quote != 0 {
            if b == quote {
                quote = 0;
            }
        } else if b == b'"' || b == b'\'' {
            quote = b;
        } else if b == b'>' {
            return Some(i);
        }
        i += 1;
    }
    None
}

fn consume_element<'a>(xml: &'a str, start: usize, tag_name: &str) -> Option<(XmlElement<'a>, usize)> {
    let open_prefix = format!("<{tag_name}");
    if !xml[start..].starts_with(&open_prefix) || !is_tag_boundary(xml, start + open_prefix.len()) {
        return None;
    }
    let gt = find_tag_end(xml, start + open_prefix.len())?;
    let raw_attrs = xml[start + open_prefix.len()..gt].trim();
    if let Some(stripped) = raw_attrs.strip_suffix('/') {
        return Some((
            XmlElement {
                attrs: stripped.trim(),
                inner: "",
            },
            gt + 1,
        ));
    }

    let close_prefix = format!("</{tag_name}");
    let mut depth = 1usize;
    let mut pos = gt + 1;

    while pos < xml.len() {
        let Some(rel_lt) = xml[pos..].find('<') else {
            break;
        };
        pos += rel_lt;
        if xml[pos..].starts_with(&close_prefix) && is_tag_boundary(xml, pos + close_prefix.len()) {
            let close_gt = find_tag_end(xml, pos + close_prefix.len())?;
            depth -= 1;
            if depth == 0 {
                return Some((
                    XmlElement {
                        attrs: raw_attrs,
                        inner: &xml[gt + 1..pos],
                    },
                    close_gt + 1,
                ));
            }
            pos = close_gt + 1;
        } else if xml[pos..].starts_with(&open_prefix)
            && is_tag_boundary(xml, pos + open_prefix.len())
        {
            let nested_gt = find_tag_end(xml, pos + open_prefix.len())?;
            let nested_self_closing = xml[pos + open_prefix.len()..nested_gt]
                .trim_end()
                .ends_with('/');
            if !nested_self_closing {
                depth += 1;
            }
            pos = nested_gt + 1;
        } else {
            pos += 1;
        }
    }
    None
}

fn iter_elements<'a>(xml: &'a str, tag_name: &'a str) -> impl Iterator<Item = XmlElement<'a>> {
    let needle = format!("<{tag_name}");
    let mut pos = 0usize;
    std::iter::from_fn(move || {
        while pos < xml.len() {
            let rel = xml[pos..].find(&needle)?;
            let candidate = pos + rel;
            if is_tag_boundary(xml, candidate + needle.len()) {
                if let Some((elem, next_pos)) = consume_element(xml, candidate, tag_name) {
                    pos = next_pos;
                    return Some(elem);
                }
            }
            pos = candidate + 1;
        }
        None
    })
}

fn iter_element_inners<'a>(xml: &'a str, tag_name: &'a str) -> impl Iterator<Item = &'a str> {
    iter_elements(xml, tag_name).map(|e| e.inner)
}

fn iter_open_tags<'a>(xml: &'a str, tag_name: &'a str) -> impl Iterator<Item = XmlOpenTag<'a>> {
    let needle = format!("<{tag_name}");
    let mut pos = 0usize;
    std::iter::from_fn(move || {
        while pos < xml.len() {
            let rel = xml[pos..].find(&needle)?;
            let candidate = pos + rel;
            if is_tag_boundary(xml, candidate + needle.len()) {
                if let Some(gt) = find_tag_end(xml, candidate + needle.len()) {
                    let raw = xml[candidate + needle.len()..gt].trim();
                    let attrs = raw.strip_suffix('/').unwrap_or(raw).trim();
                    pos = gt + 1;
                    return Some(XmlOpenTag { attrs });
                }
            }
            pos = candidate + 1;
        }
        None
    })
}

fn xml_attr(attrs: &str, name: &str) -> Option<String> {
    let bytes = attrs.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let key_start = i;
        while i < bytes.len() && bytes[i] != b'=' && !bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let key = &attrs[key_start..i];
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b'=' {
            continue;
        }
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let quote = bytes[i];
        if quote != b'"' && quote != b'\'' {
            continue;
        }
        i += 1;
        let val_start = i;
        while i < bytes.len() && bytes[i] != quote {
            i += 1;
        }
        let val = &attrs[val_start..i];
        if i < bytes.len() {
            i += 1;
        }
        if key == name {
            return Some(unescape_xml(val));
        }
    }
    None
}

fn first_element_text(xml: &str, tag_name: &str) -> Option<String> {
    iter_element_inners(xml, tag_name)
        .next()
        .map(|s| s.to_string())
}

fn collect_tag_texts(xml: &str, tags: &[&str]) -> String {
    let mut out = String::new();
    for tag in tags {
        for inner in iter_element_inners(xml, tag) {
            out.push_str(&unescape_xml(inner));
        }
    }
    out
}

fn strip_xml_tags(xml: &str) -> String {
    let mut out = String::with_capacity(xml.len());
    let mut in_tag = false;
    for ch in xml.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    unescape_xml(&out)
}

pub fn unescape_xml(input: &str) -> String {
    if !input.contains('&') {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len());
    let mut pos = 0usize;
    while pos < input.len() {
        if let Some(rel_amp) = input[pos..].find('&') {
            out.push_str(&input[pos..pos + rel_amp]);
            let amp = pos + rel_amp;
            if let Some(rel_semi) = input[amp + 1..].find(';') {
                let entity = &input[amp + 1..amp + 1 + rel_semi];
                let replaced = match entity {
                    "amp" => Some('&'),
                    "lt" => Some('<'),
                    "gt" => Some('>'),
                    "quot" => Some('"'),
                    "apos" => Some('\''),
                    _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                        u32::from_str_radix(&entity[2..], 16)
                            .ok()
                            .and_then(char::from_u32)
                    }
                    _ if entity.starts_with('#') => entity[1..]
                        .parse::<u32>()
                        .ok()
                        .and_then(char::from_u32),
                    _ => None,
                };
                if let Some(ch) = replaced {
                    out.push(ch);
                    pos = amp + 1 + rel_semi + 1;
                    continue;
                }
            }
            out.push('&');
            pos = amp + 1;
        } else {
            out.push_str(&input[pos..]);
            break;
        }
    }
    out
}

fn parse_rels_map(xml: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for tag in iter_open_tags(xml, "Relationship") {
        if let (Some(id), Some(target)) = (xml_attr(tag.attrs, "Id"), xml_attr(tag.attrs, "Target"))
        {
            map.insert(id, target);
        }
    }
    map
}

pub fn resolve_zip_rel_path(base_dir: &str, target: &str) -> String {
    let clean = target.replace('\\', "/");
    if let Some(abs) = clean.strip_prefix('/') {
        return abs.to_string();
    }
    let mut parts: Vec<&str> = base_dir
        .split('/')
        .filter(|p| !p.is_empty())
        .collect();
    for seg in clean.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    parts.join("/")
}

pub fn parse_xlsx_col_index(cell_ref: &str) -> Option<usize> {
    let mut col: usize = 0;
    let mut saw_letter = false;
    for b in cell_ref.bytes() {
        if b.is_ascii_alphabetic() {
            saw_letter = true;
            let upper = b.to_ascii_uppercase();
            col = col.checked_mul(26)?.checked_add((upper - b'A' + 1) as usize)?;
        } else {
            break;
        }
    }
    if saw_letter && col > 0 {
        Some(col - 1)
    } else {
        None
    }
}

fn extract_trailing_number(name: &str) -> usize {
    let digits: String = name
        .chars()
        .rev()
        .skip_while(|c| !c.is_ascii_digit())
        .take_while(|c| c.is_ascii_digit())
        .collect();
    digits
        .chars()
        .rev()
        .collect::<String>()
        .parse::<usize>()
        .unwrap_or(usize::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;
    use zip::ZipWriter;

    #[test]
    fn classifies_all_office_extensions() {
        for ext in ["ppt", "pptx", "pptm", "ppsx", "odp", "dps"] {
            assert_eq!(office_category(ext), Some("presentation"), "ext={ext}");
        }
        for ext in ["doc", "docx", "docm", "rtf", "odt", "wps"] {
            assert_eq!(office_category(ext), Some("document"), "ext={ext}");
        }
        for ext in ["xls", "xlsx", "xlsm", "xlsb", "ods", "et"] {
            assert_eq!(office_category(ext), Some("spreadsheet"), "ext={ext}");
        }
        assert_eq!(office_category("pdf"), None);
        assert_eq!(office_category("md"), None);
        assert_eq!(office_category("py"), None);
    }

    #[test]
    fn parses_excel_column_indices() {
        assert_eq!(parse_xlsx_col_index("A1"), Some(0));
        assert_eq!(parse_xlsx_col_index("B12"), Some(1));
        assert_eq!(parse_xlsx_col_index("Z99"), Some(25));
        assert_eq!(parse_xlsx_col_index("AA1"), Some(26));
        assert_eq!(parse_xlsx_col_index("AB5"), Some(27));
        assert_eq!(parse_xlsx_col_index("123"), None);
    }

    #[test]
    fn unescapes_xml_and_numeric_entities() {
        assert_eq!(
            unescape_xml("A &amp; B &lt;C&gt; &quot;ok&quot; &#x4E2D;&#25991;"),
            "A & B <C> \"ok\" 中文"
        );
    }

    #[test]
    fn resolves_zip_relative_paths() {
        assert_eq!(
            resolve_zip_rel_path("ppt/slides", "../media/image1.png"),
            "ppt/media/image1.png"
        );
        assert_eq!(
            resolve_zip_rel_path("word", "media/fig1.png"),
            "word/media/fig1.png"
        );
        assert_eq!(
            resolve_zip_rel_path("xl", "/xl/worksheets/sheet1.xml"),
            "xl/worksheets/sheet1.xml"
        );
    }

    #[test]
    fn cache_key_changes_when_mtime_or_size_changes() {
        let p = Path::new(r"D:\docs\demo.pptx");
        let k1 = cache_key_for_file(p, 1024, 1000);
        let k2 = cache_key_for_file(p, 1024, 1000);
        let k3 = cache_key_for_file(p, 2048, 1000);
        let k4 = cache_key_for_file(p, 1024, 2000);
        assert_eq!(k1, k2);
        assert_ne!(k1, k3);
        assert_ne!(k1, k4);
    }

    fn write_zip_entries(path: &Path, entries: &[(&str, &[u8])]) {
        let f = File::create(path).expect("create zip");
        let mut zw = ZipWriter::new(f);
        let opts = SimpleFileOptions::default();
        for (name, content) in entries {
            zw.start_file(*name, opts).expect("start_file");
            zw.write_all(content).expect("write_all");
        }
        zw.finish().expect("finish zip");
    }

    #[test]
    fn parses_synthetic_xlsx_workbook_with_shared_strings_and_sparse_cells() {
        let tmp = std::env::temp_dir().join(format!("prism_xlsx_test_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let xlsx_path = tmp.join("demo.xlsx");

        write_zip_entries(
            &xlsx_path,
            &[
                (
                    "xl/workbook.xml",
                    r#"<workbook><sheets><sheet name="实验数据" r:id="rId1"/></sheets></workbook>"#.as_bytes(),
                ),
                (
                    "xl/_rels/workbook.xml.rels",
                    r#"<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>"#.as_bytes(),
                ),
                (
                    "xl/sharedStrings.xml",
                    r#"<sst><si><t>指标</t></si><si><t>精度</t></si><si><t>模型A</t></si></sst>"#.as_bytes(),
                ),
                (
                    "xl/worksheets/sheet1.xml",
                    r#"<worksheet><sheetData>
                        <row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row>
                        <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" t="b"><v>1</v></c><c r="C2"><v>0.985</v></c></row>
                    </sheetData></worksheet>"#.as_bytes(),
                ),
            ],
        );

        let res = read_office_structured_preview(&tmp, &xlsx_path.to_string_lossy()).unwrap();
        assert_eq!(res.category, "spreadsheet");
        assert_eq!(res.sheets.len(), 1);
        assert_eq!(res.sheets[0].name, "实验数据");
        assert_eq!(res.sheets[0].rows[0], vec!["指标", "", "精度"]);
        assert_eq!(res.sheets[0].rows[1], vec!["模型A", "TRUE", "0.985"]);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn parses_synthetic_pptx_slides_notes_table_and_media() {
        let tmp = std::env::temp_dir().join(format!("prism_pptx_test_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let pptx_path = tmp.join("deck.pptx");
        // Tiny valid 1x1 PNG bytes
        let png_bytes: &[u8] = &[
            0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48,
            0x44, 0x52,
        ];

        write_zip_entries(
            &pptx_path,
            &[
                (
                    "ppt/presentation.xml",
                    r#"<p:presentation><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>"#.as_bytes(),
                ),
                (
                    "ppt/_rels/presentation.xml.rels",
                    r#"<Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/></Relationships>"#.as_bytes(),
                ),
                (
                    "ppt/slides/slide1.xml",
                    r#"<p:sld><p:cSld><p:spTree>
                        <p:sp><p:nvSpPr><p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>开题答辩</a:t></a:r></a:p></p:txBody></p:sp>
                        <p:sp><p:txBody><a:p><a:r><a:t>核心亮点一</a:t></a:r></a:p></p:txBody></p:sp>
                        <a:tbl><a:tr><a:tc><a:txBody><a:p><a:r><a:t>列1</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>列2</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl>
                    </p:spTree></p:cSld></p:sld>"#.as_bytes(),
                ),
                (
                    "ppt/slides/_rels/slide1.xml.rels",
                    r#"<Relationships>
                        <Relationship Id="rIdN" Target="../notesSlides/notesSlide1.xml"/>
                        <Relationship Id="rIdI" Target="../media/fig1.png"/>
                    </Relationships>"#.as_bytes(),
                ),
                (
                    "ppt/notesSlides/notesSlide1.xml",
                    r#"<p:notes><a:p><a:r><a:t>演讲备注：重点介绍图1</a:t></a:r></a:p></p:notes>"#.as_bytes(),
                ),
                ("ppt/media/fig1.png", png_bytes),
            ],
        );

        let res = read_office_structured_preview(&tmp, &pptx_path.to_string_lossy()).unwrap();
        assert_eq!(res.category, "presentation");
        assert_eq!(res.slides.len(), 1);
        assert_eq!(res.slides[0].title, "开题答辩");
        assert_eq!(res.slides[0].paragraphs, vec!["核心亮点一"]);
        assert_eq!(res.slides[0].tables.len(), 1);
        assert_eq!(res.slides[0].tables[0][0], vec!["列1", "列2"]);
        assert!(res.slides[0].notes.contains("重点介绍图1"));
        assert_eq!(res.slides[0].images.len(), 1);
        assert!(Path::new(&res.slides[0].images[0]).is_file());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn parses_synthetic_docx_headings_paragraphs_and_tables() {
        let tmp = std::env::temp_dir().join(format!("prism_docx_test_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let docx_path = tmp.join("report.docx");

        write_zip_entries(
            &docx_path,
            &[(
                "word/document.xml",
                r#"<w:document><w:body>
                    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>第一章 研究背景</w:t></w:r></w:p>
                    <w:p><w:r><w:t>这是正文段落。</w:t></w:r></w:p>
                    <w:tbl><w:tr><w:tc><w:p><w:r><w:t>方法</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>误差</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
                </w:body></w:document>"#.as_bytes(),
            )],
        );

        let res = read_office_structured_preview(&tmp, &docx_path.to_string_lossy()).unwrap();
        assert_eq!(res.category, "document");
        assert_eq!(res.blocks.len(), 3);
        assert_eq!(res.blocks[0].kind, "heading");
        assert_eq!(res.blocks[0].level, Some(1));
        assert_eq!(res.blocks[0].text.as_deref(), Some("第一章 研究背景"));
        assert_eq!(res.blocks[1].kind, "paragraph");
        assert_eq!(res.blocks[2].kind, "table");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn extracts_rtf_unicode_and_paragraphs() {
        let rtf = br#"{\rtf1\ansi{\fonttbl{\f0 Arial;}}Hello \u20013?\u25991?\par Second line}"#;
        let text = extract_rtf_plain_text(rtf);
        assert!(text.contains("Hello 中文"));
        assert!(text.contains("Second line"));
    }

    #[test]
    fn reports_and_clears_office_cache_stats() {
        let tmp = std::env::temp_dir().join(format!("prism_cache_stats_{}", uuid::Uuid::new_v4()));
        let cache_dir = tmp.join("office-cache");
        let media_dir = cache_dir.join("media").join("doc1");
        fs::create_dir_all(&media_dir).unwrap();
        fs::write(cache_dir.join("a.pdf"), b"%PDF-1.4 sample content").unwrap();
        fs::write(media_dir.join("img.png"), vec![0u8; 256]).unwrap();

        let before = get_office_cache_stats(&tmp);
        assert_eq!(before.pdf_count, 1);
        assert!(before.total_bytes >= 256 + 23);

        let after = clear_office_preview_cache(&tmp).unwrap();
        assert_eq!(after.pdf_count, 0);
        assert_eq!(after.total_bytes, 0);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    #[ignore = "Manual end-to-end integration test requiring local Office and sample thesis files"]
    fn real_office_e2e_pptx_and_docx_conversion_and_cache_hit() {
        let engines = detect_office_engines();
        println!("Detected engines: {engines:?}");
        assert!(engines.has_ms_powerpoint || engines.wps_ppt_prog_id.is_some() || engines.libreoffice_path.is_some());

        let tmp_data = std::env::temp_dir().join(format!("prism_office_e2e_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp_data).unwrap();

        let pptx = r"D:\huangjunjie\thesis proposal\01_开题报告与答辩PPT\PPT\2026-11-26-黄俊杰开题PPT.pptx";
        if Path::new(pptx).is_file() {
            let t0 = Instant::now();
            let structured = read_office_structured_preview(&tmp_data, pptx).expect("structured pptx");
            println!(
                "PPTX structured: slides={}, images={}, elapsed={}ms",
                structured.slides.len(),
                structured.slides.iter().map(|s| s.images.len()).sum::<usize>(),
                t0.elapsed().as_millis()
            );
            assert!(!structured.slides.is_empty());

            let first = prepare_office_pdf_preview(&tmp_data, pptx, false).expect("first pptx pdf");
            println!(
                "PPTX PDF 1st: engine={}, from_cache={}, ms={}, size={}B",
                first.engine, first.from_cache, first.conversion_ms, first.pdf_size_bytes
            );
            assert!(!first.from_cache);
            assert!(first.pdf_size_bytes > 10_000);

            let t_cache = Instant::now();
            let second = prepare_office_pdf_preview(&tmp_data, pptx, false).expect("cached pptx pdf");
            println!(
                "PPTX PDF 2nd (cache): from_cache={}, elapsed={}ms",
                second.from_cache,
                t_cache.elapsed().as_millis()
            );
            assert!(second.from_cache);
            assert_eq!(first.pdf_path, second.pdf_path);
        }

        let docx = r"D:\huangjunjie\thesis proposal\01_开题报告与答辩PPT\开题报告\2026-11-24 开题报告正文-黄俊杰.docx";
        if Path::new(docx).is_file() {
            let t0 = Instant::now();
            let structured = read_office_structured_preview(&tmp_data, docx).expect("structured docx");
            println!(
                "DOCX structured: blocks={}, elapsed={}ms",
                structured.blocks.len(),
                t0.elapsed().as_millis()
            );
            assert!(!structured.blocks.is_empty());

            let first = prepare_office_pdf_preview(&tmp_data, docx, false).expect("first docx pdf");
            println!(
                "DOCX PDF 1st: engine={}, from_cache={}, ms={}, size={}B",
                first.engine, first.from_cache, first.conversion_ms, first.pdf_size_bytes
            );
            assert!(!first.from_cache);
            assert!(first.pdf_size_bytes > 10_000);

            let second = prepare_office_pdf_preview(&tmp_data, docx, false).expect("cached docx pdf");
            assert!(second.from_cache);
        }

        let _ = fs::remove_dir_all(&tmp_data);
    }
}
