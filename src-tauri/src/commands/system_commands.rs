use std::path::{Path, PathBuf};
use std::process::Command;
use tauri::{AppHandle, Emitter, State};

use super::run_blocking;
use crate::persistence::{Database, Repository};
use crate::prism::bridge::PrismBridgeAction as InProcessPrismAction;
use crate::services::{
    clone_or_pull_archive_repo as git_clone_or_pull_archive_repo, detect_machine_name,
    inspect_archive_git_repo as git_inspect_archive_repo,
    list_archive_workspaces as data_list_archive_workspaces,
    load_machine_archive_config as archive_load_machine_config,
    push_machine_archive_to_github as git_push_machine_archive,
    read_archive_markdown_file as data_read_archive_markdown, resolve_vault_conversation,
    save_machine_archive_config as archive_save_machine_config, AntigravityRecoveryService,
    ArchiveBrowseResult, ArchivedFolderStatus, ClaudeRecoveryService, ClientAutoSyncResult,
    CodexAutoSyncResult, CodexRecoveryService, DataService, GitArchivePushOptions,
    GitArchivePushResult, GitArchiveSyncResult, GitRepoStatus, MachineArchiveConfig,
    MachineArchiveConfigState, MachineArchiveImportResult, MachineArchiveOptions,
    MachineArchiveResult, PrismStudioStatus, QuickLaunchService, QuickLaunchTool,
    T3CodeRecoveryService, VSCodeLauncher, VaultFocusPayload,
};
use crate::util::normalize_windows_path;
use crate::AppState;

#[derive(serde::Serialize)]
pub struct AppPathsInfo {
    pub root: String,
    pub data: String,
    pub database: String,
    pub backups: String,
    pub logs: String,
    pub archived_conversations: String,
}

pub fn resolve_archived_folder_paths(
    vault_paths: &crate::paths::AppPaths,
    prism_paths: &crate::prism::paths::AppPaths,
) -> (PathBuf, PathBuf, bool) {
    let default_dir = vault_paths.archived_conversations.clone();
    let prefs = prism_paths.load_preferences();
    if let Some(custom_raw) = prefs
        .archived_conversations_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let custom = PathBuf::from(normalize_windows_path(custom_raw));
        let is_custom = custom != default_dir;
        return (custom, default_dir, is_custom);
    }
    (default_dir.clone(), default_dir, false)
}

pub fn sync_archived_folder_for_paths(
    db: &Database,
    vault_paths: &crate::paths::AppPaths,
    prism_paths: &crate::prism::paths::AppPaths,
) -> Result<ArchivedFolderStatus, String> {
    let (target_dir, default_dir, is_custom) =
        resolve_archived_folder_paths(vault_paths, prism_paths);
    DataService::new(db).sync_archived_conversations_folder(&target_dir, &default_dir, is_custom)
}

#[derive(serde::Serialize, serde::Deserialize)]
pub struct AllHarnessSyncReport {
    pub codex: CodexAutoSyncResult,
    pub antigravity: ClientAutoSyncResult,
    pub claude: ClientAutoSyncResult,
    pub t3code: ClientAutoSyncResult,
    pub total_scanned: usize,
    pub total_new_conversations: usize,
    pub total_synced_conversations: usize,
    pub total_messages: usize,
    pub total_title_updates: usize,
    #[serde(default)]
    pub total_archive_state_changes: usize,
    pub synced_at: String,
}

