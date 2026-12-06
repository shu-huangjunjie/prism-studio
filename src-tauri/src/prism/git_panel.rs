//! Lightweight workspace Git status, diff viewer, stage/unstage, commit, and remote sync commands.

use serde::{Deserialize, Serialize};
use std::path::Path;
use std::process::{Command, Stdio};

use super::paths::normalize_windows_path;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitFileEntry {
    pub path: String,
    pub index_status: String,
    pub worktree_status: String,
    pub staged: bool,
    pub unstaged: bool,
    pub untracked: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitWorkspaceStatus {
    pub is_git_repo: bool,
    pub repo_root: String,
    pub branch: String,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub files: Vec<GitFileEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitDiffPayload {
    pub path: String,
    pub staged: bool,
    pub diff: String,
    pub is_untracked: bool,
}

fn run_git(dir: &str, args: &[&str]) -> Result<String, String> {
    let mut cmd = Command::new("git");
    cmd.arg("-c")
        .arg("core.quotepath=false")
        .arg("-c")
        .arg("i18n.logOutputEncoding=utf-8")
        .args(args)
        .current_dir(dir)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }

    let output = cmd
        .output()
        .map_err(|e| format!("无法调用 git 命令（请确认系统已安装 Git）：{e}"))?;

    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    if output.status.success() {
        Ok(stdout)
    } else {
        let msg = if !stderr.trim().is_empty() {
            stderr.trim().to_string()
        } else {
            stdout.trim().to_string()
        };
        Err(msg)
    }
}

pub fn parse_branch_header(header: &str) -> (String, Option<String>, u32, u32) {
    let body = header.strip_prefix("## ").unwrap_or(header).trim();
    if let Some(rest) = body.strip_prefix("No commits yet on ") {
        return (rest.trim().to_string(), None, 0, 0);
    }
    if body.starts_with("HEAD (no branch)") {
        return ("HEAD (detached)".to_string(), None, 0, 0);
    }

    let (branch_part, bracket_part) = if let Some(idx) = body.find(" [") {
        (&body[..idx], Some(&body[idx + 2..body.len().saturating_sub(1)]))
    } else {
        (body, None)
    };

    let (branch, upstream) = if let Some((b, u)) = branch_part.split_once("...") {
        (b.trim().to_string(), Some(u.trim().to_string()))
    } else {
        (branch_part.trim().to_string(), None)
    };

    let mut ahead = 0u32;
    let mut behind = 0u32;
    if let Some(meta) = bracket_part {
        for seg in meta.split(',') {
            let s = seg.trim();
            if let Some(n) = s.strip_prefix("ahead ") {
                ahead = n.trim().parse().unwrap_or(0);
            } else if let Some(n) = s.strip_prefix("behind ") {
                behind = n.trim().parse().unwrap_or(0);
            }
        }
    }

    (branch, upstream, ahead, behind)
}

pub fn parse_porcelain_status(raw: &str) -> (String, Option<String>, u32, u32, Vec<GitFileEntry>) {
    let mut branch = "HEAD".to_string();
    let mut upstream = None;
    let mut ahead = 0u32;
    let mut behind = 0u32;
    let mut files = Vec::new();

    for line in raw.lines() {
        if line.starts_with("## ") {
            let parsed = parse_branch_header(line);
            branch = parsed.0;
            upstream = parsed.1;
            ahead = parsed.2;
            behind = parsed.3;
            continue;
        }
        if line.len() < 4 {
            continue;
        }
        let bytes = line.as_bytes();
        let x = bytes[0] as char;
        let y = bytes[1] as char;
        let raw_path = line[3..].trim();
        // Handle rename syntax "old -> new"
        let clean_path = raw_path
            .rsplit_once(" -> ")
            .map(|(_, new_p)| new_p)
            .unwrap_or(raw_path)
            .trim_matches('"')
            .to_string();

        let untracked = x == '?' && y == '?';
        let staged = !untracked && x != ' ';
        let unstaged = !untracked && y != ' ';

        files.push(GitFileEntry {
            path: clean_path,
            index_status: x.to_string(),
            worktree_status: y.to_string(),
            staged,
            unstaged,
            untracked,
        });
    }

    (branch, upstream, ahead, behind, files)
}

pub fn get_workspace_git_status(root_path: &str) -> Result<GitWorkspaceStatus, String> {
    let clean = normalize_windows_path(root_path);
    if !Path::new(&clean).is_dir() {
        return Ok(GitWorkspaceStatus {
            is_git_repo: false,
            repo_root: clean,
            branch: String::new(),
            upstream: None,
            ahead: 0,
            behind: 0,
            files: Vec::new(),
        });
    }

    let Ok(top) = run_git(&clean, &["rev-parse", "--show-toplevel"]) else {
        return Ok(GitWorkspaceStatus {
            is_git_repo: false,
            repo_root: clean,
            branch: String::new(),
            upstream: None,
            ahead: 0,
            behind: 0,
            files: Vec::new(),
        });
    };

    let repo_root = normalize_windows_path(top.trim());
    let raw = run_git(&repo_root, &["status", "--porcelain=v1", "-b"])?;
    let (branch, upstream, ahead, behind, files) = parse_porcelain_status(&raw);

    Ok(GitWorkspaceStatus {
        is_git_repo: true,
        repo_root,
        branch,
        upstream,
        ahead,
        behind,
        files,
    })
}

pub fn get_git_file_diff(
    root_path: &str,
    rel_path: &str,
    staged: bool,
) -> Result<GitDiffPayload, String> {
    let clean_root = normalize_windows_path(root_path);
    let diff = if staged {
        run_git(&clean_root, &["diff", "--cached", "--", rel_path])?
    } else {
        run_git(&clean_root, &["diff", "--", rel_path])?
    };

    if !diff.trim().is_empty() {
        return Ok(GitDiffPayload {
            path: rel_path.to_string(),
            staged,
            diff,
            is_untracked: false,
        });
    }

    // Fallback: untracked or newly added file preview (first 128 KB)
    let full = Path::new(&clean_root).join(rel_path);
    if full.is_file() {
        if let Ok(bytes) = std::fs::read(&full) {
            let slice = &bytes[..bytes.len().min(128 * 1024)];
            let text = String::from_utf8_lossy(slice);
            let mut synthetic = format!("--- /dev/null\n+++ b/{rel_path}\n");
            for line in text.lines() {
                synthetic.push('+');
                synthetic.push_str(line);
                synthetic.push('\n');
            }
            return Ok(GitDiffPayload {
                path: rel_path.to_string(),
                staged,
                diff: synthetic,
                is_untracked: true,
            });
        }
    }

    Ok(GitDiffPayload {
        path: rel_path.to_string(),
        staged,
        diff: String::new(),
        is_untracked: false,
    })
}

pub fn git_stage_file(root_path: &str, rel_path: &str) -> Result<(), String> {
    let clean = normalize_windows_path(root_path);
    run_git(&clean, &["add", "--", rel_path])?;
    Ok(())
}

pub fn git_unstage_file(root_path: &str, rel_path: &str) -> Result<(), String> {
    let clean = normalize_windows_path(root_path);
    // Support both normal repos and repos with no commits yet
    if run_git(&clean, &["reset", "HEAD", "--", rel_path]).is_err() {
        run_git(&clean, &["rm", "--cached", "--", rel_path])?;
    }
    Ok(())
}

pub fn git_commit_changes(
    root_path: &str,
    message: &str,
    stage_all: bool,
) -> Result<String, String> {
    let clean = normalize_windows_path(root_path);
    let trimmed = message.trim();
    if trimmed.is_empty() {
        return Err("请填写提交说明（Commit Message）".to_string());
    }
    if stage_all {
        run_git(&clean, &["add", "-A"])?;
    }
    run_git(&clean, &["commit", "-m", trimmed])
}

pub fn git_sync_remote(root_path: &str, action: &str) -> Result<String, String> {
    let clean = normalize_windows_path(root_path);
    match action {
        "pull" => run_git(&clean, &["pull", "--rebase", "--autostash"])
            .or_else(|_| run_git(&clean, &["pull"])),
        "push" => run_git(&clean, &["push"]),
        _ => Err(format!("不支持的 Git 同步动作：{action}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_git_branch_headers_and_porcelain_entries() {
        let sample = "\
## main...origin/main [ahead 2, behind 1]
M  src/App.tsx
 M docs/中文说明.md
?? 02_图表与视频素材/flow.mp4
R  old.py -> new.py
";
        let (branch, upstream, ahead, behind, files) = parse_porcelain_status(sample);
        assert_eq!(branch, "main");
        assert_eq!(upstream.as_deref(), Some("origin/main"));
        assert_eq!(ahead, 2);
        assert_eq!(behind, 1);
        assert_eq!(files.len(), 4);
        assert!(files[0].staged && !files[0].unstaged);
        assert!(!files[1].staged && files[1].unstaged);
        assert_eq!(files[1].path, "docs/中文说明.md");
        assert!(files[2].untracked);
        assert_eq!(files[3].path, "new.py");
    }
}
