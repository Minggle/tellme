<#
.SYNOPSIS
    Uninstall TellMe Windows Startup entries and stop running TellMe background processes.
#>
[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$startupDir = [Environment]::GetFolderPath('Startup')
$shortcutNames = @(
    'TellMe-Hub.lnk',
    'TellMe-Tray.lnk',
    'TellMe-NotifyWatcher.lnk',
    'TellMe.lnk'
)

foreach ($name in $shortcutNames) {
    $lnk = Join-Path $startupDir $name
    if (Test-Path -LiteralPath $lnk) {
        Remove-Item -LiteralPath $lnk -Force
        Write-Host "Removed Startup shortcut: $lnk"
    }
}

# Clean up any Run registry entries if present
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
if (Test-Path -LiteralPath $runKey) {
    $props = Get-ItemProperty -LiteralPath $runKey
    foreach ($p in $props.PSObject.Properties) {
        if ($p.Name -like 'TellMe*') {
            Remove-ItemProperty -LiteralPath $runKey -Name $p.Name -Force -ErrorAction SilentlyContinue
            Write-Host "Removed Registry Run value: $($p.Name)"
        }
    }
}

# Stop running TellMe processes (Native TellMe.exe, Tray, Notification Watcher, Hub)
try {
    Get-Process -Name 'TellMe' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
} catch {}
try {
    $procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue
    if ($null -eq $procs) {
        $procs = Get-WmiObject Win32_Process -ErrorAction SilentlyContinue
    }
    foreach ($proc in $procs) {
        $cmd = [string]$proc.CommandLine
        if (-not $cmd) { continue }
        if (
            ($cmd -match 'TellMeTray\.ps1') -or
            ($cmd -match 'win-notify-watcher\.ps1') -or
            ($cmd -match 'tellme[/\\]src[/\\]server\.mjs')
        ) {
            if ($proc.ProcessId -ne $PID) {
                Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
                Write-Host "Stopped process PID $($proc.ProcessId): $($proc.Name)"
            }
        }
    }
} catch {
    Write-Warning "Could not enumerate some background processes: $_"
}

Write-Host 'TellMe Windows startup entries and processes cleaned up.'
