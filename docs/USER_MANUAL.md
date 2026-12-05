# 棱镜工坊 PrismStudio 操作手册

> **棱镜工坊 PrismStudio** 是一款面向科研、工程开发与多 AI 工具协作的 Windows 一体化桌面工作台（支持 **Windows x64** 与 **Windows ARM64**），将 **多工作空间代码与科研文档工作台** 与 **AI Context Vault（Codex / Antigravity / Claude Code / T3 Code）** 融合在单一应用进程中，实现 0ms 联动、实时目录同步与双形态自动更新。

---

## 目录

1. [安装与版本选择（x64 / ARM64 · 安装版 / 便携版）](#1-安装与版本选择)
2. [界面布局与导航总览](#2-界面布局与导航总览)
3. [工作台核心功能（多工作空间、文件树、文档与代码运行）](#3-工作台核心功能)
4. [AI 会话库：统一扫描、GitHub 多机同步与跨工具接力](#4-ai-会话库多机同步与跨工具接力)
5. [技能（Skills）、MCP、账号额度与快捷启动](#5-技能mcp账号额度与快捷启动)
6. [快捷键速查表](#6-快捷键速查表)
7. [应用内自动更新（安装版 & 便携版）](#7-应用内自动更新)
8. [推荐会话命名规范](#8-推荐会话命名规范)
9. [数据存储与备份说明](#9-数据存储与备份说明)
10. [开发者发版流程（GitHub Actions 双架构自动编译）](#10-开发者发版流程)

---

## 1. 安装与版本选择

前往 [GitHub Releases](https://github.com/shu-huangjunjie/prism-studio/releases) 下载对应你电脑 CPU 架构的版本：

| 你的电脑类型 | 推荐安装版（带开始菜单/桌面快捷方式） | 推荐便携版（免安装、解压即用） |
| :--- | :--- | :--- |
| **普通 Intel / AMD 电脑（x64）** | `PrismStudio-<版本>-Windows-x64-setup.exe` | `PrismStudio-<版本>-Windows-x64-portable.zip` |
| **骁龙 / ARM 笔记本（ARM64）** | `PrismStudio-<版本>-Windows-arm64-setup.exe` | `PrismStudio-<版本>-Windows-arm64-portable.zip` |

- **安装版**：双击 `-setup.exe`，采用 `currentUser` 当前用户静默目录安装（无需管理员权限），数据统一存放在 `%LOCALAPPDATA%\PrismStudio` 与 `%LOCALAPPDATA%\ContextRestoration`，卸载/升级均**不会丢失数据**。
- **便携版**：将 `-portable.zip` 解压到任意文件夹，双击 `PrismStudio.exe` 即可运行。同级 `data/` 目录会保存全部配置与 AI 会话数据库，拷走整个文件夹即可带走全部环境。
- **如何查看电脑架构**：按 `Win + I` 打开系统设置 → 系统 → 系统信息 → 查看「系统类型」（`基于 x64 的处理器` 或 `基于 ARM 的处理器`）。

---

## 2. 界面布局与导航总览

左侧最外层为**统一导航栏（Nav Rail）**，可随时在以下模块间 0ms 切换（切页保留全部打开状态与滚动位置）：

1. **工作台**：代码编辑与运行、Markdown/PDF/图片研读、Office/CAD 文件默认程序打开、多工作空间管理。
2. **会话（`Ctrl+K`）**：统一管理与全文检索 Codex / Antigravity / Claude Code / T3 Code 的历史对话，支持 GitHub 云同步与跨工具接力。
3. **技能**：统一浏览、新建、启停和跨客户端挂载 Skills。
4. **MCP**：统一增删改查并同步各 AI 客户端的 MCP 服务器配置。
5. **账号**：管理 Codex / Claude / Antigravity 多账号登录、一键切换与实时额度监控。
6. **底部工具区**：
   - **快启（`Ctrl+L`）**：一键拉起本机 AI 客户端、终端与 IDE。
   - **自启**：一键开启 / 关闭 **Windows 开机自启动**（写入当前用户 `HKCU\...\Run`，免管理员权限，安装版与便携版均支持，开启后显示绿色「已自启」状态；也可在命令面板 `Ctrl+Shift+P` 切换）。
   - **更新**：检测 GitHub Releases 新版本并在应用内原地升级（有新版本时亮起绿色脉冲圆点）。
   - **EN / 中文**：一键切换界面语言。
   - **深色 / 浅色 / 护眼**：全应用主题实时同步。

---

## 3. 工作台核心功能

### 3.1 多工作空间与并列目录挂载
- **单行统一顶栏 + 多工作空间秒切**：顶栏将文件操作、多工作空间胶囊标签与快捷搜索/视图控制合并为清爽单行；支持同时开启多个独立项目空间（如 `tundish_design`、`tools`、`web`），各自保留已开标签页与分屏布局，单击或按 `Alt+1..9` / `Ctrl+Alt+←/→` 即可 0ms 切换（双击空间名重命名、中键关闭、右键管理目录）。
- **并列挂载多个文件夹（`+并列` / `Ctrl+Alt+O`）**：在同一个工作空间内可并列挂载多个工程路径，无需反复切窗口即可跨项目对照编辑。
- **大目录秒开 + 按需懒加载**：超过 250 个文件的大型目录默认首帧折叠展示，后台采用公平广度优先扫描（自动跳过 `.git`、`node_modules`、`target`、`__pycache__` 等目录），深层海量目录点击展开时自动按需加载。
- **实时目录同步**：内置 Windows 原生文件系统监听（`ReadDirectoryChangesW`），在资源管理器、终端或 AI 工具里新建、移动、重命名、删除文件后，左侧目录树约 0.3 秒自动同步，且保留已展开的文件夹状态；Office 临时锁文件（`~$*`）自动隐藏。

### 3.2 目录树高效操作（多选、右键与快捷键）
- **连续/跳跃多选**：按住 `Shift` 点击连续多选，按住 `Ctrl` 点击逐项多选，选完可一键批量复制绝对路径或相对路径发给 AI。
- **方向键浏览**：聚焦目录树后支持 `↑` / `↓` 移动、`Shift+↑/↓` 连续选区、`Esc` 取消多选。
- **文件管理快捷键**（目录树右键菜单右侧也会提示对应快捷键）：
  - `Alt+N` / `Ctrl+Alt+N`：在当前选中目录内新建文件
  - `Alt+Shift+N` / `Ctrl+Shift+N`：在当前选中目录内新建子文件夹
  - `F2`：重命名选中文件/文件夹
  - `Ctrl+Shift+C` / `Shift+Alt+C`：复制绝对路径（支持多选）
  - `Ctrl+Alt+C`：复制相对路径（支持多选）
  - `Shift+Alt+R`：在 Windows 资源管理器中定位显示
  - `Delete`：删除选中项（带安全二次确认）

### 3.3 多格式科研文档、Office 与代码运行
- **代码编辑与一键运行**：支持 Python / TypeScript / JavaScript / PowerShell / Batch / Rust / JSON / CSV 等格式，内置自动补全、大纲跳转、`F5` 一键运行与底部实时输出控制台（工作目录自动跟随当前文件所属根路径，也可手动切换 Python 环境）。
- **Markdown 精排与预览**：原生支持 GFM 表格、KaTeX 数学公式、Mermaid 架构图/流程图，代码块可直接点「运行」或送入实验页。
- **PDF 研读与图片查看**：支持 PDF 高清浏览、批注持久化、PDF 转 Markdown；图片支持滚轮缩放与全屏灯箱对比。
- **PPT / Word / Excel / CAD 文件**：点击即可查看元数据与快速头预览，点击右上角 **「用系统默认程序打开」** 通过 Windows 原生 `ShellExecuteW` 秒开 PowerPoint / Word / WPS / SolidWorks 等默认软件。
- **双栏分屏对照**：在目录树悬浮点击分屏按钮，或在顶栏开启「双栏对照」，可一边看 PDF/图片/Markdown，一边写代码。

### 3.4 精细上下文缩放
- 在 **Markdown / 代码编辑区** 按 `Ctrl + 滚轮`：仅缩放文档/代码字号。
- 在 **图片 / PDF 区域** 按 `Ctrl + 滚轮`：仅缩放图片或 PDF 画布。
- 在 **顶栏 / 侧栏 / 导航栏 / 会话库等外围界面** 按 `Ctrl + 滚轮`：缩放整个应用界面比例（`Ctrl+Shift+0` 随时重置 100%）。

---

## 4. AI 会话库：多机同步与跨工具接力

### 4.1 一键全量扫描（默认聚合四大 Harness）
- 点击会话页右上角 **「扫描」**，默认一次性扫描本机 **Codex、Antigravity、Claude Code、T3 Code** 四个 AI 工具的全部会话并入库，支持按工具标签切换、按工作文件夹分组、文件夹置顶与 FTS5 秒级全文检索。
- 右上角「更多菜单（`...`）」支持开启各 Harness 后台自动增量同步，以及 Codex 索引快照保护与一键还原。

### 4.2 会话与工作台 0ms 联动
- 点击会话里的工作区标签或 **「棱镜工坊」** 按钮：直接在新工作空间（或并列目录）打开该项目。
- 点击对话中的 `file:///...#L42` 文件链接：直接跳转到工作台对应代码行。
- 点击代码块上的 **「送入棱镜」/「运行」**：直接在工作台新建临时实验页并运行。

### 4.3 本机全量归档 & GitHub 私有仓库同步（跨电脑接力）
点击会话页顶部的 **「本机归档 / GitHub 同步」**，弹窗包含三个标签页：

1. **一键导出并推送 GitHub**
   - 填写本地仓库目录（例如 `D:\huangjunjie\LEIZUOSHENG-RTX-coversations`）与你的 **Private 私有仓库地址**（例如 `https://github.com/<用户名>/ai-conversations-backup.git`）。
   - 点击 **「一键保存并推送到 GitHub」**，软件会自动执行：全量扫描 → 按机器名与 Harness 分类导出 → Git 提交并推送。
   - 如需彻底清理旧目录结构重新推送，可使用 **「清空旧数据并全新重推」**（带二次确认）。
   - 推送后的 GitHub 仓库结构清晰区分**阅读接力区**与**无损数据库区**：
     ```text
     machines/<机器名>/
     ├── README.md                                  # 本机总目录索引
     ├── manifest.json                              # 元数据清单
     ├── workspaces/                                # 纯 Markdown 接力区（适合直接阅读与单条复制）
     │   ├── antigravity/<工作文件夹>/<标题>__<id>.md
     │   ├── claude/<工作文件夹>/<标题>__<id>.md
     │   ├── codex/<工作文件夹>/<标题>__<id>.md
     │   └── t3code/<工作文件夹>/<标题>__<id>.md
     └── database/                                  # 完整无损 JSON 数据区（供换机整库还原）
         └── <harness>/<工作文件夹>/*.json
     ```
2. **工作文件夹 MD（单条接力）**
   - 按 Harness 筛选并按工作文件夹浏览已归档的 `.md` 对话，点 **「复制 MD 接力」** 即可一键复制整条对话内容，直接粘贴发给另一台电脑的 Codex / Antigravity / Claude Code / T3 Code 继续接力开发。
3. **从归档目录恢复导入（换机还原）**
   - 在新电脑上输入私有仓库地址，点 **「一键克隆 / 拉取仓库」**，然后点击 **「从归档恢复导入」**，即可将另一台电脑的全部历史对话无损合并进当前电脑的 PrismStudio 会话库。

> **安全提示**：归档导出只包含对话文本与元数据，**绝不导出任何 API Key、OAuth Token 或登录凭证**；但对话内容可能包含项目源码，请务必推送到 **Private（私有仓库）**。

---

## 5. 技能、MCP、账号额度与快捷启动

- **技能（Skills）**：集中查看 Claude / Codex / Antigravity 各自已安装与系统内置技能，支持在线阅读 `SKILL.md`、新建技能、启用/停用、跨客户端软链接共享。
- **MCP**：统一管理三大客户端的 MCP 服务器配置（stdio / HTTP / SSE），支持一键在客户端间复制并自动做格式转换（JSON ↔ TOML）。
- **账号与额度**：
  - 分别管理 **Codex / Claude / Antigravity** 多账号凭证、自定义标签/备注、中转供应商配置与隐私脱敏模式。
  - 支持刷新真实剩余额度（含 Antigravity 2.x 的 `5h` / `周额度` 分桶汇总与模型族分组展示）、一键切号并自动重启客户端，以及从 Cockpit Tools / cc-switch 只读导入。
- **快捷启动（`Ctrl+L`）**：自动识别本机已安装的 AI 客户端、IDE 与终端，支持选定目标工程目录一键拉起。

---

## 6. 快捷键速查表

### 全局快捷键
| 快捷键 | 功能 |
| :--- | :--- |
| `Ctrl+K` | 跳转「AI 会话」并聚焦全文检索框 |
| `Ctrl+L` | 打开/关闭「快捷启动」面板 |
| `Ctrl+Shift+0` | 重置全局界面缩放为 100% |

### 工作台与多工作空间
| 快捷键 | 功能 |
| :--- | :--- |
| `Ctrl+P` | 快速跳转打开文件（跨所有并列目录） |
| `Ctrl+Shift+P` | 打开命令面板 |
| `Ctrl+Shift+F` | 跨并列工作目录全文代码检索 |
| `Ctrl+Shift+A` | 打开侧栏「AI 会话」面板 |
| `Ctrl+B` | 展开 / 收起左侧资源栏 |
| `Ctrl+O` | 打开本地文件 |
| `Ctrl+Shift+O` | 在新工作空间打开文件夹 |
| `Ctrl+Alt+O` | 在当前空间追加并列文件夹 |
| `Ctrl+N` | 新建临时代码实验页 |
| `Ctrl+W` | 关闭当前标签页 |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | 切换同栏标签页 |
| `Alt+1` ～ `Alt+9` | 0ms 切换第 1～9 个工作空间 |
| `Ctrl+Alt+←` / `Ctrl+Alt+→` | 切换上一个 / 下一个工作空间 |
| ``Ctrl+` `` | 展开 / 收起底部运行控制台 |
| `F5` | 运行当前代码文件（编辑区聚焦时） |
| `Ctrl+=` / `Ctrl+-` / `Ctrl+0` | 放大 / 缩小 / 重置字号与缩放 |

### 目录树文件操作
| 快捷键 | 功能 |
| :--- | :--- |
| `Alt+N` / `Ctrl+Alt+N` | 在选中文件夹内新建文件 |
| `Alt+Shift+N` / `Ctrl+Shift+N` | 在选中文件夹内新建子文件夹 |
| `F2` | 重命名选中文件或文件夹 |
| `Ctrl+Shift+C` / `Shift+Alt+C` | 复制绝对路径（支持多选） |
| `Ctrl+Alt+C` | 复制相对路径（支持多选） |
| `Shift+Alt+R` | 在资源管理器中定位显示 |
| `Delete` | 删除选中项（聚焦目录树时，需确认） |
| `↑` / `↓` / `Shift+↑/↓` / `Esc` | 树形导航 / 连续多选 / 取消选择 |

---

## 7. 应用内自动更新

无论你使用的是 **安装版** 还是 **便携版**（x64 或 ARM64），后续发新版本时都**无需重新去 GitHub 手动下载**：

1. **自动检测**：每次打开软件约 4.5 秒后会在后台静默检查 GitHub Releases 最新版本；也可以随时点击左侧导航栏底部的 **「更新」** 按钮手动检查。
2. **发现新版本**：左下角「更新」按钮会亮起绿色圆点，右下角同步弹出轻提示；点开可查看当前版本类型（例如 `安装版 (ARM64)` 或 `便携版 (x64)`）与更新日志。
3. **一键原地升级**：
   - **安装版**：应用内显示下载进度条 → 自动校验 **Ed25519 签名** → 静默覆盖安装并自动重启。
   - **便携版**：应用内显示下载进度条 → 自动下载对应架构的 `-portable.zip` 并校验 **SHA-256 与 PE 架构头** → 原地热替换当前目录的 `PrismStudio.exe` 并自动重启，同级 **`data/` 数据目录原封不动保留**。

---

## 8. 推荐会话命名规范

为了让各 AI 工具窄侧栏、PrismStudio 会话库与 GitHub 归档目录保持清晰有序，建议按以下规范为会话命名：

> **`YYMMDD-模块或主题-vN`**（可选末尾加来源短码 `-agy` / `-cdx` / `-cc` / `-t3`）

- 示例：`261129-prism-workbench-v1-agy`、`261128-tundish-论文与工作台-v1-cdx`
- **日期放最前**：GitHub 文件夹内天然按时间顺序排列，且 6 位日期在窄侧栏不遮挡主题。
- **统一用 `-` 分隔，不用空格**：文件名与 URL 更干净。
- **接力递增 `v1 → v2 → v3`**：同一任务跨电脑或上下文满后接力时沿用起始日期、版本号 `+1`，历史记录自动聚在一起。

---

## 9. 数据存储与备份说明

| 运行模式 | 工作台配置与 PDF 批注 | AI 会话数据库、账号与快照备份 |
| :--- | :--- | :--- |
| **安装版 / 开发模式** | `%LOCALAPPDATA%\PrismStudio\data\` | `%LOCALAPPDATA%\ContextRestoration\` |
| **便携版**（同级存在 `data/`） | `<程序目录>\data\preferences.json` | `<程序目录>\data\conversations.db` 及同级 `backups/` |

---

## 10. 开发者发版流程

项目已内置 GitHub Actions 双架构自动编译与签名发版工作流 [`.github/workflows/release.yml`](../.github/workflows/release.yml)：

### 一次性配置（仅首次需要）
1. 将本机更新签名私钥复制到剪贴板（不回显到终端）：
   ```powershell
   Get-Content "$env:USERPROFILE\.tauri\prism-studio.key" -Raw | Set-Clipboard
   ```
2. 打开仓库 **Settings → Secrets and variables → Actions → New repository secret**：
   - Name：`TAURI_SIGNING_PRIVATE_KEY`
   - Secret：粘贴私钥并保存。

### 以后每次发布新版本（一条命令全自动）
```powershell
cd D:\huangjunjie\tools\prism-context-workspace\prism-workbench
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\release-tag.ps1 -Version 1.0.1 -Push
```
脚本会自动同步更新 `package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml` 的版本号、创建提交与 `v1.0.1` 标签并推送到 GitHub；随后 GitHub Actions 自动并行编译 **Windows x64** 与 **Windows ARM64** 的**安装版 + 便携版**、生成签名与统一 `latest.json` 并发布到 Releases，所有本地客户端打开后即可直接一键升级。
