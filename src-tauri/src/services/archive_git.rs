use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde::{Deserialize, Serialize};

use super::data_service::detect_machine_name;
use crate::util::normalize_windows_path;

pub const ARCHIVE_CONFIG_FILENAME: &str = "archive-config.json";

fn default_archive_branch() -> String {
    "main".to_string()
}

fn default_archive_format() -> String {
    "both".to_string()
}

fn default_true() -> bool {
    true
}

/// Persistent, Agent-writable archive sync configuration stored at
/// `<PrismStudio data_dir>/archive-config.json`.
/// Accepts both camelCase and snake_case keys when edited by external Agents/scripts.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MachineArchiveConfig {
    #[serde(default, alias = "target_dir")]
    pub target_dir: String,
    #[serde(default, alias = "remote_url")]
    pub remote_url: String,
    #[serde(default = "default_archive_branch")]
    pub branch: String,
    #[serde(default, alias = "machine_name")]
    pub machine_name: String,
    #[serde(default = "default_true", alias = "group_by_machine_dir")]
    pub group_by_machine_dir: bool,
    #[serde(default = "default_archive_format")]
    pub format: String,
    #[serde(default = "default_true", alias = "sync_before_export")]
    pub sync_before_export: bool,
    #[serde(default = "default_true", alias = "include_archived")]
    pub include_archived: bool,
    #[serde(default, alias = "updated_at")]
    pub updated_at: Option<String>,
}

impl Default for MachineArchiveConfig {
    fn default() -> Self {
        Self {
            target_dir: String::new(),
            remote_url: String::new(),
            branch: default_archive_branch(),
            machine_name: String::new(),
            group_by_machine_dir: true,
            format: default_archive_format(),
            sync_before_export: true,
            include_archived: true,
            updated_at: None,
        }
    }
}

impl MachineArchiveConfig {
    pub fn normalized(mut self) -> Self {
        let dir = self.target_dir.trim();
        self.target_dir = if dir.is_empty() {
            String::new()
        } else {
            normalize_windows_path(dir)
        };
        self.remote_url = self.remote_url.trim().to_string();
        let br = self.branch.trim();
        self.branch = if br.is_empty() {
            default_archive_branch()
        } else {
            br.to_string()
        };
        self.machine_name = self.machine_name.trim().to_string();
        self.format = match self.format.trim().to_ascii_lowercase().as_str() {
            "markdown" => "markdown".to_string(),
            "json" => "json".to_string(),
            _ => "both".to_string(),
        };
        self
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineArchiveConfigState {
    pub config: MachineArchiveConfig,
    pub config_path: String,
    pub exists: bool,
    pub detected_machine_name: String,
    pub exe_path: Option<String>,
    pub known_machines: Vec<String>,
}

pub fn list_known_archive_machines(target_dir: &str) -> Vec<String> {
    let trimmed = target_dir.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let machines_dir = PathBuf::from(normalize_windows_path(trimmed)).join("machines");
    if !machines_dir.is_dir() {
        return Vec::new();
    }
    let mut names = Vec::new();
    if let Ok(entries) = fs::read_dir(&machines_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                    if !name.starts_with('.') {
                        names.push(name.to_string());
                    }
                }
            }
        }
    }
    names.sort_by(|a, b| a.to_lowercase().cmp(&b.to_lowercase()));
    names
}

fn default_system_archive_config_path() -> Option<PathBuf> {
    dirs::data_local_dir().map(|d| d.join("PrismStudio").join("data").join(ARCHIVE_CONFIG_FILENAME))
}

pub fn read_machine_archive_config_file(path: &Path) -> Result<MachineArchiveConfig, String> {
    let raw = fs::read_to_string(path)
        .map_err(|e| format!("读取归档配置失败（{}）：{}", path.display(), e))?;
    let clean = raw.trim_start_matches('\u{feff}').trim();
    if clean.is_empty() {
        return Ok(MachineArchiveConfig::default());
    }
    serde_json::from_str::<MachineArchiveConfig>(clean)
        .map(|cfg| cfg.normalized())
        .map_err(|e| format!("解析归档配置失败（{}）：{}", path.display(), e))
}

