@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
title PrismStudio - 开发模式 (仅前端热更新)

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
set "DEV_EXE=%TARGET_DIR%\debug\prism-studio.exe"

echo ==================================================
echo   PrismStudio Workbench - Fast Frontend HMR
echo   - Backend EXE : %DEV_EXE%
echo   - Mode        : Skip Cargo, instant Vite HMR
echo   - Dev URL     : http://127.0.0.1:28460
echo ==================================================
echo.

if not exist "%DEV_EXE%" (
    echo [提示] 首次运行需构建一次 Debug 后端，后续将跳过 Cargo 秒开...
    call npm.cmd run tauri -- dev --no-watch -c src-tauri/tauri.dev.conf.json
) else (
    powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\dev-fast-launch.ps1"
)

if errorlevel 1 (
    echo.
    echo [错误] 启动失败或进程异常退出，退出码: %errorlevel%
    pause
    exit /b %errorlevel%
)
