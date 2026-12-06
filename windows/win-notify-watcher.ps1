<#
.SYNOPSIS
    TellMe Windows Notification Watcher for ChatGPT Desktop (PowerShell 5.1+)
.DESCRIPTION
    Uses WinRT Windows.UI.Notifications.Management.UserNotificationListener to watch
    Toast notifications from ChatGPT Desktop and report them to TellMe Hub (/api/events).
    Must run under Windows PowerShell 5.1 (powershell.exe).
#>
[CmdletBinding()]
param(
    [string]$HubUrl = '',
    [string]$Token = '',
    [int]$PollMs = 2000
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Get-TellMeConfig {
    param([string]$OverrideUrl, [string]$OverrideToken)

    $dataDir = if ($env:TELLME_DATA_DIR) { $env:TELLME_DATA_DIR } else { Join-Path $env:USERPROFILE '.tellme' }
    $configPath = if ($env:TELLME_CONFIG_PATH) { $env:TELLME_CONFIG_PATH } else { Join-Path $dataDir 'config.json' }

    $cfgUrl = 'http://127.0.0.1:3789'
    $cfgToken = ''
    $hostAlias = $env:COMPUTERNAME

    if (Test-Path -LiteralPath $configPath) {
        try {
            $json = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($json.PSObject.Properties['hubUrl'] -and -not [string]::IsNullOrWhiteSpace($json.hubUrl)) {
                $cfgUrl = [string]$json.hubUrl
            }
            if ($json.PSObject.Properties['token'] -and $null -ne $json.token) {
                $cfgToken = [string]$json.token
            }
            if ($json.PSObject.Properties['hostAlias'] -and -not [string]::IsNullOrWhiteSpace($json.hostAlias)) {
                $hostAlias = [string]$json.hostAlias
            }
        } catch {}
    }

    if ($env:TELLME_URL) { $cfgUrl = $env:TELLME_URL }
    elseif ($env:TELLME_HUB_URL) { $cfgUrl = $env:TELLME_HUB_URL }
    if ($null -ne $env:TELLME_TOKEN -and $env:TELLME_TOKEN -ne '') { $cfgToken = $env:TELLME_TOKEN }
    if ($env:TELLME_HOST_ALIAS) { $hostAlias = $env:TELLME_HOST_ALIAS }

    if (-not [string]::IsNullOrWhiteSpace($OverrideUrl)) { $cfgUrl = $OverrideUrl }
    if (-not [string]::IsNullOrWhiteSpace($OverrideToken)) { $cfgToken = $OverrideToken }

    return @{
        HubUrl    = $cfgUrl.Trim().TrimEnd('/')
        Token     = $cfgToken.Trim()
        HostAlias = $hostAlias
    }
}

function Wait-WinRtAsync {
    param(
        $AsyncOp,
        [int]$TimeoutMs = 5000
    )
    $elapsed = 0
    $startedStatus = [Windows.Foundation.AsyncStatus]::Started
    while ($AsyncOp.Status -eq $startedStatus) {
        if ($elapsed -ge $TimeoutMs) {
            try { $AsyncOp.Cancel() } catch {}
            throw 'WinRT async operation timed out'
        }
        Start-Sleep -Milliseconds 50
        $elapsed += 50
    }
    if ($AsyncOp.Status -eq [Windows.Foundation.AsyncStatus]::Error) {
        throw "WinRT async operation failed: $($AsyncOp.ErrorCode)"
    }
    return $AsyncOp.GetResults()
}

function Send-TellMeEvent {
    param(
        [hashtable]$Config,
        [hashtable]$Payload
    )
    $url = $Config.HubUrl + '/api/events'
    $json = $Payload | ConvertTo-Json -Compress -Depth 6
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)

    $req = [System.Net.HttpWebRequest]::Create($url)
    $req.Method = 'POST'
    $req.ContentType = 'application/json; charset=utf-8'
    $req.Timeout = 1500
    $req.ReadWriteTimeout = 1500
    if (-not [string]::IsNullOrWhiteSpace($Config.Token)) {
        $req.Headers['Authorization'] = "Bearer $($Config.Token)"
        $req.Headers['X-TellMe-Token'] = $Config.Token
    }

    try {
        $stream = $req.GetRequestStream()
        $stream.Write($bytes, 0, $bytes.Length)
        $stream.Close()
        $resp = $req.GetResponse()
        $resp.Close()
    } catch {
        # Silent resilience on timeout or Hub offline
    }
}

