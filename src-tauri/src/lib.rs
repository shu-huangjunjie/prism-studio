pub mod commands;
pub mod domain;
pub mod importers;
pub mod paths;
pub mod persistence;
pub mod prism;
pub mod services;
pub mod util;

#[cfg(windows)]
mod folder_picker;

use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use tauri::{
    menu::{MenuBuilder, MenuItemBuilder},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};

use paths::AppPaths;
use persistence::{Database, Repository};
use prism::agent_bridge::AgentSessionManager;
use prism::asset_server::AssetServer;
use prism::bridge::{PrismBridgeAction, PrismBridgeQueue};
use prism::global_hotkey::GlobalHotkeyManager;
use prism::notebook::NotebookKernelManager;
use prism::paths::AppPaths as PrismAppPaths;
use prism::runner::RunnerManager;
use prism::terminal::InteractiveTerminalManager;
use prism::watcher::WorkspaceWatcherManager;

pub struct PrismState {
    pub paths: PrismAppPaths,
    pub asset_server: AssetServer,
    pub runner: RunnerManager,
    pub notebook: Arc<NotebookKernelManager>,
    pub terminal: Arc<InteractiveTerminalManager>,
    pub watcher: WorkspaceWatcherManager,
    pub bridge_queue: Arc<PrismBridgeQueue>,
    pub webview_slot_lock: Mutex<Option<File>>,
    pub close_to_tray: Arc<AtomicBool>,
    pub global_hotkey: Arc<GlobalHotkeyManager>,
    pub agent_manager: Arc<AgentSessionManager>,
}

pub struct AppState {
    // Vault state (kept at top level so all Context Vault commands reuse existing paths/DB seamlessly)
    pub paths: AppPaths,
    pub database: Arc<Database>,
    pub bridge_queue: Arc<services::VaultBridgeQueue>,
    // PrismStudio workbench state
    pub prism: PrismState,
}

fn initialize(initial_prism_actions: Vec<PrismBridgeAction>) -> Result<AppState, String> {
    let prism_paths = PrismAppPaths::discover()?;
    let asset_server = AssetServer::start()?;
    let runner = RunnerManager::default();
    let watcher = WorkspaceWatcherManager::default();
    let prism_bridge_queue = Arc::new(PrismBridgeQueue::default());
    for act in initial_prism_actions {
        prism_bridge_queue.push(act);
    }

    let vault_paths =
        AppPaths::discover(None).map_err(|e| format!("无法创建 AI 会话数据目录：{}", e))?;
    let database = Database::new(&vault_paths.database, &vault_paths.backups).map_err(|e| {
        format!(
            "无法打开或升级会话数据库：\n{}\n\n{}",
            vault_paths.database.display(),
            e
        )
    })?;
    let database = Arc::new(database);

    // Run non-critical startup maintenance (stale recovery, daily backup, Codex title refresh,
    // fast client archive-state sync -> dedicated archived folder, and daily Codex snapshot)
    // in a background thread so cold start stays instant.
    {
        let bg_db = database.clone();
        let bg_codex_home = vault_paths.codex_home();
        let bg_agy_home = vault_paths.antigravity_home();
        let bg_backups = vault_paths.backups.clone();
        let bg_vault_paths = vault_paths.clone();
        let bg_prism_paths = prism_paths.clone();
        std::thread::spawn(move || {
            let _ = Repository::new(&bg_db).recover_stale_requests();
            let _ = bg_db.backup_if_needed();
            let _ = services::CodexSnapshotService::new(Some(&bg_codex_home), &bg_backups)
                .create_daily_snapshot_if_needed();
            let codex_svc = services::CodexRecoveryService::new(&bg_db, Some(&bg_codex_home));
            let _ = codex_svc.refresh_existing_titles();
            let _ = codex_svc.sync_existing_archive_states_fast();
            let _ = services::AntigravityRecoveryService::new(&bg_db, Some(&bg_agy_home))
                .sync_existing_archive_states_fast();
            let _ = commands::system_commands::sync_archived_folder_for_paths(
                &bg_db,
                &bg_vault_paths,
                &bg_prism_paths,
            );
            // 后台预热 Antigravity OAuth 参数，首次刷新额度无需等待扫描大二进制。
            services::antigravity_accounts::warm_oauth_clients();
        });
    }

    let boot_prefs = prism_paths.load_preferences();
    let close_to_tray = Arc::new(AtomicBool::new(boot_prefs.close_to_tray));
    let global_hotkey = Arc::new(GlobalHotkeyManager::default());
    let terminal = Arc::new(InteractiveTerminalManager::default());
    let notebook = Arc::new(NotebookKernelManager::default());

    // Authorize local AI client media/artifact directories so screenshots & figures
    // referenced in Antigravity / Codex / Claude conversations render cleanly in-app.
    asset_server.authorize_dir(&vault_paths.gemini_home());
    asset_server.authorize_dir(&vault_paths.codex_home());
    asset_server.authorize_dir(&vault_paths.claude_home());

    let agent_manager = Arc::new(AgentSessionManager::new(
        vault_paths.codex_home(),
        vault_paths.claude_home(),
        vault_paths.gemini_home(),
    ));

    Ok(AppState {
        paths: vault_paths,
        database,
        bridge_queue: Arc::new(services::VaultBridgeQueue::default()),
        prism: PrismState {
            paths: prism_paths,
            asset_server,
            runner,
            notebook,
            terminal,
            watcher,
            bridge_queue: prism_bridge_queue,
            webview_slot_lock: Mutex::new(None),
            close_to_tray,
            global_hotkey,
            agent_manager,
        },
    })
}

