# 棱镜工坊 PrismStudio（一体化工作台 · 内置 Context Vault）

基于 **Tauri v2 + React 18 + TypeScript + Tailwind CSS + Rust** 将原 `PrismStudio (md-pdf-viewer)` 与 `Context Vault (ai-session-tools)` 彻底合并为单一桌面应用，移除所有跨进程 TCP/CLI 桥接，所有联动全部在进程内 **0ms 直通**。

## 核心模块（左侧一级导航栏）

1. **工作台（默认首页）**：多工作空间 0ms 秒切、并列多目录挂载、多语言代码编辑与一键运行（Python / JS / TS / PowerShell / Rust）、Markdown（KaTeX / Mermaid / 代码运行）、PDF 科研批注与 PDF 转 Markdown、侧栏「AI 会话」直查内置 SQLite 会话库。
2. **AI 会话**：统一管理、检索（FTS5）、恢复、发布与交接 **Codex / Antigravity / Claude / T3 Code** 会话；点击 `file:///...#L42`、代码块「棱镜运行 / 送入棱镜」、会话精排研读或项目文件夹，0ms 切换至工作台对应位置。
3. **技能（Skills）**：统一管理 Claude / Codex / Antigravity 技能库与目录联接。
4. **MCP**：统一管理三大客户端 MCP 服务器配置并自动备份。
5. **账号（Accounts）**：多账号切换、OAuth / 中转管理与额度监控。
6. **快捷启动（`Ctrl+L`）**、中/英双语切换、全应用统一深/浅（及工作台护眼）主题。

## 数据目录兼容（零数据迁移损耗）

- **标准 / 开发模式**：直接复用你本机已有的 `%LOCALAPPDATA%\PrismStudio\data`（工作区偏好与 PDF 批注）与 `%LOCALAPPDATA%\ContextRestoration`（AI 会话数据库、账号与备份），无需手动迁移。
- **便携模式**：若可执行文件同级存在 `./data` 目录，两套数据自动统一存放在 `./data` 中，可整体拷贝至任意 Windows 电脑运行。

## 开发与 x64 发布

```powershell
# 开发启动（全量热重载，首次自动编译 Rust 调试后端）
.\开发启动-全量热重载.bat

# 开发启动（仅前端热更新，跳过 Cargo 秒开）
.\开发启动-仅前端热更新.bat

# 构建 Windows x64 桌面版与便携版 EXE（输出到 releases\desktop 与 releases\portable）
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\build.ps1

# 打包 Windows x64 NSIS 安装包（也支持 -Architecture x64,arm64）
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\build_installers.ps1 -Architecture x64
```
