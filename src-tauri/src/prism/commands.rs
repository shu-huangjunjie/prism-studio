use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Emitter, State, WebviewWindow};

use super::asset_server::AssetServer;
use super::formatter::{format_code, FormatCodeResult};
use super::paths::{normalize_windows_path, to_slash_path, AppPaths, UserPreferences};
use super::runner::{discover_runtimes, RunCodeRequest, RuntimeProfile};
use crate::AppState;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BootstrapPayload {
    pub asset_base_url: String,
    pub is_portable: bool,
    pub preferences: UserPreferences,
    pub cli_files: Vec<String>,
    pub runtimes: Vec<RuntimeProfile>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileTreeNode {
    pub name: String,
    pub path: String,
    pub slash_path: String,
    pub kind: String, // "folder" | "markdown" | "pdf" | "html" | "code" | "image" | "file"
    pub language: Option<String>,
    pub size_bytes: u64,
    pub children: Vec<FileTreeNode>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub truncated: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextDocumentPayload {
    pub name: String,
    pub path: String,
    pub slash_path: String,
    pub parent_slash_path: String,
    pub language: String,
    pub content: String,
    pub size_bytes: u64,
    pub modified_ms: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileTextPreviewPayload {
    pub name: String,
    pub path: String,
    pub content: String,
    pub size_bytes: u64,
    pub preview_bytes: usize,
    pub truncated: bool,
    pub is_binary: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDescriptor {
    pub name: String,
    pub path: String,
    pub slash_path: String,
    pub kind: String, // "folder" | "markdown" | "pdf" | "html" | "code" | "image" | "file"
    pub language: Option<String>,
    pub size_bytes: u64,
    pub modified_ms: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveResult {
    pub path: String,
    pub slash_path: String,
    pub name: String,
    pub size_bytes: u64,
    pub modified_ms: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSearchHit {
    pub path: String,
    pub slash_path: String,
    pub name: String,
    pub kind: String,
    pub language: String,
    pub line: usize,
    pub preview: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletionSymbolItem {
    pub label: String,
    pub kind: String, // "function" | "class" | "variable" | "module" | "property" | "constant"
    pub detail: Option<String>,
    pub doc: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalModuleSymbols {
    pub module_name: String,
    pub file_path: String,
    pub symbols: Vec<CompletionSymbolItem>,
}

async fn run_blocking<T, F>(task: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|e| format!("后台任务执行异常：{e}"))?
}

/// Classifies EVERY file in a workspace into `(kind, language)` so no file is ever hidden.
///
/// Kinds:
/// - `"markdown"`: Markdown documents
/// - `"pdf"`: PDF documents
/// - `"html"`: HTML pages
/// - `"image"`: Images that can be previewed inline via AssetServer
/// - `"office"`: Office documents (PowerPoint, Word, Excel, WPS, OpenDocument, RTF) with inline preview
/// - `"code"`: Editable source code, config, structured text, CSV/TSV, logs
/// - `"file"`: All other files (CAD/3D `.stl`/`.x_t`/`.step`, datasets `.npz`/`.pth`, archives, binaries, etc.)
fn classify_file(path: &Path) -> (&'static str, String) {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();

    if super::office::is_office_extension(&ext) {
        return ("office", ext);
    }

    match ext.as_str() {
        "ipynb" => return ("notebook", "notebook".to_string()),
        "md" | "markdown" | "mdx" => return ("markdown", "markdown".to_string()),
        "pdf" => return ("pdf", "pdf".to_string()),
        "html" | "htm" => return ("html", "html".to_string()),
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "bmp" | "ico" | "avif" => {
            return ("image", ext);
        }
        "mp4" | "webm" | "mov" | "m4v" | "mkv" | "avi" | "ogv" | "ogg" | "mp3" | "wav" | "flac"
        | "m4a" => {
            return ("video", ext);
        }
        "stl" | "obj" => {
            return ("model3d", ext);
        }
        "py" | "pyw" | "pyi" => return ("code", "python".to_string()),
        "js" | "mjs" | "cjs" | "jsx" => return ("code", "javascript".to_string()),
        "ts" | "tsx" | "mts" | "cts" => return ("code", "typescript".to_string()),
        "ps1" | "psm1" | "psd1" => return ("code", "powershell".to_string()),
        "bat" | "cmd" => return ("code", "batch".to_string()),
        "sh" | "bash" | "zsh" => return ("code", "shell".to_string()),
        "rs" => return ("code", "rust".to_string()),
        "json" | "jsonl" | "jsonc" | "geojson" => return ("code", "json".to_string()),
        "yaml" | "yml" => return ("code", "yaml".to_string()),
        "toml" | "ini" | "cfg" | "conf" | "properties" => return ("code", "toml".to_string()),
        "c" | "cpp" | "cc" | "cxx" | "h" | "hpp" | "hxx" | "cu" | "cuh" => {
            return ("code", "cpp".to_string());
        }
        "sql" => return ("code", "sql".to_string()),
        "css" | "scss" | "sass" | "less" => return ("code", "css".to_string()),
        "xml" | "xsl" | "xsd" | "plist" | "csproj" | "vcxproj" | "ui" | "qrc" => {
            return ("code", "xml".to_string());
        }
        "csv" | "tsv" => return ("code", "csv".to_string()),
        "log" | "out" | "err" => return ("code", "log".to_string()),
        "txt" | "rst" => return ("code", "text".to_string()),
        "java" | "kt" | "kts" | "scala" | "cs" | "go" | "rb" | "php" | "lua" | "r" | "m" | "f"
        | "f90" | "f95" | "for" | "swift" | "dart" | "vue" | "svelte" | "tex" | "bib" | "cls"
        | "sty" | "cmake" => return ("code", ext),
        _ => {}
    }

    if ext.is_empty() {
        let lower_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or_default();
        if matches!(
            lower_name.as_str(),
            "makefile"
                | "dockerfile"
                | "readme"
                | "license"
                | "licence"
                | "changelog"
                | "authors"
                | "notice"
                | "procfile"
                | "gemfile"
                | "rakefile"
                | ".gitignore"
                | ".gitattributes"
                | ".dockerignore"
                | ".editorconfig"
                | ".env"
                | ".npmrc"
                | ".prettierrc"
                | ".eslintrc"
        ) || lower_name.starts_with(".env.")
        {
            return ("code", "text".to_string());
        }
    }

    let label = if ext.is_empty() {
        "file".to_string()
    } else {
        ext
    };
    ("file", label)
}

fn should_skip_dir(name: &str) -> bool {
    if name.starts_with('.') {
        return true;
    }
    let lower = name.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "node_modules"
            | "target"
            | "dist"
            | "build"
            | "__pycache__"
            | "venv"
            | "releases"
            | "vcpkg_installed"
            | "site-packages"
    )
}

#[tauri::command]
pub async fn get_bootstrap(state: State<'_, AppState>) -> Result<BootstrapPayload, String> {
    let paths: AppPaths = state.prism.paths.clone();
    let server: AssetServer = state.prism.asset_server.clone();

    run_blocking(move || {
        let prefs = paths.load_preferences();
        if let Some(ref ws) = prefs.last_workspace {
            let p = PathBuf::from(ws);
            if p.is_dir() {
                server.authorize_dir(&p);
            }
        }
        for b in &prefs.bookmarks {
            let p = PathBuf::from(b);
            if p.is_dir() {
                server.authorize_dir(&p);
            }
        }

        let mut cli_files = Vec::new();
        let raw_args: Vec<String> = std::env::args().collect();
        let mut arg_idx = 1;
        while arg_idx < raw_args.len() {
            let arg = &raw_args[arg_idx];
            if arg == "--bridge-handoff" {
                arg_idx += 2;
                continue;
            }
            if arg.starts_with('-') {
                arg_idx += 1;
                continue;
            }
            let cleaned = normalize_windows_path(arg);
            let p = PathBuf::from(&cleaned);
            if p.exists() {
                if p.is_file() {
                    server.authorize_file_context(&p);
                    cli_files.push(cleaned);
                } else if p.is_dir() {
                    server.authorize_dir(&p);
                    cli_files.push(cleaned);
                }
            }
            arg_idx += 1;
        }

        let runtimes = discover_runtimes(prefs.last_workspace.as_deref());

        Ok(BootstrapPayload {
            asset_base_url: server.base_url(),
            is_portable: paths.is_portable,
            preferences: prefs,
            cli_files,
            runtimes,
        })
    })
    .await
}

#[tauri::command]
pub async fn list_runtimes(workspace_dir: Option<String>) -> Result<Vec<RuntimeProfile>, String> {
    run_blocking(move || Ok(discover_runtimes(workspace_dir.as_deref()))).await
}

#[tauri::command]
pub async fn start_code_run(
    window: WebviewWindow,
    request: RunCodeRequest,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.prism.runner.start_run(window, request)
}

#[tauri::command]
pub async fn stop_code_run(run_id: String, state: State<'_, AppState>) -> Result<bool, String> {
    let runner = state.prism.runner.clone();
    run_blocking(move || runner.stop_run(&run_id)).await
}

#[tauri::command]
pub async fn notebook_start_kernel(
    window: WebviewWindow,
    session_id: String,
    python_executable: Option<String>,
    working_dir: Option<String>,
    state: State<'_, AppState>,
) -> Result<super::notebook::NotebookKernelInfo, String> {
    let nb = state.prism.notebook.clone();
    let py = python_executable.unwrap_or_default();
    run_blocking(move || nb.start_kernel_with_window(window, session_id, py, working_dir)).await
}

#[tauri::command]
pub async fn notebook_execute_cell(
    session_id: String,
    cell_id: String,
    code: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let nb = state.prism.notebook.clone();
    run_blocking(move || nb.execute_cell(&session_id, &cell_id, &code)).await
}

#[tauri::command]
pub async fn notebook_interrupt_kernel(
    session_id: String,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    let nb = state.prism.notebook.clone();
    run_blocking(move || nb.interrupt_kernel(&session_id)).await
}

#[tauri::command]
pub async fn notebook_restart_kernel(
    window: WebviewWindow,
    session_id: String,
    python_executable: Option<String>,
    working_dir: Option<String>,
    state: State<'_, AppState>,
) -> Result<super::notebook::NotebookKernelInfo, String> {
    let nb = state.prism.notebook.clone();
    let py = python_executable.unwrap_or_default();
    run_blocking(move || {
        let _ = nb.stop_kernel(&session_id);
        nb.start_kernel_with_window(window, session_id, py, working_dir)
    })
    .await
}

#[tauri::command]
pub async fn notebook_stop_kernel(
    session_id: String,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    let nb = state.prism.notebook.clone();
    run_blocking(move || nb.stop_kernel(&session_id)).await
}

#[tauri::command]
pub async fn notebook_inspect_variables(
    session_id: String,
    state: State<'_, AppState>,
) -> Result<Vec<super::notebook::NotebookVariable>, String> {
    let nb = state.prism.notebook.clone();
    run_blocking(move || nb.inspect_variables(&session_id)).await
}

#[tauri::command]
pub async fn format_code_document(
    language: String,
    code: String,
    indent_size: Option<usize>,
    custom_python: Option<String>,
) -> Result<FormatCodeResult, String> {
    run_blocking(move || {
        format_code(
            &language,
            &code,
            indent_size.unwrap_or(4),
            custom_python.as_deref(),
        )
    })
    .await
}

#[tauri::command]
pub async fn pick_workspace_folder(
    window: WebviewWindow,
    initial_dir: Option<String>,
    state: State<'_, AppState>,
) -> Result<Option<String>, String> {
    #[cfg(windows)]
    {
        let hwnd = window.hwnd().map(|h| h.0 as isize).unwrap_or(0);
        let dir = initial_dir.unwrap_or_default();
        let server = state.prism.asset_server.clone();
        run_blocking(move || {
            let picked = super::dialogs::pick_folder(hwnd, dir)?;
            if let Some(ref folder) = picked {
                server.authorize_dir(Path::new(folder));
            }
            Ok(picked)
        })
        .await
    }
    #[cfg(not(windows))]
    {
        let _ = (window, initial_dir, state);
        Err("当前仅支持 Windows 原生对话框".into())
    }
}

#[tauri::command]
pub async fn pick_document_file(
    window: WebviewWindow,
    initial_dir: Option<String>,
    state: State<'_, AppState>,
) -> Result<Option<FileDescriptor>, String> {
    #[cfg(windows)]
    {
        let hwnd = window.hwnd().map(|h| h.0 as isize).unwrap_or(0);
        let dir = initial_dir.unwrap_or_default();
        let server = state.prism.asset_server.clone();
        run_blocking(move || {
            let picked = super::dialogs::pick_document(hwnd, dir)?;
            match picked {
                Some(path_str) => inspect_file_internal(&path_str, &server).map(Some),
                None => Ok(None),
            }
        })
        .await
    }
    #[cfg(not(windows))]
    {
        let _ = (window, initial_dir, state);
        Err("当前仅支持 Windows 原生对话框".into())
    }
}

#[tauri::command]
pub async fn pick_image_files(
    window: WebviewWindow,
    initial_dir: Option<String>,
) -> Result<Vec<String>, String> {
    #[cfg(windows)]
    {
        let hwnd = window.hwnd().map(|h| h.0 as isize).unwrap_or(0);
        let dir = initial_dir.unwrap_or_default();
        run_blocking(move || super::dialogs::pick_images(hwnd, dir)).await
    }
    #[cfg(not(windows))]
    {
        let _ = (window, initial_dir);
        Err("当前仅支持 Windows 原生对话框".into())
    }
}

#[tauri::command]
pub async fn pick_save_document(
    window: WebviewWindow,
    initial_dir: Option<String>,
    default_name: Option<String>,
    state: State<'_, AppState>,
) -> Result<Option<String>, String> {
    #[cfg(windows)]
    {
        let hwnd = window.hwnd().map(|h| h.0 as isize).unwrap_or(0);
        let dir = initial_dir.unwrap_or_default();
        let def_name = default_name.unwrap_or_else(|| "untitled.py".into());
        let server = state.prism.asset_server.clone();
        run_blocking(move || {
            let picked = super::dialogs::pick_save_file(hwnd, dir, def_name)?;
            if let Some(ref p) = picked {
                server.authorize_file_context(Path::new(p));
            }
            Ok(picked)
        })
        .await
    }
    #[cfg(not(windows))]
    {
        let _ = (window, initial_dir, default_name, state);
        Err("当前仅支持 Windows 原生对话框".into())
    }
}

#[tauri::command]
pub async fn pick_save_pdf_file(
    window: WebviewWindow,
    initial_dir: Option<String>,
    default_name: Option<String>,
    state: State<'_, AppState>,
) -> Result<Option<String>, String> {
    #[cfg(windows)]
    {
        let hwnd = window.hwnd().map(|h| h.0 as isize).unwrap_or(0);
        let dir = initial_dir.unwrap_or_default();
        let def_name = default_name.unwrap_or_else(|| "document.pdf".into());
        let server = state.prism.asset_server.clone();
        run_blocking(move || {
            let picked = super::dialogs::pick_save_pdf(hwnd, dir, def_name)?;
            if let Some(ref p) = picked {
                server.authorize_file_context(Path::new(p));
            }
            Ok(picked)
        })
        .await
    }
    #[cfg(not(windows))]
    {
        let _ = (window, initial_dir, default_name, state);
        Err("当前仅支持 Windows 原生对话框".into())
    }
}

#[tauri::command]
pub async fn export_markdown_to_pdf(
    html_document: String,
    output_pdf_path: String,
    markdown_path: Option<String>,
    state: State<'_, AppState>,
) -> Result<super::markdown_pdf::ExportMarkdownPdfResult, String> {
    let server = state.prism.asset_server.clone();
    run_blocking(move || {
        if let Some(ref md_p) = markdown_path {
            let cleaned_md = normalize_windows_path(md_p);
            if !cleaned_md.is_empty() {
                server.authorize_file_context(Path::new(&cleaned_md));
            }
        }
        let result = super::markdown_pdf::export_html_to_pdf(&html_document, &output_pdf_path)?;
        server.authorize_file_context(Path::new(&result.pdf_path));
        Ok(result)
    })
    .await
}

#[tauri::command]
pub async fn inspect_path(
    path: String,
    state: State<'_, AppState>,
) -> Result<Option<FileDescriptor>, String> {
    let server = state.prism.asset_server.clone();
    run_blocking(move || {
        let cleaned = normalize_windows_path(&path);
        let p = Path::new(&cleaned);
        if !p.exists() {
            return Ok(None);
        }
        if p.is_dir() {
            server.authorize_dir(p);
            let name = p
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(&cleaned)
                .to_string();
            let slash_path = to_slash_path(p);
            return Ok(Some(FileDescriptor {
                name,
                path: cleaned,
                slash_path,
                kind: "folder".to_string(),
                language: None,
                size_bytes: 0,
                modified_ms: 0,
            }));
        }
        inspect_file_internal(&cleaned, &server).map(Some)
    })
    .await
}

fn inspect_file_internal(path_str: &str, server: &AssetServer) -> Result<FileDescriptor, String> {
    let cleaned = normalize_windows_path(path_str);
    let p = Path::new(&cleaned);
    if !p.is_file() {
        return Err(format!("文件不存在：{}", cleaned));
    }
    let (kind, lang) = classify_file(p);
    server.authorize_file_context(p);

    let meta = std::fs::metadata(p).map_err(|e| format!("无法读取文件信息：{e}"))?;
    let modified_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let name = p
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(&cleaned)
        .to_string();
    let slash_path = to_slash_path(p);

    Ok(FileDescriptor {
        name,
        path: cleaned,
        slash_path,
        kind: kind.to_string(),
        language: Some(lang),
        size_bytes: meta.len(),
        modified_ms,
    })
}

const INITIAL_WORKSPACE_SCAN_BUDGET: usize = 20_000;
const INITIAL_WORKSPACE_SCAN_MAX_DEPTH: usize = 8;

#[tauri::command]
pub fn get_auto_start_status() -> Result<super::autostart::AutoStartStatus, String> {
    super::autostart::get_status()
}

#[tauri::command]
pub fn set_auto_start_enabled(enabled: bool) -> Result<super::autostart::AutoStartStatus, String> {
    super::autostart::set_enabled(enabled)
}

#[tauri::command]
pub fn get_app_runtime_info(
    state: State<'_, AppState>,
) -> Result<super::portable_updater::AppRuntimeInfo, String> {
    let exe_path = std::env::current_exe()
        .map(|p| normalize_windows_path(&p.to_string_lossy()))
        .unwrap_or_default();
    Ok(super::portable_updater::AppRuntimeInfo {
        is_portable: state.prism.paths.is_portable,
        arch: super::portable_updater::current_windows_arch().to_string(),
        exe_path,
    })
}

#[tauri::command]
pub async fn install_portable_update(
    app: AppHandle,
    window: WebviewWindow,
    version: String,
    repo_slug: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    if !state.prism.paths.is_portable {
        return Err("当前为安装版，请使用内置安装程序更新通道。".into());
    }
    let win_clone = window.clone();
    let (cur_exe, staged_exe, temp_zip) = run_blocking(move || {
        super::portable_updater::download_and_stage_portable_update(
            &win_clone,
            &version,
            repo_slug.as_deref(),
        )
    })
    .await?;
    super::portable_updater::launch_swap_helper_and_exit(app, cur_exe, staged_exe, temp_zip)
}

#[tauri::command]
pub async fn watch_workspace_roots(
    window: WebviewWindow,
    root_paths: Vec<String>,
    state: State<'_, AppState>,
) -> Result<usize, String> {
    state.prism.watcher.set_watched_roots(window, root_paths)
}

#[tauri::command]
pub async fn scan_workspace(
    folder_path: String,
    state: State<'_, AppState>,
) -> Result<FileTreeNode, String> {
    let server = state.prism.asset_server.clone();
    run_blocking(move || {
        let cleaned = normalize_windows_path(&folder_path);
        let root = Path::new(&cleaned);
        if !root.is_dir() {
            return Err(format!("文件夹不存在：{}", cleaned));
        }
        server.authorize_dir(root);
        let mut budget: usize = INITIAL_WORKSPACE_SCAN_BUDGET;
        let children = scan_dir_bfs(root, INITIAL_WORKSPACE_SCAN_MAX_DEPTH, &mut budget);
        let name = root
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(&cleaned)
            .to_string();
        let slash_path = to_slash_path(root);

        Ok(FileTreeNode {
            name,
            path: cleaned,
            slash_path,
            kind: "folder".to_string(),
            language: None,
            size_bytes: 0,
            children,
            truncated: false,
        })
    })
    .await
}

fn dir_has_any_visible_entry(dir: &Path) -> bool {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return false;
    };
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_file() {
            return true;
        }
        if ft.is_dir() {
            if let Some(name) = entry.file_name().to_str() {
                if !should_skip_dir(name) {
                    return true;
                }
            }
        }
    }
    false
}

/// Level-by-level breadth-first workspace scan with fair sibling budgeting.
/// Guarantees top-level and shallow directories across all sibling projects
/// are scanned before deep/massive folders (e.g. toolchains / datasets) consume
/// the budget; any unexpanded directory is flagged `truncated = true` so the
/// sidebar can lazy-load it on demand when expanded.
fn scan_dir_bfs(root: &Path, max_depth: usize, budget: &mut usize) -> Vec<FileTreeNode> {
    if *budget == 0 {
        return Vec::new();
    }

    struct ArenaEntry {
        parent_idx: usize,
        abs_path: PathBuf,
        depth: usize,
        node: FileTreeNode,
    }

    let mut arena: Vec<ArenaEntry> = vec![ArenaEntry {
        parent_idx: 0,
        abs_path: root.to_path_buf(),
        depth: 0,
        node: FileTreeNode {
            name: String::new(),
            path: String::new(),
            slash_path: String::new(),
            kind: "folder".to_string(),
            language: None,
            size_bytes: 0,
            children: Vec::new(),
            truncated: false,
        },
    }];

    let mut queue: VecDeque<usize> = VecDeque::new();
    queue.push_back(0);

    while let Some(dir_idx) = queue.pop_front() {
        let depth = arena[dir_idx].depth;
        let dir_path = arena[dir_idx].abs_path.clone();

        if *budget == 0 {
            if dir_idx != 0 {
                arena[dir_idx].node.truncated = true;
            }
            continue;
        }

        if depth >= max_depth {
            if dir_idx != 0 && dir_has_any_visible_entry(&dir_path) {
                arena[dir_idx].node.truncated = true;
            }
            continue;
        }

        let Ok(entries) = std::fs::read_dir(&dir_path) else {
            continue;
        };

        let mut subdirs: Vec<(PathBuf, String)> = Vec::new();
        let mut files: Vec<(PathBuf, String, u64)> = Vec::new();

        for entry in entries.flatten() {
            let path = entry.path();
            let Some(name_owned) = path
                .file_name()
                .and_then(|n| n.to_str())
                .map(|s| s.to_string())
            else {
                continue;
            };
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_dir() {
                if should_skip_dir(&name_owned) {
                    continue;
                }
                subdirs.push((path, name_owned));
            } else if ft.is_file() {
                if name_owned.starts_with("~$") {
                    continue;
                }
                let size_bytes = entry.metadata().map(|m| m.len()).unwrap_or(0);
                files.push((path, name_owned, size_bytes));
            }
        }

        subdirs.sort_by(|a, b| a.1.to_lowercase().cmp(&b.1.to_lowercase()));
        files.sort_by(|a, b| a.1.to_lowercase().cmp(&b.1.to_lowercase()));

        // Fair share: if other directories are waiting in the BFS queue, reserve budget
        // so one huge folder cannot starve sibling folders at the same depth.
        let queued_others = queue.len();
        let local_cap = if queued_others == 0 || dir_idx == 0 {
            *budget
        } else {
            let reserve_each = if *budget > queued_others.saturating_mul(64) {
                64
            } else {
                (*budget / (queued_others + 1)).max(1)
            };
            let reserved = queued_others.saturating_mul(reserve_each);
            budget
                .saturating_sub(reserved)
                .max(*budget / (queued_others + 1))
                .max(1)
        };

        let mut used_here = 0usize;
        let mut dir_truncated = false;

        // Always prioritize immediate subdirectories before files so folder structure stays intact.
        for (sub_path, sub_name) in subdirs {
            if used_here >= local_cap || *budget == 0 {
                dir_truncated = true;
                break;
            }
            used_here += 1;
            *budget = budget.saturating_sub(1);
            let child_idx = arena.len();
            arena.push(ArenaEntry {
                parent_idx: dir_idx,
                abs_path: sub_path.clone(),
                depth: depth + 1,
                node: FileTreeNode {
                    name: sub_name,
                    path: normalize_windows_path(&sub_path.to_string_lossy()),
                    slash_path: to_slash_path(&sub_path),
                    kind: "folder".to_string(),
                    language: None,
                    size_bytes: 0,
                    children: Vec::new(),
                    truncated: false,
                },
            });
            queue.push_back(child_idx);
        }

        for (file_path, file_name, size_bytes) in files {
            if used_here >= local_cap || *budget == 0 {
                dir_truncated = true;
                break;
            }
            used_here += 1;
            *budget = budget.saturating_sub(1);
            let (kind, lang) = classify_file(&file_path);
            arena.push(ArenaEntry {
                parent_idx: dir_idx,
                abs_path: file_path.clone(),
                depth: depth + 1,
                node: FileTreeNode {
                    name: file_name,
                    path: normalize_windows_path(&file_path.to_string_lossy()),
                    slash_path: to_slash_path(&file_path),
                    kind: kind.to_string(),
                    language: Some(lang),
                    size_bytes,
                    children: Vec::new(),
                    truncated: false,
                },
            });
        }

        if dir_truncated && dir_idx != 0 {
            arena[dir_idx].node.truncated = true;
        }
    }

    // Reconstruct tree bottom-up (children always have higher arena indices than parents).
    for _ in (1..arena.len()).rev() {
        let mut entry = arena.pop().expect("arena index valid");
        entry.node.children.reverse();
        arena[entry.parent_idx].node.children.push(entry.node);
    }

    let mut root_children = arena.pop().map(|e| e.node.children).unwrap_or_default();
    root_children.reverse();
    root_children
}

#[cfg(test)]
fn scan_dir_recursive(dir: &Path, depth: usize, budget: &mut usize) -> Vec<FileTreeNode> {
    let max_depth = INITIAL_WORKSPACE_SCAN_MAX_DEPTH.saturating_sub(depth).max(1);
    scan_dir_bfs(dir, max_depth, budget)
}

#[tauri::command]
pub async fn read_markdown_document(
    file_path: String,
    state: State<'_, AppState>,
) -> Result<TextDocumentPayload, String> {
    let server = state.prism.asset_server.clone();
    run_blocking(move || {
        let cleaned = normalize_windows_path(&file_path);
        let path = Path::new(&cleaned);
        if !path.is_file() {
            return Err(format!("找不到文件：{}", cleaned));
        }
        server.authorize_file_context(path);

        let meta = std::fs::metadata(path).map_err(|e| format!("读取元数据失败：{e}"))?;
        if meta.len() > 20 * 1024 * 1024 {
            return Err(format!(
                "文件较大（{:.1} MB），超过代码编辑器安全读取上限（20 MB），请使用轻量预览或外部程序打开。",
                meta.len() as f64 / (1024.0 * 1024.0)
            ));
        }

        let bytes = std::fs::read(path).map_err(|e| format!("读取文件失败：{e}"))?;
        let slice = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(&bytes);
        let content = super::runner::decode_console_bytes(slice);

        let modified_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);

        let (_, lang) = classify_file(path);
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(&cleaned)
            .to_string();
        let parent_slash = path.parent().map(to_slash_path).unwrap_or_default();
        let slash_path = to_slash_path(path);

        Ok(TextDocumentPayload {
            name,
            path: cleaned,
            slash_path,
            parent_slash_path: parent_slash,
            language: lang,
            content,
            size_bytes: meta.len(),
            modified_ms,
        })
    })
    .await
}

fn is_probably_binary(bytes: &[u8]) -> bool {
    if bytes.is_empty() {
        return false;
    }
    let sample = &bytes[..bytes.len().min(4096)];
    if sample.contains(&0) {
        return true;
    }
    let non_text = sample
        .iter()
        .filter(|&&b| b < 0x09 || (b > 0x0d && b < 0x20 && b != 0x1b))
        .count();
    non_text * 4 > sample.len()
}

fn format_hex_header_preview(bytes: &[u8], max_len: usize) -> String {
    let slice = &bytes[..bytes.len().min(max_len)];
    let mut out = String::new();
    for (row_idx, chunk) in slice.chunks(16).enumerate() {
        let offset = row_idx * 16;
        out.push_str(&format!("{offset:08X}  "));
        for i in 0..16 {
            if let Some(b) = chunk.get(i) {
                out.push_str(&format!("{b:02X} "));
            } else {
                out.push_str("   ");
            }
            if i == 7 {
                out.push(' ');
            }
        }
        out.push_str(" |");
        for &b in chunk {
            let ch = if (0x20..=0x7e).contains(&b) {
                b as char
            } else {
                '.'
            };
            out.push(ch);
        }
        out.push_str("|\n");
    }
    out
}

#[tauri::command]
pub async fn read_file_text_preview(
    file_path: String,
    max_bytes: Option<usize>,
    state: State<'_, AppState>,
) -> Result<FileTextPreviewPayload, String> {
    let server = state.prism.asset_server.clone();
    run_blocking(move || {
        use std::io::Read;
        let cleaned = normalize_windows_path(&file_path);
        let path = Path::new(&cleaned);
        if !path.is_file() {
            return Err(format!("找不到文件：{}", cleaned));
        }
        server.authorize_file_context(path);

        let meta = std::fs::metadata(path).map_err(|e| format!("读取文件信息失败：{e}"))?;
        let size_bytes = meta.len();
        let cap = max_bytes.unwrap_or(256 * 1024).clamp(1024, 1024 * 1024);

        let file = std::fs::File::open(path).map_err(|e| format!("打开文件失败：{e}"))?;
        let mut buf = Vec::with_capacity(cap.min(size_bytes as usize));
        file.take(cap as u64)
            .read_to_end(&mut buf)
            .map_err(|e| format!("读取文件预览失败：{e}"))?;

        let preview_bytes = buf.len();
        let truncated = size_bytes > preview_bytes as u64;
        let is_binary = is_probably_binary(&buf);
        let content = if is_binary {
            format_hex_header_preview(&buf, 512)
        } else {
            let slice = buf.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(&buf);
            super::runner::decode_console_bytes(slice)
        };

        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(&cleaned)
            .to_string();

        Ok(FileTextPreviewPayload {
            name,
            path: cleaned,
            content,
            size_bytes,
            preview_bytes,
            truncated,
            is_binary,
        })
    })
    .await
}

#[tauri::command]
pub async fn save_text_document(
    file_path: String,
    content: String,
    state: State<'_, AppState>,
) -> Result<SaveResult, String> {
    let server = state.prism.asset_server.clone();
    run_blocking(move || {
        let cleaned = normalize_windows_path(&file_path);
        let path = Path::new(&cleaned);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("创建目录失败：{e}"))?;
        }
        std::fs::write(path, content.as_bytes()).map_err(|e| format!("保存文件失败：{e}"))?;
        server.authorize_file_context(path);

        let meta = std::fs::metadata(path).map_err(|e| format!("读取保存结果失败：{e}"))?;
        let modified_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(&cleaned)
            .to_string();
        let slash_path = to_slash_path(path);

        Ok(SaveResult {
            path: cleaned,
            slash_path,
            name,
            size_bytes: meta.len(),
            modified_ms,
        })
    })
    .await
}

#[tauri::command]
pub async fn save_preferences(
    preferences: UserPreferences,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let paths = state.prism.paths.clone();
    run_blocking(move || paths.save_preferences(&preferences)).await
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ExplorerRevealAction {
    /// Open parent folder and highlight/select this exact existing file.
    SelectFile(String),
    /// Open this existing folder directly.
    OpenDir(String),
}

fn sanitize_explorer_path(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches('"').trim();
    let without_uri = trimmed
        .strip_prefix("file:///")
        .or_else(|| trimmed.strip_prefix("file://"))
        .unwrap_or(trimmed);
    let mut normalized = normalize_windows_path(without_uri);
    if let Some(unc) = normalized.strip_prefix(r"\\?\UNC\") {
        normalized = format!(r"\\{}", unc);
    } else if let Some(plain) = normalized.strip_prefix(r"\\?\") {
        normalized = plain.to_string();
    }
    // Strip trailing backslashes except on drive root like `D:\`
    while normalized.len() > 3 && normalized.ends_with('\\') {
        normalized.pop();
    }
    normalized
}

fn resolve_explorer_action(raw: &str) -> Result<ExplorerRevealAction, String> {
    let cleaned = sanitize_explorer_path(raw);
    if cleaned.is_empty() {
        return Err("目标路径为空".to_string());
    }
    let p = Path::new(&cleaned);
    if p.is_file() {
        return Ok(ExplorerRevealAction::SelectFile(cleaned));
    }
    if p.is_dir() {
        return Ok(ExplorerRevealAction::OpenDir(cleaned));
    }
    // File/folder may have been moved or not saved yet: walk up to the closest existing parent directory
    // instead of passing a nonexistent path to explorer.exe (which falls back to C:\Users\...\Documents).
    let mut cursor = p.parent();
    while let Some(parent) = cursor {
        if parent.is_dir() {
            return Ok(ExplorerRevealAction::OpenDir(sanitize_explorer_path(
                &parent.to_string_lossy(),
            )));
        }
        cursor = parent.parent();
    }
    Err(format!("目标路径不存在：{}", cleaned))
}

#[cfg(windows)]
fn build_explorer_raw_arg(action: &ExplorerRevealAction) -> String {
    match action {
        ExplorerRevealAction::SelectFile(file) => format!("/select,\"{}\"", file),
        ExplorerRevealAction::OpenDir(dir) => format!("\"{}\"", dir),
    }
}

#[cfg(windows)]
fn select_file_via_shell_api(file_path: &str) -> bool {
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED};
    use windows::Win32::UI::Shell::{ILCreateFromPathW, ILFree, SHOpenFolderAndSelectItems};

    unsafe {
        let hr_com = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let need_uninit = hr_com.is_ok();
        let wide = HSTRING::from(file_path);
        let pidl = ILCreateFromPathW(PCWSTR(wide.as_ptr()));
        let ok = if !pidl.is_null() {
            let res = SHOpenFolderAndSelectItems(pidl, None, 0).is_ok();
            ILFree(Some(pidl));
            res
        } else {
            false
        };
        if need_uninit {
            CoUninitialize();
        }
        ok
    }
}

pub(crate) fn reveal_path_in_explorer(raw_path: &str) -> Result<(), String> {
    let action = resolve_explorer_action(raw_path)?;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if let ExplorerRevealAction::SelectFile(ref file_path) = action {
            // Native Win32 Shell API opens the file's parent folder and selects the file reliably
            // even with spaces, Chinese characters, commas, or brackets in the path.
            if select_file_via_shell_api(file_path) {
                return Ok(());
            }
        }
        // IMPORTANT: Use raw_arg so Rust NEVER wraps `/select,` inside the quotes!
        // Standard `.arg("/select,D:\\a b\\c.md")` becomes `"/select,D:\a b\c.md"`, which
        // explorer.exe rejects and silently falls back to C:\Users\<user>\Documents.
        let raw_arg = build_explorer_raw_arg(&action);
        std::process::Command::new("explorer.exe")
            .raw_arg(&raw_arg)
            .spawn()
            .map_err(|e| format!("无法打开资源管理器：{e}"))?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = action;
        Ok(())
    }
}