pub fn sync_all_harnesses_blocking(
    db: &Database,
    vault_paths: &crate::paths::AppPaths,
    prism_paths: &crate::prism::paths::AppPaths,
) -> AllHarnessSyncReport {
    let codex_home = vault_paths.codex_home();
    let agy_home = vault_paths.antigravity_home();
    let claude_home = vault_paths.claude_home();
    let t3_home = vault_paths.t3_home();

    let codex = CodexRecoveryService::new(db, Some(&codex_home)).auto_sync_visible();
    let antigravity = AntigravityRecoveryService::new(db, Some(&agy_home)).auto_sync();
    let claude = ClaudeRecoveryService::new(db, Some(&claude_home)).auto_sync();
    let t3code = T3CodeRecoveryService::new(db, Some(&t3_home)).auto_sync();
    let _ = sync_archived_folder_for_paths(db, vault_paths, prism_paths);

    let total_scanned =
        codex.scanned_count + antigravity.scanned_count + claude.scanned_count + t3code.scanned_count;
    let total_new_conversations = codex.new_conversation_count
        + antigravity.new_conversation_count
        + claude.new_conversation_count
        + t3code.new_conversation_count;
    let total_synced_conversations = codex.synced_conversation_count
        + antigravity.synced_conversation_count
        + claude.synced_conversation_count
        + t3code.synced_conversation_count;
    let total_messages =
        codex.message_count + antigravity.message_count + claude.message_count + t3code.message_count;
    let total_title_updates = codex.title_update_count
        + antigravity.title_update_count
        + claude.title_update_count
        + t3code.title_update_count;
    let total_archive_state_changes = codex.archive_state_change_count
        + antigravity.archive_state_change_count
        + claude.archive_state_change_count
        + t3code.archive_state_change_count;

    AllHarnessSyncReport {
        codex,
        antigravity,
        claude,
        t3code,
        total_scanned,
        total_new_conversations,
        total_synced_conversations,
        total_messages,
        total_title_updates,
        total_archive_state_changes,
        synced_at: chrono::Utc::now().to_rfc3339(),
    }
}

#[tauri::command]
pub async fn sync_all_harnesses(
    state: State<'_, AppState>,
) -> Result<AllHarnessSyncReport, String> {
    let db = state.database.clone();
    let vault_paths = state.paths.clone();
    let prism_paths = state.prism.paths.clone();

    run_blocking(move || Ok(sync_all_harnesses_blocking(&db, &vault_paths, &prism_paths))).await
}

#[tauri::command]
pub async fn get_archived_folder_status(
    state: State<'_, AppState>,
) -> Result<ArchivedFolderStatus, String> {
    let db = state.database.clone();
    let vault_paths = state.paths.clone();
    let prism_paths = state.prism.paths.clone();
    run_blocking(move || {
        let (target_dir, default_dir, is_custom) =
            resolve_archived_folder_paths(&vault_paths, &prism_paths);
        if !target_dir.join("README.md").is_file() {
            return DataService::new(&db).sync_archived_conversations_folder(
                &target_dir,
                &default_dir,
                is_custom,
            );
        }
        let archived = Repository::new(&db)
            .list_conversations(true, None)
            .map_err(|e| format!("读取已归档会话统计失败：{}", e))?;
        let mut counts_by_source = std::collections::BTreeMap::new();
        for key in ["antigravity", "codex", "claude", "t3code"] {
            counts_by_source.insert(key.to_string(), 0usize);
        }
        for conv in &archived {
            let bucket = match conv.source_kind.as_str() {
                "antigravity" => "antigravity",
                "claude" => "claude",
                "t3code" => "t3code",
                _ => "codex",
            };
            *counts_by_source.entry(bucket.to_string()).or_insert(0) += 1;
        }
        Ok(ArchivedFolderStatus {
            folder_path: target_dir.to_string_lossy().to_string(),
            default_folder_path: default_dir.to_string_lossy().to_string(),
            is_custom,
            archived_count: archived.len(),
            written_files: 0,
            removed_files: 0,
            counts_by_source,
        })
    })
    .await
}

#[tauri::command]
pub async fn sync_archived_conversations_folder(
    state: State<'_, AppState>,
) -> Result<ArchivedFolderStatus, String> {
    let db = state.database.clone();
    let vault_paths = state.paths.clone();
    let prism_paths = state.prism.paths.clone();
    run_blocking(move || sync_archived_folder_for_paths(&db, &vault_paths, &prism_paths)).await
}