try {
    [Windows.Foundation.AsyncStatus, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
    [Windows.UI.Notifications.Management.UserNotificationListener, Windows.UI.Notifications.Management, ContentType = WindowsRuntime] | Out-Null
    [Windows.UI.Notifications.Management.UserNotificationListenerAccessStatus, Windows.UI.Notifications.Management, ContentType = WindowsRuntime] | Out-Null
    [Windows.UI.Notifications.NotificationKinds, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
    [Windows.UI.Notifications.KnownNotificationBindings, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
} catch {
    Write-Warning "[TellMe] WinRT UserNotificationListener is not available in this PowerShell host. Please run with Windows PowerShell 5.1 (powershell.exe) on Windows 10/11."
    exit 0
}

try {
    $listener = [Windows.UI.Notifications.Management.UserNotificationListener]::Current
    $accessStatus = Wait-WinRtAsync ($listener.RequestAccessAsync()) 10000
} catch {
    Write-Warning "[TellMe] Failed to request UserNotificationListener access: $_"
    exit 0
}

if ($accessStatus -ne [Windows.UI.Notifications.Management.UserNotificationListenerAccessStatus]::Allowed) {
    Write-Warning "[TellMe] Notification listener access is '$accessStatus'. Enable Windows Settings -> Privacy & security -> Notifications -> Let apps access your notifications. Exiting gracefully."
    exit 0
}

$seenIds = New-Object 'System.Collections.Generic.HashSet[uint32]'
$seenQueue = New-Object 'System.Collections.Generic.Queue[uint32]'
$initialized = $false

while ($true) {
    $config = Get-TellMeConfig -OverrideUrl $HubUrl -OverrideToken $Token
    try {
        $notifications = Wait-WinRtAsync ($listener.GetNotificationsAsync([Windows.UI.Notifications.NotificationKinds]::Toast)) 4000
        foreach ($n in $notifications) {
            $nid = [uint32]$n.Id
            if ($seenIds.Contains($nid)) { continue }

            [void]$seenIds.Add($nid)
            $seenQueue.Enqueue($nid)
            while ($seenQueue.Count -gt 1000) {
                $old = $seenQueue.Dequeue()
                [void]$seenIds.Remove($old)
            }

            if (-not $initialized) { continue }

            $displayName = ''
            $appId = ''
            try {
                if ($null -ne $n.AppInfo) {
                    $appId = [string]$n.AppInfo.AppUserModelId
                    if ($null -ne $n.AppInfo.DisplayInfo) {
                        $displayName = [string]$n.AppInfo.DisplayInfo.DisplayName
                    }
                }
            } catch {}

            if (($displayName -notmatch '(?i)chatgpt') -and ($appId -notmatch '(?i)chatgpt|openai\.chat')) {
                continue
            }

            $title = 'ChatGPT'
            $body = ''
            try {
                $binding = $n.Notification.Visual.GetBinding([Windows.UI.Notifications.KnownNotificationBindings]::ToastGeneric)
                if ($null -ne $binding) {
                    $textElements = @($binding.GetTextElements())
                    if ($textElements.Count -ge 1 -and -not [string]::IsNullOrWhiteSpace($textElements[0].Text)) {
                        $title = [string]$textElements[0].Text
                    }
                    if ($textElements.Count -ge 2) {
                        $rest = @()
                        for ($i = 1; $i -lt $textElements.Count; $i++) {
                            if (-not [string]::IsNullOrWhiteSpace($textElements[$i].Text)) {
                                $rest += [string]$textElements[$i].Text
                            }
                        }
                        $body = $rest -join ' · '
                    }
                }
            } catch {}

            $payload = @{
                tool      = 'chatgpt'
                event     = 'notification'
                status    = 'completed'
                sessionId = 'chatgpt-desktop'
                host      = $config.HostAlias
                hostOs    = 'win32'
                title     = $title
                summary   = $body
                timestamp = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
            }
            Send-TellMeEvent -Config $config -Payload $payload
        }
        $initialized = $true
    } catch {
        # Ignore transient WinRT polling errors
    }

    Start-Sleep -Milliseconds $PollMs
}