#[tauri::command]
pub async fn reveal_in_explorer(path: String) -> Result<(), String> {
    run_blocking(move || reveal_path_in_explorer(&path)).await
}

#[tauri::command]
pub async fn get_office_engines_info() -> Result<super::office::OfficeEnginesInfo, String> {
    run_blocking(|| Ok(super::office::detect_office_engines())).await
}

#[tauri::command]
pub async fn get_office_cache_stats(
    state: State<'_, AppState>,
) -> Result<super::office::OfficeCacheStats, String> {
    let data_dir = state.prism.paths.data_dir.clone();
    run_blocking(move || Ok(super::office::get_office_cache_stats(&data_dir))).await
}

#[tauri::command]
pub async fn clear_office_preview_cache(
    state: State<'_, AppState>,
) -> Result<super::office::OfficeCacheStats, String> {
    let data_dir = state.prism.paths.data_dir.clone();
    run_blocking(move || super::office::clear_office_preview_cache(&data_dir)).await
}

#[tauri::command]
pub async fn prepare_office_pdf_preview(
    file_path: String,
    force_refresh: Option<bool>,
    state: State<'_, AppState>,
) -> Result<super::office::OfficePdfPreviewPayload, String> {
    let data_dir = state.prism.paths.data_dir.clone();
    let server = state.prism.asset_server.clone();
    let force = force_refresh.unwrap_or(false);
    run_blocking(move || {
        let payload = super::office::prepare_office_pdf_preview(&data_dir, &file_path, force)?;
        let cache_dir = data_dir.join("office-cache");
        server.authorize_dir(&cache_dir);
        server.authorize_file_context(Path::new(&payload.pdf_path));
        Ok(payload)
    })
    .await
}