#[tauri::command]
pub async fn set_archived_conversations_dir(
    state: State<'_, AppState>,
    path: Option<String>,
) -> Result<ArchivedFolderStatus, String> {
    let db = state.database.clone();
    let vault_paths = state.paths.clone();
    let prism_paths = state.prism.paths.clone();
    run_blocking(move || {
        let mut prefs = prism_paths.load_preferences();
        prefs.archived_conversations_dir = path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(normalize_windows_path);
        prism_paths.save_preferences(&prefs)?;
        sync_archived_folder_for_paths(&db, &vault_paths, &prism_paths)
    })
    .await
}

#[tauri::command]
pub async fn open_archived_conversations_folder(
    state: State<'_, AppState>,
) -> Result<ArchivedFolderStatus, String> {
    let db = state.database.clone();
    let vault_paths = state.paths.clone();
    let prism_paths = state.prism.paths.clone();
    run_blocking(move || {
        let status = sync_archived_folder_for_paths(&db, &vault_paths, &prism_paths)?;
        let target = PathBuf::from(&status.folder_path);
        #[cfg(target_os = "windows")]
        {
            Command::new("explorer.exe")
                .arg(&target)
                .spawn()
                .map_err(|e| format!("打开归档文件夹失败: {}", e))?;
        }
        #[cfg(target_os = "macos")]
        {
            Command::new("open")
                .arg(&target)
                .spawn()
                .map_err(|e| format!("打开归档文件夹失败: {}", e))?;
        }
        #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
        {
            Command::new("xdg-open")
                .arg(&target)
                .spawn()
                .map_err(|e| format!("打开归档文件夹失败: {}", e))?;
        }
        Ok(status)
    })
    .await
}

#[tauri::command]
pub fn get_machine_name() -> String {
    detect_machine_name()
}

#[tauri::command]
pub async fn get_machine_archive_config(
    state: State<'_, AppState>,
) -> Result<MachineArchiveConfigState, String> {
    let data_dir = state.prism.paths.data_dir.clone();
    let is_portable = state.prism.paths.is_portable;
    run_blocking(move || Ok(archive_load_machine_config(&data_dir, is_portable))).await
}

#[tauri::command]
pub async fn save_machine_archive_config(
    state: State<'_, AppState>,
    config: MachineArchiveConfig,
) -> Result<MachineArchiveConfigState, String> {
    let data_dir = state.prism.paths.data_dir.clone();
    run_blocking(move || archive_save_machine_config(&data_dir, config)).await
}

#[tauri::command]
pub async fn export_machine_archive(
    state: State<'_, AppState>,
    options: MachineArchiveOptions,
) -> Result<MachineArchiveResult, String> {
    let db = state.database.clone();
    run_blocking(move || DataService::new(&db).export_machine_archive(&options)).await
}

#[tauri::command]
pub async fn import_machine_archive(
    state: State<'_, AppState>,
    archive_dir: String,
) -> Result<MachineArchiveImportResult, String> {
    let db = state.database.clone();
    let vault_paths = state.paths.clone();
    let prism_paths = state.prism.paths.clone();
    run_blocking(move || {
        let dir = PathBuf::from(normalize_windows_path(&archive_dir));
        let res = DataService::new(&db).import_machine_archive(&dir)?;
        let _ = sync_archived_folder_for_paths(&db, &vault_paths, &prism_paths);
        Ok(res)
    })
    .await
}

#[tauri::command]
pub async fn list_archive_workspaces(archive_dir: String) -> Result<ArchiveBrowseResult, String> {
    run_blocking(move || {
        let dir = PathBuf::from(normalize_windows_path(&archive_dir));
        data_list_archive_workspaces(&dir)
    })
    .await
}

#[tauri::command]
pub async fn read_archive_markdown(file_path: String) -> Result<String, String> {
    run_blocking(move || {
        let path = PathBuf::from(normalize_windows_path(&file_path));
        data_read_archive_markdown(&path)
    })
    .await
}

#[tauri::command]
pub async fn inspect_archive_git_repo(target_dir: String) -> Result<GitRepoStatus, String> {
    run_blocking(move || git_inspect_archive_repo(&target_dir)).await
}

#[tauri::command]
pub async fn push_machine_archive_to_github(
    options: GitArchivePushOptions,
) -> Result<GitArchivePushResult, String> {
    run_blocking(move || git_push_machine_archive(&options)).await
}