#[cfg(windows)]
fn try_lock_slot(slot_dir: &Path) -> Option<File> {
    use std::os::windows::fs::OpenOptionsExt;
    let _ = std::fs::create_dir_all(slot_dir);
    let lock_path = slot_dir.join(".slot.lock");
    std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .share_mode(0) // Exclusive OS handle lock; auto-released on exit/crash
        .open(lock_path)
        .ok()
}

#[cfg(not(windows))]
fn try_lock_slot(slot_dir: &Path) -> Option<File> {
    let _ = std::fs::create_dir_all(slot_dir);
    let lock_path = slot_dir.join(".slot.lock");
    std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .open(lock_path)
        .ok()
}

fn build_main_window_with_dir(
    app: &tauri::App,
    webview_data_dir: PathBuf,
) -> tauri::Result<tauri::WebviewWindow> {
    let title = if cfg!(debug_assertions) {
        "棱镜工坊 PrismStudio (Dev)"
    } else {
        "棱镜工坊 PrismStudio"
    };
    let mut builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title(title)
        .inner_size(1480.0, 930.0)
        .min_inner_size(1040.0, 680.0)
        .center()
        .maximized(true)
        .resizable(true)
        .decorations(true)
        .zoom_hotkeys_enabled(false)
        .data_directory(webview_data_dir);
    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon)?;
    }
    let win = builder.build()?;
    let _ = win.maximize();
    Ok(win)
}

fn create_resilient_main_window(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let base_data_dir = app.state::<AppState>().prism.paths.data_dir.clone();
    let slots_dir_name = if cfg!(debug_assertions) {
        "webview-slots-dev"
    } else {
        "webview-slots"
    };
    let slots_root = base_data_dir.join(slots_dir_name);
    let _ = std::fs::create_dir_all(&slots_root);

    let mut last_err: Option<tauri::Error> = None;

    for idx in 0..6 {
        let slot_dir = slots_root.join(format!("slot-{idx}"));
        if let Some(lock_file) = try_lock_slot(&slot_dir) {
            match build_main_window_with_dir(app, slot_dir) {
                Ok(_win) => {
                    if let Ok(mut guard) = app.state::<AppState>().prism.webview_slot_lock.lock() {
                        *guard = Some(lock_file);
                    }
                    return Ok(());
                }
                Err(err) => {
                    last_err = Some(err);
                }
            }
        }
    }

    let fallback_dir = std::env::temp_dir()
        .join("PrismStudioWebView")
        .join(format!("pid-{}", std::process::id()));
    let _ = std::fs::create_dir_all(&fallback_dir);
    match build_main_window_with_dir(app, fallback_dir) {
        Ok(_win) => Ok(()),
        Err(err) => Err(Box::new(last_err.unwrap_or(err))),
    }
}