#[tauri::command]
pub async fn read_office_structured_preview(
    file_path: String,
    state: State<'_, AppState>,
) -> Result<super::office::OfficeStructuredPreview, String> {
    let data_dir = state.prism.paths.data_dir.clone();
    let server = state.prism.asset_server.clone();
    run_blocking(move || {
        let payload = super::office::read_office_structured_preview(&data_dir, &file_path)?;
        let cache_dir = data_dir.join("office-cache");
        if cache_dir.is_dir() {
            server.authorize_dir(&cache_dir);
        }
        Ok(payload)
    })
    .await
}

#[tauri::command]
pub async fn get_context_menu_status() -> Result<super::context_menu::ContextMenuStatus, String> {
    run_blocking(super::context_menu::get_status).await
}

#[tauri::command]
pub async fn set_context_menu_enabled(
    enabled: bool,
) -> Result<super::context_menu::ContextMenuStatus, String> {
    run_blocking(move || super::context_menu::set_enabled(enabled)).await
}

#[tauri::command]
pub async fn get_global_hotkey_status(
    state: State<'_, AppState>,
) -> Result<super::global_hotkey::GlobalHotkeyStatus, String> {
    Ok(state.prism.global_hotkey.status())
}

#[tauri::command]
pub async fn set_global_hotkey_config(
    enabled: bool,
    shortcut: String,
    state: State<'_, AppState>,
) -> Result<super::global_hotkey::GlobalHotkeyStatus, String> {
    let mgr = state.prism.global_hotkey.clone();
    let paths = state.prism.paths.clone();
    run_blocking(move || {
        let status = mgr.reconfigure(enabled, shortcut.clone());
        let mut prefs = paths.load_preferences();
        prefs.global_hotkey_enabled = enabled;
        prefs.global_hotkey = shortcut;
        let _ = paths.save_preferences(&prefs);
        Ok(status)
    })
    .await
}

#[tauri::command]
pub async fn set_close_to_tray(enabled: bool, state: State<'_, AppState>) -> Result<bool, String> {
    state
        .prism
        .close_to_tray
        .store(enabled, std::sync::atomic::Ordering::Relaxed);
    let paths = state.prism.paths.clone();
    run_blocking(move || {
        let mut prefs = paths.load_preferences();
        prefs.close_to_tray = enabled;
        paths.save_preferences(&prefs)?;
        Ok(enabled)
    })
    .await
}

