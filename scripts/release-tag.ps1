# Sync version across package.json, src-tauri/tauri.conf.json, and src-tauri/Cargo.toml,
# then optionally commit and create git tag `v<version>` to trigger GitHub Actions release.
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\release-tag.ps1 -Version 1.0.1
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\release-tag.ps1 -Version 1.0.1 -Push
param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$')]
    [string]$Version,
    [switch]$NoCommit,
    [switch]$Push
)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$utf8NoBom = [Text.UTF8Encoding]::new($false)

Push-Location $projectRoot
try {
    # 1. package.json
    $pkgPath = Join-Path $projectRoot 'package.json'
    $pkgRaw = [IO.File]::ReadAllText($pkgPath, $utf8NoBom)
    $pkgUpdated = [regex]::Replace($pkgRaw, '("version"\s*:\s*")[^"]+(")', "`${1}$Version`${2}", 1)
    [IO.File]::WriteAllText($pkgPath, $pkgUpdated, $utf8NoBom)

    # 2. src-tauri/tauri.conf.json
    $tauriPath = Join-Path $projectRoot 'src-tauri\tauri.conf.json'
    $tauriRaw = [IO.File]::ReadAllText($tauriPath, $utf8NoBom)
    $tauriUpdated = [regex]::Replace($tauriRaw, '("version"\s*:\s*")[^"]+(")', "`${1}$Version`${2}", 1)
    [IO.File]::WriteAllText($tauriPath, $tauriUpdated, $utf8NoBom)

    # 3. src-tauri/Cargo.toml
    $cargoPath = Join-Path $projectRoot 'src-tauri\Cargo.toml'
    $cargoRaw = [IO.File]::ReadAllText($cargoPath, $utf8NoBom)
    $cargoUpdated = [regex]::Replace($cargoRaw, '(?m)^(version\s*=\s*")[^"]+(")', "`${1}$Version`${2}", 1)
    [IO.File]::WriteAllText($cargoPath, $cargoUpdated, $utf8NoBom)

    Write-Host "[OK] Updated version to $Version in package.json, tauri.conf.json, Cargo.toml" -ForegroundColor Green

    if (-not $NoCommit) {
        $tag = "v$Version"
        git add package.json src-tauri/tauri.conf.json src-tauri/Cargo.toml
        if ($LASTEXITCODE -ne 0) { throw "git add failed" }
        git commit -m "release: $tag"
        if ($LASTEXITCODE -ne 0) { throw "git commit failed" }
        git tag -a $tag -m "Release $tag"
        if ($LASTEXITCODE -ne 0) { throw "git tag failed" }
        Write-Host "[OK] Created commit and tag $tag" -ForegroundColor Green

        if ($Push) {
            git push origin HEAD
            if ($LASTEXITCODE -ne 0) { throw "git push branch failed" }
            git push origin $tag
            if ($LASTEXITCODE -ne 0) { throw "git push tag failed" }
            Write-Host "[OK] Pushed $tag — GitHub Actions is now building Windows x64 & ARM64!" -ForegroundColor Cyan
        } else {
            Write-Host "Next step to trigger dual-arch release:" -ForegroundColor Yellow
            Write-Host "  git push origin main --follow-tags" -ForegroundColor White
        }
    }
} finally {
    Pop-Location
}