#[tauri::command]
pub async fn clone_or_pull_archive_repo(
    remote_url: String,
    target_dir: String,
    branch: Option<String>,
) -> Result<GitArchiveSyncResult, String> {
    run_blocking(move || {
        git_clone_or_pull_archive_repo(&remote_url, &target_dir, branch.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn backup_database(state: State<'_, AppState>) -> Result<String, String> {
    let db = state.database.clone();
    run_blocking(move || {
        let path = DataService::new(&db).backup()?;
        Ok(path.to_string_lossy().to_string())
    })
    .await
}

#[tauri::command]
pub async fn export_markdown(
    state: State<'_, AppState>,
    conversation_id: String,
    target_path: String,
) -> Result<(), String> {
    let db = state.database.clone();
    run_blocking(move || {
        DataService::new(&db).export_markdown(&conversation_id, Path::new(&target_path))
    })
    .await
}

#[tauri::command]
pub async fn batch_export_markdown(
    state: State<'_, AppState>,
    conversation_ids: Vec<String>,
    target_dir: String,
) -> Result<usize, String> {
    let db = state.database.clone();
    run_blocking(move || {
        DataService::new(&db).batch_export_markdown(&conversation_ids, Path::new(&target_dir))
    })
    .await
}

#[tauri::command]
pub async fn export_json(
    state: State<'_, AppState>,
    conversation_id: String,
    target_path: String,
) -> Result<(), String> {
    let db = state.database.clone();
    run_blocking(move || {
        DataService::new(&db).export_json(&conversation_id, Path::new(&target_path))
    })
    .await
}

#[tauri::command]
pub async fn open_folder(path: String) -> Result<(), String> {
    run_blocking(move || crate::prism::commands::reveal_path_in_explorer(&path)).await
}

#[tauri::command]
pub async fn open_vscode(path: String) -> Result<String, String> {
    run_blocking(move || {
        let target = PathBuf::from(normalize_windows_path(&path));
        let exe = VSCodeLauncher::new().open_project(&target)?;
        Ok(exe.to_string_lossy().to_string())
    })
    .await
}

#[tauri::command]
pub fn get_app_paths(state: State<'_, AppState>) -> AppPathsInfo {
    let (archived_dir, _, _) = resolve_archived_folder_paths(&state.paths, &state.prism.paths);
    AppPathsInfo {
        root: state.paths.root.to_string_lossy().to_string(),
        data: state.paths.data.to_string_lossy().to_string(),
        database: state.paths.database.to_string_lossy().to_string(),
        backups: state.paths.backups.to_string_lossy().to_string(),
        logs: state.paths.logs.to_string_lossy().to_string(),
        archived_conversations: archived_dir.to_string_lossy().to_string(),
    }
}

/// Shows a Windows Forms dialog through PowerShell. Values are passed in
/// environment variables, so paths and titles never become part of the script.
/// The hidden top-most owner keeps the dialog in front of the app window.
#[cfg(target_os = "windows")]
fn run_dialog(dialog_setup: &str, result_expr: &str, env: &[(&str, String)]) -> Result<Option<String>, String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;

    let script = format!(
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; \
         Add-Type -AssemblyName System.Windows.Forms; \
         [System.Windows.Forms.Application]::EnableVisualStyles(); \
         $owner = New-Object System.Windows.Forms.Form -Property @{{ TopMost = $true; ShowInTaskbar = $false }}; \
         {dialog_setup} \
         if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {{ \
             [Console]::WriteLine({result_expr}) \
         }}; \
         $owner.Dispose()"
    );
    let mut command = Command::new("powershell.exe");
    command
        .args(["-NoProfile", "-NonInteractive", "-STA", "-Command", &script])
        .creation_flags(CREATE_NO_WINDOW);
    for (key, value) in env {
        command.env(key, value);
    }
    let output = command
        .output()
        .map_err(|e| format!("无法打开系统对话框：{}", e))?;
    let result = String::from_utf8_lossy(&output.stdout).trim().to_string();
    Ok((!result.is_empty()).then_some(result))
}

fn initial_dir(dir: Option<String>) -> String {
    dir.map(|d| normalize_windows_path(&d))
        .filter(|d| !d.is_empty() && Path::new(d).is_dir())
        .unwrap_or_default()
}

#[tauri::command]
pub async fn pick_save_path(
    default_filename: String,
    filter_name: String,
    filter_ext: String,
    initial_dir: Option<String>,
) -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    {
        let ext = filter_ext.trim_start_matches('.').replace(['|', ';', '*'], "");
        let filter = format!(
            "{} (*.{ext})|*.{ext}|所有文件 (*.*)|*.*",
            filter_name.replace('|', " ")
        );
        let env = [
            ("CV_DIALOG_FILE", crate::util::sanitize_file_name(&default_filename, "export")),
            ("CV_DIALOG_FILTER", filter),
            ("CV_DIALOG_EXT", ext.clone()),
            ("CV_DIALOG_DIR", self::initial_dir(initial_dir)),
        ];
        run_blocking(move || {
            run_dialog(
                "$dialog = New-Object System.Windows.Forms.SaveFileDialog; \
                 $dialog.Title = '选择保存位置'; \
                 $dialog.Filter = $env:CV_DIALOG_FILTER; \
                 $dialog.DefaultExt = $env:CV_DIALOG_EXT; \
                 $dialog.AddExtension = $true; \
                 $dialog.OverwritePrompt = $true; \
                 $dialog.FileName = $env:CV_DIALOG_FILE; \
                 if ($env:CV_DIALOG_DIR) { $dialog.InitialDirectory = $env:CV_DIALOG_DIR };",
                "$dialog.FileName",
                &env,
            )
        })
        .await
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (default_filename, filter_name, filter_ext, initial_dir);
        Ok(None)
    }
}

#[tauri::command]
pub async fn pick_open_path(initial_dir: Option<String>) -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    {
        let env = [("CV_DIALOG_DIR", self::initial_dir(initial_dir))];
        run_blocking(move || {
            run_dialog(
                "$dialog = New-Object System.Windows.Forms.OpenFileDialog; \
                 $dialog.Title = '选择要导入的会话文件'; \
                 $dialog.Filter = '会话文件 (*.zip;*.json;*.jsonl;*.ndjson;*.md;*.markdown)|*.zip;*.json;*.jsonl;*.ndjson;*.md;*.markdown|所有文件 (*.*)|*.*'; \
                 $dialog.Multiselect = $false; \
                 if ($env:CV_DIALOG_DIR) { $dialog.InitialDirectory = $env:CV_DIALOG_DIR };",
                "$dialog.FileName",
                &env,
            )
        })
        .await
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = initial_dir;
        Ok(None)
    }
}

/// 选择要导入的 Codex 登录文件 `auth.json`。
#[tauri::command]
pub async fn pick_auth_json_path(initial_dir: Option<String>) -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    {
        let env = [("CV_DIALOG_DIR", self::initial_dir(initial_dir))];
        run_blocking(move || {
            run_dialog(
                "$dialog = New-Object System.Windows.Forms.OpenFileDialog; \
                 $dialog.Title = '选择 Codex 登录文件 auth.json'; \
                 $dialog.Filter = 'Codex 登录文件 (auth.json)|auth.json;*.json|所有文件 (*.*)|*.*'; \
                 $dialog.Multiselect = $false; \
                 if ($env:CV_DIALOG_DIR) { $dialog.InitialDirectory = $env:CV_DIALOG_DIR };",
                "$dialog.FileName",
                &env,
            )
        })
        .await
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = initial_dir;
        Ok(None)
    }
}