#[tauri::command]
pub async fn list_terminal_profiles(
    workspace_dir: Option<String>,
) -> Result<Vec<super::terminal::TerminalProfile>, String> {
    run_blocking(move || {
        Ok(super::terminal::discover_terminal_profiles(
            workspace_dir.as_deref(),
        ))
    })
    .await
}

#[tauri::command]
pub async fn start_interactive_terminal(
    cwd: Option<String>,
    profile_id: Option<String>,
    cols: Option<u16>,
    rows: Option<u16>,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<super::terminal::TerminalSessionInfo, String> {
    let term = state.prism.terminal.clone();
    run_blocking(move || term.start_session(app, cwd, profile_id, cols, rows)).await
}

#[tauri::command]
pub async fn write_terminal_input(
    session_id: String,
    input: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let term = state.prism.terminal.clone();
    run_blocking(move || term.write_input(&session_id, &input)).await
}

#[tauri::command]
pub async fn resize_terminal(
    session_id: String,
    cols: u16,
    rows: u16,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let term = state.prism.terminal.clone();
    run_blocking(move || term.resize(&session_id, cols, rows)).await
}

#[tauri::command]
pub async fn stop_interactive_terminal(
    session_id: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let term = state.prism.terminal.clone();
    run_blocking(move || term.stop_session(&session_id)).await
}

#[tauri::command]
pub async fn get_workspace_git_status(
    root_path: String,
) -> Result<super::git_panel::GitWorkspaceStatus, String> {
    run_blocking(move || super::git_panel::get_workspace_git_status(&root_path)).await
}

#[tauri::command]
pub async fn get_git_file_diff(
    root_path: String,
    rel_path: String,
    staged: bool,
) -> Result<super::git_panel::GitDiffPayload, String> {
    run_blocking(move || super::git_panel::get_git_file_diff(&root_path, &rel_path, staged)).await
}

#[tauri::command]
pub async fn git_stage_file(root_path: String, rel_path: String) -> Result<(), String> {
    run_blocking(move || super::git_panel::git_stage_file(&root_path, &rel_path)).await
}

#[tauri::command]
pub async fn git_unstage_file(root_path: String, rel_path: String) -> Result<(), String> {
    run_blocking(move || super::git_panel::git_unstage_file(&root_path, &rel_path)).await
}

#[tauri::command]
pub async fn git_commit_changes(
    root_path: String,
    message: String,
    stage_all: Option<bool>,
) -> Result<String, String> {
    run_blocking(move || {
        super::git_panel::git_commit_changes(&root_path, &message, stage_all.unwrap_or(false))
    })
    .await
}

#[tauri::command]
pub async fn git_sync_remote(root_path: String, action: String) -> Result<String, String> {
    run_blocking(move || super::git_panel::git_sync_remote(&root_path, &action)).await
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InsertedMarkdownImage {
    pub saved_path: String,
    pub slash_path: String,
    pub relative_path: String,
    pub markdown_href: String,
    pub alt_text: String,
    pub copied: bool,
}

fn is_supported_image_extension(ext: &str) -> bool {
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "png" | "jpg" | "jpeg" | "jfif" | "webp" | "gif" | "svg" | "bmp" | "avif" | "ico"
    )
}

fn sanitize_image_filename_stem(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            c if c.is_control() => '_',
            _ => c,
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        "image".to_string()
    } else {
        trimmed.chars().take(80).collect()
    }
}

fn encode_markdown_image_href(posix_path: &str) -> String {
    let mut out = String::with_capacity(posix_path.len() + 8);
    for ch in posix_path.chars() {
        match ch {
            ' ' => out.push_str("%20"),
            '(' => out.push_str("%28"),
            ')' => out.push_str("%29"),
            '#' => out.push_str("%23"),
            '?' => out.push_str("%3F"),
            '%' => out.push_str("%25"),
            '<' => out.push_str("%3C"),
            '>' => out.push_str("%3E"),
            _ => out.push(ch),
        }
    }
    out
}

fn compute_relative_posix_path(base_dir: &Path, target_file: &Path) -> Option<String> {
    let base_canon = std::fs::canonicalize(base_dir).unwrap_or_else(|_| base_dir.to_path_buf());
    let target_canon =
        std::fs::canonicalize(target_file).unwrap_or_else(|_| target_file.to_path_buf());

    let base_str = normalize_windows_path(&base_canon.to_string_lossy());
    let target_str = normalize_windows_path(&target_canon.to_string_lossy());

    let base_parts: Vec<&str> = base_str
        .split('\\')
        .filter(|s| !s.is_empty())
        .collect();
    let target_parts: Vec<&str> = target_str
        .split('\\')
        .filter(|s| !s.is_empty())
        .collect();

    if base_parts.is_empty() || target_parts.is_empty() {
        return None;
    }

    // Different drive letters on Windows (e.g. C: vs D:) cannot form a relative path
    if !base_parts[0].eq_ignore_ascii_case(target_parts[0]) {
        return None;
    }

    let mut common = 0usize;
    while common < base_parts.len()
        && common < target_parts.len()
        && base_parts[common].eq_ignore_ascii_case(target_parts[common])
    {
        common += 1;
    }

    let mut rel_parts: Vec<&str> = Vec::new();
    for _ in common..base_parts.len() {
        rel_parts.push("..");
    }
    for part in &target_parts[common..] {
        rel_parts.push(part);
    }

    if rel_parts.is_empty() {
        return None;
    }
    Some(rel_parts.join("/"))
}

fn choose_markdown_assets_dir(doc_dir: &Path) -> PathBuf {
    let images_dir = doc_dir.join("images");
    if images_dir.is_dir() {
        return images_dir;
    }
    let assets_dir = doc_dir.join("assets");
    if assets_dir.is_dir() {
        return assets_dir;
    }
    images_dir
}

fn pick_unique_image_dest(assets_dir: &Path, stem: &str, ext: &str, incoming_bytes: Option<&[u8]>) -> PathBuf {
    let safe_stem = sanitize_image_filename_stem(stem);
    let safe_ext = ext.trim_start_matches('.').to_ascii_lowercase();
    let final_ext = if is_supported_image_extension(&safe_ext) {
        safe_ext
    } else {
        "png".to_string()
    };

    let primary = assets_dir.join(format!("{safe_stem}.{final_ext}"));
    if !primary.exists() {
        return primary;
    }
    // Reuse identical image already stored under the exact same name (prevents duplicate clutter)
    if let Some(bytes) = incoming_bytes {
        if let Ok(existing) = std::fs::read(&primary) {
            if existing == bytes {
                return primary;
            }
        }
    }

    for idx in 2..10000 {
        let candidate = assets_dir.join(format!("{safe_stem}_{idx}.{final_ext}"));
        if !candidate.exists() {
            return candidate;
        }
        if let Some(bytes) = incoming_bytes {
            if let Ok(existing) = std::fs::read(&candidate) {
                if existing == bytes {
                    return candidate;
                }
            }
        }
    }
    let ts = chrono::Local::now().format("%Y%m%d_%H%M%S_%3f");
    assets_dir.join(format!("{safe_stem}_{ts}.{final_ext}"))
}

fn import_markdown_image_internal(
    markdown_path: &str,
    source_path: Option<&str>,
    base64_data: Option<&str>,
    suggested_name: Option<&str>,
    copy_mode: &str,
    server: Option<&super::asset_server::AssetServer>,
) -> Result<InsertedMarkdownImage, String> {
    let cleaned_md = normalize_windows_path(markdown_path);
    if cleaned_md.is_empty() {
        return Err("请先保存当前 Markdown 文档，再插入本地图片".to_string());
    }
    let md_path = Path::new(&cleaned_md);
    let (doc_dir, doc_stem) = if md_path.is_dir() {
        (md_path.to_path_buf(), "doc".to_string())
    } else {
        let parent = md_path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .ok_or_else(|| "无法确定 Markdown 文档所在文件夹".to_string())?
            .to_path_buf();
        let stem = md_path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("image")
            .to_string();
        (parent, stem)
    };

    std::fs::create_dir_all(&doc_dir).map_err(|e| format!("无法创建文档目录：{e}"))?;
    if let Some(srv) = server {
        srv.authorize_dir(&doc_dir);
    }

    let mode = copy_mode.trim().to_ascii_lowercase();

    // Case 1: Existing local image file (picker / Explorer drag-drop / Sidebar drag-drop)
    if let Some(src_raw) = source_path.map(str::trim).filter(|s| !s.is_empty()) {
        let src_cleaned = normalize_windows_path(src_raw);
        let src_path = Path::new(&src_cleaned);
        if !src_path.is_file() {
            return Err(format!("图片文件不存在：{src_cleaned}"));
        }

        let ext = src_path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("png")
            .to_ascii_lowercase();
        if !is_supported_image_extension(&ext) {
            return Err(format!("暂不支持该图片格式：.{ext}"));
        }

        let stem = src_path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("image")
            .to_string();

        let rel_opt = compute_relative_posix_path(&doc_dir, src_path);
        let is_inside_doc_dir = rel_opt
            .as_deref()
            .map(|r| !r.starts_with("../") && r != "..")
            .unwrap_or(false);

        let should_copy = match mode.as_str() {
            "always_copy" => true,
            "relative_only" => false,
            _ => !is_inside_doc_dir, // "smart": reuse local project images, copy external ones into images/
        };

        if !should_copy {
            if let Some(srv) = server {
                srv.authorize_file_context(src_path);
            }
            let slash_path = to_slash_path(src_path);
            let relative_path = rel_opt.unwrap_or_else(|| slash_path.clone());
            let markdown_href = encode_markdown_image_href(&relative_path);
            return Ok(InsertedMarkdownImage {
                saved_path: src_cleaned,
                slash_path,
                relative_path,
                markdown_href,
                alt_text: stem,
                copied: false,
            });
        }

        let assets_dir = choose_markdown_assets_dir(&doc_dir);
        std::fs::create_dir_all(&assets_dir)
            .map_err(|e| format!("无法创建图片资源目录：{e}"))?;
        let bytes = std::fs::read(src_path).map_err(|e| format!("读取原图片失败：{e}"))?;
        let dest_path = pick_unique_image_dest(&assets_dir, &stem, &ext, Some(&bytes));
        if !dest_path.exists() {
            std::fs::write(&dest_path, &bytes)
                .map_err(|e| format!("复制图片到文档目录失败：{e}"))?;
        }
        if let Some(srv) = server {
            srv.authorize_dir(&assets_dir);
            srv.authorize_file_context(&dest_path);
        }

        let saved_path = normalize_windows_path(&dest_path.to_string_lossy());
        let slash_path = to_slash_path(&dest_path);
        let relative_path = compute_relative_posix_path(&doc_dir, &dest_path)
            .unwrap_or_else(|| slash_path.clone());
        let markdown_href = encode_markdown_image_href(&relative_path);
        return Ok(InsertedMarkdownImage {
            saved_path,
            slash_path,
            relative_path,
            markdown_href,
            alt_text: stem,
            copied: true,
        });
    }

    // Case 2: Raw image bytes from clipboard screenshot or browser drop
    let b64 = base64_data
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "未提供有效的图片路径或图片数据".to_string())?;
    let bytes = decode_standard_base64(b64)?;
    if bytes.is_empty() {
        return Err("剪贴板图片数据为空".to_string());
    }

    let raw_name = suggested_name.unwrap_or("").trim();
    let parsed_name = Path::new(raw_name);
    let parsed_ext = parsed_name
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("png")
        .to_ascii_lowercase();
    let ext = if is_supported_image_extension(&parsed_ext) {
        parsed_ext
    } else {
        "png".to_string()
    };

    let raw_stem = parsed_name
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .trim();
    let is_generic_paste = raw_stem.is_empty()
        || raw_stem.eq_ignore_ascii_case("image")
        || raw_stem.eq_ignore_ascii_case("clipboard")
        || raw_stem.eq_ignore_ascii_case("paste")
        || raw_stem.eq_ignore_ascii_case("blob");

    let (file_stem, alt_text) = if is_generic_paste {
        let ts = chrono::Local::now().format("%Y%m%d_%H%M%S");
        let short_doc: String = sanitize_image_filename_stem(&doc_stem)
            .chars()
            .take(24)
            .collect();
        (format!("{short_doc}_{ts}"), "图片说明".to_string())
    } else {
        (raw_stem.to_string(), raw_stem.to_string())
    };

    let assets_dir = choose_markdown_assets_dir(&doc_dir);
    std::fs::create_dir_all(&assets_dir).map_err(|e| format!("无法创建图片资源目录：{e}"))?;
    let dest_path = pick_unique_image_dest(&assets_dir, &file_stem, &ext, Some(&bytes));
    if !dest_path.exists() {
        std::fs::write(&dest_path, &bytes).map_err(|e| format!("保存剪贴板图片失败：{e}"))?;
    }
    if let Some(srv) = server {
        srv.authorize_dir(&assets_dir);
        srv.authorize_file_context(&dest_path);
    }

    let saved_path = normalize_windows_path(&dest_path.to_string_lossy());
    let slash_path = to_slash_path(&dest_path);
    let relative_path =
        compute_relative_posix_path(&doc_dir, &dest_path).unwrap_or_else(|| slash_path.clone());
    let markdown_href = encode_markdown_image_href(&relative_path);

    Ok(InsertedMarkdownImage {
        saved_path,
        slash_path,
        relative_path,
        markdown_href,
        alt_text,
        copied: true,
    })
}