pub fn load_machine_archive_config(data_dir: &Path, is_portable: bool) -> MachineArchiveConfigState {
    let primary_path = data_dir.join(ARCHIVE_CONFIG_FILENAME);
    let mut active_path = primary_path.clone();
    let mut exists = false;
    let mut config = MachineArchiveConfig::default();

    if primary_path.is_file() {
        if let Ok(parsed) = read_machine_archive_config_file(&primary_path) {
            config = parsed;
            exists = true;
        }
    } else if is_portable {
        if let Some(fallback_path) = default_system_archive_config_path() {
            if fallback_path != primary_path && fallback_path.is_file() {
                if let Ok(parsed) = read_machine_archive_config_file(&fallback_path) {
                    config = parsed;
                    active_path = fallback_path;
                    exists = true;
                }
            }
        }
    }

    let known_machines = list_known_archive_machines(&config.target_dir);
    let exe_path = std::env::current_exe()
        .ok()
        .map(|p| normalize_windows_path(&p.to_string_lossy()));

    MachineArchiveConfigState {
        config,
        config_path: normalize_windows_path(&active_path.to_string_lossy()),
        exists,
        detected_machine_name: detect_machine_name(),
        exe_path,
        known_machines,
    }
}

pub fn save_machine_archive_config(
    data_dir: &Path,
    config: MachineArchiveConfig,
) -> Result<MachineArchiveConfigState, String> {
    fs::create_dir_all(data_dir)
        .map_err(|e| format!("创建配置目录失败（{}）：{}", data_dir.display(), e))?;
    let mut normalized = config.normalized();
    normalized.updated_at = Some(chrono::Utc::now().to_rfc3339());
    let path = data_dir.join(ARCHIVE_CONFIG_FILENAME);
    let json = serde_json::to_string_pretty(&normalized)
        .map_err(|e| format!("序列化归档配置失败：{}", e))?;
    fs::write(&path, format!("{json}\n"))
        .map_err(|e| format!("保存归档配置失败（{}）：{}", path.display(), e))?;

    let known_machines = list_known_archive_machines(&normalized.target_dir);
    let exe_path = std::env::current_exe()
        .ok()
        .map(|p| normalize_windows_path(&p.to_string_lossy()));

    Ok(MachineArchiveConfigState {
        config: normalized,
        config_path: normalize_windows_path(&path.to_string_lossy()),
        exists: true,
        detected_machine_name: detect_machine_name(),
        exe_path,
        known_machines,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GitRepoStatus {
    pub git_available: bool,
    pub git_version: Option<String>,
    pub target_dir: String,
    pub is_git_repo: bool,
    pub branch: Option<String>,
    pub remote_url: Option<String>,
    pub git_user_name: Option<String>,
    pub git_user_email: Option<String>,
    pub pending_changes: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GitArchivePushOptions {
    pub target_dir: String,
    #[serde(default)]
    pub remote_url: Option<String>,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub commit_message: Option<String>,
    #[serde(default)]
    pub git_user_name: Option<String>,
    #[serde(default)]
    pub git_user_email: Option<String>,
    /// When true, replaces local & remote branch history with a single clean commit
    /// containing only the freshly exported archive files (`checkout --orphan` + `push --force`).
    #[serde(default)]
    pub reset_history: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GitArchivePushResult {
    pub repo_root: String,
    pub remote_url: String,
    pub branch: String,
    pub initialized: bool,
    pub committed: bool,
    pub commit_hash: Option<String>,
    pub pushed: bool,
    pub changed_files: usize,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GitArchiveSyncResult {
    pub target_dir: String,
    pub remote_url: String,
    pub branch: String,
    pub action: String, // "cloned" | "pulled"
    pub summary: String,
}

struct CmdOutput {
    success: bool,
    stdout: String,
    stderr: String,
}

fn run_git(cwd: Option<&Path>, args: &[&str]) -> Result<CmdOutput, String> {
    let mut cmd = Command::new("git");
    cmd.args(["-c", "core.quotepath=false"]);
    cmd.args(args);
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let output = cmd.output().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            "未检测到 Git，请先安装 Git for Windows 后重试".to_string()
        } else {
            format!("调用 git 失败：{}", e)
        }
    })?;
    Ok(CmdOutput {
        success: output.status.success(),
        stdout: String::from_utf8_lossy(&output.stdout).trim().to_string(),
        stderr: String::from_utf8_lossy(&output.stderr).trim().to_string(),
    })
}

fn validate_remote_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("请填写 GitHub 仓库地址（例如 https://github.com/用户名/仓库名.git）".to_string());
    }
    if trimmed.starts_with('-') || trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("Git 仓库地址格式无效，请检查是否包含多余空格或非法字符".to_string());
    }
    let allowed = trimmed.starts_with("https://")
        || trimmed.starts_with("http://")
        || trimmed.starts_with("git@")
        || trimmed.starts_with("ssh://")
        || trimmed.starts_with("file://")
        || Path::new(trimmed).exists();
    if !allowed {
        return Err("Git 仓库地址必须以 https://、git@ 或 ssh:// 开头".to_string());
    }
    Ok(trimmed.to_string())
}

