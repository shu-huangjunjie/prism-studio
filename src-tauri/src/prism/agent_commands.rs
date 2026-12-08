//! Tauri commands bridging PrismStudio's docked Agent Panel with local native
//! Antigravity / Codex / Claude Code clients.

use std::path::Path;

use tauri::State;

use super::agent_bridge::{
    AgentMessage, AgentModelOption, AgentPermissionMode, AgentProvider, AgentProviderInfo,
    AgentSessionLoaded, AgentSessionSummary,
};
use super::asset_server::AssetServer;
use crate::commands::run_blocking;
use crate::services::QuickLaunchService;
use crate::AppState;

/// Authorize session cwd and any local image/artifact parent dirs referenced inside
/// loaded conversation messages so local Markdown `<img>` previews load without 403.
fn authorize_session_assets(
    asset_server: &AssetServer,
    cwd: Option<&str>,
    messages: &[AgentMessage],
) {
    if let Some(dir) = cwd.filter(|s| !s.trim().is_empty()) {
        asset_server.authorize_dir(Path::new(dir));
    }
    for msg in messages {
        let mut rest = msg.content.as_str();
        while let Some(pos) = rest.find("file://") {
            let after = &rest[pos + 7..];
            let end = after
                .find(|c: char| matches!(c, ')' | '"' | '\'' | ' ' | '\n' | '\r' | '<' | '>'))
                .unwrap_or(after.len());
            let raw = after[..end].trim_start_matches('/');
            let decoded = super::agent_bridge::percent_decode(raw);
            let candidate = Path::new(&decoded);
            if candidate.exists() {
                asset_server.authorize_file_context(candidate);
            }
            rest = &after[end..];
        }
    }
}

#[tauri::command]
pub async fn agent_list_providers(state: State<'_, AppState>) -> Result<Vec<AgentProviderInfo>, String> {
    let mgr = state.prism.agent_manager.clone();
    run_blocking(move || Ok(mgr.list_providers())).await
}

#[tauri::command]
pub async fn agent_list_sessions(
    state: State<'_, AppState>,
    provider: AgentProvider,
    limit: Option<usize>,
) -> Result<Vec<AgentSessionSummary>, String> {
    let mgr = state.prism.agent_manager.clone();
    let max_items = limit.unwrap_or(40).clamp(1, 100);
    run_blocking(move || mgr.list_sessions(provider, max_items)).await
}

#[tauri::command]
pub async fn agent_list_models(
    state: State<'_, AppState>,
    provider: AgentProvider,
) -> Result<Vec<AgentModelOption>, String> {
    let mgr = state.prism.agent_manager.clone();
    run_blocking(move || mgr.list_models(provider)).await
}

#[tauri::command]
pub async fn agent_create_session(
    state: State<'_, AppState>,
    provider: AgentProvider,
    cwd: Option<String>,
    model: Option<String>,
    permission_mode: Option<AgentPermissionMode>,
) -> Result<AgentSessionLoaded, String> {
    let mgr = state.prism.agent_manager.clone();
    let asset_server = state.prism.asset_server.clone();
    let mode = permission_mode.unwrap_or_default();
    let loaded = run_blocking(move || mgr.create_session(provider, cwd, model, mode)).await?;
    authorize_session_assets(&asset_server, loaded.cwd.as_deref(), &loaded.messages);
    Ok(loaded)
}

#[tauri::command]
pub async fn agent_load_session(
    state: State<'_, AppState>,
    provider: AgentProvider,
    session_id: String,
    cwd: Option<String>,
    permission_mode: Option<AgentPermissionMode>,
) -> Result<AgentSessionLoaded, String> {
    let mgr = state.prism.agent_manager.clone();
    let asset_server = state.prism.asset_server.clone();
    let mode = permission_mode.unwrap_or_default();
    let loaded =
        run_blocking(move || mgr.load_session(provider, session_id, cwd, mode)).await?;
    authorize_session_assets(&asset_server, loaded.cwd.as_deref(), &loaded.messages);
    Ok(loaded)
}

#[tauri::command]
pub async fn agent_send_prompt(
    state: State<'_, AppState>,
    provider: AgentProvider,
    session_id: String,
    prompt: String,
    cwd: Option<String>,
    model: Option<String>,
    permission_mode: Option<AgentPermissionMode>,
    is_new_claude_session: Option<bool>,
) -> Result<(), String> {
    let mgr = state.prism.agent_manager.clone();
    let mode = permission_mode.unwrap_or_default();
    let is_new = is_new_claude_session.unwrap_or(false);
    run_blocking(move || mgr.send_prompt(provider, session_id, prompt, cwd, model, mode, is_new)).await
}

#[tauri::command]
pub async fn agent_cancel_turn(state: State<'_, AppState>) -> Result<(), String> {
    let mgr = state.prism.agent_manager.clone();
    run_blocking(move || mgr.cancel_turn()).await
}

#[tauri::command]
pub async fn agent_respond_approval(
    state: State<'_, AppState>,
    request_id: String,
    approved: bool,
) -> Result<(), String> {
    let mgr = state.prism.agent_manager.clone();
    run_blocking(move || mgr.respond_approval(&request_id, approved)).await
}

#[tauri::command]
pub async fn agent_stop_watch(state: State<'_, AppState>) -> Result<(), String> {
    state.prism.agent_manager.stop_sync_watcher();
    Ok(())
}

/// 一键在原本地客户端打开/聚焦当前共享会话，实现双向无缝切换。
#[tauri::command]
pub async fn agent_open_in_external_client(
    state: State<'_, AppState>,
    provider: AgentProvider,
    session_id: Option<String>,
    cwd: Option<String>,
) -> Result<(), String> {
    let data_dir = state.paths.data.clone();
    run_blocking(move || match provider {
        AgentProvider::Codex => {
            if let Some(id) = session_id.filter(|s| !s.trim().is_empty()) {
                let uri = format!("codex://threads/{}", id);
                #[cfg(windows)]
                {
                    use std::os::windows::process::CommandExt;
                    let _ = std::process::Command::new("cmd.exe")
                        .args(["/C", "start", "", &uri])
                        .creation_flags(0x08000000)
                        .spawn();
                    return Ok(());
                }
            }
            QuickLaunchService::new(&data_dir).launch_tool("codex", cwd.as_deref())
        }
        AgentProvider::Antigravity => {
            QuickLaunchService::new(&data_dir).launch_tool("antigravity", cwd.as_deref())
        }
        AgentProvider::Claude => {
            QuickLaunchService::new(&data_dir).launch_tool("claude-cli", cwd.as_deref())
        }
    })
    .await
}