#[tauri::command]
pub async fn pick_folder_path(
    window: tauri::WebviewWindow,
    initial_dir: Option<String>,
) -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    {
        let owner = window.hwnd().map_err(|e| format!("无法获取应用窗口：{e}"))?.0 as isize;
        let directory = self::initial_dir(initial_dir);
        run_blocking(move || crate::folder_picker::pick_folder(owner, directory))
        .await
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (window, initial_dir);
        Ok(None)
    }
}

#[tauri::command]
pub async fn get_prism_studio_status() -> Result<PrismStudioStatus, String> {
    let exe = std::env::current_exe()
        .ok()
        .map(|p| p.to_string_lossy().to_string());
    Ok(PrismStudioStatus {
        available: true,
        running: true,
        exe_path: exe,
    })
}

fn dispatch_in_process_prism_action(
    app: &AppHandle,
    state: &AppState,
    action: InProcessPrismAction,
) -> Result<String, String> {
    match &action {
        InProcessPrismAction::OpenWorkspace { path, .. } => {
            let p = PathBuf::from(path);
            if p.is_dir() {
                state.prism.asset_server.authorize_dir(&p);
            }
        }
        InProcessPrismAction::OpenFile {
            path,
            project_path,
            ..
        } => {
            let p = PathBuf::from(path);
            if p.exists() {
                state.prism.asset_server.authorize_file_context(&p);
            }
            if let Some(proj) = project_path {
                let pp = PathBuf::from(proj);
                if pp.is_dir() {
                    state.prism.asset_server.authorize_dir(&pp);
                }
            }
        }
        InProcessPrismAction::OpenCodeSnippet {
            project_path: Some(proj),
            ..
        }
        | InProcessPrismAction::OpenMarkdownNote {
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

    state.prism.bridge_queue.push(action);
    let _ = app.emit("prism://bridge-action", ());
    Ok("in-process".to_string())
}

#[tauri::command]
pub async fn open_in_prism_studio(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
    mode: Option<String>,
    line: Option<u32>,
    project_path: Option<String>,
) -> Result<String, String> {
    let normalized = normalize_windows_path(&path);
    let target = PathBuf::from(&normalized);
    if !target.exists() {
        return Err(format!("目标路径不存在：{}", target.display()));
    }
    let resolved_proj = project_path
        .map(|p| normalize_windows_path(&p))
        .filter(|p| !p.is_empty());

    let action = if target.is_file() || mode.as_deref() == Some("file") {
        InProcessPrismAction::OpenFile {
            path: normalized,
            line,
            project_path: resolved_proj,
        }
    } else {
        let ws_mode = match mode.as_deref() {
            Some("parallel-root") => "parallel-root".to_string(),
            _ => "new-workspace".to_string(),
        };
        InProcessPrismAction::OpenWorkspace {
            path: normalized,
            mode: ws_mode,
        }
    };
    dispatch_in_process_prism_action(&app, &state, action)
}

#[tauri::command]
pub async fn send_code_to_prism_studio(
    app: AppHandle,
    state: State<'_, AppState>,
    language: String,
    code: String,
    title: Option<String>,
    project_path: Option<String>,
    auto_run: Option<bool>,
) -> Result<String, String> {
    let resolved_proj = project_path
        .map(|p| normalize_windows_path(&p))
        .filter(|p| !p.is_empty() && Path::new(p).is_dir());
    let action = InProcessPrismAction::OpenCodeSnippet {
        language: language.trim().to_string(),
        code,
        title: title
            .filter(|t| !t.trim().is_empty())
            .unwrap_or_else(|| "AI会话代码实验".to_string()),
        project_path: resolved_proj,
        auto_run: auto_run.unwrap_or(false),
    };
    dispatch_in_process_prism_action(&app, &state, action)
}

#[tauri::command]
pub async fn open_conversation_in_prism_studio(
    app: AppHandle,
    state: State<'_, AppState>,
    conversation_id: String,
) -> Result<String, String> {
    let db = state.database.clone();
    let action = run_blocking(move || {
        let (conv, markdown) = DataService::new(&db).render_conversation_markdown(&conversation_id)?;
        let resolved_proj = conv
            .project_path
            .map(|p| normalize_windows_path(&p))
            .filter(|p| !p.is_empty() && Path::new(p).is_dir());
        Ok(InProcessPrismAction::OpenMarkdownNote {
            title: conv.title,
            markdown,
            project_path: resolved_proj,
        })
    })
    .await?;
    dispatch_in_process_prism_action(&app, &state, action)
}

#[tauri::command]
pub fn drain_vault_bridge_focus(state: State<'_, AppState>) -> Vec<VaultFocusPayload> {
    state.bridge_queue.drain()
}

#[tauri::command]
pub async fn resolve_conversation_link(
    state: State<'_, AppState>,
    id_or_source_id: String,
) -> Result<Option<VaultFocusPayload>, String> {
    let db = state.database.clone();
    run_blocking(move || {
        Ok(
            resolve_vault_conversation(&db, &id_or_source_id).map(|(id, source_kind)| {
                VaultFocusPayload {
                    conversation_id: Some(id),
                    source_kind: Some(source_kind),
                    project_path: None,
                }
            }),
        )
    })
    .await
}

#[tauri::command]
pub async fn open_external_url(app: tauri::AppHandle, url: String) -> Result<(), String> {
    use tauri_plugin_shell::ShellExt;
    let trimmed = url.trim().to_string();
    if !(trimmed.starts_with("https://") || trimmed.starts_with("http://"))
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err("仅允许打开安全的 http/https 网页链接".to_string());
    }
    #[allow(deprecated)]
    app.shell()
        .open(&trimmed, None)
        .map_err(|e| format!("无法调用系统浏览器打开链接: {e}"))
}

/// 选择外部工具的可执行文件（`.exe` / `.cmd` / `.bat`），用于自定义快捷启动路径。
#[tauri::command]
pub async fn pick_executable_path(initial_dir: Option<String>) -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    {
        let env = [("CV_DIALOG_DIR", self::initial_dir(initial_dir))];
        run_blocking(move || {
            run_dialog(
                "$dialog = New-Object System.Windows.Forms.OpenFileDialog; \
                 $dialog.Title = '选择可执行程序'; \
                 $dialog.Filter = '可执行程序 (*.exe;*.cmd;*.bat)|*.exe;*.cmd;*.bat|所有文件 (*.*)|*.*'; \
                 $dialog.Multiselect = $false; \
                 if ($env:CV_DIALOG_DIR) { \
                   $p = $env:CV_DIALOG_DIR; \
                   if (Test-Path -LiteralPath $p -PathType Leaf) { $p = Split-Path -Parent $p }; \
                   if (Test-Path -LiteralPath $p -PathType Container) { $dialog.InitialDirectory = $p }; \
                 };",
                "$dialog.FileName",
                &env,
            )
        })
        .await
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = initial_dir;
        Ok(None)
    }
}