#[tauri::command]
pub async fn import_markdown_image(
    markdown_path: String,
    source_path: Option<String>,
    base64_data: Option<String>,
    suggested_name: Option<String>,
    copy_mode: Option<String>,
    state: State<'_, AppState>,
) -> Result<InsertedMarkdownImage, String> {
    let server = state.prism.asset_server.clone();
    let mode = copy_mode.unwrap_or_else(|| "smart".to_string());
    run_blocking(move || {
        import_markdown_image_internal(
            &markdown_path,
            source_path.as_deref(),
            base64_data.as_deref(),
            suggested_name.as_deref(),
            &mode,
            Some(&server),
        )
    })
    .await
}

#[tauri::command]
pub async fn import_clipboard_markdown_images(
    markdown_path: String,
    copy_mode: Option<String>,
    state: State<'_, AppState>,
) -> Result<Vec<InsertedMarkdownImage>, String> {
    #[cfg(windows)]
    {
        let server = state.prism.asset_server.clone();
        let mode = copy_mode.unwrap_or_else(|| "smart".to_string());
        run_blocking(move || {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;

            let script = r#"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
if ([System.Windows.Forms.Clipboard]::ContainsFileDropList()) {
  $files = [System.Windows.Forms.Clipboard]::GetFileDropList()
  foreach ($f in $files) {
    if ($f) { [Console]::WriteLine('FILE:' + $f) }
  }
} elseif ([System.Windows.Forms.Clipboard]::ContainsImage()) {
  $img = [System.Windows.Forms.Clipboard]::GetImage()
  if ($null -ne $img) {
    $ms = New-Object System.IO.MemoryStream
    $img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    [Console]::WriteLine('PNG_B64:' + [Convert]::ToBase64String($ms.ToArray()))
    $ms.Dispose()
    $img.Dispose()
  }
}
"#;
            let output = std::process::Command::new("powershell.exe")
                .args(["-NoProfile", "-NonInteractive", "-STA", "-Command", script])
                .creation_flags(CREATE_NO_WINDOW)
                .output()
                .map_err(|e| format!("读取系统剪贴板失败：{e}"))?;

            let stdout = String::from_utf8_lossy(&output.stdout);
            let mut inserted = Vec::new();
            for line in stdout.lines() {
                if let Some(file_str) = line.strip_prefix("FILE:") {
                    let p = Path::new(file_str.trim());
                    let ext = p.extension().and_then(|e| e.to_str()).unwrap_or("");
                    if p.is_file() && is_supported_image_extension(ext) {
                        inserted.push(import_markdown_image_internal(
                            &markdown_path,
                            Some(file_str.trim()),
                            None,
                            None,
                            &mode,
                            Some(&server),
                        )?);
                    }
                } else if let Some(b64) = line.strip_prefix("PNG_B64:") {
                    let trimmed = b64.trim();
                    if !trimmed.is_empty() {
                        inserted.push(import_markdown_image_internal(
                            &markdown_path,
                            None,
                            Some(trimmed),
                            Some("image.png"),
                            &mode,
                            Some(&server),
                        )?);
                    }
                }
            }
            Ok(inserted)
        })
        .await
    }
    #[cfg(not(windows))]
    {
        let _ = (markdown_path, copy_mode, state);
        Ok(Vec::new())
    }
}

#[tauri::command]
pub async fn save_binary_file(
    file_path: String,
    base64_data: String,
    state: State<'_, AppState>,
) -> Result<SaveResult, String> {
    let server = state.prism.asset_server.clone();
    run_blocking(move || {
        let cleaned = normalize_windows_path(&file_path);
        let path = Path::new(&cleaned);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("无法创建父目录：{e}"))?;
        }
        let bytes = decode_standard_base64(&base64_data)?;
        std::fs::write(path, &bytes).map_err(|e| format!("保存二进制文件失败：{e}"))?;
        server.authorize_file_context(path);

        let meta = std::fs::metadata(path).map_err(|e| format!("读取保存结果失败：{e}"))?;
        let modified_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(&cleaned)
            .to_string();
        let slash_path = to_slash_path(path);
        Ok(SaveResult {
            path: cleaned,
            slash_path,
            name,
            size_bytes: meta.len(),
            modified_ms,
        })
    })
    .await
}

fn decode_standard_base64(raw: &str) -> Result<Vec<u8>, String> {
    let stripped = raw
        .split_once(',')
        .map(|(_, b64)| b64)
        .unwrap_or(raw);
    let mut out = Vec::with_capacity(stripped.len() * 3 / 4);
    let mut val: u32 = 0;
    let mut bits: i32 = -8;
    for &b in stripped.as_bytes() {
        if b.is_ascii_whitespace() || b == b'=' {
            continue;
        }
        let d = match b {
            b'A'..=b'Z' => (b - b'A') as u32,
            b'a'..=b'z' => (b - b'a' + 26) as u32,
            b'0'..=b'9' => (b - b'0' + 52) as u32,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            _ => return Err("无效的 Base64 数据".to_string()),
        };
        val = (val << 6) | d;
        bits += 6;
        if bits >= 0 {
            out.push(((val >> bits) & 0xFF) as u8);
            bits -= 8;
        }
    }
    Ok(out)
}

#[tauri::command]
pub async fn open_file_in_system(path: String) -> Result<(), String> {
    run_blocking(move || {
        let cleaned = normalize_windows_path(&path);
        let p = Path::new(&cleaned);
        if !p.exists() {
            return Err(format!("文件或目录不存在：{}", cleaned));
        }
        #[cfg(windows)]
        {
            use std::os::windows::ffi::OsStrExt;
            use windows::core::{w, PCWSTR};
            use windows::Win32::UI::Shell::ShellExecuteW;
            use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

            let wide_path: Vec<u16> = p
                .as_os_str()
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            let wide_dir: Option<Vec<u16>> = p.parent().map(|parent| {
                parent
                    .as_os_str()
                    .encode_wide()
                    .chain(std::iter::once(0))
                    .collect()
            });
            let dir_ptr = wide_dir
                .as_ref()
                .map(|w| PCWSTR(w.as_ptr()))
                .unwrap_or(PCWSTR::null());

            let hinst = unsafe {
                ShellExecuteW(
                    None,
                    w!("open"),
                    PCWSTR(wide_path.as_ptr()),
                    PCWSTR::null(),
                    dir_ptr,
                    SW_SHOWNORMAL,
                )
            };
            let code = hinst.0 as isize;
            if code <= 32 {
                let reason = match code {
                    2 | 3 => "找不到目标文件或路径",
                    5 => "系统拒绝访问该文件",
                    27 | 31 => "系统未找到此文件类型的默认关联程序，可点击「资源管理器」右键选择打开方式",
                    _ => "系统无法启动默认关联程序，可点击「资源管理器」手动打开",
                };
                return Err(format!("系统打开失败（错误码 {code}）：{reason}"));
            }
            Ok(())
        }
        #[cfg(not(windows))]
        {
            let _ = p;
            Ok(())
        }
    })
    .await
}

fn validate_single_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("名称不能为空".into());
    }
    if trimmed.contains(['\\', '/', ':', '*', '?', '"', '<', '>', '|']) || trimmed == "." || trimmed == ".." {
        return Err("名称包含非法字符".into());
    }
    Ok(trimmed.to_string())
}

#[tauri::command]
pub async fn create_workspace_item(
    parent_dir: String,
    name: String,
    is_dir: bool,
    state: State<'_, AppState>,
) -> Result<FileDescriptor, String> {
    let server = state.prism.asset_server.clone();
    run_blocking(move || {
        let valid_name = validate_single_name(&name)?;
        let parent_clean = normalize_windows_path(&parent_dir);
        let parent_path = Path::new(&parent_clean);
        if !parent_path.is_dir() {
            return Err(format!("目标目录不存在：{parent_clean}"));
        }
        let target = parent_path.join(&valid_name);
        if target.exists() {
            return Err(format!("已存在同名文件或文件夹：{valid_name}"));
        }
        if is_dir {
            std::fs::create_dir_all(&target).map_err(|e| format!("创建文件夹失败：{e}"))?;
            server.authorize_dir(&target);
            let target_clean = normalize_windows_path(&target.to_string_lossy());
            let slash_path = to_slash_path(&target);
            Ok(FileDescriptor {
                name: valid_name,
                path: target_clean,
                slash_path,
                kind: "folder".to_string(),
                language: None,
                size_bytes: 0,
                modified_ms: 0,
            })
        } else {
            let initial_bytes: Vec<u8> = if valid_name.to_ascii_lowercase().ends_with(".ipynb") {
                super::notebook::empty_notebook_json().into_bytes()
            } else {
                Vec::new()
            };
            std::fs::write(&target, &initial_bytes).map_err(|e| format!("创建文件失败：{e}"))?;
            inspect_file_internal(&target.to_string_lossy(), &server)
        }
    })
    .await
}

#[tauri::command]
pub async fn rename_workspace_item(
    old_path: String,
    new_name: String,
    state: State<'_, AppState>,
) -> Result<FileDescriptor, String> {
    let server = state.prism.asset_server.clone();
    run_blocking(move || {
        let valid_name = validate_single_name(&new_name)?;
        let old_clean = normalize_windows_path(&old_path);
        let old_p = Path::new(&old_clean);
        if !old_p.exists() {
            return Err(format!("原路径不存在：{old_clean}"));
        }
        let parent = old_p.parent().ok_or_else(|| "无法重命名根目录".to_string())?;
        let new_p = parent.join(&valid_name);
        if new_p.exists() && new_p != old_p {
            return Err(format!("已存在同名项：{valid_name}"));
        }
        std::fs::rename(old_p, &new_p).map_err(|e| format!("重命名失败：{e}"))?;
        if new_p.is_dir() {
            server.authorize_dir(&new_p);
            let new_clean = normalize_windows_path(&new_p.to_string_lossy());
            let slash_path = to_slash_path(&new_p);
            Ok(FileDescriptor {
                name: valid_name,
                path: new_clean,
                slash_path,
                kind: "folder".to_string(),
                language: None,
                size_bytes: 0,
                modified_ms: 0,
            })
        } else {
            inspect_file_internal(&new_p.to_string_lossy(), &server)
        }
    })
    .await
}

