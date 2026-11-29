@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
title PrismStudio - 浏览器预览 (Mock)

if not exist "%~dp0node_modules" (
    echo [错误] 未检测到 node_modules，请先在此目录运行 npm install
    pause
    exit /b 1
)

if exist "D:\huangjunjie\.env\web_node" set "PATH=D:\huangjunjie\.env\web_node;%PATH%"

echo ==================================================
echo   PrismStudio 浏览器预览模式 (Mock)
echo   * 仅启动 Vite 前端: http://127.0.0.1:28460
echo ==================================================
echo.

start "" /b cmd /c "timeout /t 2 /nobreak >nul && start http://127.0.0.1:28460"
call npm.cmd run dev
if errorlevel 1 (
    echo.
    echo [错误] 启动失败或进程异常退出，退出码: %errorlevel%
    pause
    exit /b %errorlevel%
)
