@echo off
setlocal
cd /d "%~dp0"

if not exist "%~dp0node_modules" (
    echo [Error] node_modules not found. Please run npm install first.
    pause
    exit /b 1
)

start "PrismStudio Dev Hot Reload" powershell.exe -NoExit -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\run.ps1"
exit /b 0