#[tauri::command]
pub async fn delete_workspace_item(path: String) -> Result<(), String> {
    run_blocking(move || {
        let cleaned = normalize_windows_path(&path);
        let p = Path::new(&cleaned);
        if !p.exists() {
            return Ok(());
        }
        if p.is_dir() {
            std::fs::remove_dir_all(p).map_err(|e| format!("删除文件夹失败：{e}"))?;
        } else {
            std::fs::remove_file(p).map_err(|e| format!("删除文件失败：{e}"))?;
        }
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn search_in_workspace(
    folder_path: String,
    query: String,
    case_sensitive: Option<bool>,
) -> Result<Vec<WorkspaceSearchHit>, String> {
    run_blocking(move || {
        let q_trimmed = query.trim();
        if q_trimmed.is_empty() {
            return Ok(Vec::new());
        }
        let cleaned = normalize_windows_path(&folder_path);
        let root = Path::new(&cleaned);
        if !root.is_dir() {
            return Ok(Vec::new());
        }
        let cs = case_sensitive.unwrap_or(false);
        let q_cmp = if cs {
            q_trimmed.to_string()
        } else {
            q_trimmed.to_lowercase()
        };
        let mut hits = Vec::new();
        let mut file_budget: usize = 2500;
        search_dir_recursive(root, 0, &q_cmp, cs, &mut file_budget, &mut hits);
        Ok(hits)
    })
    .await
}

fn search_dir_recursive(
    dir: &Path,
    depth: usize,
    q_cmp: &str,
    case_sensitive: bool,
    file_budget: &mut usize,
    hits: &mut Vec<WorkspaceSearchHit>,
) {
    if depth > 10 || *file_budget == 0 || hits.len() >= 200 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if *file_budget == 0 || hits.len() >= 200 {
            break;
        }
        let path = entry.path();
        let Some(name_str) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_dir() {
            if should_skip_dir(name_str) {
                continue;
            }
            search_dir_recursive(&path, depth + 1, q_cmp, case_sensitive, file_budget, hits);
        } else if ft.is_file() {
            let (kind, lang) = classify_file(&path);
            if !matches!(kind, "markdown" | "html" | "code" | "notebook") {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.len() > 2 * 1024 * 1024 {
                continue;
            }
            *file_budget = file_budget.saturating_sub(1);
            let Ok(bytes) = std::fs::read(&path) else {
                continue;
            };
            if bytes.iter().take(512).any(|&b| b == 0) {
                continue;
            }
            let content = super::runner::decode_console_bytes(&bytes);
            let clean_path = normalize_windows_path(&path.to_string_lossy());
            let slash_path = to_slash_path(&path);

            for (idx, line_text) in content.lines().enumerate() {
                let matched = if case_sensitive {
                    line_text.contains(q_cmp)
                } else {
                    line_text.to_lowercase().contains(q_cmp)
                };
                if matched {
                    let preview: String = line_text.trim().chars().take(120).collect();
                    hits.push(WorkspaceSearchHit {
                        path: clean_path.clone(),
                        slash_path: slash_path.clone(),
                        name: name_str.to_string(),
                        kind: kind.to_string(),
                        language: lang.clone(),
                        line: idx + 1,
                        preview,
                    });
                    if hits.len() >= 200 {
                        break;
                    }
                }
            }
        }
    }
}

#[tauri::command]
pub async fn scan_sibling_code_symbols(
    file_path: Option<String>,
    workspace_dir: Option<String>,
) -> Result<Vec<ExternalModuleSymbols>, String> {
    run_blocking(move || Ok(scan_sibling_code_symbols_sync(file_path, workspace_dir))).await
}

fn scan_sibling_code_symbols_sync(
    file_path: Option<String>,
    workspace_dir: Option<String>,
) -> Vec<ExternalModuleSymbols> {
    let mut dirs_to_scan: Vec<PathBuf> = Vec::new();
    let mut seen_dirs: HashSet<String> = HashSet::new();

    let mut push_dir = |d: &Path| {
        if d.is_dir() {
            let key = normalize_windows_path(&d.to_string_lossy()).to_ascii_lowercase();
            if seen_dirs.insert(key) {
                dirs_to_scan.push(d.to_path_buf());
            }
        }
    };

    let active_clean = file_path
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(|s| normalize_windows_path(s).to_ascii_lowercase());

    if let Some(ref fp) = file_path {
        let cleaned = normalize_windows_path(fp);
        if let Some(parent) = Path::new(&cleaned).parent() {
            push_dir(parent);
            if let Ok(entries) = std::fs::read_dir(parent) {
                for entry in entries.flatten().take(20) {
                    let sub = entry.path();
                    if sub.is_dir() {
                        if let Some(name) = sub.file_name().and_then(|n| n.to_str()) {
                            if !should_skip_dir(name) {
                                push_dir(&sub);
                            }
                        }
                    }
                }
            }
        }
    }

    if let Some(ref ws) = workspace_dir {
        let cleaned = normalize_windows_path(ws);
        let root = Path::new(&cleaned);
        push_dir(root);
        if let Ok(entries) = std::fs::read_dir(root) {
            for entry in entries.flatten().take(25) {
                let sub = entry.path();
                if sub.is_dir() {
                    if let Some(name) = sub.file_name().and_then(|n| n.to_str()) {
                        if !should_skip_dir(name) {
                            push_dir(&sub);
                        }
                    }
                }
            }
        }
    }

    let mut results: Vec<ExternalModuleSymbols> = Vec::new();
    let mut seen_modules: HashSet<String> = HashSet::new();
    let mut file_budget: usize = 65;

    for dir in dirs_to_scan {
        if file_budget == 0 {
            break;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            if file_budget == 0 {
                break;
            }
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let Some(ext) = path.extension().and_then(|e| e.to_str()).map(|s| s.to_ascii_lowercase()) else {
                continue;
            };
            if !matches!(
                ext.as_str(),
                "py" | "js" | "mjs" | "cjs" | "jsx" | "ts" | "tsx" | "rs"
            ) {
                continue;
            }
            let clean_file = normalize_windows_path(&path.to_string_lossy());
            if let Some(ref active) = active_clean {
                if clean_file.to_ascii_lowercase() == *active {
                    continue;
                }
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.len() > 512 * 1024 {
                continue;
            }

            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            let module_name = if stem == "__init__" {
                path.parent()
                    .and_then(|p| p.file_name())
                    .and_then(|s| s.to_str())
                    .unwrap_or("__init__")
                    .to_string()
            } else {
                stem.to_string()
            };
            if module_name.starts_with('_') && stem != "__init__" {
                continue;
            }
            if !seen_modules.insert(module_name.clone()) {
                continue;
            }

            file_budget = file_budget.saturating_sub(1);
            let Ok(bytes) = std::fs::read(&path) else {
                continue;
            };
            let content = super::runner::decode_console_bytes(&bytes);
            let symbols = extract_file_completion_symbols(&content, &ext);
            results.push(ExternalModuleSymbols {
                module_name,
                file_path: clean_file,
                symbols,
            });
        }
    }

    results
}

fn extract_file_completion_symbols(content: &str, ext: &str) -> Vec<CompletionSymbolItem> {
    let mut items: Vec<CompletionSymbolItem> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let lines: Vec<&str> = content.lines().collect();

    if ext == "py" {
        let mut i = 0;
        while i < lines.len() && items.len() < 160 {
            let line = lines[i];
            let trimmed = line.trim();
            // Only extract top-level definitions (0 leading indent)
            let is_top_level = !line.starts_with(' ') && !line.starts_with('\t');
            if is_top_level && !trimmed.is_empty() && !trimmed.starts_with('#') {
                if let Some(rest) = trimmed
                    .strip_prefix("def ")
                    .or_else(|| trimmed.strip_prefix("async def "))
                {
                    if let Some(open_idx) = rest.find('(') {
                        let name = rest[..open_idx].trim();
                        if !name.is_empty() && !name.starts_with('_') && seen.insert(name.to_string()) {
                            let mut sig_buf = rest[open_idx..].to_string();
                            let mut look = i + 1;
                            while !sig_buf.contains(')') && look < lines.len() && look <= i + 5 {
                                sig_buf.push(' ');
                                sig_buf.push_str(lines[look].trim());
                                look += 1;
                            }
                            let detail = if let Some(close_idx) = sig_buf.find(')') {
                                sig_buf[..=close_idx].chars().take(90).collect::<String>()
                            } else {
                                "()".to_string()
                            };
                            let doc = extract_python_docstring(&lines, look);
                            items.push(CompletionSymbolItem {
                                label: name.to_string(),
                                kind: "function".to_string(),
                                detail: Some(detail),
                                doc,
                            });
                        }
                    }
                } else if let Some(rest) = trimmed.strip_prefix("class ") {
                    let end_idx = rest.find(['(', ':']).unwrap_or(rest.len());
                    let name = rest[..end_idx].trim();
                    if !name.is_empty() && !name.starts_with('_') && seen.insert(name.to_string()) {
                        let detail = rest
                            .trim_end_matches(':')
                            .trim()
                            .chars()
                            .take(80)
                            .collect::<String>();
                        let doc = extract_python_docstring(&lines, i + 1);
                        items.push(CompletionSymbolItem {
                            label: name.to_string(),
                            kind: "class".to_string(),
                            detail: Some(format!("class {detail}")),
                            doc,
                        });
                    }
                } else if let Some(eq_idx) = trimmed.find('=') {
                    if !trimmed[..eq_idx].contains(['(', ')', '.', '[', ':', '!', '<', '>']) {
                        let lhs = trimmed[..eq_idx].trim();
                        if !lhs.is_empty()
                            && !lhs.starts_with('_')
                            && lhs.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
                            && seen.insert(lhs.to_string())
                        {
                            let rhs_preview: String = trimmed[eq_idx + 1..]
                                .trim()
                                .chars()
                                .take(50)
                                .collect();
                            let kind = if lhs.chars().any(|c| c.is_ascii_uppercase())
                                && !lhs.chars().any(|c| c.is_ascii_lowercase())
                            {
                                "constant"
                            } else {
                                "variable"
                            };
                            items.push(CompletionSymbolItem {
                                label: lhs.to_string(),
                                kind: kind.to_string(),
                                detail: Some(rhs_preview),
                                doc: None,
                            });
                        }
                    }
                }
            }
            i += 1;
        }
    } else if matches!(ext, "js" | "mjs" | "cjs" | "jsx" | "ts" | "tsx") {
        for line in &lines {
            if items.len() >= 160 {
                break;
            }
            let t = line.trim().trim_start_matches("export ").trim_start_matches("default ").trim();
            if let Some(rest) = t.strip_prefix("function ").or_else(|| t.strip_prefix("async function ")) {
                if let Some(open_idx) = rest.find(['(', '<']) {
                    let name = rest[..open_idx].trim();
                    if !name.is_empty() && seen.insert(name.to_string()) {
                        let sig = rest[open_idx..]
                            .trim_end_matches('{')
                            .trim()
                            .chars()
                            .take(80)
                            .collect::<String>();
                        items.push(CompletionSymbolItem {
                            label: name.to_string(),
                            kind: "function".to_string(),
                            detail: Some(sig),
                            doc: None,
                        });
                    }
                }
            } else if let Some(rest) = t.strip_prefix("class ").or_else(|| t.strip_prefix("interface ")) {
                let end = rest.find([' ', '{', '<']).unwrap_or(rest.len());
                let name = rest[..end].trim();
                if !name.is_empty() && seen.insert(name.to_string()) {
                    items.push(CompletionSymbolItem {
                        label: name.to_string(),
                        kind: "class".to_string(),
                        detail: Some(format!("class {name}")),
                        doc: None,
                    });
                }
            } else if let Some(rest) = t.strip_prefix("const ").or_else(|| t.strip_prefix("let ")) {
                let end = rest.find([':', '=', ' ']).unwrap_or(rest.len());
                let name = rest[..end].trim();
                if !name.is_empty()
                    && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
                    && seen.insert(name.to_string())
                {
                    items.push(CompletionSymbolItem {
                        label: name.to_string(),
                        kind: "variable".to_string(),
                        detail: None,
                        doc: None,
                    });
                }
            }
        }
    } else if ext == "rs" {
        for line in &lines {
            if items.len() >= 160 {
                break;
            }
            let t = line.trim().trim_start_matches("pub ").trim_start_matches("async ").trim();
            if let Some(rest) = t.strip_prefix("fn ") {
                if let Some(open_idx) = rest.find(['(', '<']) {
                    let name = rest[..open_idx].trim();
                    if !name.is_empty() && seen.insert(name.to_string()) {
                        let sig = rest[open_idx..]
                            .trim_end_matches('{')
                            .trim()
                            .chars()
                            .take(80)
                            .collect::<String>();
                        items.push(CompletionSymbolItem {
                            label: name.to_string(),
                            kind: "function".to_string(),
                            detail: Some(sig),
                            doc: None,
                        });
                    }
                }
            } else if let Some(rest) = t
                .strip_prefix("struct ")
                .or_else(|| t.strip_prefix("enum "))
                .or_else(|| t.strip_prefix("trait "))
            {
                let end = rest.find([' ', '{', '<', '(']).unwrap_or(rest.len());
                let name = rest[..end].trim();
                if !name.is_empty() && seen.insert(name.to_string()) {
                    items.push(CompletionSymbolItem {
                        label: name.to_string(),
                        kind: "class".to_string(),
                        detail: Some(name.to_string()),
                        doc: None,
                    });
                }
            }
        }
    }

    items
}

fn extract_python_docstring(lines: &[&str], start_line: usize) -> Option<String> {
    for idx in start_line..lines.len().min(start_line + 3) {
        let t = lines[idx].trim();
        if t.is_empty() {
            continue;
        }
        for quote in ["\"\"\"", "'''"] {
            if let Some(rest) = t.strip_prefix(quote) {
                let clean = rest.trim_end_matches(quote).trim();
                if !clean.is_empty() {
                    return Some(clean.chars().take(120).collect());
                }
                if idx + 1 < lines.len() {
                    let next_clean = lines[idx + 1].trim().trim_end_matches(quote).trim();
                    if !next_clean.is_empty() {
                        return Some(next_clean.chars().take(120).collect());
                    }
                }
                return None;
            }
        }
        break;
    }
    None
}

static PYTHON_MODULE_CACHE: OnceLock<Mutex<HashMap<String, Vec<CompletionSymbolItem>>>> =
    OnceLock::new();

const PY_INSPECT_SNIPPET: &str = r#"
import sys, io, json, importlib, inspect

mod_name = sys.argv[1]
extra_dirs = [p for p in sys.argv[2:] if p]
for p in reversed(extra_dirs):
    if p not in sys.path:
        sys.path.insert(0, p)

_orig_out = sys.stdout
sys.stdout = io.StringIO()
try:
    mod = importlib.import_module(mod_name)
except Exception:
    _orig_out.write("__DP_SYM__[]")
    sys.exit(0)
finally:
    sys.stdout = _orig_out

items = []
for name in dir(mod):
    if name.startswith("_"):
        continue
    try:
        obj = getattr(mod, name)
    except Exception:
        continue
    kind = "property"
    detail = None
    doc = None
    if inspect.isclass(obj):
        kind = "class"
    elif callable(obj):
        kind = "function"
    elif inspect.ismodule(obj):
        kind = "module"
    elif name.isupper():
        kind = "constant"
    if kind in ("function", "class"):
        try:
            detail = str(inspect.signature(obj))[:90]
        except Exception:
            detail = "()" if kind == "function" else f"class {name}"
    else:
        detail = type(obj).__name__
    try:
        raw_doc = inspect.getdoc(obj)
        if raw_doc:
            first = next((ln.strip() for ln in raw_doc.splitlines() if ln.strip()), "")
            if first:
                doc = first[:120]
    except Exception:
        pass
    items.append({"label": name, "kind": kind, "detail": detail, "doc": doc})
    if len(items) >= 240:
        break

_orig_out.write("__DP_SYM__" + json.dumps(items, ensure_ascii=False))
"#;

#[tauri::command]
pub async fn inspect_python_module(
    module_name: String,
    custom_python: Option<String>,
    file_path: Option<String>,
    workspace_dir: Option<String>,
) -> Result<Vec<CompletionSymbolItem>, String> {
    run_blocking(move || {
        let trimmed = module_name.trim();
        if trimmed.is_empty()
            || trimmed.len() > 80
            || trimmed.starts_with('.')
            || trimmed.ends_with('.')
            || !trimmed
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.')
        {
            return Ok(Vec::new());
        }

        let py_exe = custom_python
            .filter(|p| !p.trim().is_empty() && super::runner::is_valid_python_exe(Path::new(p)))
            .or_else(|| {
                discover_runtimes(workspace_dir.as_deref())
                    .into_iter()
                    .find(|r| r.language == "python")
                    .map(|r| r.executable)
            });

        let Some(py_exe) = py_exe else {
            return Ok(Vec::new());
        };

        let cache = PYTHON_MODULE_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
        let cache_key = format!("{}::{}", py_exe.to_ascii_lowercase(), trimmed);
        if let Ok(guard) = cache.lock() {
            if let Some(cached) = guard.get(&cache_key) {
                return Ok(cached.clone());
            }
        }

        let mut cmd = std::process::Command::new(&py_exe);
        cmd.args(["-B", "-c", PY_INSPECT_SNIPPET, trimmed]);
        if let Some(ref fp) = file_path {
            let cleaned = normalize_windows_path(fp);
            if let Some(parent) = Path::new(&cleaned).parent() {
                cmd.arg(parent.to_string_lossy().as_ref());
            }
        }
        if let Some(ref ws) = workspace_dir {
            let cleaned = normalize_windows_path(ws);
            cmd.arg(cleaned);
        }
        cmd.env("PYTHONIOENCODING", "utf-8");
        cmd.stdin(std::process::Stdio::null());
        cmd.stdout(std::process::Stdio::piped());
        cmd.stderr(std::process::Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }

        let Ok(mut child) = cmd.spawn() else {
            return Ok(Vec::new());
        };

        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(4500);
        loop {
            match child.try_wait() {
                Ok(Some(_)) => break,
                Ok(None) => {
                    if std::time::Instant::now() >= deadline {
                        let _ = child.kill();
                        let _ = child.wait();
                        return Ok(Vec::new());
                    }
                    std::thread::sleep(std::time::Duration::from_millis(25));
                }
                Err(_) => return Ok(Vec::new()),
            }
        }

        let Ok(output) = child.wait_with_output() else {
            return Ok(Vec::new());
        };
        let stdout_str = String::from_utf8_lossy(&output.stdout);
        let parsed: Vec<CompletionSymbolItem> = if let Some(idx) = stdout_str.find("__DP_SYM__") {
            let json_part = &stdout_str[idx + "__DP_SYM__".len()..];
            serde_json::from_str(json_part).unwrap_or_default()
        } else {
            Vec::new()
        };

        if let Ok(mut guard) = cache.lock() {
            guard.insert(cache_key, parsed.clone());
        }
        Ok(parsed)
    })
    .await
}

fn pdf_annotation_storage_path(data_dir: &Path, pdf_file_path: &str) -> PathBuf {
    let norm = normalize_windows_path(pdf_file_path).to_lowercase();
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in norm.as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    let stem: String = Path::new(&norm)
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "pdf".to_string())
        .chars()
        .filter(|c| c.is_alphanumeric() || *c == '-' || *c == '_')
        .take(36)
        .collect();
    let safe_stem = if stem.is_empty() { "doc" } else { &stem };
    data_dir
        .join("pdf_annotations")
        .join(format!("{safe_stem}_{hash:016x}.json"))
}

#[tauri::command]
pub fn load_pdf_annotations(
    state: State<'_, AppState>,
    file_path: String,
) -> Result<Option<String>, String> {
    let store_path = pdf_annotation_storage_path(&state.prism.paths.data_dir, &file_path);
    if !store_path.is_file() {
        return Ok(None);
    }
    let raw = std::fs::read_to_string(&store_path)
        .map_err(|e| format!("读取 PDF 批注数据失败：{e}"))?;
    Ok(Some(raw))
}

#[tauri::command]
pub fn save_pdf_annotations(
    state: State<'_, AppState>,
    file_path: String,
    json_data: String,
) -> Result<(), String> {
    let store_path = pdf_annotation_storage_path(&state.prism.paths.data_dir, &file_path);
    if let Some(parent) = store_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("无法创建 PDF 批注目录：{e}"))?;
    }
    std::fs::write(&store_path, json_data.as_bytes())
        .map_err(|e| format!("保存 PDF 批注失败：{e}"))
}

#[tauri::command]
pub fn drain_prism_bridge_actions(
    state: State<'_, AppState>,
) -> Vec<super::bridge::PrismBridgeAction> {
    let actions = state.prism.bridge_queue.drain();
    for act in &actions {
        match act {
            super::bridge::PrismBridgeAction::OpenWorkspace { path, .. } => {
                let p = PathBuf::from(path);
                if p.is_dir() {
                    state.prism.asset_server.authorize_dir(&p);
                }
            }
            super::bridge::PrismBridgeAction::OpenFile {
                path, project_path, ..
            } => {
                let p = PathBuf::from(path);
                if p.is_file() {
                    state.prism.asset_server.authorize_file_context(&p);
                }
                if let Some(ref proj) = project_path {
                    let pp = PathBuf::from(proj);
                    if pp.is_dir() {
                        state.prism.asset_server.authorize_dir(&pp);
                    }
                }
            }
            super::bridge::PrismBridgeAction::OpenCodeSnippet {
                project_path: Some(proj),
                ..
            }
            | super::bridge::PrismBridgeAction::OpenMarkdownNote {
                project_path: Some(proj),
                ..
            } => {
                let pp = PathBuf::from(proj);
                if pp.is_dir() {
                    state.prism.asset_server.authorize_dir(&pp);
                }
            }
            _ => {}
        }
    }
    actions
}

#[tauri::command]
pub async fn query_ai_sessions(
    state: State<'_, AppState>,
    root_paths: Vec<String>,
    query: Option<String>,
    limit: Option<usize>,
    include_all_projects: Option<bool>,
) -> Result<super::bridge::AiSessionsQueryResult, String> {
    let db = state.database.clone();
    run_blocking(move || {
        let req = crate::services::VaultHeadlessOrRpcRequest::QuerySessions {
            root_paths,
            query: query.unwrap_or_default(),
            limit: limit.unwrap_or(60),
            include_all_projects: include_all_projects.unwrap_or(false),
        };
        let resp = crate::services::execute_vault_data_query(&db, &req);
        if !resp.ok {
            return Err(resp.error.unwrap_or_else(|| "查询本地 AI 会话失败".to_string()));
        }
        let payload: crate::services::QuerySessionsPayload = serde_json::from_value(
            resp.data.unwrap_or(serde_json::Value::Null),
        )
        .map_err(|e| format!("解析 AI 会话查询结果失败：{e}"))?;
        Ok(super::bridge::AiSessionsQueryResult {
            available: true,
            vault_running: true,
            total_matched: payload.total_matched,
            sessions: payload
                .sessions
                .into_iter()
                .map(|s| super::bridge::AiSessionSummary {
                    id: s.id,
                    title: s.title,
                    project_path: s.project_path,
                    source_kind: s.source_kind,
                    message_count: s.message_count,
                    updated_at: s.updated_at,
                    pinned_at: s.pinned_at,
                })
                .collect(),
        })
    })
    .await
}

#[tauri::command]
pub async fn get_ai_session_markdown(
    state: State<'_, AppState>,
    conversation_id: String,
) -> Result<super::bridge::AiSessionMarkdownPayload, String> {
    let db = state.database.clone();
    run_blocking(move || {
        let (conv, markdown) =
            crate::services::DataService::new(&db).render_conversation_markdown(&conversation_id)?;
        Ok(super::bridge::AiSessionMarkdownPayload {
            id: conv.id,
            title: conv.title,
            project_path: conv.project_path,
            source_kind: conv.source_kind,
            markdown,
        })
    })
    .await
}

#[tauri::command]
pub async fn open_in_context_vault(
    app: AppHandle,
    state: State<'_, AppState>,
    conversation_id: Option<String>,
    project_path: Option<String>,
) -> Result<String, String> {
    let db = state.database.clone();
    let resolved = run_blocking(move || {
        let found = conversation_id
            .as_deref()
            .and_then(|cid| crate::services::resolve_vault_conversation(&db, cid));
        Ok(crate::services::VaultFocusPayload {
            conversation_id: found
                .as_ref()
                .map(|(id, _)| id.clone())
                .or(conversation_id),
            source_kind: found.map(|(_, sk)| sk),
            project_path,
        })
    })
    .await?;
    state.bridge_queue.push(resolved.clone());
    let _ = app.emit("cv://bridge-focus", resolved);
    Ok("in-process".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn includes_newly_created_empty_folders_in_workspace_scan() {
        let tmp_root = std::env::temp_dir().join(format!(
            "docprism_empty_dir_test_{}",
            uuid::Uuid::new_v4()
        ));
        let empty_sub = tmp_root.join("新建文件夹");
        std::fs::create_dir_all(&empty_sub).expect("create empty subfolder");

        let mut budget = 1000;
        let nodes = scan_dir_recursive(&tmp_root, 0, &mut budget);
        let _ = std::fs::remove_dir_all(&tmp_root);

        assert_eq!(nodes.len(), 1);
        assert_eq!(nodes[0].name, "新建文件夹");
        assert_eq!(nodes[0].kind, "folder");
        assert!(nodes[0].children.is_empty());
    }

    #[test]
    fn extracts_sibling_python_symbols_for_intellisense() {
        let tmp_root = std::env::temp_dir().join(format!(
            "docprism_sibling_sym_test_{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&tmp_root).expect("create temp dir");
        let core_py = tmp_root.join("core_solver.py");
        let app_py = tmp_root.join("app.py");
        std::fs::write(
            &core_py,
            "MAX_ITER = 500\n\nclass HeatField:\n    \"\"\"二维热流场求解器\"\"\"\n    pass\n\ndef solve_step(grid, dt=0.01):\n    \"\"\"推进单个时间步\"\"\"\n    return grid\n",
        )
        .expect("write core_solver.py");
        std::fs::write(&app_py, "import core_solver\n").expect("write app.py");

        let modules = scan_sibling_code_symbols_sync(
            Some(app_py.to_string_lossy().to_string()),
            Some(tmp_root.to_string_lossy().to_string()),
        );
        let _ = std::fs::remove_dir_all(&tmp_root);

        assert_eq!(modules.len(), 1);
        assert_eq!(modules[0].module_name, "core_solver");
        let labels: Vec<&str> = modules[0].symbols.iter().map(|s| s.label.as_str()).collect();
        assert!(labels.contains(&"MAX_ITER"));
        assert!(labels.contains(&"HeatField"));
        assert!(labels.contains(&"solve_step"));
        let solve_sym = modules[0]
            .symbols
            .iter()
            .find(|s| s.label == "solve_step")
            .unwrap();
        assert_eq!(solve_sym.detail.as_deref(), Some("(grid, dt=0.01)"));
        assert_eq!(solve_sym.doc.as_deref(), Some("推进单个时间步"));
    }

    #[test]
    fn scans_all_workspace_file_types_including_cad_images_data_and_extensionless() {
        let tmp_root = std::env::temp_dir().join(format!(
            "docprism_all_files_test_{}",
            uuid::Uuid::new_v4()
        ));
        let geo_dir = tmp_root.join("tundish_design_v2").join("geometry_models");
        std::fs::create_dir_all(&geo_dir).expect("create geometry_models");

        std::fs::write(geo_dir.join("tundish model.x_t"), "**ASCII Parasolid**\n")
            .expect("write x_t");
        std::fs::write(geo_dir.join("tundish model_nx2212stl.stl"), b"\x00\x01\x02STL")
            .expect("write stl");
        std::fs::write(geo_dir.join("tundish-solidworks.STL"), b"\x00\x01\x02STL")
            .expect("write upper STL");
        std::fs::write(tmp_root.join("mesh_audit.csv"), "x,y,z\n1,2,3\n").expect("write csv");
        std::fs::write(tmp_root.join("preview.png"), b"\x89PNG\r\n\x1a\n").expect("write png");
        std::fs::write(tmp_root.join("field.npz"), b"PK\x03\x04\x00\x00").expect("write npz");
        std::fs::write(tmp_root.join("report.docx"), b"PK\x03\x04\x00\x00").expect("write docx");
        std::fs::write(tmp_root.join("slides.pptx"), b"PK\x03\x04\x00\x00").expect("write pptx");
        std::fs::write(tmp_root.join("budget.xlsx"), b"PK\x03\x04\x00\x00").expect("write xlsx");
        std::fs::write(tmp_root.join("note.wps"), b"\xd0\xcf\x11\xe0").expect("write wps");
        std::fs::write(tmp_root.join("Makefile"), "all:\n\techo ok\n").expect("write Makefile");
        std::fs::write(tmp_root.join("raw_blob"), b"\x00\xff\x01").expect("write raw_blob");

        let mut budget = 200_000;
        let nodes = scan_dir_recursive(&tmp_root, 0, &mut budget);

        let v2 = nodes
            .iter()
            .find(|n| n.name == "tundish_design_v2")
            .expect("tundish_design_v2 folder");
        let geo = v2
            .children
            .iter()
            .find(|n| n.name == "geometry_models")
            .expect("geometry_models folder");
        assert_eq!(geo.children.len(), 3, "all 3 CAD files must be scanned");

        let xt = geo
            .children
            .iter()
            .find(|n| n.name == "tundish model.x_t")
            .expect("x_t file");
        assert_eq!(xt.kind, "file");
        assert_eq!(xt.language.as_deref(), Some("x_t"));

        let stl_upper = geo
            .children
            .iter()
            .find(|n| n.name == "tundish-solidworks.STL")
            .expect("STL file");
        assert_eq!(stl_upper.kind, "model3d");
        assert_eq!(stl_upper.language.as_deref(), Some("stl"));

        let csv = nodes.iter().find(|n| n.name == "mesh_audit.csv").expect("csv");
        assert_eq!(csv.kind, "code");
        assert_eq!(csv.language.as_deref(), Some("csv"));

        let png = nodes.iter().find(|n| n.name == "preview.png").expect("png");
        assert_eq!(png.kind, "image");
        assert_eq!(png.language.as_deref(), Some("png"));

        let npz = nodes.iter().find(|n| n.name == "field.npz").expect("npz");
        assert_eq!(npz.kind, "file");
        assert_eq!(npz.language.as_deref(), Some("npz"));

        let docx = nodes.iter().find(|n| n.name == "report.docx").expect("docx");
        assert_eq!(docx.kind, "office");
        assert_eq!(docx.language.as_deref(), Some("docx"));

        let pptx = nodes.iter().find(|n| n.name == "slides.pptx").expect("pptx");
        assert_eq!(pptx.kind, "office");
        assert_eq!(pptx.language.as_deref(), Some("pptx"));

        let xlsx = nodes.iter().find(|n| n.name == "budget.xlsx").expect("xlsx");
        assert_eq!(xlsx.kind, "office");
        assert_eq!(xlsx.language.as_deref(), Some("xlsx"));

        let wps = nodes.iter().find(|n| n.name == "note.wps").expect("wps");
        assert_eq!(wps.kind, "office");
        assert_eq!(wps.language.as_deref(), Some("wps"));

        let makefile = nodes.iter().find(|n| n.name == "Makefile").expect("Makefile");
        assert_eq!(makefile.kind, "code");

        let blob = nodes.iter().find(|n| n.name == "raw_blob").expect("raw_blob");
        assert_eq!(blob.kind, "file");
        assert_eq!(blob.language.as_deref(), Some("file"));

        // Full-text search must scan text/csv files and skip binary/CAD/image files.
        let mut hits = Vec::new();
        let mut f_budget = 500;
        search_dir_recursive(&tmp_root, 0, "parasolid", false, &mut f_budget, &mut hits);
        assert!(hits.is_empty(), ".x_t (kind=file) should be skipped by full-text search");

        let mut csv_hits = Vec::new();
        let mut f_budget2 = 500;
        search_dir_recursive(&tmp_root, 0, "x,y,z", false, &mut f_budget2, &mut csv_hits);
        assert_eq!(csv_hits.len(), 1);
        assert_eq!(csv_hits[0].name, "mesh_audit.csv");

        let _ = std::fs::remove_dir_all(&tmp_root);
    }

    #[test]
    fn budget_fairness_prevents_large_sibling_from_starving_later_folders() {
        let tmp_root = std::env::temp_dir().join(format!(
            "docprism_fair_budget_test_{}",
            uuid::Uuid::new_v4()
        ));
        let big_dir = tmp_root.join("a_big_dataset");
        let geo_dir = tmp_root.join("z_geometry_models");
        std::fs::create_dir_all(&big_dir).expect("create big_dir");
        std::fs::create_dir_all(&geo_dir).expect("create geo_dir");

        for i in 0..40 {
            std::fs::write(big_dir.join(format!("sample_{i:03}.npz")), b"NPZ").unwrap();
        }
        std::fs::write(geo_dir.join("model.stl"), b"STL").unwrap();

        // Tight budget smaller than a_big_dataset alone must still reserve space for z_geometry_models.
        let mut budget = 30;
        let nodes = scan_dir_recursive(&tmp_root, 0, &mut budget);
        let _ = std::fs::remove_dir_all(&tmp_root);

        let z = nodes
            .iter()
            .find(|n| n.name == "z_geometry_models")
            .expect("z_geometry_models must not be starved");
        assert_eq!(z.children.len(), 1);
        assert_eq!(z.children[0].name, "model.stl");
        assert!(!z.truncated, "fully scanned sibling must not be marked truncated");

        let big = nodes
            .iter()
            .find(|n| n.name == "a_big_dataset")
            .expect("a_big_dataset must exist");
        assert!(
            big.truncated,
            "partially scanned large folder must be marked truncated for lazy expansion"
        );
    }

    #[test]
    fn bfs_scan_marks_depth_limited_nonempty_folder_truncated() {
        let tmp_root = std::env::temp_dir().join(format!(
            "docprism_bfs_depth_test_{}",
            uuid::Uuid::new_v4()
        ));
        let deep = tmp_root.join("level1").join("level2").join("level3");
        let empty = tmp_root.join("level1").join("empty_leaf");
        std::fs::create_dir_all(&deep).expect("create deep");
        std::fs::create_dir_all(&empty).expect("create empty");
        std::fs::write(deep.join("deep.txt"), b"hello").unwrap();

        let mut budget = 1000;
        let nodes = scan_dir_bfs(&tmp_root, 2, &mut budget);
        let _ = std::fs::remove_dir_all(&tmp_root);

        let l1 = nodes.iter().find(|n| n.name == "level1").expect("level1");
        let l2 = l1.children.iter().find(|n| n.name == "level2").expect("level2");
        assert!(l2.truncated, "non-empty folder at max_depth must be marked truncated");
        assert!(l2.children.is_empty());

        let empty_node = l1
            .children
            .iter()
            .find(|n| n.name == "empty_leaf")
            .expect("empty_leaf");
        assert!(
            !empty_node.truncated,
            "empty folder at max_depth must not be falsely marked truncated"
        );
    }

    #[test]
    fn resolves_explorer_reveal_for_spaced_paths_and_parent_fallback() {
        let tmp_root = std::env::temp_dir().join(format!(
            "docprism thesis proposal {}",
            uuid::Uuid::new_v4()
        ));
        let sub = tmp_root.join("01_开题报告与答辩PPT");
        std::fs::create_dir_all(&sub).expect("create spaced unicode dir");
        let file = sub.join("2026-12-13-口播逐字稿.md");
        std::fs::write(&file, "# demo").expect("write md");

        let extended = format!(r"\\?\{}", file.display());
        let action = resolve_explorer_action(&extended).expect("resolve existing file");
        let expected_file = sanitize_explorer_path(&file.to_string_lossy());
        assert_eq!(action, ExplorerRevealAction::SelectFile(expected_file.clone()));

        #[cfg(windows)]
        {
            // Quotes must ONLY surround the path after `/select,`, NEVER wrap `/select,` itself
            let raw = build_explorer_raw_arg(&action);
            assert!(raw.starts_with("/select,\""));
            assert!(raw.ends_with('"'));
            assert!(raw.contains("docprism thesis proposal"));
            assert!(!raw.contains(r"\\?\"));
        }

        // Deleted/missing file should cleanly fall back to its existing parent directory
        let missing = sub.join("not_saved_yet.md");
        let fallback = resolve_explorer_action(&missing.to_string_lossy())
            .expect("fallback to parent dir");
        assert_eq!(
            fallback,
            ExplorerRevealAction::OpenDir(sanitize_explorer_path(&sub.to_string_lossy()))
        );

        let _ = std::fs::remove_dir_all(&tmp_root);
    }

    #[test]
    fn import_markdown_image_smart_copies_external_reuses_local_and_deduplicates() {
        let tmp_root = std::env::temp_dir().join(format!(
            "docprism_md_img_test_{}",
            uuid::Uuid::new_v4()
        ));
        let doc_dir = tmp_root.join("paper");
        let figures_dir = doc_dir.join("figures");
        let external_dir = tmp_root.join("desktop_exports");
        std::fs::create_dir_all(&figures_dir).expect("create figures");
        std::fs::create_dir_all(&external_dir).expect("create external");

        let md_file = doc_dir.join("chapter1.md");
        std::fs::write(&md_file, "# Chapter 1\n").expect("write md");

        let local_img = figures_dir.join("existing chart.png");
        std::fs::write(&local_img, b"PNG_LOCAL_BYTES").expect("write local img");

        let ext_img = external_dir.join("plot (1).png");
        std::fs::write(&ext_img, b"PNG_EXT_V1").expect("write ext img v1");

        // 1. Smart mode on external image -> copies into doc_dir/images/ and percent-encodes spaces/parens
        let first = import_markdown_image_internal(
            &md_file.to_string_lossy(),
            Some(&ext_img.to_string_lossy()),
            None,
            None,
            "smart",
            None,
        )
        .expect("import external image v1");
        assert!(first.copied);
        assert_eq!(first.relative_path, "images/plot (1).png");
        assert_eq!(first.markdown_href, "images/plot%20%281%29.png");
        assert_eq!(first.alt_text, "plot (1)");
        assert!(Path::new(&first.saved_path).is_file());

        // 2. Re-importing identical bytes reuses existing file without creating _2 duplicate
        let dup = import_markdown_image_internal(
            &md_file.to_string_lossy(),
            Some(&ext_img.to_string_lossy()),
            None,
            None,
            "smart",
            None,
        )
        .expect("re-import identical bytes");
        assert_eq!(dup.relative_path, "images/plot (1).png");

        // 3. Importing different bytes with the same filename allocates _2 suffix
        std::fs::write(&ext_img, b"PNG_EXT_V2_DIFFERENT").expect("write ext img v2");
        let second = import_markdown_image_internal(
            &md_file.to_string_lossy(),
            Some(&ext_img.to_string_lossy()),
            None,
            None,
            "smart",
            None,
        )
        .expect("import modified image with same name");
        assert!(second.copied);
        assert_eq!(second.relative_path, "images/plot (1)_2.png");
        assert_eq!(second.markdown_href, "images/plot%20%281%29_2.png");

        // 4. Smart mode on an image already inside doc_dir -> reuses relative path without copying
        let reused = import_markdown_image_internal(
            &md_file.to_string_lossy(),
            Some(&local_img.to_string_lossy()),
            None,
            None,
            "smart",
            None,
        )
        .expect("reuse local project image");
        assert!(!reused.copied);
        assert_eq!(reused.relative_path, "figures/existing chart.png");
        assert_eq!(reused.markdown_href, "figures/existing%20chart.png");
        assert_eq!(reused.alt_text, "existing chart");

        // 5. Clipboard base64 screenshot -> decoded and saved into images/ with default caption
        let pasted = import_markdown_image_internal(
            &md_file.to_string_lossy(),
            None,
            Some("iVBORw0KGgo="),
            Some("image.png"),
            "smart",
            None,
        )
        .expect("import clipboard base64 png");
        assert!(pasted.copied);
        assert!(pasted.relative_path.starts_with("images/"));
        assert!(pasted.relative_path.ends_with(".png"));
        assert_eq!(pasted.alt_text, "图片说明");
        let saved_bytes = std::fs::read(&pasted.saved_path).expect("read saved clipboard png");
        assert_eq!(saved_bytes, vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);

        let _ = std::fs::remove_dir_all(&tmp_root);
    }

    #[test]
    fn import_markdown_image_prefers_existing_assets_dir_and_relative_only_mode() {
        let tmp_root = std::env::temp_dir().join(format!(
            "docprism_md_assets_test_{}",
            uuid::Uuid::new_v4()
        ));
        let doc_dir = tmp_root.join("docs");
        let assets_dir = doc_dir.join("assets");
        let sibling_dir = tmp_root.join("shared_figs");
        std::fs::create_dir_all(&assets_dir).expect("create assets");
        std::fs::create_dir_all(&sibling_dir).expect("create sibling_figs");

        let md_file = doc_dir.join("notes.md");
        std::fs::write(&md_file, "# Notes\n").expect("write md");

        let ext_img = sibling_dir.join("diagram.webp");
        std::fs::write(&ext_img, b"WEBP_DATA").expect("write webp");

        // Existing assets/ directory should be reused instead of creating a new images/ directory
        let copied = import_markdown_image_internal(
            &md_file.to_string_lossy(),
            Some(&ext_img.to_string_lossy()),
            None,
            None,
            "smart",
            None,
        )
        .expect("copy into existing assets dir");
        assert!(copied.copied);
        assert_eq!(copied.relative_path, "assets/diagram.webp");
        assert!(!doc_dir.join("images").exists());

        // relative_only mode should NOT copy external file, emitting ../shared_figs/diagram.webp
        let rel_only = import_markdown_image_internal(
            &md_file.to_string_lossy(),
            Some(&ext_img.to_string_lossy()),
            None,
            None,
            "relative_only",
            None,
        )
        .expect("relative_only reference");
        assert!(!rel_only.copied);
        assert_eq!(rel_only.relative_path, "../shared_figs/diagram.webp");
        assert_eq!(rel_only.markdown_href, "../shared_figs/diagram.webp");

        let _ = std::fs::remove_dir_all(&tmp_root);
    }
}
