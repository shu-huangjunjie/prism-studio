# Build native Windows x64 / ARM64 signed NSIS installers AND portable builds for PrismStudio.
param(
    [ValidateSet('x64', 'arm64')]
    [string[]]$Architecture = @('x64', 'arm64'),
    [string]$Arm64ToolchainRoot = '',
    [string]$NpmCliPath = '',
    [string]$RepoSlug = 'shu-huangjunjie/prism-studio',
    [switch]$SkipFrontendBuild,
    [switch]$AllowUnsigned
)

$ErrorActionPreference = 'Stop'

# Preserve CI-injected toolchains (setup-node / dtolnay/rust-toolchain) ahead of system PATH.
if ($env:GITHUB_ACTIONS -ne 'true') {
    $userPath = [System.Environment]::GetEnvironmentVariable('Path', 'User')
    $sysPath = [System.Environment]::GetEnvironmentVariable('Path', 'Machine')
    $extraPaths = @(
        'D:\huangjunjie\.env\web_node',
        'C:\Program Files\nodejs',
        "$env:LOCALAPPDATA\Programs\nodejs",
        "$env:USERPROFILE\.cargo\bin"
    ) | Where-Object { Test-Path -LiteralPath $_ }
    $env:Path = "$($extraPaths -join ';');$env:Path;$userPath;$sysPath"
}

$projectRoot = Split-Path -Parent $PSScriptRoot
$version = (Get-Content -LiteralPath (Join-Path $projectRoot 'package.json') -Encoding UTF8 -Raw | ConvertFrom-Json).version
$outputDir = Join-Path $projectRoot "releases\installers\$version"
$portableBaseDir = Join-Path $projectRoot 'releases\portable'
$targetRoot = if ($env:CARGO_TARGET_DIR) { [IO.Path]::GetFullPath($env:CARGO_TARGET_DIR) } else { Join-Path $projectRoot 'src-tauri\target' }
$cli = Join-Path $projectRoot 'node_modules\@tauri-apps\cli\tauri.js'

# Auto-locate local updater signing key if env vars were not explicitly set.
if (-not $env:TAURI_SIGNING_PRIVATE_KEY) {
    $defaultKey = if ($env:TAURI_SIGNING_PRIVATE_KEY_PATH) {
        $env:TAURI_SIGNING_PRIVATE_KEY_PATH
    } else {
        Join-Path $env:USERPROFILE '.tauri\prism-studio.key'
    }
    if (Test-Path -LiteralPath $defaultKey) {
        $env:TAURI_SIGNING_PRIVATE_KEY = $defaultKey
        if ($null -eq $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD) {
            $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = ''
        }
        Write-Host "Using local Tauri updater signing key: $defaultKey" -ForegroundColor Cyan
    }
}
$hasSigningKey = [bool]($env:TAURI_SIGNING_PRIVATE_KEY)
if (-not $hasSigningKey -and -not $AllowUnsigned) {
    throw "Missing TAURI_SIGNING_PRIVATE_KEY. Pass -AllowUnsigned for unsigned local test builds."
}

function Invoke-Npm([string[]]$Arguments) {
    if ($NpmCliPath) { & node $NpmCliPath @Arguments }
    else { & npm.cmd @Arguments }
    if ($LASTEXITCODE -ne 0) { throw "npm failed: $($Arguments -join ' ')" }
}

function Get-PeMachine([string]$Path) {
    $stream = [IO.File]::OpenRead($Path)
    $reader = [IO.BinaryReader]::new($stream)
    try {
        if ($reader.ReadUInt16() -ne 0x5a4d) { throw "Not an executable: $Path" }
        $stream.Position = 0x3c
        $peOffset = $reader.ReadInt32()
        $stream.Position = $peOffset
        if ($reader.ReadUInt32() -ne 0x4550) { throw "Missing PE header: $Path" }
        return $reader.ReadUInt16()
    } finally { $reader.Dispose(); $stream.Dispose() }
}

