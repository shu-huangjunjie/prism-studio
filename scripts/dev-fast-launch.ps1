$ErrorActionPreference = 'Stop'

$userPath = [System.Environment]::GetEnvironmentVariable('Path', 'User')
$sysPath = [System.Environment]::GetEnvironmentVariable('Path', 'Machine')
$extraPaths = @(
    'D:\huangjunjie\.env\web_node',
    'C:\Program Files\nodejs',
    "$env:LOCALAPPDATA\Programs\nodejs",
    "$env:USERPROFILE\.cargo\bin"
) | Where-Object { Test-Path -LiteralPath $_ }
$env:Path = "$($extraPaths -join ';');$userPath;$sysPath;$env:Path"

$root = Split-Path -Parent $PSScriptRoot
$targetDir = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { Join-Path $root 'src-tauri\target' }
$exe = Join-Path $targetDir 'debug\prism-studio.exe'

if (-not (Test-Path -LiteralPath $exe)) {
    Write-Error "未找到预编译开发端: $exe"
    exit 1
}

function Test-PortListening([string]$HostName, [int]$Port) {
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $iar = $client.BeginConnect($HostName, $Port, $null, $null)
        if (-not $iar.AsyncWaitHandle.WaitOne(80, $false)) {
            return $false
        }
        $client.EndConnect($iar)
        return $true
    } catch {
        return $false
    } finally {
        $client.Dispose()
    }
}

$env:PRISM_STUDIO_SKIP_SINGLE_INSTANCE = '1'
$viteProc = $null

try {
    if (-not (Test-PortListening '127.0.0.1' 28460)) {
        $viteProc = Start-Process -FilePath 'cmd.exe' `
            -ArgumentList '/c', 'npm.cmd run dev' `
            -WorkingDirectory $root `
            -NoNewWindow `
            -PassThru

        $deadline = (Get-Date).AddSeconds(25)
        $ready = $false
        while ((Get-Date) -lt $deadline) {
            if ($viteProc.HasExited) {
                throw "Vite 前端开发服务提前退出，退出码: $($viteProc.ExitCode)"
            }
            if (Test-PortListening '127.0.0.1' 28460) {
                $ready = $true
                break
            }
            Start-Sleep -Milliseconds 100
        }
        if (-not $ready) {
            throw '等待 Vite 开发服务 (http://127.0.0.1:28460) 超时。'
        }
    } else {
        Write-Host '[提示] 检测到 127.0.0.1:28460 已在运行，直接复用当前前端服务。'
    }

    Write-Host "[启动] 正在打开开发窗口 ($exe)..."
    $appProc = Start-Process -FilePath $exe `
        -WorkingDirectory (Join-Path $root 'src-tauri') `
        -PassThru
    Wait-Process -Id $appProc.Id
    if ($appProc.ExitCode -ne 0) {
        exit $appProc.ExitCode
    }
} finally {
    if ($null -ne $viteProc -and -not $viteProc.HasExited) {
        cmd /c "taskkill /PID $($viteProc.Id) /T /F >nul 2>&1"
    }
}
