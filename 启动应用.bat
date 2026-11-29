@echo off
chcp 65001 >nul
cd /d "%~dp0"
title PrismStudio

if exist "%~dp0releases\desktop\PrismStudio.exe" (
    start "" "%~dp0releases\desktop\PrismStudio.exe" %*
    exit
)

if exist "%~dp0releases\portable\PrismStudio.exe" (
    start "" "%~dp0releases\portable\PrismStudio.exe" %*
    exit
)

echo [错误] 未找到 releases\desktop\PrismStudio.exe，请先运行 .\scripts\build.ps1 编译发布版，或双击「开发启动-全量热重载.bat」。
pause