fn report_startup_error(message: &str) {
    let log = std::env::temp_dir().join("prismstudio-startup-error.log");
    let _ = std::fs::write(&log, message);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = std::process::Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Add-Type -AssemblyName PresentationFramework; \
                 [System.Windows.MessageBox]::Show($env:DP_MSG, '棱镜工坊 PrismStudio 启动失败', 'OK', 'Error') | Out-Null",
            ])
            .env("DP_MSG", message)
            .creation_flags(0x08000000)
            .status();
    }
}

fn show_and_focus_main_window(app: &tauri::AppHandle) {
    prism::bridge::focus_main_window(app);
}

fn toggle_main_window_visibility(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let visible = win.is_visible().unwrap_or(false);
        let minimized = win.is_minimized().unwrap_or(false);
        let focused = win.is_focused().unwrap_or(false);
        if visible && !minimized && focused {
            let _ = win.hide();
        } else {
            prism::bridge::focus_main_window(app);
        }
    }
}

fn setup_system_tray(app: &mut tauri::App) {
    let Ok(show_item) =
        MenuItemBuilder::with_id("tray-show", "显示 棱镜工坊 PrismStudio").build(app)
    else {
        return;
    };
    let Ok(settings_item) =
        MenuItemBuilder::with_id("tray-settings", "打开设置与快捷键").build(app)
    else {
        return;
    };
    let Ok(quit_item) = MenuItemBuilder::with_id("tray-quit", "退出 PrismStudio").build(app)
    else {
        return;
    };
    let Ok(menu) = MenuBuilder::new(app)
        .items(&[&show_item, &settings_item, &quit_item])
        .build()
    else {
        return;
    };

    let mut builder = TrayIconBuilder::with_id("prism-main-tray")
        .tooltip("棱镜工坊 PrismStudio")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app_handle, event| match event.id().as_ref() {
            "tray-show" => show_and_focus_main_window(app_handle),
            "tray-settings" => {
                show_and_focus_main_window(app_handle);
                let _ = app_handle.emit("prism-open-settings", "shortcuts");
            }
            "tray-quit" => {
                app_handle.state::<AppState>().prism.terminal.stop_all();
                app_handle.state::<AppState>().prism.notebook.shutdown_all();
                app_handle.state::<AppState>().prism.agent_manager.shutdown_all();
                app_handle.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_and_focus_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }
    let _ = builder.build(app);
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct HeadlessArchiveCliReport {
    ok: bool,
    mode: String,
    config_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    export: Option<services::MachineArchiveResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    push: Option<services::GitArchivePushResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

fn execute_headless_archive_cli(
    mode: &str,
    config_override: Option<PathBuf>,
    skip_harness_sync: bool,
) -> Result<HeadlessArchiveCliReport, HeadlessArchiveCliReport> {
    let prism_paths = match PrismAppPaths::discover() {
        Ok(p) => p,
        Err(e) => {
            return Err(HeadlessArchiveCliReport {
                ok: false,
                mode: mode.to_string(),
                config_path: String::new(),
                export: None,
                push: None,
                error: Some(format!("初始化 PrismStudio 路径失败：{e}")),
            });
        }
    };

    let (config, config_path) = if let Some(custom_path) = config_override {
        let p_str = util::normalize_windows_path(&custom_path.to_string_lossy());
        match services::read_machine_archive_config_file(&custom_path) {
            Ok(cfg) => (cfg, p_str),
            Err(e) => {
                return Err(HeadlessArchiveCliReport {
                    ok: false,
                    mode: mode.to_string(),
                    config_path: p_str,
                    export: None,
                    push: None,
                    error: Some(e),
                });
            }
        }
    } else {
        let loaded = services::load_machine_archive_config(
            &prism_paths.data_dir,
            prism_paths.is_portable,
        );
        if !loaded.exists {
            return Err(HeadlessArchiveCliReport {
                ok: false,
                mode: mode.to_string(),
                config_path: loaded.config_path.clone(),
                export: None,
                push: None,
                error: Some(format!(
                    "未找到归档配置文件：{}，请先创建 archive-config.json 或在 PrismStudio 中保存配置",
                    loaded.config_path
                )),
            });
        }
        (loaded.config, loaded.config_path)
    };

    let target_dir = config.target_dir.trim().to_string();
    if target_dir.is_empty() {
        return Err(HeadlessArchiveCliReport {
            ok: false,
            mode: mode.to_string(),
            config_path,
            export: None,
            push: None,
            error: Some("archive-config.json 中缺少 targetDir（本地仓库保存目录）".to_string()),
        });
    }
    if mode == "sync" && config.remote_url.trim().is_empty() {
        return Err(HeadlessArchiveCliReport {
            ok: false,
            mode: mode.to_string(),
            config_path,
            export: None,
            push: None,
            error: Some("archive-config.json 中缺少 remoteUrl（GitHub 私有仓库地址）".to_string()),
        });
    }

    let vault_paths = match AppPaths::discover(None) {
        Ok(p) => p,
        Err(e) => {
            return Err(HeadlessArchiveCliReport {
                ok: false,
                mode: mode.to_string(),
                config_path,
                export: None,
                push: None,
                error: Some(format!("初始化会话数据目录失败：{e}")),
            });
        }
    };

    let db = match Database::new(&vault_paths.database, &vault_paths.backups) {
        Ok(d) => d,
        Err(e) => {
            return Err(HeadlessArchiveCliReport {
                ok: false,
                mode: mode.to_string(),
                config_path,
                export: None,
                push: None,
                error: Some(format!("打开会话数据库失败：{e}")),
            });
        }
    };

    if config.sync_before_export && !skip_harness_sync {
        let _ = commands::system_commands::sync_all_harnesses_blocking(
            &db,
            &vault_paths,
            &prism_paths,
        );
    }

    let export_opts = services::MachineArchiveOptions {
        target_dir: target_dir.clone(),
        format: config.format.clone(),
        include_archived: config.include_archived,
        machine_name: (!config.machine_name.trim().is_empty()).then(|| config.machine_name.clone()),
        group_by_machine_dir: config.group_by_machine_dir,
        pull_before_export: mode == "sync",
        clean_existing: false,
    };

    let export_res = match services::DataService::new(&db).export_machine_archive(&export_opts) {
        Ok(res) => res,
        Err(e) => {
            return Err(HeadlessArchiveCliReport {
                ok: false,
                mode: mode.to_string(),
                config_path,
                export: None,
                push: None,
                error: Some(format!("导出本机会话归档失败：{e}")),
            });
        }
    };

    if mode != "sync" {
        return Ok(HeadlessArchiveCliReport {
            ok: true,
            mode: mode.to_string(),
            config_path,
            export: Some(export_res),
            push: None,
            error: None,
        });
    }

    let today = chrono::Local::now().format("%Y-%m-%d").to_string();
    let push_opts = services::GitArchivePushOptions {
        target_dir,
        remote_url: Some(config.remote_url.clone()),
        branch: Some(config.branch.clone()),
        commit_message: Some(format!(
            "backup({}): {} conversations ({})",
            export_res.machine_name, export_res.total_conversations, today
        )),
        git_user_name: None,
        git_user_email: None,
        reset_history: false,
    };

    match services::push_machine_archive_to_github(&push_opts) {
        Ok(push_res) => Ok(HeadlessArchiveCliReport {
            ok: true,
            mode: mode.to_string(),
            config_path,
            export: Some(export_res),
            push: Some(push_res),
            error: None,
        }),
        Err(e) => Err(HeadlessArchiveCliReport {
            ok: false,
            mode: mode.to_string(),
            config_path,
            export: Some(export_res),
            push: None,
            error: Some(e),
        }),
    }
}

/// Handles headless CLI invocations (`--archive-sync` / `--archive-export`) before Tauri GUI init,
/// allowing external AI Agents or scripts to run PrismStudio's exact native archive pipeline.
fn try_handle_headless_archive_cli() -> bool {
    let args: Vec<String> = std::env::args().collect();
    let mut mode: Option<&'static str> = None;
    let mut config_override: Option<PathBuf> = None;
    let mut result_file: Option<PathBuf> = None;
    let mut skip_harness_sync = false;

    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--archive-sync" => mode = Some("sync"),
            "--archive-export" => mode = Some("export"),
            "--no-sync" => skip_harness_sync = true,
            "--config" if i + 1 < args.len() => {
                config_override = Some(PathBuf::from(util::normalize_windows_path(&args[i + 1])));
                i += 1;
            }
            "--result-file" if i + 1 < args.len() => {
                result_file = Some(PathBuf::from(util::normalize_windows_path(&args[i + 1])));
                i += 1;
            }
            _ => {}
        }
        i += 1;
    }

    let Some(mode) = mode else {
        return false;
    };

    let (exit_code, report) = match execute_headless_archive_cli(mode, config_override, skip_harness_sync) {
        Ok(r) => (0, r),
        Err(r) => (1, r),
    };

    if let Ok(json) = serde_json::to_string_pretty(&report) {
        if let Some(out_path) = result_file {
            if let Some(parent) = out_path.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            let _ = std::fs::write(&out_path, format!("{json}\n"));
        }
        println!("{json}");
    }

    std::process::exit(exit_code);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    if try_handle_headless_archive_cli() {
        return;
    }

    let initial_actions = match prism::bridge::parse_startup_or_forward_to_running_prism() {
        Ok(actions) => actions,
        Err(()) => return,
    };

    let state = match initialize(initial_actions) {
        Ok(s) => s,
        Err(msg) => {
            report_startup_error(&msg);
            return;
        }
    };

    let prism_paths = state.prism.paths.clone();
    let prism_queue = state.prism.bridge_queue.clone();

    if let Err(e) = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(state)
        .setup(move |app| {
            app.state::<AppState>()
                .prism
                .agent_manager
                .bind_app(app.handle().clone());
            create_resilient_main_window(app)?;
            setup_system_tray(app);

            // Start native Windows global summon hotkey according to saved preferences
            let boot_prefs = prism_paths.load_preferences();
            let app_handle_for_hotkey = app.handle().clone();
            app.state::<AppState>().prism.global_hotkey.start(
                boot_prefs.global_hotkey_enabled,
                boot_prefs.global_hotkey,
                move || {
                    toggle_main_window_visibility(&app_handle_for_hotkey);
                },
            );

            prism::bridge::start_single_instance_server(
                app.handle().clone(),
                &prism_paths,
                prism_queue,
            );
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    let close_to_tray = window
                        .state::<AppState>()
                        .prism
                        .close_to_tray
                        .load(Ordering::Relaxed);
                    if close_to_tray {
                        api.prevent_close();
                        let _ = window.hide();
                    } else {
                        window.state::<AppState>().prism.terminal.stop_all();
                        window.state::<AppState>().prism.notebook.shutdown_all();
                        window.state::<AppState>().prism.agent_manager.shutdown_all();
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            // ── PrismStudio Workbench commands ────────────────────────
            prism::commands::get_bootstrap,
            prism::commands::list_runtimes,
            prism::commands::start_code_run,
            prism::commands::stop_code_run,
            prism::commands::notebook_start_kernel,
            prism::commands::notebook_execute_cell,
            prism::commands::notebook_interrupt_kernel,
            prism::commands::notebook_restart_kernel,
            prism::commands::notebook_stop_kernel,
            prism::commands::notebook_inspect_variables,
            prism::commands::format_code_document,
            prism::commands::pick_workspace_folder,
            prism::commands::pick_document_file,
            prism::commands::pick_image_files,
            prism::commands::pick_save_document,
            prism::commands::pick_save_pdf_file,
            prism::commands::export_markdown_to_pdf,
            prism::commands::import_markdown_image,
            prism::commands::import_clipboard_markdown_images,
            prism::commands::inspect_path,
            prism::commands::scan_workspace,
            prism::commands::watch_workspace_roots,
            prism::commands::get_app_runtime_info,
            prism::commands::get_auto_start_status,
            prism::commands::set_auto_start_enabled,
            prism::commands::install_portable_update,
            prism::commands::read_markdown_document,
            prism::commands::read_file_text_preview,
            prism::commands::save_text_document,
            prism::commands::save_preferences,
            prism::commands::reveal_in_explorer,
            prism::commands::get_office_engines_info,
            prism::commands::get_office_cache_stats,
            prism::commands::clear_office_preview_cache,
            prism::commands::prepare_office_pdf_preview,
            prism::commands::read_office_structured_preview,
            prism::commands::get_context_menu_status,
            prism::commands::set_context_menu_enabled,
            prism::commands::get_global_hotkey_status,
            prism::commands::set_global_hotkey_config,
            prism::commands::set_close_to_tray,
            prism::commands::list_terminal_profiles,
            prism::commands::start_interactive_terminal,
            prism::commands::write_terminal_input,
            prism::commands::resize_terminal,
            prism::commands::stop_interactive_terminal,
            prism::commands::get_workspace_git_status,
            prism::commands::get_git_file_diff,
            prism::commands::git_stage_file,
            prism::commands::git_unstage_file,
            prism::commands::git_commit_changes,
            prism::commands::git_sync_remote,
            prism::commands::save_binary_file,
            prism::commands::open_file_in_system,
            prism::commands::create_workspace_item,
            prism::commands::rename_workspace_item,
            prism::commands::delete_workspace_item,
            prism::commands::search_in_workspace,
            prism::commands::scan_sibling_code_symbols,
            prism::commands::inspect_python_module,
            prism::commands::load_pdf_annotations,
            prism::commands::save_pdf_annotations,
            prism::commands::drain_prism_bridge_actions,
            prism::commands::query_ai_sessions,
            prism::commands::get_ai_session_markdown,
            prism::commands::open_in_context_vault,

            // ── PrismStudio Live Agent Dock commands ──────────────────
            prism::agent_commands::agent_list_providers,
            prism::agent_commands::agent_list_sessions,
            prism::agent_commands::agent_list_models,
            prism::agent_commands::agent_create_session,
            prism::agent_commands::agent_load_session,
            prism::agent_commands::agent_send_prompt,
            prism::agent_commands::agent_cancel_turn,
            prism::agent_commands::agent_respond_approval,
            prism::agent_commands::agent_stop_watch,
            prism::agent_commands::agent_open_in_external_client,

            // ── Context Vault: Conversations ──────────────────────────
            commands::list_conversations,
            commands::get_conversation,
            commands::rename_conversation,
            commands::set_archived,
            commands::archive_conversations,
            commands::set_pinned,
            commands::list_folder_pins,
            commands::set_folder_pinned,
            commands::delete_conversation,
            commands::delete_conversations,
            commands::reset_conversations,
            commands::get_messages,
            commands::search_conversations,
            commands::handoff_conversation,

            // ── Context Vault: Codex ──────────────────────────────────
            commands::scan_codex,
            commands::recover_codex_candidates,
            commands::preview_codex_publish,
            commands::publish_to_codex,
            commands::get_codex_projects,
            commands::get_codex_visibility,
            commands::is_codex_client_running,
            commands::stop_codex_client,
            commands::start_codex_client,
            commands::auto_sync_codex,
            commands::list_codex_snapshots,
            commands::create_codex_snapshot,
            commands::restore_codex_snapshot,
            commands::delete_codex_snapshot,

            // ── Context Vault: Antigravity ────────────────────────────
            commands::scan_antigravity,
            commands::recover_antigravity_candidates,
            commands::preview_antigravity_publish,
            commands::publish_to_antigravity,
            commands::get_antigravity_projects,
            commands::is_antigravity_client_running,
            commands::stop_antigravity_client,
            commands::start_antigravity_client,
            commands::auto_sync_antigravity,

            // ── Context Vault: Claude ─────────────────────────────────
            commands::scan_claude,
            commands::recover_claude_candidates,
            commands::preview_claude_publish,
            commands::publish_to_claude,
            commands::get_claude_projects,
            commands::is_claude_client_running,
            commands::stop_claude_client,
            commands::start_claude_client,
            commands::auto_sync_claude,

            // ── Context Vault: T3 Code ────────────────────────────────
            commands::scan_t3code,
            commands::recover_t3code_candidates,
            commands::get_t3code_projects,
            commands::is_t3code_client_running,
            commands::stop_t3code_client,
            commands::start_t3code_client,
            commands::auto_sync_t3code,

            // ── Context Vault: Skills ─────────────────────────────────
            commands::list_skills,
            commands::read_skill_file,
            commands::create_skill,
            commands::set_skill_enabled,
            commands::mount_skill,
            commands::link_skill_to_client,
            commands::delete_skill,

            // ── Context Vault: MCP servers ────────────────────────────
            commands::list_mcp_servers,
            commands::upsert_mcp_server,
            commands::set_mcp_enabled,
            commands::delete_mcp_server,
            commands::copy_mcp_server,

            // ── Context Vault: Accounts ───────────────────────────────
            commands::list_accounts,
            commands::save_current_account,
            commands::import_account_file,
            commands::submit_account_login_callback,
            commands::login_account,
            commands::start_codex_device_login,
            commands::complete_codex_device_login,
            commands::import_account_tokens,
            commands::cancel_account_login,
            commands::switch_account,
            commands::delete_account,
            commands::update_account_meta,
            commands::batch_update_account_tags,
            commands::batch_delete_accounts,
            commands::refresh_account_quota,
            commands::refresh_all_account_quotas,
            commands::upsert_claude_provider,
            commands::upsert_codex_provider,
            commands::test_provider_connection,
            commands::import_cc_switch_providers,
            commands::import_cc_switch_claude_providers,
            commands::import_cockpit_tools_accounts,
            commands::export_accounts_json,
            commands::launch_account_cli,
            commands::launch_account_target,

            // ── Context Vault: Importers & System ─────────────────────
            commands::preview_import,
            commands::execute_import,
            commands::backup_database,
            commands::sync_all_harnesses,
            commands::get_archived_folder_status,
            commands::sync_archived_conversations_folder,
            commands::set_archived_conversations_dir,
            commands::open_archived_conversations_folder,
            commands::get_machine_name,
            commands::get_machine_archive_config,
            commands::save_machine_archive_config,
            commands::export_machine_archive,
            commands::import_machine_archive,
            commands::list_archive_workspaces,
            commands::read_archive_markdown,
            commands::inspect_archive_git_repo,
            commands::push_machine_archive_to_github,
            commands::clone_or_pull_archive_repo,
            commands::export_markdown,
            commands::batch_export_markdown,
            commands::export_json,
            commands::open_folder,
            commands::open_vscode,
            commands::get_prism_studio_status,
            commands::open_in_prism_studio,
            commands::send_code_to_prism_studio,
            commands::open_conversation_in_prism_studio,
            commands::drain_vault_bridge_focus,
            commands::resolve_conversation_link,
            commands::open_external_url,
            commands::get_app_paths,
            commands::pick_save_path,
            commands::pick_open_path,
            commands::pick_auth_json_path,
            commands::pick_folder_path,
            commands::pick_executable_path,
            commands::list_quick_launch_tools,
            commands::launch_quick_tool,
            commands::set_quick_launch_custom_path,
        ])
        .run(tauri::generate_context!())
    {
        report_startup_error(&format!(
            "运行 棱镜工坊 PrismStudio 失败，这台电脑可能缺少 Microsoft Edge WebView2 运行时。\n\
             请从以下地址下载安装后重试：\n\
             https://developer.microsoft.com/microsoft-edge/webview2/\n\n{:?}",
            e
        ));
    }
}