fn extract_github_owner(remote_url: &str) -> Option<String> {
    let clean = remote_url.trim().trim_end_matches('/').trim_end_matches(".git");
    if let Some(rest) = clean
        .strip_prefix("https://github.com/")
        .or_else(|| clean.strip_prefix("http://github.com/"))
        .or_else(|| clean.strip_prefix("git@github.com:"))
    {
        let owner = rest.split('/').next()?.trim();
        if !owner.is_empty() {
            return Some(owner.to_string());
        }
    }
    None
}

fn format_git_error(action: &str, stderr: &str, stdout: &str) -> String {
    let combined = if !stderr.is_empty() {
        stderr.to_string()
    } else {
        stdout.to_string()
    };
    let lower = combined.to_ascii_lowercase();
    if lower.contains("gh013") || lower.contains("push protection") || lower.contains("secret scanning") {
        let url_hint = combined
            .split_whitespace()
            .find(|tok| tok.starts_with("https://github.com/"))
            .map(|u| format!("\n解除拦截链接：{}", u))
            .unwrap_or_default();
        return format!(
            "GitHub 密钥安全扫描拦截了本次推送（某条对话正文中包含疑似 API Key/Token）。你可以在浏览器打开提示链接放行，或在对应 Markdown/JSON 文件中删除敏感片段后重试。{}",
            url_hint
        );
    }
    if lower.contains("authentication failed")
        || lower.contains("could not read username")
        || lower.contains("permission to")
        || lower.contains("403")
    {
        return format!(
            "{}失败（GitHub 身份校验未通过）：请在弹出的 GitHub 登录窗口完成浏览器授权，或确认当前登录账号有该私有仓库的写入权限。\n详情：{}",
            action, combined
        );
    }
    if lower.contains("could not resolve host")
        || lower.contains("failed to connect")
        || lower.contains("timed out")
        || lower.contains("unable to access")
    {
        return format!(
            "{}失败（无法连接 GitHub）：请检查网络或代理设置后重试。\n详情：{}",
            action, combined
        );
    }
    if lower.contains("repository not found") {
        return format!(
            "{}失败：未找到该 GitHub 仓库（私有仓库需使用有权限的 GitHub 账号登录）。\n详情：{}",
            action, combined
        );
    }
    format!("{}失败：{}", action, combined)
}

pub fn inspect_archive_git_repo(target_dir: &str) -> Result<GitRepoStatus, String> {
    let dir_str = normalize_windows_path(target_dir.trim());
    let dir_path = PathBuf::from(&dir_str);

    let version_res = run_git(None, &["--version"]);
    let (git_available, git_version) = match version_res {
        Ok(out) if out.success => (true, Some(out.stdout)),
        _ => {
            return Ok(GitRepoStatus {
                git_available: false,
                git_version: None,
                target_dir: dir_str,
                is_git_repo: false,
                branch: None,
                remote_url: None,
                git_user_name: None,
                git_user_email: None,
                pending_changes: 0,
            });
        }
    };

    let global_name = run_git(None, &["config", "--global", "user.name"])
        .ok()
        .filter(|o| o.success && !o.stdout.is_empty())
        .map(|o| o.stdout);
    let global_email = run_git(None, &["config", "--global", "user.email"])
        .ok()
        .filter(|o| o.success && !o.stdout.is_empty())
        .map(|o| o.stdout);

    if dir_str.is_empty() || !dir_path.is_dir() {
        return Ok(GitRepoStatus {
            git_available,
            git_version,
            target_dir: dir_str,
            is_git_repo: false,
            branch: None,
            remote_url: None,
            git_user_name: global_name,
            git_user_email: global_email,
            pending_changes: 0,
        });
    }

    let is_repo = run_git(Some(&dir_path), &["rev-parse", "--is-inside-work-tree"])
        .map(|o| o.success && o.stdout == "true")
        .unwrap_or(false);

    if !is_repo {
        return Ok(GitRepoStatus {
            git_available,
            git_version,
            target_dir: dir_str,
            is_git_repo: false,
            branch: None,
            remote_url: None,
            git_user_name: global_name,
            git_user_email: global_email,
            pending_changes: 0,
        });
    }

    let branch = run_git(Some(&dir_path), &["symbolic-ref", "--short", "HEAD"])
        .ok()
        .filter(|o| o.success && !o.stdout.is_empty())
        .map(|o| o.stdout)
        .or_else(|| {
            run_git(Some(&dir_path), &["rev-parse", "--abbrev-ref", "HEAD"])
                .ok()
                .filter(|o| o.success && !o.stdout.is_empty())
                .map(|o| o.stdout)
        });

    let remote_url = run_git(Some(&dir_path), &["remote", "get-url", "origin"])
        .ok()
        .filter(|o| o.success && !o.stdout.is_empty())
        .map(|o| o.stdout);

    let git_user_name = run_git(Some(&dir_path), &["config", "user.name"])
        .ok()
        .filter(|o| o.success && !o.stdout.is_empty())
        .map(|o| o.stdout)
        .or(global_name);

    let git_user_email = run_git(Some(&dir_path), &["config", "user.email"])
        .ok()
        .filter(|o| o.success && !o.stdout.is_empty())
        .map(|o| o.stdout)
        .or(global_email);

    let pending_changes = run_git(Some(&dir_path), &["status", "--porcelain"])
        .ok()
        .filter(|o| o.success)
        .map(|o| {
            o.stdout
                .lines()
                .filter(|l| !l.trim().is_empty())
                .count()
        })
        .unwrap_or(0);

    Ok(GitRepoStatus {
        git_available,
        git_version,
        target_dir: dir_str,
        is_git_repo: true,
        branch,
        remote_url,
        git_user_name,
        git_user_email,
        pending_changes,
    })
}

