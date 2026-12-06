//! Claude / Codex / Antigravity 技能管理：列出、查看、新建、停用、挂载与删除技能。
//!
//! 技能是一个含 `SKILL.md` 的文件夹。客户端从各自的技能目录加载：
//! Claude 为 `~/.claude/skills`，Codex 为 `~/.codex/skills`（其中 `.system` 为内置技能，只读），
//! Antigravity 为 `~/.gemini/config/skills`（内置技能在 `~/.gemini/antigravity/builtin/skills`，只读）。
//! 停用的技能移到同级的 `skills-disabled` 目录，客户端不再加载，随时可以移回。
//! 技能库是用户自选的文件夹：挂载到 Claude / Codex 时使用目录联接（NTFS Junction），
//! 挂载或同步到 Antigravity 时使用真实目录 + 文件硬链接镜像（跨卷自动回退复制）并写入
//! `.prism-skill-link.json` 标记，因为 Antigravity 的目录扫描在 Windows 上会跳过 NTFS 目录联接。
//!
//! 所有写操作都只接受位于上述目录正下方的技能文件夹；删除联接或受管镜像只移除当前客户端条目，
//! 删除真实原件则移入回收站，绝不递归删除联接或镜像指向的原件。

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

const SKILL_FILE: &str = "SKILL.md";
const DISABLED_DIR: &str = "skills-disabled";
const CODEX_SYSTEM_DIR: &str = ".system";
const MIRROR_MARKER_FILE: &str = ".prism-skill-link.json";
const MIRROR_MARKER_VERSION: u32 = 1;
/// 统计技能大小或同步镜像时最多遍历的文件数，避免误把大目录当技能时卡住界面。
const MAX_SCAN_FILES: usize = 5000;
/// 预览 SKILL.md 的最大字节数。
const MAX_PREVIEW_BYTES: u64 = 512 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SkillMirrorMarker {
    version: u32,
    source: String,
    mode: String,
    #[serde(default)]
    source_fingerprint: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SkillClient {
    Claude,
    Codex,
    Antigravity,
}

const CLIENTS: [SkillClient; 3] = [SkillClient::Claude, SkillClient::Codex, SkillClient::Antigravity];

impl SkillClient {
    fn label(self) -> &'static str {
        match self {
            SkillClient::Claude => "Claude",
            SkillClient::Codex => "Codex",
            SkillClient::Antigravity => "Antigravity",
        }
    }

    fn kind(self) -> SkillLocationKind {
        match self {
            SkillClient::Claude => SkillLocationKind::Claude,
            SkillClient::Codex => SkillLocationKind::Codex,
            SkillClient::Antigravity => SkillLocationKind::Antigravity,
        }
    }

    /// Antigravity（Go `os.ReadDir` / `DirEntry.IsDir()`）会跳过目录联接与目录符号链接，
    /// 因此对其采用「真实目录 + NTFS 文件硬链接（跨卷回退复制）」镜像方式。
    fn uses_managed_mirror(self) -> bool {
        matches!(self, SkillClient::Antigravity)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SkillLocationKind {
    Claude,
    Codex,
    Antigravity,
    Library,
}

impl SkillLocationKind {
    fn client(self) -> Option<SkillClient> {
        match self {
            SkillLocationKind::Claude => Some(SkillClient::Claude),
            SkillLocationKind::Codex => Some(SkillClient::Codex),
            SkillLocationKind::Antigravity => Some(SkillClient::Antigravity),
            SkillLocationKind::Library => None,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct SkillEntry {
    /// 文件夹名，即客户端加载时使用的技能名。
    pub folder_name: String,
    /// SKILL.md 前言中的 name。
    pub name: Option<String>,
    pub description: Option<String>,
    pub path: String,
    /// 目录联接或符号链接的目标；真实文件夹为空。
    pub link_target: Option<String>,
    pub link_broken: bool,
    pub has_skill_file: bool,
    pub enabled: bool,
    /// 客户端自带的内置技能，只读。
    pub system: bool,
    pub file_count: usize,
    pub total_bytes: u64,
    pub modified_at: Option<String>,
    /// 技能库中的技能已挂载到哪些客户端。
    pub mounted_in: Vec<SkillClient>,
    /// 客户端技能在其他客户端中也有（指向同一原件的联接或就是同一文件夹）。
    pub shared_with: Vec<SkillClient>,
    /// cc-switch 登记了同名技能时，它对该客户端是否启用；未登记为空。
    pub cc_switch: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SkillLocation {
    pub kind: SkillLocationKind,
    pub root: String,
    pub disabled_root: Option<String>,
    pub exists: bool,
    pub skills: Vec<SkillEntry>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SkillDeleteOutcome {
    LinkRemoved,
    Recycled,
}

/// 技能文件夹在受管目录中的位置。
#[derive(Debug, Clone, PartialEq, Eq)]
struct Placement {
    kind: SkillLocationKind,
    enabled: bool,
    system: bool,
}

pub struct SkillManager {
    claude_home: PathBuf,
    codex_home: PathBuf,
    /// `~/.gemini`。
    gemini_home: PathBuf,
    libraries: Vec<PathBuf>,
}

impl SkillManager {
    pub fn new(claude_home: &Path, codex_home: &Path, gemini_home: &Path, libraries: &[String]) -> Self {
        let mut seen = Vec::new();
        let libraries = libraries
            .iter()
            .map(|l| PathBuf::from(crate::util::normalize_windows_path(l.trim())))
            .filter(|l| !l.as_os_str().is_empty())
            .filter(|l| {
                let key = path_key(l);
                let fresh = !seen.contains(&key);
                seen.push(key);
                fresh
            })
            .collect();
        Self {
            claude_home: claude_home.to_path_buf(),
            codex_home: codex_home.to_path_buf(),
            gemini_home: gemini_home.to_path_buf(),
            libraries,
        }
    }

    /// 客户端加载技能的目录；停用的技能在同级的 `skills-disabled`。
    fn client_dir(&self, client: SkillClient) -> PathBuf {
        match client {
            SkillClient::Claude => self.claude_home.clone(),
            SkillClient::Codex => self.codex_home.clone(),
            SkillClient::Antigravity => self.gemini_home.join("config"),
        }
    }

    pub fn client_root(&self, client: SkillClient) -> PathBuf {
        self.client_dir(client).join("skills")
    }

    fn disabled_root(&self, client: SkillClient) -> PathBuf {
        self.client_dir(client).join(DISABLED_DIR)
    }

    /// 客户端自带的内置技能目录，只读。
    fn system_root(&self, client: SkillClient) -> Option<PathBuf> {
        match client {
            SkillClient::Claude => None,
            SkillClient::Codex => Some(self.client_root(client).join(CODEX_SYSTEM_DIR)),
            SkillClient::Antigravity => Some(self.gemini_home.join("antigravity").join("builtin").join("skills")),
        }
    }

    pub fn list(&self) -> Vec<SkillLocation> {
        // 先收集客户端技能目录中的联接/镜像，用于标注技能库中的技能挂载到了哪里。
        let mut mounts: HashMap<String, Vec<SkillClient>> = HashMap::new();
        let mut locations = Vec::new();
        for client in CLIENTS {
            let root = self.client_root(client);
            let disabled = self.disabled_root(client);
            if client.uses_managed_mirror() {
                // 自动将历史遗留的目录联接迁移为真实镜像目录，并在原件变化时自动重同步。
                sync_mirror_root(&root);
            }
            let mut skills = scan_dir(&root, true, false);
            skills.extend(scan_dir(&disabled, false, false));
            if let Some(system) = self.system_root(client) {
                skills.extend(scan_dir(&system, true, true));
            }
            for skill in &skills {
                if let Some(target) = &skill.link_target {
                    let entry = mounts.entry(path_key(Path::new(target))).or_default();
                    if !entry.contains(&client) {
                        entry.push(client);
                    }
                }
            }
            skills.sort_by(|a, b| sort_key(a).cmp(&sort_key(b)));
            locations.push(SkillLocation {
                kind: client.kind(),
                exists: root.is_dir(),
                root: display(&root),
                disabled_root: Some(display(&disabled)),
                skills,
            });
        }
        // 各客户端里指向同一原件的技能互相标注。
        let real_keys: Vec<Vec<String>> = locations
            .iter()
            .map(|l: &SkillLocation| l.skills.iter().map(real_key).collect())
            .collect();
        for (i, location) in locations.iter_mut().enumerate() {
            for (skill, key) in location.skills.iter_mut().zip(&real_keys[i]) {
                if skill.link_broken {
                    continue;
                }
                for (j, other) in CLIENTS.iter().enumerate() {
                    if j != i && real_keys[j].contains(key) {
                        skill.shared_with.push(*other);
                    }
                }
            }
        }
        for library in &self.libraries {
            let mut skills = scan_dir(library, true, false);
            for skill in &mut skills {
                if let Some(clients) = mounts.get(&path_key(Path::new(&skill.path))) {
                    skill.mounted_in = clients.clone();
                }
            }
            skills.sort_by(|a, b| sort_key(a).cmp(&sort_key(b)));
            locations.push(SkillLocation {
                kind: SkillLocationKind::Library,
                exists: library.is_dir(),
                root: display(library),
                disabled_root: None,
                skills,
            });
        }
        locations
    }

    /// 读取技能的 SKILL.md 全文（联接按目标读取）。
    pub fn read_skill_file(&self, path: &str) -> Result<String, String> {
        let (dir, _) = self.locate(path)?;
        let file = dir.join(SKILL_FILE);
        let meta = fs::metadata(&file).map_err(|_| format!("该技能没有 {}：{}", SKILL_FILE, dir.display()))?;
        if meta.len() > MAX_PREVIEW_BYTES {
            return Err(format!("{} 超过 {} KB，请用编辑器打开查看", SKILL_FILE, MAX_PREVIEW_BYTES / 1024));
        }
        let bytes = fs::read(&file).map_err(|e| format!("读取 {} 失败：{}", file.display(), e))?;
        Ok(String::from_utf8_lossy(&bytes).trim_start_matches('\u{feff}').to_string())
    }

    /// 新建技能文件夹和 SKILL.md。`target` 为 claude、codex、antigravity 或技能库路径。
    pub fn create(&self, target: &str, folder_name: &str, description: &str) -> Result<PathBuf, String> {
        validate_skill_name(folder_name)?;
        let description = description.trim();
        if description.is_empty() {
            return Err("请填写技能简介，客户端靠它判断何时使用该技能".into());
        }
        let root = match target {
            "claude" => self.client_root(SkillClient::Claude),
            "codex" => self.client_root(SkillClient::Codex),
            "antigravity" => self.client_root(SkillClient::Antigravity),
            other => {
                let wanted = path_key(Path::new(&crate::util::normalize_windows_path(other)));
                self.libraries
                    .iter()
                    .find(|l| path_key(l) == wanted)
                    .cloned()
                    .ok_or_else(|| format!("未登记的技能库：{}", other))?
            }
        };
        if self.libraries.iter().any(|l| path_key(l) == path_key(&root)) && !root.is_dir() {
            return Err(format!("技能库文件夹不存在：{}", root.display()));
        }
        fs::create_dir_all(&root).map_err(|e| format!("无法创建技能目录 {}：{}", root.display(), e))?;
        let dir = root.join(folder_name);
        if fs::symlink_metadata(&dir).is_ok() {
            return Err(format!("已存在同名技能：{}", dir.display()));
        }
        fs::create_dir(&dir).map_err(|e| format!("无法创建技能文件夹 {}：{}", dir.display(), e))?;
        let content = format!(
            "---\nname: {name}\ndescription: {desc}\n---\n\n# {name}\n\n在这里写明这个技能要做什么、按什么步骤做、有哪些注意事项。\n",
            name = folder_name,
            desc = yaml_scalar(description),
        );
        fs::write(dir.join(SKILL_FILE), content).map_err(|e| format!("写入 {} 失败：{}", SKILL_FILE, e))?;
        Ok(dir)
    }

    /// 在客户端技能目录与 skills-disabled 之间移动技能，返回新路径。
    pub fn set_enabled(&self, path: &str, enabled: bool) -> Result<PathBuf, String> {
        let source = PathBuf::from(crate::util::normalize_windows_path(path));
        let placement = self.placement(&source)?;
        let client = placement
            .kind
            .client()
            .ok_or("技能库中的技能不直接被加载，请用挂载或取消挂载控制")?;
        if placement.system {
            return Err("客户端自带的内置技能为只读，不能停用".into());
        }
        if placement.enabled == enabled {
            if enabled && client.uses_managed_mirror() {
                ensure_mirror_ready(&source)?;
            }
            return Ok(source);
        }
        let target_root = if enabled { self.client_root(client) } else { self.disabled_root(client) };
        fs::create_dir_all(&target_root)
            .map_err(|e| format!("无法创建目录 {}：{}", target_root.display(), e))?;
        let target = target_root.join(file_name(&source)?);
        if fs::symlink_metadata(&target).is_ok() {
            return Err(format!("目标位置已有同名技能：{}", target.display()));
        }
        let was_link_or_mirror = is_reparse_point(&source) || is_managed_mirror(&source);
        // 同一卷内重命名：联接只移动联接本身，受管镜像只移动镜像目录，均不触及原件。
        fs::rename(&source, &target).map_err(|e| format!("移动技能失败：{}", e))?;
        if enabled && client.uses_managed_mirror() {
            ensure_mirror_ready(&target)?;
        }
        if !was_link_or_mirror {
            // 原件在 skills 与 skills-disabled 之间移动后，同步更新指向它的其他客户端联接与镜像，
            // 避免停用一个客户端导致其他客户端的技能链接失效。
            self.retarget_dependents(&source, &target);
        }
        Ok(target)
    }

    /// 把技能库中的技能挂载到客户端技能目录（Antigravity 使用真实硬链接镜像，其他客户端使用目录联接）。
    pub fn mount(&self, path: &str, client: SkillClient) -> Result<PathBuf, String> {
        let source = PathBuf::from(crate::util::normalize_windows_path(path));
        let placement = self.placement(&source)?;
        if placement.kind != SkillLocationKind::Library {
            return Err("只能挂载技能库中的技能".into());
        }
        if is_reparse_point(&source) || is_managed_mirror(&source) {
            return Err("该技能本身是一个联接或镜像，请挂载它指向的原始文件夹".into());
        }
        if !source.join(SKILL_FILE).is_file() {
            return Err(format!("该文件夹没有 {}，不是有效技能", SKILL_FILE));
        }
        let name = file_name(&source)?;
        let root = self.client_root(client);
        for existing in [root.join(&name), self.disabled_root(client).join(&name)] {
            if fs::symlink_metadata(&existing).is_ok() {
                return Err(format!("客户端中已有同名技能：{}", existing.display()));
            }
        }
        fs::create_dir_all(&root).map_err(|e| format!("无法创建技能目录 {}：{}", root.display(), e))?;
        let link = root.join(&name);
        create_client_link(client, &link, &source)?;
        Ok(link)
    }

    /// 把一个客户端里的技能同步到另一个客户端：指向同一原件（本身是联接或镜像时指向原件）。
    /// Claude / Codex 建目录联接；Antigravity 建真实目录 + 文件硬链接镜像（跨卷自动复制）。
    pub fn link_to_client(&self, path: &str, client: SkillClient) -> Result<PathBuf, String> {
        let (real, placement) = self.locate(path)?;
        let source_client = placement.kind.client().ok_or("技能库中的技能请用挂载")?;
        if source_client == client {
            return Err("技能已经在这个客户端中".into());
        }
        if placement.system {
            return Err("客户端自带的内置技能随客户端更新，不能同步到其他客户端".into());
        }
        if !real.join(SKILL_FILE).is_file() {
            return Err(format!("该技能没有 {}，不能同步", SKILL_FILE));
        }
        let name = file_name(Path::new(&crate::util::normalize_windows_path(path)))?;
        let root = self.client_root(client);
        for existing in [root.join(&name), self.disabled_root(client).join(&name)] {
            if fs::symlink_metadata(&existing).is_ok() {
                return Err(format!("{} 中已有同名技能：{}", client.label(), existing.display()));
            }
        }
        fs::create_dir_all(&root).map_err(|e| format!("无法创建技能目录 {}：{}", root.display(), e))?;
        let link = root.join(&name);
        create_client_link(client, &link, &real)?;
        Ok(link)
    }

    /// 删除技能：联接或受管镜像只移除当前客户端副本；真实原件移入回收站。
    pub fn delete(&self, path: &str) -> Result<SkillDeleteOutcome, String> {
        let target = PathBuf::from(crate::util::normalize_windows_path(path));
        let placement = self.placement(&target)?;
        if placement.system {
            return Err("客户端自带的内置技能为只读，不能删除".into());
        }
        if is_reparse_point(&target) {
            remove_link(&target)?;
            return Ok(SkillDeleteOutcome::LinkRemoved);
        }
        if is_managed_mirror(&target) {
            remove_mirror_dir(&target)?;
            return Ok(SkillDeleteOutcome::LinkRemoved);
        }
        // 其他客户端的联接或受管镜像指向这个文件夹时，删除会让那边的技能失效。
        let key = path_key(&target);
        for client in CLIENTS {
            for root in [self.client_root(client), self.disabled_root(client)] {
                let Ok(entries) = fs::read_dir(&root) else { continue };
                for entry in entries.flatten() {
                    let link = entry.path();
                    if read_skill_link_target(&link).is_some_and(|t| path_key(Path::new(&t)) == key) {
                        return Err(format!("{} 链接着这个技能，请先取消同步或挂载", link.display()));
                    }
                }
            }
        }
        move_to_recycle_bin(&target)?;
        Ok(SkillDeleteOutcome::Recycled)
    }

    /// 校验并解析一个技能路径，返回可读取内容的实际目录（联接或受管镜像取原件目标）。
    fn locate(&self, path: &str) -> Result<(PathBuf, Placement), String> {
        let dir = PathBuf::from(crate::util::normalize_windows_path(path));
        let placement = self.placement(&dir)?;
        let real = if is_reparse_point(&dir) {
            fs::read_link(&dir)
                .map(|t| PathBuf::from(strip_verbatim(&t)))
                .map_err(|e| format!("无法读取联接目标：{}", e))?
        } else if let Some(marker) = read_mirror_marker(&dir) {
            PathBuf::from(strip_verbatim(Path::new(&marker.source)))
        } else {
            dir
        };
        Ok((real, placement))
    }

    /// 当原件文件夹从 `old_source` 移动到 `new_source`（例如停用或重新启用原件所在客户端）时，
    /// 更新所有指向 `old_source` 的联接与镜像标记，防止其他客户端断链。
    fn retarget_dependents(&self, old_source: &Path, new_source: &Path) {
        let old_key = path_key(old_source);
        let new_key = path_key(new_source);
        for client in CLIENTS {
            for root in [self.client_root(client), self.disabled_root(client)] {
                let Ok(entries) = fs::read_dir(&root) else { continue };
                for entry in entries.flatten() {
                    let path = entry.path();
                    if path_key(&path) == new_key {
                        continue;
                    }
                    if is_reparse_point(&path) {
                        if fs::read_link(&path).is_ok_and(|t| path_key(&t) == old_key) {
                            if remove_link(&path).is_ok() {
                                if create_junction(&path, new_source).is_err() {
                                    let _ = create_junction(&path, old_source);
                                }
                            }
                        }
                    } else if let Some(mut marker) = read_mirror_marker(&path) {
                        if path_key(Path::new(&marker.source)) == old_key {
                            marker.source = display(new_source);
                            let _ = write_mirror_marker(&path, &marker);
                        }
                    }
                }
            }
        }
    }

    /// 技能文件夹必须直接位于受管目录之下，防止误操作其他位置。
    fn placement(&self, dir: &Path) -> Result<Placement, String> {
        let parent = dir
            .parent()
            .ok_or_else(|| format!("无效的技能路径：{}", dir.display()))?;
        if fs::symlink_metadata(dir).is_err() {
            return Err(format!("技能不存在：{}", dir.display()));
        }
        let parent_key = path_key(parent);
        for client in CLIENTS {
            let kind = client.kind();
            if parent_key == path_key(&self.client_root(client)) {
                return Ok(Placement { kind, enabled: true, system: false });
            }
            if parent_key == path_key(&self.disabled_root(client)) {
                return Ok(Placement { kind, enabled: false, system: false });
            }
            if self.system_root(client).is_some_and(|s| parent_key == path_key(&s)) {
                return Ok(Placement { kind, enabled: true, system: true });
            }
        }
        if self.libraries.iter().any(|l| path_key(l) == parent_key) {
            return Ok(Placement { kind: SkillLocationKind::Library, enabled: true, system: false });
        }
        Err(format!("不在受管的技能目录中：{}", dir.display()))
    }
}

// 列出目录下的技能文件夹（只看一层）。
fn scan_dir(root: &Path, enabled: bool, system: bool) -> Vec<SkillEntry> {
    let Ok(entries) = fs::read_dir(root) else { return Vec::new() };
    let mut skills = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        // .system 由 Codex 单独列出；其他隐藏项（如 .codex-system-skills.marker）不是技能。
        if name.starts_with('.') {
            continue;
        }
        let reparse = is_reparse_point(&path);
        let mirror_marker = if !reparse { read_mirror_marker(&path) } else { None };
        let link = reparse || mirror_marker.is_some();
        let link_target = if reparse {
            fs::read_link(&path).ok().map(|t| strip_verbatim(&t))
        } else {
            mirror_marker.as_ref().map(|m| strip_verbatim(Path::new(&m.source)))
        };
        let real = link_target.as_ref().map(PathBuf::from).unwrap_or_else(|| path.clone());
        if !link && !path.is_dir() {
            continue;
        }
        let link_broken = link && !real.is_dir();
        let skill_file = real.join(SKILL_FILE);
        let has_skill_file = skill_file.is_file();
        let (front_name, description) = if has_skill_file {
            fs::read(&skill_file)
                .map(|b| parse_frontmatter(&String::from_utf8_lossy(&b)))
                .unwrap_or((None, None))
        } else {
            (None, None)
        };
        let (file_count, total_bytes) = if link_broken { (0, 0) } else { dir_size(&real) };
        let modified_at = fs::metadata(if has_skill_file { &skill_file } else { &real })
            .and_then(|m| m.modified())
            .ok()
            .map(|t| DateTime::<Utc>::from(t).to_rfc3339());
        skills.push(SkillEntry {
            folder_name: name,
            name: front_name,
            description,
            path: display(&path),
            link_target: link_target.clone(),
            link_broken,
            has_skill_file,
            enabled,
            system,
            file_count,
            total_bytes,
            modified_at,
            mounted_in: Vec::new(),
            shared_with: Vec::new(),
            cc_switch: None,
        });
    }
    skills
}

/// 技能原件的比较键：联接取目标。
fn real_key(s: &SkillEntry) -> String {
    path_key(Path::new(s.link_target.as_deref().unwrap_or(&s.path)))
}

fn sort_key(s: &SkillEntry) -> (bool, bool, String) {
    (s.system, !s.enabled, s.folder_name.to_lowercase())
}

/// 文件数与总字节数；不跟随技能内部的嵌套联接。
fn dir_size(root: &Path) -> (usize, u64) {
    let mut stack = vec![root.to_path_buf()];
    let (mut count, mut bytes) = (0usize, 0u64);
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else { continue };
            if is_reparse_point(&path) {
                continue;
            }
            if meta.is_dir() {
                stack.push(path);
            } else {
                count += 1;
                bytes += meta.len();
                if count >= MAX_SCAN_FILES {
                    return (count, bytes);
                }
            }
        }
    }
    (count, bytes)
}

/// 解析 SKILL.md 开头 `---` 之间的 name 与 description（支持引号和 `>`、`|` 多行写法）。
pub fn parse_frontmatter(text: &str) -> (Option<String>, Option<String>) {
    let text = text.trim_start_matches('\u{feff}');
    let mut lines = text.lines();
    if lines.next().map(str::trim) != Some("---") {
        return (None, None);
    }
    let body: Vec<&str> = lines.take_while(|l| l.trim() != "---").collect();
    let mut values: HashMap<&str, String> = HashMap::new();
    let mut i = 0;
    while i < body.len() {
        let line = body[i];
        i += 1;
        if line.starts_with(char::is_whitespace) {
            continue;
        }
        let Some((key, rest)) = line.split_once(':') else { continue };
        let key = key.trim();
        if key != "name" && key != "description" {
            continue;
        }
        let rest = rest.trim();
        let value = if rest.starts_with('>') || rest.starts_with('|') {
            let mut parts = Vec::new();
            while i < body.len() && (body[i].trim().is_empty() || body[i].starts_with(char::is_whitespace)) {
                parts.push(body[i].trim());
                i += 1;
            }
            let sep = if rest.starts_with('|') { "\n" } else { " " };
            parts.join(sep).trim().to_string()
        } else {
            unquote(rest)
        };
        if !value.is_empty() {
            values.insert(if key == "name" { "name" } else { "description" }, value);
        }
    }
    (values.remove("name"), values.remove("description"))
}

fn unquote(raw: &str) -> String {
    let raw = raw.trim();
    if raw.len() >= 2 && raw.starts_with('"') && raw.ends_with('"') {
        return raw[1..raw.len() - 1].replace("\\\"", "\"").replace("\\\\", "\\");
    }
    if raw.len() >= 2 && raw.starts_with('\'') && raw.ends_with('\'') {
        return raw[1..raw.len() - 1].replace("''", "'");
    }
    raw.to_string()
}

/// 单行写入 YAML；含特殊字符时用双引号。
fn yaml_scalar(value: &str) -> String {
    let single_line = value.split_whitespace().collect::<Vec<_>>().join(" ");
    let needs_quotes = single_line.contains(": ")
        || single_line.contains(" #")
        || single_line.starts_with(|c: char| "\"'#&*!|>%@`[]{},-?".contains(c));
    if needs_quotes {
        format!("\"{}\"", single_line.replace('\\', "\\\\").replace('"', "\\\""))
    } else {
        single_line
    }
}

/// 技能文件夹名：小写字母、数字和连字符，与客户端的技能命名规则一致。
pub fn validate_skill_name(name: &str) -> Result<(), String> {
    let ok = !name.is_empty()
        && name.len() <= 64
        && name.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        && !name.starts_with('-')
        && !name.ends_with('-');
    if ok {
        Ok(())
    } else {
        Err("技能名只能包含小写字母、数字和连字符（如 my-skill），不超过 64 个字符".into())
    }
}

fn file_name(path: &Path) -> Result<String, String> {
    path.file_name()
        .map(|n| n.to_string_lossy().to_string())
        .ok_or_else(|| format!("无效的技能路径：{}", path.display()))
}

fn display(path: &Path) -> String {
    strip_verbatim(path)
}

/// `read_link` 返回 `\\?\E:\...` 形式，界面和比较时去掉前缀。
fn strip_verbatim(path: &Path) -> String {
    let text = path.to_string_lossy().to_string();
    text.strip_prefix(r"\\?\UNC\")
        .or_else(|| text.strip_prefix(r"\??\UNC\"))
        .map(|rest| format!(r"\\{}", rest))
        .or_else(|| text.strip_prefix(r"\\?\").map(str::to_string))
        .or_else(|| text.strip_prefix(r"\??\").map(str::to_string))
        .unwrap_or(text)
}

/// 展开 Windows 8.3 短路径（如 `HUANGJ~1`），但不解引用叶子目录联接本身，
/// 也兼容尚未创建的子路径。
fn expand_path_without_following_leaf(path: &Path) -> PathBuf {
    let stripped = PathBuf::from(strip_verbatim(path));
    if !is_reparse_point(&stripped) {
        if let Ok(canon) = fs::canonicalize(&stripped) {
            return PathBuf::from(strip_verbatim(&canon));
        }
    }
    let mut tail = Vec::new();
    let mut cur = stripped.as_path();
    while let Some(name) = cur.file_name() {
        tail.push(name.to_os_string());
        let Some(parent) = cur.parent() else {
            break;
        };
        if !is_reparse_point(parent) {
            if let Ok(canon) = fs::canonicalize(parent) {
                let mut rebuilt = PathBuf::from(strip_verbatim(&canon));
                for comp in tail.into_iter().rev() {
                    rebuilt.push(comp);
                }
                return rebuilt;
            }
        }
        cur = parent;
    }
    stripped
}

/// 路径比较键：统一分隔符、去掉末尾分隔符并忽略大小写（Windows 路径不区分大小写）。
fn path_key(path: &Path) -> String {
    strip_verbatim(&expand_path_without_following_leaf(path))
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_lowercase()
}

#[cfg(windows)]
pub fn is_reparse_point(path: &Path) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    fs::symlink_metadata(path)
        .map(|m| m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0)
        .unwrap_or(false)
}

#[cfg(not(windows))]
pub fn is_reparse_point(path: &Path) -> bool {
    fs::symlink_metadata(path).map(|m| m.file_type().is_symlink()).unwrap_or(false)
}

/// 移除联接或目录符号链接本身；目标文件夹不受影响。
fn remove_link(link: &Path) -> Result<(), String> {
    if !is_reparse_point(link) {
        return Err(format!("不是联接，拒绝按联接删除：{}", link.display()));
    }
    fs::remove_dir(link)
        .or_else(|_| fs::remove_file(link))
        .map_err(|e| format!("移除联接失败：{}", e))
}

fn read_mirror_marker(dir: &Path) -> Option<SkillMirrorMarker> {
    if is_reparse_point(dir) {
        return None;
    }
    let marker_path = dir.join(MIRROR_MARKER_FILE);
    if !marker_path.is_file() {
        return None;
    }
    let raw = fs::read_to_string(&marker_path).ok()?;
    let marker: SkillMirrorMarker = serde_json::from_str(&raw).ok()?;
    if marker.source.trim().is_empty() {
        return None;
    }
    Some(marker)
}

fn write_mirror_marker(dir: &Path, marker: &SkillMirrorMarker) -> Result<(), String> {
    let json = serde_json::to_string_pretty(marker).map_err(|e| format!("序列化镜像标记失败：{}", e))?;
    fs::write(dir.join(MIRROR_MARKER_FILE), json).map_err(|e| format!("写入镜像标记失败：{}", e))
}

fn is_managed_mirror(dir: &Path) -> bool {
    read_mirror_marker(dir).is_some()
}

fn read_skill_link_target(dir: &Path) -> Option<String> {
    if is_reparse_point(dir) {
        fs::read_link(dir).ok().map(|t| strip_verbatim(&t))
    } else {
        read_mirror_marker(dir).map(|m| strip_verbatim(Path::new(&m.source)))
    }
}

/// 计算目录树轻量指纹（相对路径 + 文件大小 + 修改时间），用于检测原件是否变更。
fn dir_fingerprint(root: &Path) -> Result<String, String> {
    let mut stack = vec![(root.to_path_buf(), String::new())];
    let mut records: Vec<(String, u8, u64, u128)> = Vec::new();
    let mut file_count = 0usize;
    let mut dir_count = 0usize;
    let mut total_bytes = 0u64;

    while let Some((dir, prefix)) = stack.pop() {
        let entries = fs::read_dir(&dir).map_err(|e| format!("读取目录失败 {}：{}", dir.display(), e))?;
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            if name == MIRROR_MARKER_FILE {
                continue;
            }
            if is_reparse_point(&path) {
                continue;
            }
            let Ok(meta) = fs::symlink_metadata(&path) else { continue };
            let rel = if prefix.is_empty() {
                name
            } else {
                format!("{}/{}", prefix, name)
            };
            if meta.is_dir() {
                dir_count += 1;
                records.push((rel.clone(), 1, 0, 0));
                stack.push((path, rel));
            } else if meta.is_file() {
                file_count += 1;
                let len = meta.len();
                total_bytes = total_bytes.saturating_add(len);
                let mtime = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_nanos())
                    .unwrap_or(0);
                records.push((rel, 0, len, mtime));
                if file_count >= MAX_SCAN_FILES {
                    break;
                }
            }
        }
        if file_count >= MAX_SCAN_FILES {
            break;
        }
    }

    records.sort_by(|a, b| a.0.cmp(&b.0));
    let mut hash: u64 = 0xcbf29ce484222325;
    let mix = |h: &mut u64, bytes: &[u8]| {
        for &b in bytes {
            *h ^= u64::from(b);
            *h = h.wrapping_mul(0x100000001b3);
        }
    };
    for (rel, kind, len, mtime) in records {
        mix(&mut hash, rel.as_bytes());
        mix(&mut hash, &[kind]);
        mix(&mut hash, &len.to_le_bytes());
        mix(&mut hash, &mtime.to_le_bytes());
    }
    Ok(format!("v1:{}:{}:{}:{:016x}", file_count, dir_count, total_bytes, hash))
}

/// 在 `dst` 构建 `src` 的真实目录镜像：同卷优先用文件硬链接（不占额外空间），跨卷或只读文件自动回退复制。
fn build_mirror_tree(dst: &Path, src: &Path) -> Result<SkillMirrorMarker, String> {
    fs::create_dir_all(dst).map_err(|e| format!("创建镜像目录失败 {}：{}", dst.display(), e))?;
    let mut stack = vec![(src.to_path_buf(), dst.to_path_buf())];
    let mut file_count = 0usize;
    let mut used_hardlink = false;
    let mut used_copy = false;

    while let Some((cur_src, cur_dst)) = stack.pop() {
        let entries = fs::read_dir(&cur_src)
            .map_err(|e| format!("读取原技能目录失败 {}：{}", cur_src.display(), e))?;
        for entry in entries.flatten() {
            let src_path = entry.path();
            let name = entry.file_name();
            if name == MIRROR_MARKER_FILE {
                continue;
            }
            if is_reparse_point(&src_path) {
                continue;
            }
            let Ok(meta) = fs::symlink_metadata(&src_path) else { continue };
            let dst_path = cur_dst.join(&name);
            if meta.is_dir() {
                fs::create_dir_all(&dst_path)
                    .map_err(|e| format!("创建镜像子目录失败 {}：{}", dst_path.display(), e))?;
                stack.push((src_path, dst_path));
            } else if meta.is_file() {
                file_count += 1;
                if file_count > MAX_SCAN_FILES {
                    return Err(format!("技能文件数超过上限（{} 个），已中止镜像同步", MAX_SCAN_FILES));
                }
                let readonly = meta.permissions().readonly();
                if !readonly && fs::hard_link(&src_path, &dst_path).is_ok() {
                    used_hardlink = true;
                } else {
                    fs::copy(&src_path, &dst_path)
                        .map_err(|e| format!("复制技能文件失败 {}：{}", src_path.display(), e))?;
                    if readonly {
                        if let Ok(mut perms) = fs::metadata(&dst_path).map(|m| m.permissions()) {
                            perms.set_readonly(false);
                            let _ = fs::set_permissions(&dst_path, perms);
                        }
                    }
                    used_copy = true;
                }
            }
        }
    }

    let mode = match (used_hardlink, used_copy) {
        (true, false) | (false, false) => "hardlink",
        (false, true) => "copy",
        (true, true) => "mixed",
    };
    let marker = SkillMirrorMarker {
        version: MIRROR_MARKER_VERSION,
        source: display(src),
        mode: mode.to_string(),
        source_fingerprint: dir_fingerprint(src)?,
    };
    write_mirror_marker(dst, &marker)?;
    Ok(marker)
}

/// 安全移除受管镜像目录，绝不跟随内部可能存在的嵌套联接，也不影响原件文件。
fn remove_mirror_dir(dir: &Path) -> Result<(), String> {
    if !is_managed_mirror(dir) {
        return Err(format!("不是受管技能镜像，拒绝按镜像移除：{}", dir.display()));
    }
    remove_dir_without_following_reparse(dir)
}

fn remove_dir_without_following_reparse(dir: &Path) -> Result<(), String> {
    if is_reparse_point(dir) {
        return remove_link(dir);
    }
    let entries = fs::read_dir(dir).map_err(|e| format!("读取镜像目录失败 {}：{}", dir.display(), e))?;
    for entry in entries.flatten() {
        let path = entry.path();
        if is_reparse_point(&path) {
            remove_link(&path)?;
        } else if let Ok(meta) = fs::symlink_metadata(&path) {
            if meta.is_dir() {
                remove_dir_without_following_reparse(&path)?;
            } else {
                fs::remove_file(&path).map_err(|e| format!("移除镜像文件失败 {}：{}", path.display(), e))?;
            }
        }
    }
    fs::remove_dir(dir).map_err(|e| format!("移除镜像目录失败 {}：{}", dir.display(), e))
}

fn create_mirror_atomically(dst: &Path, src: &Path) -> Result<(), String> {
    let parent = dst
        .parent()
        .ok_or_else(|| format!("无效的目标技能路径：{}", dst.display()))?;
    let tmp = parent.join(format!(".prism-tmp-{}", uuid::Uuid::new_v4()));
    if let Err(err) = build_mirror_tree(&tmp, src) {
        let _ = remove_dir_without_following_reparse(&tmp);
        return Err(err);
    }
    if let Err(err) = fs::rename(&tmp, dst) {
        let _ = remove_dir_without_following_reparse(&tmp);
        return Err(format!("写入技能镜像失败：{}", err));
    }
    Ok(())
}

/// 将已有的目录联接或旧镜像原子替换为指向 `src` 的最新镜像。
fn replace_mirror_atomically(dst: &Path, src: &Path) -> Result<(), String> {
    let parent = dst
        .parent()
        .ok_or_else(|| format!("无效的目标技能路径：{}", dst.display()))?;
    let tmp = parent.join(format!(".prism-tmp-{}", uuid::Uuid::new_v4()));
    if let Err(err) = build_mirror_tree(&tmp, src) {
        let _ = remove_dir_without_following_reparse(&tmp);
        return Err(err);
    }
    if is_reparse_point(dst) {
        if let Err(err) = remove_link(dst) {
            let _ = remove_dir_without_following_reparse(&tmp);
            return Err(err);
        }
        if let Err(err) = fs::rename(&tmp, dst) {
            let _ = create_junction(dst, src);
            let _ = remove_dir_without_following_reparse(&tmp);
            return Err(format!("迁移目录联接为镜像失败：{}", err));
        }
        Ok(())
    } else if is_managed_mirror(dst) {
        let bak = parent.join(format!(".prism-bak-{}", uuid::Uuid::new_v4()));
        if let Err(err) = fs::rename(dst, &bak) {
            let _ = remove_dir_without_following_reparse(&tmp);
            return Err(format!("替换旧技能镜像失败：{}", err));
        }
        if let Err(err) = fs::rename(&tmp, dst) {
            let _ = fs::rename(&bak, dst);
            let _ = remove_dir_without_following_reparse(&tmp);
            return Err(format!("写入新技能镜像失败：{}", err));
        }
        let _ = remove_dir_without_following_reparse(&bak);
        Ok(())
    } else {
        let _ = remove_dir_without_following_reparse(&tmp);
        Err(format!("目标既不是目录联接也不是受管镜像，拒绝覆盖：{}", dst.display()))
    }
}

fn ensure_mirror_ready(path: &Path) -> Result<(), String> {
    if is_reparse_point(path) {
        if let Ok(target) = fs::read_link(path) {
            let real = PathBuf::from(strip_verbatim(&target));
            if real.is_dir() {
                replace_mirror_atomically(path, &real)?;
            }
        }
        return Ok(());
    }
    if let Some(marker) = read_mirror_marker(path) {
        let real = PathBuf::from(strip_verbatim(Path::new(&marker.source)));
        if real.is_dir() {
            if let Ok(fp) = dir_fingerprint(&real) {
                if fp != marker.source_fingerprint {
                    replace_mirror_atomically(path, &real)?;
                }
            }
        }
    }
    Ok(())
}

/// 扫描使用镜像模式的客户端技能根目录：自动迁移历史联接，并在原件更新时同步镜像。
fn sync_mirror_root(root: &Path) {
    let Ok(entries) = fs::read_dir(root) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        let _ = ensure_mirror_ready(&entry.path());
    }
}

fn create_client_link(client: SkillClient, link: &Path, target: &Path) -> Result<(), String> {
    if client.uses_managed_mirror() {
        create_mirror_atomically(link, target)
    } else {
        create_junction(link, target)
    }
}

/// 通过 PowerShell 执行；路径经环境变量传入，不会成为脚本的一部分。
#[cfg(windows)]
fn run_powershell(script: &str, env: &[(&str, &Path)]) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    let mut command = std::process::Command::new("powershell.exe");
    command
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            &format!("[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $ErrorActionPreference = 'Stop'; {script}"),
        ])
        .creation_flags(CREATE_NO_WINDOW);
    for (key, value) in env {
        command.env(key, value);
    }
    let output = command.output().map_err(|e| format!("无法启动 PowerShell：{}", e))?;
    if output.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&output.stderr).trim().to_string())
    }
}

#[cfg(windows)]
fn create_junction(link: &Path, target: &Path) -> Result<(), String> {
    run_powershell(
        "New-Item -ItemType Junction -Path $env:CV_LINK -Target $env:CV_TARGET | Out-Null",
        &[("CV_LINK", link), ("CV_TARGET", target)],
    )
    .map_err(|e| format!("创建目录联接失败：{}", e))?;
    if is_reparse_point(link) {
        Ok(())
    } else {
        Err(format!("创建目录联接失败：{}", link.display()))
    }
}

#[cfg(not(windows))]
fn create_junction(link: &Path, target: &Path) -> Result<(), String> {
    std::os::unix::fs::symlink(target, link).map_err(|e| format!("创建链接失败：{}", e))
}

#[cfg(windows)]
fn move_to_recycle_bin(dir: &Path) -> Result<(), String> {
    run_powershell(
        "Add-Type -AssemblyName Microsoft.VisualBasic; \
         [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($env:CV_TARGET, 'OnlyErrorDialogs', 'SendToRecycleBin')",
        &[("CV_TARGET", dir)],
    )
    .map_err(|e| format!("移入回收站失败：{}", e))?;
    if fs::symlink_metadata(dir).is_ok() {
        return Err(format!("移入回收站失败：{}", dir.display()));
    }
    Ok(())
}

#[cfg(not(windows))]
fn move_to_recycle_bin(dir: &Path) -> Result<(), String> {
    Err(format!("当前系统不支持移入回收站：{}", dir.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);
    impl TempDir {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("cv-skills-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            // 先移除测试中创建的联接，避免递归删除时进入目标。
            for root in ["claude/skills", "claude/skills-disabled", "codex/skills", "gemini/config/skills", "gemini/config/skills-disabled"] {
                if let Ok(entries) = fs::read_dir(self.0.join(root)) {
                    for e in entries.flatten() {
                        if is_reparse_point(&e.path()) {
                            let _ = remove_link(&e.path());
                        }
                    }
                }
            }
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn skill(root: &Path, name: &str, front: &str) -> PathBuf {
        let dir = root.join(name);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join(SKILL_FILE), front).unwrap();
        dir
    }

    fn manager(t: &TempDir, libraries: &[&Path]) -> SkillManager {
        let libs: Vec<String> = libraries.iter().map(|p| p.to_string_lossy().to_string()).collect();
        SkillManager::new(&t.0.join("claude"), &t.0.join("codex"), &t.0.join("gemini"), &libs)
    }

    #[test]
    fn frontmatter_reads_plain_quoted_and_folded_values() {
        let (n, d) = parse_frontmatter("\u{feff}---\nname: demo\ndescription: \"Use: when \\\"needed\\\"\"\n---\nbody");
        assert_eq!(n.as_deref(), Some("demo"));
        assert_eq!(d.as_deref(), Some("Use: when \"needed\""));
        let (_, d) = parse_frontmatter("---\nname: x\ndescription: >\n  first line\n  second line\nmetadata:\n  a: b\n---\n");
        assert_eq!(d.as_deref(), Some("first line second line"));
        assert_eq!(parse_frontmatter("# no frontmatter"), (None, None));
    }

    #[test]
    fn names_follow_client_rules() {
        assert!(validate_skill_name("word-editing-preferences").is_ok());
        for bad in ["", "Word", "a b", "-a", "a-", "中文", &"x".repeat(65)] {
            assert!(validate_skill_name(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn lists_clients_disabled_system_and_libraries() {
        let t = TempDir::new();
        skill(&t.0.join("claude/skills"), "alpha", "---\nname: alpha\ndescription: A\n---\n");
        skill(&t.0.join("claude/skills-disabled"), "beta", "---\nname: beta\ndescription: B\n---\n");
        skill(&t.0.join("codex/skills/.system"), "imagegen", "---\nname: imagegen\ndescription: I\n---\n");
        fs::write(t.0.join("codex/skills/.codex-system-skills.marker"), "").unwrap();
        fs::create_dir_all(t.0.join("lib/empty-folder")).unwrap();
        let lib = t.0.join("lib");
        let locations = manager(&t, &[&lib]).list();
        assert_eq!(locations.len(), 4);
        let claude = &locations[0];
        assert_eq!(claude.skills.iter().map(|s| (s.folder_name.as_str(), s.enabled)).collect::<Vec<_>>(),
                   vec![("alpha", true), ("beta", false)]);
        let codex = &locations[1];
        assert_eq!(codex.skills.len(), 1);
        assert!(codex.skills[0].system);
        let library = &locations[3];
        assert_eq!(library.skills[0].folder_name, "empty-folder");
        assert!(!library.skills[0].has_skill_file);
    }

    #[test]
    fn create_disable_enable_round_trip() {
        let t = TempDir::new();
        let m = manager(&t, &[]);
        let created = m.create("claude", "my-skill", "Use when: testing").unwrap();
        let text = fs::read_to_string(created.join(SKILL_FILE)).unwrap();
        assert_eq!(parse_frontmatter(&text), (Some("my-skill".into()), Some("Use when: testing".into())));
        assert!(m.create("claude", "my-skill", "again").is_err());
        let disabled = m.set_enabled(&created.to_string_lossy(), false).unwrap();
        assert!(disabled.starts_with(t.0.join("claude/skills-disabled")));
        let enabled = m.set_enabled(&disabled.to_string_lossy(), true).unwrap();
        assert_eq!(enabled, created);
        assert!(m.read_skill_file(&enabled.to_string_lossy()).unwrap().contains("# my-skill"));
    }

    #[test]
    fn paths_outside_managed_roots_are_rejected() {
        let t = TempDir::new();
        let outside = skill(&t.0.join("elsewhere"), "victim", "---\nname: victim\n---\n");
        let m = manager(&t, &[]);
        assert!(m.delete(&outside.to_string_lossy()).is_err());
        assert!(m.set_enabled(&outside.to_string_lossy(), false).is_err());
        assert!(m.read_skill_file(&outside.to_string_lossy()).is_err());
        assert!(m.create(&t.0.join("elsewhere").to_string_lossy(), "x", "d").is_err());
        assert!(outside.join(SKILL_FILE).is_file());
    }

    #[test]
    fn mount_marks_library_and_removing_link_keeps_source() {
        let t = TempDir::new();
        let lib = t.0.join("lib");
        let source = skill(&lib, "shared", "---\nname: shared\ndescription: S\n---\n");
        fs::write(source.join("notes.txt"), "keep me").unwrap();
        let m = manager(&t, &[&lib]);
        let link = m.mount(&source.to_string_lossy(), SkillClient::Claude).unwrap();
        assert!(is_reparse_point(&link));
        assert!(m.mount(&source.to_string_lossy(), SkillClient::Claude).is_err());

        let locations = m.list();
        let mounted = &locations[3].skills[0];
        assert_eq!(mounted.mounted_in, vec![SkillClient::Claude]);
        let entry = &locations[0].skills[0];
        assert_eq!(entry.link_target.as_deref().map(|p| path_key(Path::new(p))), Some(path_key(&source)));
        assert_eq!(entry.name.as_deref(), Some("shared"));
        assert!(m.read_skill_file(&link.to_string_lossy()).unwrap().contains("description: S"));

        // 停用后联接移到 skills-disabled，仍指向原文件夹。
        let disabled = m.set_enabled(&link.to_string_lossy(), false).unwrap();
        assert!(is_reparse_point(&disabled));
        assert_eq!(m.delete(&disabled.to_string_lossy()).unwrap(), SkillDeleteOutcome::LinkRemoved);
        assert!(fs::symlink_metadata(&disabled).is_err());
        assert_eq!(fs::read_to_string(source.join("notes.txt")).unwrap(), "keep me");
        assert!(m.list()[3].skills[0].mounted_in.is_empty());
    }

    #[test]
    fn link_to_other_client_shares_one_original() {
        let t = TempDir::new();
        let source = skill(&t.0.join("claude/skills"), "local", "---
name: local
description: L
---
");
        let m = manager(&t, &[]);
        let link = m.link_to_client(&source.to_string_lossy(), SkillClient::Codex).unwrap();
        assert!(is_reparse_point(&link));
        assert!(m.link_to_client(&source.to_string_lossy(), SkillClient::Codex).is_err());
        assert!(m.link_to_client(&source.to_string_lossy(), SkillClient::Claude).is_err());
        let locations = m.list();
        assert_eq!(locations[0].skills[0].shared_with, vec![SkillClient::Codex]);
        assert_eq!(locations[1].skills[0].shared_with, vec![SkillClient::Claude]);

        // 还被链接着的原件不能删除；取消同步只移除联接。
        assert!(m.delete(&source.to_string_lossy()).is_err());
        assert_eq!(m.delete(&link.to_string_lossy()).unwrap(), SkillDeleteOutcome::LinkRemoved);
        assert!(source.join(SKILL_FILE).is_file());

        // 从联接再同步时指向原件，不会出现联接套联接。
        let lib = t.0.join("lib");
        let original = skill(&lib, "shared", "---
name: shared
---
");
        let m = manager(&t, &[&lib]);
        let claude_link = m.mount(&original.to_string_lossy(), SkillClient::Claude).unwrap();
        let codex_link = m.link_to_client(&claude_link.to_string_lossy(), SkillClient::Codex).unwrap();
        assert_eq!(path_key(&fs::read_link(&codex_link).unwrap()), path_key(&original));
        assert_eq!(m.list()[3].skills[0].mounted_in, vec![SkillClient::Claude, SkillClient::Codex]);
    }

    #[test]
    fn antigravity_loads_from_gemini_config_and_keeps_builtin_read_only() {
        let t = TempDir::new();
        let builtin = skill(&t.0.join("gemini/antigravity/builtin/skills"), "agy-guide", "---
name: agy-guide
description: G
---
");
        let source = skill(&t.0.join("claude/skills"), "local", "---
name: local
description: L
---
");
        let m = manager(&t, &[]);
        let link = m.link_to_client(&source.to_string_lossy(), SkillClient::Antigravity).unwrap();
        assert!(link.starts_with(t.0.join("gemini/config/skills")));
        assert!(!is_reparse_point(&link), "Antigravity must receive a real directory mirror, not a junction");
        assert!(is_managed_mirror(&link));
        assert!(link.join(SKILL_FILE).is_file());

        let locations = m.list();
        let agy = &locations[2];
        assert_eq!(agy.kind, SkillLocationKind::Antigravity);
        assert_eq!(agy.skills.iter().map(|s| (s.folder_name.as_str(), s.system)).collect::<Vec<_>>(),
                   vec![("local", false), ("agy-guide", true)]);
        assert_eq!(locations[0].skills[0].shared_with, vec![SkillClient::Antigravity]);

        // 内置技能随 Antigravity 更新，不能停用、删除或同步出去。
        assert!(m.set_enabled(&builtin.to_string_lossy(), false).is_err());
        assert!(m.delete(&builtin.to_string_lossy()).is_err());
        assert!(m.link_to_client(&builtin.to_string_lossy(), SkillClient::Claude).is_err());
        let disabled = m.set_enabled(&link.to_string_lossy(), false).unwrap();
        assert!(disabled.starts_with(t.0.join("gemini/config/skills-disabled")));
        assert!(is_managed_mirror(&disabled));
        assert!(m.create("antigravity", "fresh", "Use when testing").unwrap().starts_with(t.0.join("gemini/config/skills")));
    }

    #[test]
    fn antigravity_mirror_migrates_legacy_junction_and_syncs_source_updates() {
        let t = TempDir::new();
        let source = skill(
            &t.0.join("codex/skills"),
            "legacy-skill",
            "---\nname: legacy-skill\ndescription: v1\n---\n\nbody v1\n",
        );
        fs::create_dir_all(source.join("scripts")).unwrap();
        fs::write(source.join("scripts/run.py"), "print('v1')\n").unwrap();

        let agy_root = t.0.join("gemini/config/skills");
        fs::create_dir_all(&agy_root).unwrap();
        let agy_entry = agy_root.join("legacy-skill");
        create_junction(&agy_entry, &source).unwrap();
        assert!(is_reparse_point(&agy_entry));

        let m = manager(&t, &[]);
        let locations = m.list();
        // list() 自动将 Antigravity 下的历史目录联接迁移为真实硬链接镜像。
        assert!(!is_reparse_point(&agy_entry));
        assert!(is_managed_mirror(&agy_entry));
        assert!(agy_entry.join(SKILL_FILE).is_file());
        assert_eq!(fs::read_to_string(agy_entry.join("scripts/run.py")).unwrap(), "print('v1')\n");
        let agy_skill = locations[2].skills.iter().find(|s| s.folder_name == "legacy-skill").unwrap();
        assert_eq!(agy_skill.link_target.as_deref().map(|p| path_key(Path::new(p))), Some(path_key(&source)));
        assert!(!agy_skill.link_broken);
        assert_eq!(agy_skill.shared_with, vec![SkillClient::Codex]);

        // 模拟编辑器原子替换原件 SKILL.md 并新增脚本文件，list() 自动重同步镜像。
        let temp_skill = source.join("SKILL.md.tmp");
        fs::write(&temp_skill, "---\nname: legacy-skill\ndescription: v2\n---\n\nbody v2\n").unwrap();
        fs::remove_file(source.join(SKILL_FILE)).unwrap();
        fs::rename(&temp_skill, source.join(SKILL_FILE)).unwrap();
        fs::write(source.join("scripts/extra.py"), "print('extra')\n").unwrap();

        let locations2 = m.list();
        let agy_skill2 = locations2[2].skills.iter().find(|s| s.folder_name == "legacy-skill").unwrap();
        assert_eq!(agy_skill2.description.as_deref(), Some("v2"));
        assert!(fs::read_to_string(agy_entry.join(SKILL_FILE)).unwrap().contains("body v2"));
        assert_eq!(fs::read_to_string(agy_entry.join("scripts/extra.py")).unwrap(), "print('extra')\n");

        // 有镜像指向原件时，禁止直接删除原件；移除镜像后原件完整保留。
        assert!(m.delete(&source.to_string_lossy()).is_err());
        assert_eq!(m.delete(&agy_entry.to_string_lossy()).unwrap(), SkillDeleteOutcome::LinkRemoved);
        assert!(!agy_entry.exists());
        assert!(fs::read_to_string(source.join(SKILL_FILE)).unwrap().contains("body v2"));
        assert_eq!(fs::read_to_string(source.join("scripts/run.py")).unwrap(), "print('v1')\n");
    }

    #[test]
    fn antigravity_mirror_mounts_library_and_links_to_original_without_chaining() {
        let t = TempDir::new();
        let lib = t.0.join("lib");
        let original = skill(&lib, "lib-skill", "---\nname: lib-skill\ndescription: from lib\n---\n");
        let m = manager(&t, &[&lib]);

        let agy_mirror = m.mount(&original.to_string_lossy(), SkillClient::Antigravity).unwrap();
        assert!(!is_reparse_point(&agy_mirror));
        assert!(is_managed_mirror(&agy_mirror));
        assert_eq!(m.list()[3].skills[0].mounted_in, vec![SkillClient::Antigravity]);

        // 从 Antigravity 镜像同步到 Codex 时应直连技能库原件，不连到镜像目录。
        let codex_link = m.link_to_client(&agy_mirror.to_string_lossy(), SkillClient::Codex).unwrap();
        assert_eq!(path_key(&fs::read_link(&codex_link).unwrap()), path_key(&original));
        assert_eq!(m.list()[3].skills[0].mounted_in, vec![SkillClient::Codex, SkillClient::Antigravity]);
    }

    #[test]
    fn disabling_original_retargets_other_clients_links_and_mirrors() {
        let t = TempDir::new();
        let codex_orig = skill(&t.0.join("codex/skills"), "shared-one", "---\nname: shared-one\ndescription: S\n---\n");
        let m = manager(&t, &[]);
        let claude_link = m.link_to_client(&codex_orig.to_string_lossy(), SkillClient::Claude).unwrap();
        let agy_mirror = m.link_to_client(&codex_orig.to_string_lossy(), SkillClient::Antigravity).unwrap();

        // 在原件所在的 Codex 中停用，原件移到 codex/skills-disabled；Claude 与 Antigravity 不应断链。
        let codex_disabled = m.set_enabled(&codex_orig.to_string_lossy(), false).unwrap();
        assert!(codex_disabled.starts_with(t.0.join("codex/skills-disabled")));

        let locations = m.list();
        let claude_entry = locations[0].skills.iter().find(|s| s.folder_name == "shared-one").unwrap();
        let agy_entry = locations[2].skills.iter().find(|s| s.folder_name == "shared-one").unwrap();
        assert!(!claude_entry.link_broken);
        assert!(!agy_entry.link_broken);
        assert_eq!(claude_entry.link_target.as_deref().map(|p| path_key(Path::new(p))), Some(path_key(&codex_disabled)));
        assert_eq!(agy_entry.link_target.as_deref().map(|p| path_key(Path::new(p))), Some(path_key(&codex_disabled)));
        assert!(claude_link.join(SKILL_FILE).is_file());
        assert!(agy_mirror.join(SKILL_FILE).is_file());

        // 再在 Codex 中重新启用，指向随之回切。
        let codex_reenabled = m.set_enabled(&codex_disabled.to_string_lossy(), true).unwrap();
        assert_eq!(path_key(&codex_reenabled), path_key(&codex_orig));
        let locations2 = m.list();
        let claude_entry2 = locations2[0].skills.iter().find(|s| s.folder_name == "shared-one").unwrap();
        let agy_entry2 = locations2[2].skills.iter().find(|s| s.folder_name == "shared-one").unwrap();
        assert!(!claude_entry2.link_broken);
        assert!(!agy_entry2.link_broken);
        assert_eq!(claude_entry2.link_target.as_deref().map(|p| path_key(Path::new(p))), Some(path_key(&codex_orig)));
        assert_eq!(agy_entry2.link_target.as_deref().map(|p| path_key(Path::new(p))), Some(path_key(&codex_orig)));
    }

    #[test]
    fn enabling_legacy_junction_from_antigravity_disabled_migrates_to_mirror() {
        let t = TempDir::new();
        let source = skill(&t.0.join("codex/skills"), "old-disabled", "---\nname: old-disabled\ndescription: D\n---\n");
        let agy_disabled = t.0.join("gemini/config/skills-disabled");
        fs::create_dir_all(&agy_disabled).unwrap();
        let junc = agy_disabled.join("old-disabled");
        create_junction(&junc, &source).unwrap();
        assert!(is_reparse_point(&junc));

        let m = manager(&t, &[]);
        let enabled = m.set_enabled(&junc.to_string_lossy(), true).unwrap();
        assert!(enabled.starts_with(t.0.join("gemini/config/skills")));
        assert!(!is_reparse_point(&enabled));
        assert!(is_managed_mirror(&enabled));
        assert!(enabled.join(SKILL_FILE).is_file());
    }
}
