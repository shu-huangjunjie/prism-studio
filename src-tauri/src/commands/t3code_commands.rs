use std::path::PathBuf;
use tauri::State;

use super::run_blocking;
use crate::services::{
    ClientAutoSyncResult, T3CodeCandidate, T3CodeClientController, T3CodeProject,
    T3CodeRecoveryReport, T3CodeRecoveryResult, T3CodeRecoveryService,
};
use crate::AppState;

fn t3_home(state: &AppState, custom_home: Option<String>) -> PathBuf {
    custom_home
        .filter(|h| !h.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| state.paths.t3_home())
}

#[tauri::command]
pub async fn scan_t3code(
    state: State<'_, AppState>,
    custom_home: Option<String>,
) -> Result<T3CodeRecoveryReport, String> {
    let db = state.database.clone();
    let home = t3_home(&state, custom_home);
    run_blocking(move || {
        let recovery = T3CodeRecoveryService::new(&db, Some(&home));
        let report = recovery.scan();
        recovery.sync_existing_titles(&report.candidates);
        Ok(report)
    })
    .await
}

#[tauri::command]
pub async fn recover_t3code_candidates(
    state: State<'_, AppState>,
    candidates: Vec<T3CodeCandidate>,
    custom_home: Option<String>,
) -> Result<T3CodeRecoveryResult, String> {
    let db = state.database.clone();
    let home = t3_home(&state, custom_home);
    run_blocking(move || Ok(T3CodeRecoveryService::new(&db, Some(&home)).recover(&candidates)))
        .await
}

#[tauri::command]
pub async fn get_t3code_projects(
    state: State<'_, AppState>,
    custom_home: Option<String>,
) -> Result<Vec<T3CodeProject>, String> {
    let db = state.database.clone();
    let home = t3_home(&state, custom_home);
    run_blocking(move || Ok(T3CodeRecoveryService::new(&db, Some(&home)).current_projects()))
        .await
}

#[tauri::command]
pub async fn is_t3code_client_running() -> Result<bool, String> {
    run_blocking(|| Ok(T3CodeClientController::new().is_running())).await
}

#[tauri::command]
pub async fn stop_t3code_client() -> Result<bool, String> {
    run_blocking(|| T3CodeClientController::new().stop(15.0)).await
}

#[tauri::command]
pub async fn start_t3code_client() -> Result<(), String> {
    run_blocking(|| T3CodeClientController::new().start(15.0)).await
}

#[tauri::command]
pub async fn auto_sync_t3code(
    state: State<'_, AppState>,
    custom_home: Option<String>,
) -> Result<ClientAutoSyncResult, String> {
    let db = state.database.clone();
    let home = t3_home(&state, custom_home);
    run_blocking(move || Ok(T3CodeRecoveryService::new(&db, Some(&home)).auto_sync())).await
}
