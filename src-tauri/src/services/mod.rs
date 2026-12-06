use serde::{Deserialize, Serialize};

/// Shared result payload for silent read-only background incremental sync across AI clients.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClientAutoSyncResult {
    pub scanned_count: usize,
    pub synced_conversation_count: usize,
    pub new_conversation_count: usize,
    pub message_count: usize,
    pub title_update_count: usize,
    #[serde(default)]
    pub archive_state_change_count: usize,
    pub warnings: Vec<String>,
    pub synced_at: String,
}

pub mod account_store;
pub mod antigravity_accounts;
pub mod antigravity_client_controller;
pub mod antigravity_publisher;
pub mod antigravity_recovery;
pub mod archive_git;
pub mod cc_switch;
pub mod claude_accounts;
pub mod claude_client_controller;
pub mod claude_publisher;
pub mod claude_recovery;
pub mod codex_accounts;
pub mod codex_client_controller;
pub mod codex_publisher;
pub mod codex_recovery;
pub mod codex_snapshot;
pub mod data_service;
pub mod handoff;
pub mod mcp_manager;
mod oauth_client_config;
pub mod prism_bridge;
pub mod process_util;
pub mod quick_launch;
pub mod skill_manager;
pub mod t3code_client_controller;
pub mod t3code_recovery;
pub mod vscode_launcher;
pub mod win_http;

pub use account_store::{AccountClient, AccountView, AccountsState};
pub use antigravity_accounts::AntigravityAccountManager;
pub use antigravity_client_controller::*;
pub use antigravity_publisher::*;
pub use antigravity_recovery::*;
pub use archive_git::*;
pub use cc_switch::*;
pub use claude_accounts::{ClaudeAccountManager, ProviderInput};
pub use claude_client_controller::*;
pub use claude_publisher::*;
pub use claude_recovery::*;
pub use codex_accounts::*;
pub use codex_client_controller::*;
pub use codex_publisher::*;
pub use codex_recovery::*;
pub use codex_snapshot::*;
pub use data_service::*;
pub use handoff::*;
pub use mcp_manager::*;
pub use prism_bridge::*;
pub use quick_launch::*;
pub use skill_manager::*;
pub use t3code_client_controller::*;
pub use t3code_recovery::*;
pub use vscode_launcher::*;
