# 棱镜工坊 PrismStudio

**棱镜工坊 PrismStudio** 是一款基于 **Tauri v2 + React 18 + TypeScript + Tailwind CSS + Rust** 构建的 Windows 一体化桌面工作台（原生支持 **Windows x64** 与 **Windows ARM64**），融合多工作空间代码与科研文档环境以及内置 **Context Vault（Codex / Antigravity / Claude Code / T3 Code）**，全部跨模块联动均在进程内 0ms 直通。

📖 **完整使用教程与快捷键速查请阅读：[操作手册（docs/USER_MANUAL.md）](./docs/USER_MANUAL.md)**

📦 **安装包与便携版下载：[GitHub Releases](https://github.com/shu-huangjunjie/prism-studio/releases)**

---

## 核心特性

- **多工作空间 & 实时目录同步**：支持 `Alt+1..9` 多工作空间 0ms 秒切、单空间并列挂载多个工程目录、大型目录首帧秒开与按需懒加载，以及基于 Windows 原生 `ReadDirectoryChangesW` 的实时目录自动刷新。
- **科研文档与多语言代码运行**：内置 Python / JS / TS / PowerShell / Batch / Rust 编辑与 `F5` 一键运行、Markdown（KaTeX / Mermaid）、PDF 批注与转 Markdown、图片灯箱缩放，以及 PPT / Word / Excel / CAD 文件原生 `ShellExecuteW` 一键系统打开。
- **AI 会话库（Context Vault）**：一键聚合扫描 **Codex / Antigravity / Claude Code / T3 Code** 全量会话，支持 FTS5 秒级全文检索、Codex 索引快照保护、按 `workspaces/<harness>/<工作文件夹>/*.md` 与 `database/` 结构一键推送到私有 GitHub 仓库、单条 Markdown 接力复制及换机无损还原。
- **技能 / MCP / 账号额度统一管理**：跨客户端管理 Skills、MCP 服务器与多账号登录/切换/实时额度监控，支持 `Ctrl+L` 快捷启动外部工具。
- **安装版 & 便携版全支持应用内自动更新**：支持从 GitHub Releases 自动检测对应架构（x64 / ARM64）新版本；安装版通过 Ed25519 验签静默升级，便携版通过 SHA-256 + PE 架构校验原地热替换 `PrismStudio.exe` 并保留 `data/` 目录。

---

## 快速安装

前往 [GitHub Releases](https://github.com/shu-huangjunjie/prism-studio/releases) 按你的电脑架构选择：

- **Windows x64**：`PrismStudio-<版本>-Windows-x64-setup.exe`（安装版）或 `PrismStudio-<版本>-Windows-x64-portable.zip`（便携版）
- **Windows ARM64**：`PrismStudio-<版本>-Windows-arm64-setup.exe`（安装版）或 `PrismStudio-<版本>-Windows-arm64-portable.zip`（便携版）

---

## 数据目录说明

- **安装版 / 开发模式**：自动使用 `%LOCALAPPDATA%\PrismStudio\data` 与 `%LOCALAPPDATA%\ContextRestoration`，升级不丢失任何数据。
- **便携版**：当 `PrismStudio.exe` 同级存在 `data/` 目录时自动启用便携模式，全部配置与数据库存放在同级 `data/` 中。

---

## 本地开发与双架构发布

```powershell
# 开发启动（全量热重载）
.\开发启动-全量热重载.bat

# 开发启动（仅前端热更新）
.\开发启动-仅前端热更新.bat

# 本地一键编译签名 Windows x64 + ARM64 安装版与便携版（产出到 releases\installers\<ver> 与 releases\portable）
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\build_installers.ps1

# 同步版本号并推 tag 触发 GitHub Actions 自动编译双架构发版
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\release-tag.ps1 -Version 1.0.1 -Push
```

---

## 前身项目与历史归档

**PrismStudio** 由以下两个独立前身项目彻底重构融合而成，原仓库均已在 GitHub 归档（Read-only Archive）供历史参考，后续所有新功能与版本更新均统一维护在本仓库：

- [shu-huangjunjie/md-pdf-viewer](https://github.com/shu-huangjunjie/md-pdf-viewer)（已归档）：原棱镜工坊多语言代码与 Markdown / LaTeX / PDF 科研文档工作台
- [shu-huangjunjie/ai-session-tools](https://github.com/shu-huangjunjie/ai-session-tools)（已归档）：原 Context Vault 本地 AI 会话管理、恢复、备份与导出工具