function New-PortableZip([string]$SourceDir, [string]$ZipPath) {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    if (Test-Path -LiteralPath $ZipPath) {
        Remove-Item -LiteralPath $ZipPath -Force
    }
    [System.IO.Compression.ZipFile]::CreateFromDirectory(
        $SourceDir,
        $ZipPath,
        [System.IO.Compression.CompressionLevel]::Optimal,
        $false
    )
}

Push-Location $projectRoot
try {
    if (-not (Test-Path -LiteralPath $cli)) { Invoke-Npm @('install', '--no-audit', '--no-fund') }
    $cmapsSrc = Join-Path $projectRoot 'node_modules\pdfjs-dist\cmaps'
    $cmapsDst = Join-Path $projectRoot 'public\pdfjs\cmaps'
    $fontsSrc = Join-Path $projectRoot 'node_modules\pdfjs-dist\standard_fonts'
    $fontsDst = Join-Path $projectRoot 'public\pdfjs\standard_fonts'
    if ((Test-Path -LiteralPath $cmapsSrc) -and -not (Test-Path -LiteralPath $cmapsDst)) {
        New-Item -ItemType Directory -Force -Path $cmapsDst, $fontsDst | Out-Null
        Copy-Item (Join-Path $cmapsSrc '*') $cmapsDst -Force
        Copy-Item (Join-Path $fontsSrc '*') $fontsDst -Force
    }
    if (-not $SkipFrontendBuild) { Invoke-Npm @('run', 'build') }
    if (-not (Test-Path -LiteralPath (Join-Path $projectRoot 'dist\index.html'))) { throw 'Frontend assets are missing.' }
    New-Item -ItemType Directory -Path $outputDir -Force | Out-Null
    New-Item -ItemType Directory -Path $portableBaseDir -Force | Out-Null

    $overrideObj = @{ build = @{ beforeBuildCommand = '' } }
    if (-not $hasSigningKey) {
        $overrideObj['bundle'] = @{ createUpdaterArtifacts = $false }
    }
    $overridePath = Join-Path $projectRoot 'releases\build-config\installer-skip-frontend.json'
    New-Item -ItemType Directory -Path (Split-Path -Parent $overridePath) -Force | Out-Null
    [IO.File]::WriteAllText($overridePath, ($overrideObj | ConvertTo-Json -Depth 5 -Compress), [Text.UTF8Encoding]::new($false))

    $utf8NoBom = [Text.UTF8Encoding]::new($false)

    foreach ($arch in ($Architecture | Select-Object -Unique)) {
        $target = if ($arch -eq 'x64') { 'x86_64-pc-windows-msvc' } else { 'aarch64-pc-windows-msvc' }
        $prevPref = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        & rustup target add $target
        $rustupExit = $LASTEXITCODE
        $ErrorActionPreference = $prevPref
        if ($rustupExit -ne 0) { throw "Cannot install Rust target $target" }

        & node $cli build --ci --target $target --bundles nsis --config src-tauri/tauri.installer.conf.json --config $overridePath
        if ($LASTEXITCODE -ne 0) { throw "Installer build failed for $arch" }

        $buildRoot = Join-Path $targetRoot "$target\release"
        $binary = Join-Path $buildRoot 'prism-studio.exe'
        $expectedMachine = if ($arch -eq 'x64') { 0x8664 } else { 0xaa64 }
        if ((Get-PeMachine $binary) -ne $expectedMachine) { throw "Wrong application architecture for $arch" }
        $binaryVersion = (Get-Item -LiteralPath $binary).VersionInfo.ProductVersion
        if ($binaryVersion -notlike "$version*") { throw "Binary version $binaryVersion does not match $version" }

        # 1. Copy signed NSIS Installer (+ .sig)
        $nsisDir = Join-Path $buildRoot 'bundle\nsis'
        $installers = @(Get-ChildItem -LiteralPath $nsisDir -Filter "*_$($version)_$($arch)-setup.exe")
        if ($installers.Count -ne 1) { throw "Expected one $arch installer, found $($installers.Count) in $nsisDir" }

        $destination = Join-Path $outputDir "PrismStudio-$version-Windows-$arch-setup.exe"
        Copy-Item -LiteralPath $installers[0].FullName -Destination $destination -Force
        Write-Output "Built and verified installer: $destination"

        if ($hasSigningKey) {
            $sigSource = "$($installers[0].FullName).sig"
            if (-not (Test-Path -LiteralPath $sigSource)) {
                throw "Expected updater signature file missing: $sigSource"
            }
            Copy-Item -LiteralPath $sigSource -Destination "$destination.sig" -Force
            Write-Output "Copied updater signature: $destination.sig"
        }

        # 2. Assemble Portable Edition folder (PrismStudio.exe + ./data/) AND clean portable ZIP
        $portableArchDir = Join-Path $portableBaseDir $arch
        $portableDataDir = Join-Path $portableArchDir 'data'
        New-Item -ItemType Directory -Path $portableDataDir -Force | Out-Null
        Copy-Item -LiteralPath $binary -Destination (Join-Path $portableArchDir 'PrismStudio.exe') -Force

        $portableReadme = @"
棱镜工坊 PrismStudio v$version（Windows $($arch.ToUpper()) 便携版）
========================================================
1. 双击 PrismStudio.exe 即可免安装直接运行。
2. 同级 data/ 文件夹用于保存所有工作台配置、AI 会话数据库与日志；移动整个文件夹即可带走全部数据。
3. 支持应用内自动更新：当 GitHub Releases 发布新版本后，点击左侧底部的「更新」按钮即可自动下载对应架构（$($arch.ToUpper())）便携包、校验 SHA-256 并原地替换 PrismStudio.exe 重启，data/ 数据完全保留。
"@
        [IO.File]::WriteAllText((Join-Path $portableArchDir 'README-便携说明.txt'), $portableReadme, $utf8NoBom)

        # Build clean distribution staging folder so the ZIP never packs user runtime data
        $stageDir = Join-Path $projectRoot "releases\build-config\portable-stage-$arch"
        if (Test-Path -LiteralPath $stageDir) { Remove-Item -LiteralPath $stageDir -Recurse -Force }
        New-Item -ItemType Directory -Path (Join-Path $stageDir 'data') -Force | Out-Null
        Copy-Item -LiteralPath $binary -Destination (Join-Path $stageDir 'PrismStudio.exe') -Force
        [IO.File]::WriteAllText((Join-Path $stageDir 'README-便携说明.txt'), $portableReadme, $utf8NoBom)
        [IO.File]::WriteAllText((Join-Path $stageDir 'data\.keep'), "Keep this directory next to PrismStudio.exe to enable Portable mode.`n", $utf8NoBom)

        $portableZip = Join-Path $outputDir "PrismStudio-$version-Windows-$arch-portable.zip"
        New-PortableZip -SourceDir $stageDir -ZipPath $portableZip
        Remove-Item -LiteralPath $stageDir -Recurse -Force
        Write-Output "Built and verified portable folder: $portableArchDir"
        Write-Output "Built and verified portable ZIP:    $portableZip"
    }

    if ($hasSigningKey) {
        & node (Join-Path $projectRoot 'scripts\generate-latest-json.mjs') `
            --version $version `
            --tag "v$version" `
            --repo $RepoSlug `
            --dir $outputDir
        if ($LASTEXITCODE -ne 0) { throw "Failed to generate latest.json" }
    } else {
        $checksums = Get-ChildItem -LiteralPath $outputDir -Include "PrismStudio-$version-Windows-*-setup.exe","PrismStudio-$version-Windows-*-portable.zip" -File |
            Sort-Object Name | ForEach-Object { '{0}  {1}' -f (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant(), $_.Name }
        [IO.File]::WriteAllLines((Join-Path $outputDir "SHA256SUMS-$version.txt"), [string[]]$checksums, $utf8NoBom)
    }
} finally { Pop-Location }