/// Best-effort pre-export sync when the archive folder is already linked to a remote repo
/// so multi-machine root `README.md` automatically merges other machines without conflicts.
pub fn pull_existing_repo_quietly(target_dir: &Path) {
    if !target_dir.join(".git").exists() {
        return;
    }
    let has_origin = run_git(Some(target_dir), &["remote", "get-url", "origin"])
        .map(|o| o.success && !o.stdout.is_empty())
        .unwrap_or(false);
    if !has_origin {
        return;
    }
    let branch = run_git(Some(target_dir), &["symbolic-ref", "--short", "HEAD"])
        .ok()
        .filter(|o| o.success && !o.stdout.is_empty())
        .map(|o| o.stdout)
        .unwrap_or_else(|| "main".to_string());
    let remote_has_branch = run_git(Some(target_dir), &["ls-remote", "--heads", "origin", &branch])
        .map(|o| o.success && !o.stdout.is_empty())
        .unwrap_or(false);
    if remote_has_branch {
        let pull_res = run_git(
            Some(target_dir),
            &["pull", "--rebase", "--autostash", "origin", &branch],
        );
        if pull_res.map(|o| !o.success).unwrap_or(true) {
            let _ = run_git(Some(target_dir), &["rebase", "--abort"]);
        }
    }
}