/// 扫描本机已安装的 AI 客户端、CLI、编辑器与终端，并返回运行状态及自定义路径。
#[tauri::command]
pub async fn list_quick_launch_tools(
    state: State<'_, AppState>,
) -> Result<Vec<QuickLaunchTool>, String> {
    let service = QuickLaunchService::new(&state.paths.data);
    run_blocking(move || service.list_tools()).await
}

/// 通过工具 ID 快速启动对应桌面客户端、交互式 CLI 或终端（可选附加工作目录、终端类型与 CLI 自定义命令）。
#[tauri::command]
pub async fn launch_quick_tool(
    state: State<'_, AppState>,
    tool_id: String,
    folder_path: Option<String>,
    terminal: Option<String>,
    custom_command: Option<String>,
) -> Result<(), String> {
    let service = QuickLaunchService::new(&state.paths.data);
    run_blocking(move || {
        service.launch_tool_with_options(
            &tool_id,
            folder_path.as_deref(),
            terminal.as_deref(),
            custom_command.as_deref(),
        )
    })
    .await
}

/// 设置或清除指定快捷启动工具的自定义可执行文件路径。
#[tauri::command]
pub async fn set_quick_launch_custom_path(
    state: State<'_, AppState>,
    tool_id: String,
    custom_path: Option<String>,
) -> Result<Vec<QuickLaunchTool>, String> {
    let service = QuickLaunchService::new(&state.paths.data);
    run_blocking(move || service.set_custom_path(&tool_id, custom_path)).await
}
