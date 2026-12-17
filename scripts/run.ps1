# Development runner for unified PrismStudio (TS + Rust)
# Run with: .\scripts\run.ps1
# Directly invokes node.exe (no cmd.exe / npm.cmd wrappers) so Windows CTRL_C_EVENT
# during Rust hot-reload NEVER triggers "Terminate batch job (Y/N)?".

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

try {
    $userPath = [System.Environment]::GetEnvironmentVariable("Path", "User")
    $sysPath = [System.Environment]::GetEnvironmentVariable("Path", "Machine")
    $extraPaths = @(
        "D:\huangjunjie\.env\web_node",
        "C:\Program Files\nodejs",
        "$env:LOCALAPPDATA\Programs\nodejs",
        "$env:USERPROFILE\.cargo\bin"
    ) | Where-Object { Test-Path -LiteralPath $_ }
    $env:Path = "$($extraPaths -join ';');$userPath;$sysPath;$env:Path"
    $env:RUSTUP_TOOLCHAIN = "stable-x86_64-pc-windows-msvc"
    $env:PRISM_STUDIO_SKIP_SINGLE_INSTANCE = "1"

    $ProjectRoot = Split-Path -Parent $PSScriptRoot
    Set-Location $ProjectRoot

    . (Join-Path $PSScriptRoot "ports.ps1")
    $AppPort = Get-SafeAppPort 28460
    $env:VITE_PORT = $AppPort.ToString()

    if (-not (Test-Path "node_modules")) {
        Write-Host "[1/2] 首次运行，正在安装前端依赖..." -ForegroundColor Cyan
        & npm.cmd install --no-audit --no-fund
    }

    $NodeExe = (Get-Command node.exe -ErrorAction Stop).Source
    $TauriCli = Join-Path $ProjectRoot "node_modules\@tauri-apps\cli\tauri.js"
    $ViteBin = Join-Path $ProjectRoot "node_modules\vite\bin\vite.js"

    if ((Get-Command cargo -ErrorAction SilentlyContinue) -and (Test-Path -LiteralPath $TauriCli)) {
        Write-Host "==================================================" -ForegroundColor DarkCyan
        Write-Host "  PrismStudio Workbench - Full Hot Reload (PS)" -ForegroundColor Cyan
        Write-Host "  - Frontend : src/ auto HMR (instant)"
        Write-Host "  - Backend  : src-tauri/ auto incremental build"
        Write-Host "  - Dev URL  : http://127.0.0.1:$AppPort"
        Write-Host "  - Shell    : Direct Node (no cmd.exe Y/N trap)"
        Write-Host "==================================================" -ForegroundColor DarkCyan
        Write-Host ""

        $DevConfigPath = Join-Path $env:TEMP ("prism-workbench-dev-" + [guid]::NewGuid().ToString("N") + ".json")
        $DevOverride = @{
            identifier = "com.huangjunjie.prismstudio.dev"
            build = @{
                beforeDevCommand = "node node_modules/vite/bin/vite.js"
                devUrl = "http://127.0.0.1:$AppPort"
            }
        } | ConvertTo-Json -Depth 4
        [IO.File]::WriteAllText($DevConfigPath, $DevOverride, [Text.UTF8Encoding]::new($false))
        try {
            & $NodeExe $TauriCli dev --config $DevConfigPath
        } finally {
            if (Test-Path $DevConfigPath) { Remove-Item $DevConfigPath -Force }
        }
    } else {
        Write-Host "[2/2] 未检测到 Cargo，启动纯浏览器预览模式..." -ForegroundColor Yellow
        & $NodeExe $ViteBin
    }
} catch {
    Write-Host ""
    Write-Host "[启动失败] $($_.Exception.Message)" -ForegroundColor Red
    Write-Host $_.ScriptStackTrace -ForegroundColor DarkGray
    exit 1
}