/// One-click Git init (if needed) + remote setup + add + commit + safe rebase-pull + push.
pub fn push_machine_archive_to_github(
    options: &GitArchivePushOptions,
) -> Result<GitArchivePushResult, String> {
    let dir_str = normalize_windows_path(options.target_dir.trim());
    if dir_str.is_empty() {
        return Err("请先选择归档目录".to_string());
    }
    let repo_dir = PathBuf::from(&dir_str);
    if !repo_dir.is_dir() {
        return Err(format!("归档目录不存在：{}", repo_dir.display()));
    }

    // Verify git exists
    let ver = run_git(None, &["--version"])?;
    if !ver.success {
        return Err("未检测到可用的 Git，请先安装 Git for Windows".to_string());
    }

    let desired_branch = options
        .branch
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let mut initialized = false;
    let is_repo = run_git(Some(&repo_dir), &["rev-parse", "--is-inside-work-tree"])
        .map(|o| o.success && o.stdout == "true")
        .unwrap_or(false);

    if !is_repo {
        let br = desired_branch.as_deref().unwrap_or("main");
        let init_out = run_git(Some(&repo_dir), &["init", "-b", br])?;
        if !init_out.success {
            let fallback = run_git(Some(&repo_dir), &["init"])?;
            if !fallback.success {
                return Err(format_git_error("初始化 Git 仓库", &fallback.stderr, &fallback.stdout));
            }
            let _ = run_git(Some(&repo_dir), &["checkout", "-B", br]);
        }
        initialized = true;
    }

    // Configure or verify `origin` remote
    let existing_remote = run_git(Some(&repo_dir), &["remote", "get-url", "origin"])
        .ok()
        .filter(|o| o.success && !o.stdout.is_empty())
        .map(|o| o.stdout);

    let remote_url = if let Some(raw_url) = options
        .remote_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let validated = validate_remote_url(raw_url)?;
        match existing_remote.as_deref() {
            Some(cur) if cur == validated => {}
            Some(_) => {
                let out = run_git(Some(&repo_dir), &["remote", "set-url", "origin", &validated])?;
                if !out.success {
                    return Err(format_git_error("更新远程仓库地址", &out.stderr, &out.stdout));
                }
            }
            None => {
                let out = run_git(Some(&repo_dir), &["remote", "add", "origin", &validated])?;
                if !out.success {
                    return Err(format_git_error("添加远程仓库地址", &out.stderr, &out.stdout));
                }
            }
        }
        validated
    } else if let Some(cur) = existing_remote {
        cur
    } else {
        return Err("请填写 GitHub 仓库地址（例如 https://github.com/你的用户名/仓库名.git）".to_string());
    };

    // Ensure repo-local author identity is present so `git commit` never fails on fresh Windows setups
    let cur_name = run_git(Some(&repo_dir), &["config", "user.name"])
        .ok()
        .filter(|o| o.success && !o.stdout.is_empty())
        .map(|o| o.stdout);
    let cur_email = run_git(Some(&repo_dir), &["config", "user.email"])
        .ok()
        .filter(|o| o.success && !o.stdout.is_empty())
        .map(|o| o.stdout);

    let inferred_owner = extract_github_owner(&remote_url);
    if cur_name.is_none() {
        let name_val = options
            .git_user_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| inferred_owner.clone())
            .unwrap_or_else(detect_machine_name);
        let _ = run_git(Some(&repo_dir), &["config", "user.name", &name_val]);
    }
    if cur_email.is_none() {
        let email_val = options
            .git_user_email
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| {
                let handle = inferred_owner
                    .clone()
                    .unwrap_or_else(|| detect_machine_name().to_lowercase());
                format!("{}@users.noreply.github.com", handle)
            });
        let _ = run_git(Some(&repo_dir), &["config", "user.email", &email_val]);
    }

    let branch = desired_branch.unwrap_or_else(|| {
        run_git(Some(&repo_dir), &["symbolic-ref", "--short", "HEAD"])
            .ok()
            .filter(|o| o.success && !o.stdout.is_empty())
            .map(|o| o.stdout)
            .unwrap_or_else(|| "main".to_string())
    });

    if options.reset_history {
        // Create an orphan branch with a single clean commit and force-push to replace old history.
        let orphan_tmp = format!("_prism_clean_reset_{}", chrono::Utc::now().timestamp());
        let orphan_out = run_git(Some(&repo_dir), &["checkout", "--orphan", &orphan_tmp])?;
        if !orphan_out.success {
            return Err(format_git_error("创建干净历史分支", &orphan_out.stderr, &orphan_out.stdout));
        }
        let _ = run_git(Some(&repo_dir), &["rm", "-rf", "--cached", "--ignore-unmatch", "."]);

        let add_out = run_git(Some(&repo_dir), &["add", "-A"])?;
        if !add_out.success {
            return Err(format_git_error("暂存归档文件", &add_out.stderr, &add_out.stdout));
        }
        let status_out = run_git(Some(&repo_dir), &["status", "--porcelain"])?;
        let changed_files = status_out
            .stdout
            .lines()
            .filter(|l| !l.trim().is_empty())
            .count();
        if changed_files == 0 {
            return Err("目录内没有任何可推送的归档文件，无法执行清空重推".to_string());
        }

        let msg = options
            .commit_message
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| {
                format!(
                    "backup({}): clean reset conversations ({})",
                    detect_machine_name(),
                    chrono::Local::now().format("%Y-%m-%d %H:%M")
                )
            });
        let commit_out = run_git(Some(&repo_dir), &["commit", "-m", &msg])?;
        if !commit_out.success {
            return Err(format_git_error("创建全新提交", &commit_out.stderr, &commit_out.stdout));
        }
        let rename_out = run_git(Some(&repo_dir), &["branch", "-M", &branch])?;
        if !rename_out.success {
            return Err(format_git_error("切换目标分支", &rename_out.stderr, &rename_out.stdout));
        }

        let push_out = run_git(Some(&repo_dir), &["push", "--force", "-u", "origin", &branch])?;
        if !push_out.success {
            return Err(format_git_error("强制推送到 GitHub", &push_out.stderr, &push_out.stdout));
        }

        let final_hash = run_git(Some(&repo_dir), &["rev-parse", "--short", "HEAD"])
            .ok()
            .filter(|o| o.success && !o.stdout.is_empty())
            .map(|o| o.stdout);

        let summary = format!(
            "已清空旧提交历史，全新推送 {} 个文件到 {} ({})",
            changed_files, branch, remote_url
        );

        return Ok(GitArchivePushResult {
            repo_root: dir_str,
            remote_url,
            branch,
            initialized,
            committed: true,
            commit_hash: final_hash,
            pushed: true,
            changed_files,
            summary,
        });
    }

    // Stage all archive files
    let add_out = run_git(Some(&repo_dir), &["add", "-A"])?;
    if !add_out.success {
        return Err(format_git_error("暂存归档文件", &add_out.stderr, &add_out.stdout));
    }

    let status_out = run_git(Some(&repo_dir), &["status", "--porcelain"])?;
    let changed_files = status_out
        .stdout
        .lines()
        .filter(|l| !l.trim().is_empty())
        .count();

    let mut committed = false;
    if changed_files > 0 {
        let msg = options
            .commit_message
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| {
                format!(
                    "backup({}): sync conversations ({})",
                    detect_machine_name(),
                    chrono::Local::now().format("%Y-%m-%d %H:%M")
                )
            });
        let commit_out = run_git(Some(&repo_dir), &["commit", "-m", &msg])?;
        if !commit_out.success {
            return Err(format_git_error("创建 Git 提交", &commit_out.stderr, &commit_out.stdout));
        }
        committed = true;
    }

    let commit_hash = run_git(Some(&repo_dir), &["rev-parse", "--short", "HEAD"])
        .ok()
        .filter(|o| o.success && !o.stdout.is_empty())
        .map(|o| o.stdout);

    if commit_hash.is_none() {
        return Err("目录内没有任何可推送的归档文件，请先保存本机对话后再推送".to_string());
    }

    // If the remote branch already exists (e.g. another machine pushed), rebase cleanly first
    let ls_remote = run_git(Some(&repo_dir), &["ls-remote", "--heads", "origin", &branch]);
    if let Ok(ls_out) = ls_remote {
        if ls_out.success && !ls_out.stdout.is_empty() {
            let pull_out = run_git(
                Some(&repo_dir),
                &["pull", "--rebase", "--autostash", "origin", &branch],
            )?;
            if !pull_out.success {
                let _ = run_git(Some(&repo_dir), &["rebase", "--abort"]);
                return Err(format_git_error(
                    "合并远程仓库更新",
                    &pull_out.stderr,
                    &pull_out.stdout,
                ));
            }
        }
    }

    let push_out = run_git(Some(&repo_dir), &["push", "-u", "origin", &branch])?;
    if !push_out.success {
        return Err(format_git_error("推送到 GitHub", &push_out.stderr, &push_out.stdout));
    }

    let final_hash = run_git(Some(&repo_dir), &["rev-parse", "--short", "HEAD"])
        .ok()
        .filter(|o| o.success && !o.stdout.is_empty())
        .map(|o| o.stdout)
        .or(commit_hash);

    let summary = if committed {
        format!(
            "已提交 {} 个变更文件并推送到 {} ({})",
            changed_files, branch, remote_url
        )
    } else {
        format!("当前归档已是最新提交，已同步推送至 {} ({})", branch, remote_url)
    };

    Ok(GitArchivePushResult {
        repo_root: dir_str,
        remote_url,
        branch,
        initialized,
        committed,
        commit_hash: final_hash,
        pushed: true,
        changed_files,
        summary,
    })
}

