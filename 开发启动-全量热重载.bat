@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
title PrismStudio - 开发模式 (全量热重载)

if not exist "%~dp0node_modules" (
    echo [错误] 未检测到 node_modules，请先在此目录运行 npm install
    pause
    exit /b 1
)

if exist "D:\huangjunjie\.env\web_node" set "PATH=D:\huangjunjie\.env\web_node;%PATH%"
if exist "%USERPROFILE%\.cargo\bin" set "PATH=%USERPROFILE%\.cargo\bin;%PATH%"

if defined CARGO_TARGET_DIR (
    set "TARGET_DIR=%CARGO_TARGET_DIR%"
) else if /i "%~d0"=="D:" (
    set "TARGET_DIR=%~dp0src-tauri\target"
) else if /i "%~d0"=="C:" (
    set "TARGET_DIR=%~dp0src-tauri\target"
) else if exist "D:\" (
    set "CARGO_TARGET_DIR=D:\.cargo-target\prism-workbench"
    set "TARGET_DIR=D:\.cargo-target\prism-workbench"
) else (
    set "CARGO_TARGET_DIR=%LOCALAPPDATA%\prism-workbench-target"
    set "TARGET_DIR=%LOCALAPPDATA%\prism-workbench-target"
)
set "RUSTUP_TOOLCHAIN=stable-x86_64-pc-windows-msvc"
set "PRISM_STUDIO_SKIP_SINGLE_INSTANCE=1"

echo ==================================================
echo   PrismStudio Workbench - Full Hot Reload
echo   - Cargo cache : %TARGET_DIR%
echo   - Frontend    : src/ auto HMR (instant)
echo   - Backend     : src-tauri/ auto incremental build
echo   - Dev URL     : http://127.0.0.1:28460
echo ==================================================
echo.

call npm.cmd run tauri -- dev -c src-tauri/tauri.dev.conf.json
if errorlevel 1 (
    echo.
    echo [错误] 启动失败或进程异常退出，退出码: %errorlevel%
    pause
    exit /b %errorlevel%
)
