<#
.SYNOPSIS
    Install TellMe Windows Startup shortcuts (Hub + Tray + Watcher, or Client-only).
.PARAMETER Mode
    'hub'    - Starts local TellMe Hub (node src/server.mjs), TellMeTray, and win-notify-watcher.
    'client' - Starts TellMeTray and win-notify-watcher only (e.g. connecting to Mac Hub over Tailscale).
.PARAMETER HubUrl
    Optional Hub URL to persist into ~/.tellme/config.json (e.g. http://100.114.173.27:3789).
.PARAMETER Token
    Optional shared TELLME_TOKEN to persist into ~/.tellme/config.json.
.PARAMETER NoStartNow
    Only create Startup shortcuts without launching immediately.
#>
[CmdletBinding()]
param(
    [ValidateSet('hub', 'client')]
    [string]$Mode = 'hub',
    [string]$HubUrl = '',
    [string]$Token = '',
    [switch]$NoStartNow
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$windowsDir = $PSScriptRoot
$repoDir = Split-Path -Parent $windowsDir
$vbsPath = Join-Path $windowsDir 'start-hidden.vbs'
$startupDir = [Environment]::GetFolderPath('Startup')

if (-not (Test-Path -LiteralPath $vbsPath)) {
    throw "Missing launcher: $vbsPath"
}

# Optionally update ~/.tellme/config.json when -HubUrl or -Token are provided
if (-not [string]::IsNullOrWhiteSpace($HubUrl) -or -not [string]::IsNullOrWhiteSpace($Token)) {
    $dataDir = if ($env:TELLME_DATA_DIR) { $env:TELLME_DATA_DIR } else { Join-Path $env:USERPROFILE '.tellme' }
    $configPath = if ($env:TELLME_CONFIG_PATH) { $env:TELLME_CONFIG_PATH } else { Join-Path $dataDir 'config.json' }
    if (-not (Test-Path -LiteralPath $dataDir)) {
        New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
    }

    $cfg = @{}
    if (Test-Path -LiteralPath $configPath) {
        try {
            $parsed = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
            foreach ($prop in $parsed.PSObject.Properties) {
                $cfg[$prop.Name] = $prop.Value
            }
        } catch {}
    }

    if (-not [string]::IsNullOrWhiteSpace($HubUrl)) {
        $cfg['hubUrl'] = $HubUrl.Trim().TrimEnd('/')
    }
    if (-not [string]::IsNullOrWhiteSpace($Token)) {
        $cfg['token'] = $Token.Trim()
    }

    $jsonOut = $cfg | ConvertTo-Json -Depth 6
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($configPath, $jsonOut, $utf8NoBom)
    Write-Host "Updated config: $configPath"
}

$wsh = New-Object -ComObject WScript.Shell

function New-StartupShortcut {
    param(
        [string]$ShortcutName,
        [string]$TargetArg,
        [string]$Description
    )
    $lnkPath = Join-Path $startupDir $ShortcutName
    $shortcut = $wsh.CreateShortcut($lnkPath)
    $shortcut.TargetPath = "$env:WINDIR\System32\wscript.exe"
    $shortcut.Arguments = "//B `"$vbsPath`" $TargetArg"
    $shortcut.WorkingDirectory = $repoDir
    $shortcut.Description = $Description
    $shortcut.WindowStyle = 7
    $shortcut.Save()
    Write-Host "Installed Startup shortcut: $lnkPath"
}

$hubShortcut = Join-Path $startupDir 'TellMe-Hub.lnk'
if ($Mode -eq 'hub') {
    New-StartupShortcut -ShortcutName 'TellMe-Hub.lnk' -TargetArg 'hub' -Description 'TellMe Hub Background Server'
} else {
    if (Test-Path -LiteralPath $hubShortcut) {
        Remove-Item -LiteralPath $hubShortcut -Force
        Write-Host "Removed Hub shortcut for client mode: $hubShortcut"
    }
}

New-StartupShortcut -ShortcutName 'TellMe-Tray.lnk' -TargetArg 'tray' -Description 'TellMe System Tray'
New-StartupShortcut -ShortcutName 'TellMe-NotifyWatcher.lnk' -TargetArg 'watcher' -Description 'TellMe Windows Notification Watcher'

if (-not $NoStartNow) {
    $launchTarget = if ($Mode -eq 'hub') { 'all' } else { 'client' }
    Start-Process -FilePath "$env:WINDIR\System32\wscript.exe" -ArgumentList "//B `"$vbsPath`" $launchTarget" -WorkingDirectory $repoDir
    Write-Host "Launched TellMe ($Mode mode) in background."
}