/// Clones a GitHub archive repository into an empty folder, or pulls the latest updates
/// if the folder is already a cloned Git repository.
pub fn clone_or_pull_archive_repo(
    remote_url: &str,
    target_dir: &str,
    branch: Option<&str>,
) -> Result<GitArchiveSyncResult, String> {
    let validated_url = validate_remote_url(remote_url)?;
    let dir_str = normalize_windows_path(target_dir.trim());
    if dir_str.is_empty() {
        return Err("请选择本地保存目录".to_string());
    }
    let dir_path = PathBuf::from(&dir_str);

    let ver = run_git(None, &["--version"])?;
    if !ver.success {
        return Err("未检测到可用的 Git，请先安装 Git for Windows".to_string());
    }

    if dir_path.join(".git").exists() {
        let _ = run_git(Some(&dir_path), &["remote", "set-url", "origin", &validated_url]);
        let active_branch = branch
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| {
                run_git(Some(&dir_path), &["symbolic-ref", "--short", "HEAD"])
                    .ok()
                    .filter(|o| o.success && !o.stdout.is_empty())
                    .map(|o| o.stdout)
                    .unwrap_or_else(|| "main".to_string())
            });
        let pull_out = run_git(
            Some(&dir_path),
            &["pull", "--rebase", "--autostash", "origin", &active_branch],
        )?;
        if !pull_out.success {
            let _ = run_git(Some(&dir_path), &["rebase", "--abort"]);
            return Err(format_git_error(
                "拉取远程对话归档",
                &pull_out.stderr,
                &pull_out.stdout,
            ));
        }
        return Ok(GitArchiveSyncResult {
            target_dir: dir_str,
            remote_url: validated_url,
            branch: active_branch.clone(),
            action: "pulled".to_string(),
            summary: format!("已从远端拉取最新对话归档（分支 {}）", active_branch),
        });
    }

    if dir_path.exists() {
        let has_entries = fs::read_dir(&dir_path)
            .map(|mut rd| rd.next().is_some())
            .unwrap_or(false);
        if has_entries {
            return Err(
                "目标文件夹非空且不是 Git 仓库，请选择一个空文件夹（或新建目录）来克隆远程仓库".to_string(),
            );
        }
    } else if let Some(parent) = dir_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建上级目录失败：{}", e))?;
    }

    let mut clone_args = vec!["clone"];
    if let Some(br) = branch.map(str::trim).filter(|s| !s.is_empty()) {
        clone_args.push("-b");
        clone_args.push(br);
    }
    clone_args.push(&validated_url);
    clone_args.push(&dir_str);

    let clone_out = run_git(None, &clone_args)?;
    if !clone_out.success {
        return Err(format_git_error(
            "克隆 GitHub 对话仓库",
            &clone_out.stderr,
            &clone_out.stdout,
        ));
    }

    let cloned_branch = run_git(Some(&dir_path), &["symbolic-ref", "--short", "HEAD"])
        .ok()
        .filter(|o| o.success && !o.stdout.is_empty())
        .map(|o| o.stdout)
        .unwrap_or_else(|| "main".to_string());

    Ok(GitArchiveSyncResult {
        target_dir: dir_str,
        remote_url: validated_url,
        branch: cloned_branch.clone(),
        action: "cloned".to_string(),
        summary: format!("已成功克隆仓库到本地（分支 {}）", cloned_branch),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_archive_git_push_and_clone_multi_machine_roundtrip() {
        let root = std::env::temp_dir().join(format!("cv_git_archive_{}", uuid::Uuid::new_v4()));
        let bare = root.join("remote.git");
        let machine_a = root.join("machine_a");
        let machine_b = root.join("machine_b");
        fs::create_dir_all(&bare).unwrap();
        fs::create_dir_all(machine_a.join("machines/PC-A/workspaces/tundish")).unwrap();

        let bare_init = run_git(Some(&bare), &["init", "--bare"]).unwrap();
        assert!(bare_init.success, "bare init failed: {}", bare_init.stderr);

        fs::write(
            machine_a.join("machines/PC-A/workspaces/tundish/[Codex] demo__12345678.md"),
            "# Demo\n\nhello from PC-A\n",
        )
        .unwrap();

        let status_before = inspect_archive_git_repo(&machine_a.to_string_lossy()).unwrap();
        assert!(status_before.git_available);
        assert!(!status_before.is_git_repo);

        // Machine A initializes and pushes to bare remote
        let pushed_a = push_machine_archive_to_github(&GitArchivePushOptions {
            target_dir: machine_a.to_string_lossy().to_string(),
            remote_url: Some(bare.to_string_lossy().to_string()),
            branch: Some("main".to_string()),
            commit_message: Some("backup(PC-A): initial".to_string()),
            git_user_name: Some("Tester".to_string()),
            git_user_email: Some("tester@example.com".to_string()),
            reset_history: false,
        })
        .unwrap();
        assert!(pushed_a.initialized);
        assert!(pushed_a.committed);
        assert!(pushed_a.pushed);
        assert_eq!(pushed_a.changed_files, 1);

        // Machine B clones the remote archive cleanly
        let cloned_b = clone_or_pull_archive_repo(
            &bare.to_string_lossy(),
            &machine_b.to_string_lossy(),
            Some("main"),
        )
        .unwrap();
        assert_eq!(cloned_b.action, "cloned");
        assert!(machine_b
            .join("machines/PC-A/workspaces/tundish/[Codex] demo__12345678.md")
            .is_file());

        // Machine B adds its own machine folder and pushes
        fs::create_dir_all(machine_b.join("machines/PC-B/workspaces/tools")).unwrap();
        fs::write(
            machine_b.join("machines/PC-B/workspaces/tools/[Antigravity] task__abcdef12.md"),
            "# Task\n\nhello from PC-B\n",
        )
        .unwrap();
        let pushed_b = push_machine_archive_to_github(&GitArchivePushOptions {
            target_dir: machine_b.to_string_lossy().to_string(),
            remote_url: None,
            branch: None,
            commit_message: Some("backup(PC-B): sync".to_string()),
            git_user_name: Some("Tester".to_string()),
            git_user_email: Some("tester@example.com".to_string()),
            reset_history: false,
        })
        .unwrap();
        assert!(!pushed_b.initialized);
        assert!(pushed_b.committed);
        assert!(pushed_b.pushed);

        // Machine A pulls Machine B's folder cleanly
        let pulled_a = clone_or_pull_archive_repo(
            &bare.to_string_lossy(),
            &machine_a.to_string_lossy(),
            None,
        )
        .unwrap();
        assert_eq!(pulled_a.action, "pulled");
        assert!(machine_a
            .join("machines/PC-B/workspaces/tools/[Antigravity] task__abcdef12.md")
            .is_file());

        // Clean reset wipes old commits & old files and leaves a single clean commit on remote
        fs::remove_dir_all(machine_a.join("machines")).unwrap();
        fs::create_dir_all(machine_a.join("machines/PC-A/workspaces/tundish/codex")).unwrap();
        fs::write(
            machine_a.join("machines/PC-A/workspaces/tundish/codex/fresh__99999999.md"),
            "# Fresh\n\nclean layout\n",
        )
        .unwrap();
        let reset_res = push_machine_archive_to_github(&GitArchivePushOptions {
            target_dir: machine_a.to_string_lossy().to_string(),
            remote_url: None,
            branch: Some("main".to_string()),
            commit_message: Some("backup(PC-A): clean reset".to_string()),
            git_user_name: Some("Tester".to_string()),
            git_user_email: Some("tester@example.com".to_string()),
            reset_history: true,
        })
        .unwrap();
        assert!(reset_res.pushed);
        assert!(reset_res.summary.contains("已清空旧提交历史"));
        let count_out = run_git(Some(&bare), &["rev-list", "--count", "refs/heads/main"]).unwrap();
        assert_eq!(count_out.stdout.trim(), "1");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_machine_archive_config_roundtrip_and_agent_snake_case_bom_tolerance() {
        let root = std::env::temp_dir().join(format!("cv_archive_cfg_{}", uuid::Uuid::new_v4()));
        let data_dir = root.join("data");
        let repo_dir = root.join("repo");
        fs::create_dir_all(repo_dir.join("machines/LEIZUOSHENG-RTX")).unwrap();
        fs::create_dir_all(repo_dir.join("machines/4060TI")).unwrap();

        // Save camelCase config via service
        let saved = save_machine_archive_config(
            &data_dir,
            MachineArchiveConfig {
                target_dir: repo_dir.to_string_lossy().to_string(),
                remote_url: "https://github.com/shu-huangjunjie/ai-conversations-backup.git"
                    .to_string(),
                branch: "main".to_string(),
                machine_name: "4060TI".to_string(),
                group_by_machine_dir: true,
                format: "both".to_string(),
                sync_before_export: true,
                include_archived: true,
                updated_at: None,
            },
        )
        .expect("save archive config");
        assert!(saved.exists);
        assert_eq!(saved.config.machine_name, "4060TI");
        assert_eq!(
            saved.known_machines,
            vec!["4060TI".to_string(), "LEIZUOSHENG-RTX".to_string()]
        );

        let loaded = load_machine_archive_config(&data_dir, false);
        assert!(loaded.exists);
        assert_eq!(loaded.config.machine_name, "4060TI");
        assert_eq!(
            loaded.config.remote_url,
            "https://github.com/shu-huangjunjie/ai-conversations-backup.git"
        );

        // External Agent writes snake_case JSON with UTF-8 BOM (PowerShell Set-Content -Encoding UTF8)
        let agent_json = format!(
            "\u{feff}{{\n  \"target_dir\": \"{}\",\n  \"remote_url\": \"https://github.com/demo/private-vault.git\",\n  \"branch\": \"main\",\n  \"machine_name\": \"LAB-4090\",\n  \"group_by_machine_dir\": true,\n  \"format\": \"markdown\",\n  \"sync_before_export\": false,\n  \"include_archived\": true\n}}",
            repo_dir.to_string_lossy().replace('\\', "\\\\")
        );
        fs::write(data_dir.join(ARCHIVE_CONFIG_FILENAME), agent_json).unwrap();

        let reloaded = load_machine_archive_config(&data_dir, false);
        assert!(reloaded.exists);
        assert_eq!(reloaded.config.machine_name, "LAB-4090");
        assert_eq!(
            reloaded.config.remote_url,
            "https://github.com/demo/private-vault.git"
        );
        assert_eq!(reloaded.config.format, "markdown");
        assert!(!reloaded.config.sync_before_export);

        let _ = fs::remove_dir_all(&root);
    }
}
