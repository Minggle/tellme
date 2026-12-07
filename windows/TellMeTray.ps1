<#
.SYNOPSIS
    TellMe Windows System Tray & Compact Dashboard (PowerShell 5.1+)
.DESCRIPTION
    Connects to TellMe Hub SSE stream (/api/stream?client=tray), renders dynamic 5-state
    tray icon & tooltip, shows frameless compact dashboard on click, and dispatches
    native Windows Toast notifications (with BalloonTip fallback).
#>
[CmdletBinding()]
param(
    [string]$HubUrl = '',
    [string]$Token = ''
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Net.Http

# Ensure TLS 1.2+ if remote HTTPS is ever used
try {
    [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.ServicePointManager]::SecurityProtocol -bor [System.Net.SecurityProtocolType]::Tls12
} catch {}

# Enable DPI awareness on Win10/11
try {
    [System.Windows.Forms.Application]::EnableVisualStyles()
    [System.Windows.Forms.Application]::SetCompatibleTextRenderingDefault($false)
} catch {}

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class TellMeNative {
    [DllImport("user32.dll", CharSet = CharSet.Auto)]
    public extern static bool DestroyIcon(IntPtr handle);

    [DllImport("dwmapi.dll", PreserveSig = true)]
    public extern static int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

    public static void ApplyWin11RoundedCorners(IntPtr hwnd, int borderColorRef) {
        try {
            int pref = 2; // DWMWCP_ROUND
            DwmSetWindowAttribute(hwnd, 33, ref pref, 4);
            DwmSetWindowAttribute(hwnd, 34, ref borderColorRef, 4);
        } catch {}
    }
}
"@

function Get-TellMeConfig {
    param([string]$OverrideUrl, [string]$OverrideToken)

    $dataDir = if ($env:TELLME_DATA_DIR) { $env:TELLME_DATA_DIR } else { Join-Path $env:USERPROFILE '.tellme' }
    $configPath = if ($env:TELLME_CONFIG_PATH) { $env:TELLME_CONFIG_PATH } else { Join-Path $dataDir 'config.json' }

    $cfgUrl = 'http://127.0.0.1:3789'
    $cfgToken = ''

    if (Test-Path -LiteralPath $configPath) {
        try {
            $raw = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8
            $json = $raw | ConvertFrom-Json
            if ($json.PSObject.Properties['hubUrl'] -and -not [string]::IsNullOrWhiteSpace($json.hubUrl)) {
                $cfgUrl = [string]$json.hubUrl
            }
            if ($json.PSObject.Properties['token'] -and $null -ne $json.token) {
                $cfgToken = [string]$json.token
            }
        } catch {}
    }

    if ($env:TELLME_URL) { $cfgUrl = $env:TELLME_URL }
    elseif ($env:TELLME_HUB_URL) { $cfgUrl = $env:TELLME_HUB_URL }
    if ($null -ne $env:TELLME_TOKEN -and $env:TELLME_TOKEN -ne '') { $cfgToken = $env:TELLME_TOKEN }

    if (-not [string]::IsNullOrWhiteSpace($OverrideUrl)) { $cfgUrl = $OverrideUrl }
    if (-not [string]::IsNullOrWhiteSpace($OverrideToken)) { $cfgToken = $OverrideToken }

    $cfgUrl = $cfgUrl.Trim().TrimEnd('/')
    $cfgToken = $cfgToken.Trim()

    return @{
        HubUrl = $cfgUrl
        Token  = $cfgToken
    }
}

function Build-TellMeUrl {
    param(
        [string]$BaseUrl,
        [string]$Path,
        [string]$TokenValue,
        [hashtable]$ExtraQuery = @{}
    )
    $parts = New-Object System.Collections.Generic.List[string]
    foreach ($k in $ExtraQuery.Keys) {
        $v = [string]$ExtraQuery[$k]
        $parts.Add(([Uri]::EscapeDataString([string]$k) + '=' + [Uri]::EscapeDataString($v)))
    }
    if (-not [string]::IsNullOrWhiteSpace($TokenValue)) {
        $parts.Add(('token=' + [Uri]::EscapeDataString($TokenValue)))
    }
    if ($parts.Count -gt 0) {
        return ($BaseUrl + $Path + '?' + ($parts -join '&'))
    }
    return ($BaseUrl + $Path)
}

function Invoke-TellMeApi {
    param(
        [hashtable]$Config,
        [string]$Method,
        [string]$Path,
        [object]$Body = $null
    )
    $url = $Config.HubUrl + $Path
    $headers = @{}
    if (-not [string]::IsNullOrWhiteSpace($Config.Token)) {
        $headers['Authorization'] = "Bearer $($Config.Token)"
        $headers['X-TellMe-Token'] = $Config.Token
    }
    try {
        if ($null -ne $Body) {
            $jsonBody = ($Body | ConvertTo-Json -Compress -Depth 6)
            $bytes = [System.Text.Encoding]::UTF8.GetBytes($jsonBody)
            return Invoke-RestMethod -Uri $url -Method $Method -Headers $headers -ContentType 'application/json; charset=utf-8' -Body $bytes -TimeoutSec 3
        } else {
            return Invoke-RestMethod -Uri $url -Method $Method -Headers $headers -TimeoutSec 3
        }
    } catch {
        return $null
    }
}

function New-DotIcon {
    param([System.Drawing.Color]$Color)

    $bmp = New-Object System.Drawing.Bitmap(24, 24)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
        $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $g.Clear([System.Drawing.Color]::Transparent)

        $ringBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(220, 15, 23, 42))
        $g.FillEllipse($ringBrush, 2, 2, 20, 20)
        $ringBrush.Dispose()

        $dotBrush = New-Object System.Drawing.SolidBrush($Color)
        $g.FillEllipse($dotBrush, 4, 4, 16, 16)
        $dotBrush.Dispose()

        $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(140, 255, 255, 255), 1.2)
        $g.DrawEllipse($pen, 4, 4, 16, 16)
        $pen.Dispose()

        $hIcon = $bmp.GetHicon()
        $icon = [System.Drawing.Icon]::FromHandle($hIcon)
        return @{
            Icon   = $icon
            Handle = $hIcon
        }
    } finally {
        $g.Dispose()
        $bmp.Dispose()
    }
}

function Get-SafeProp {
    param($Obj, [string]$Name, $Default = $null)
    if ($null -eq $Obj) { return $Default }
    $prop = $Obj.PSObject.Properties[$Name]
    if ($null -ne $prop) { return $prop.Value }
    return $Default
}

function Convert-CountsObject {
    param($CountsObj)
    return @{
        waiting_input    = [int](Get-SafeProp $CountsObj 'waiting_input' 0)
        completed_unread = [int](Get-SafeProp $CountsObj 'completed_unread' 0)
        error_unread     = [int](Get-SafeProp $CountsObj 'error_unread' 0)
        running          = [int](Get-SafeProp $CountsObj 'running' 0)
        read_idle        = [int](Get-SafeProp $CountsObj 'read_idle' 0)
    }
}

function Get-VisualMeta {
    param($Session)
    $status = [string](Get-SafeProp $Session 'status' 'idle')
    $unread = [bool](Get-SafeProp $Session 'unread' $false)
    if ($status -eq 'waiting_input') {
        return @{ Priority = 1; Color = [System.Drawing.ColorTranslator]::FromHtml('#D97706'); Badge = '[等待确认]' }
    }
    if ($status -eq 'completed' -and $unread) {
        return @{ Priority = 2; Color = [System.Drawing.ColorTranslator]::FromHtml('#059669'); Badge = '[已完成]' }
    }
    if ($status -eq 'error' -and $unread) {
        return @{ Priority = 3; Color = [System.Drawing.ColorTranslator]::FromHtml('#DC2626'); Badge = '[异常]' }
    }
    if ($status -eq 'running') {
        return @{ Priority = 4; Color = [System.Drawing.ColorTranslator]::FromHtml('#2563EB'); Badge = '[进行中]' }
    }
    return @{ Priority = 5; Color = [System.Drawing.ColorTranslator]::FromHtml('#64748B'); Badge = '[已读/空闲]' }
}

function Open-SafeHttpUrl {
    param([string]$Url)
    if (-not [string]::IsNullOrWhiteSpace($Url) -and ($Url -match '^https?://')) {
        try {
            Start-Process -FilePath $Url | Out-Null
        } catch {}
    }
}

function Format-ProjectSessionTitle {
    param(
        [string]$RawTitle,
        [string]$Cwd,
        [string]$FallbackLabel = ''
    )
    $cleanTitle = if ($RawTitle) { ($RawTitle -replace '\s+', ' ').Trim() } else { '' }
    $project = ''
    if (-not [string]::IsNullOrWhiteSpace($Cwd)) {
        $trimmedCwd = $Cwd.Trim().TrimEnd('\', '/')
        if ($trimmedCwd) {
            $parts = $trimmedCwd -split '[/\\]'
            if ($parts.Length -gt 0) {
                $project = $parts[$parts.Length - 1]
            }
        }
    }
    if (-not [string]::IsNullOrWhiteSpace($project)) {
        if ($cleanTitle.StartsWith('【')) { return $cleanTitle }
        if ([string]::IsNullOrWhiteSpace($cleanTitle) -or ($cleanTitle.ToLowerInvariant() -eq $project.ToLowerInvariant())) {
            return "【$project】新会话"
        }
        return "【$project】$cleanTitle"
    }
    if (-not [string]::IsNullOrWhiteSpace($cleanTitle)) { return $cleanTitle }
    return $FallbackLabel
}

function Get-ToolLabel {
    param([string]$Tool)
    switch ($Tool) {
        'claude' { return 'Claude Code' }
        'antigravity' { return 'Antigravity' }
        'agy' { return 'agy CLI' }
        'codex' { return 'Codex' }
        'deepseek_harness' { return 'DSH' }
        'chatgpt' { return 'ChatGPT' }
        'kimi_code' { return 'Kimi Code' }
        'opencode' { return 'OpenCode' }
        default { return $Tool }
    }
}

# Multi-card sticky floating toast stack (bottom-right, max 6 cards, never overwrites other sessions)
$toastStack = New-Object System.Collections.ArrayList
$toastWidth = 356
$toastHeight = 92
$toastGap = 10
$toastMaxCount = 6

function Update-ToastStackLayout {
    $workArea = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
    $x = [Math]::Max($workArea.Left + 8, $workArea.Right - $toastWidth - 16)
    $bottomY = $workArea.Bottom - 14
    for ($i = 0; $i -lt $toastStack.Count; $i++) {
        $item = $toastStack[$i]
        $y = $bottomY - $toastHeight
        if ($y -lt ($workArea.Top + 8)) { $y = $workArea.Top + 8 }
        try {
            $item.Form.Location = New-Object System.Drawing.Point($x, $y)
        } catch {}
        $bottomY = $y - $toastGap
    }
}

function Close-FloatingToast {
    param([string]$Key)
    for ($i = $toastStack.Count - 1; $i -ge 0; $i--) {
        if ($toastStack[$i].Key -eq $Key) {
            $entry = $toastStack[$i]
            $toastStack.RemoveAt($i)
            try { $entry.Form.Close() } catch {}
            try { $entry.Form.Dispose() } catch {}
        }
    }
    Update-ToastStackLayout
}

function Close-AllFloatingToasts {
    while ($toastStack.Count -gt 0) {
        $entry = $toastStack[0]
        $toastStack.RemoveAt(0)
        try { $entry.Form.Close() } catch {}
        try { $entry.Form.Dispose() } catch {}
    }
}

function Show-FloatingToast {
    param(
        [string]$Key,
        [string]$Status,
        [string]$Title,
        [string]$Subtitle,
        [string]$Body
    )

    Close-FloatingToast -Key $Key

    while ($toastStack.Count -ge $toastMaxCount) {
        $oldest = $toastStack[$toastStack.Count - 1]
        $toastStack.RemoveAt($toastStack.Count - 1)
        try { $oldest.Form.Close() } catch {}
        try { $oldest.Form.Dispose() } catch {}
    }

    $accentHex = switch ($Status) {
        'waiting_input' { '#D97706' }
        'error'         { '#DC2626' }
        default         { '#059669' }
    }
    $accentColor = [System.Drawing.ColorTranslator]::FromHtml($accentHex)

    $form = New-Object System.Windows.Forms.Form
    $form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
    $form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
    $form.ShowInTaskbar = $false
    $form.TopMost = $true
    $form.Size = New-Object System.Drawing.Size($toastWidth, $toastHeight)
    $form.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#CBD5E1')

    $inner = New-Object System.Windows.Forms.Panel
    $inner.Location = New-Object System.Drawing.Point(1, 1)
    $inner.Size = New-Object System.Drawing.Size(($toastWidth - 2), ($toastHeight - 2))
    $inner.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#FFFFFF')
    $inner.Cursor = [System.Windows.Forms.Cursors]::Hand
    $form.Controls.Add($inner)

    $bar = New-Object System.Windows.Forms.Panel
    $bar.Dock = [System.Windows.Forms.DockStyle]::Left
    $bar.Width = 5
    $bar.BackColor = $accentColor
    $inner.Controls.Add($bar)

    $lblTitle = New-Object System.Windows.Forms.Label
    $lblTitle.Text = $Title
    $lblTitle.ForeColor = $accentColor
    $lblTitle.Font = New-Object System.Drawing.Font('Segoe UI', 9.5, [System.Drawing.FontStyle]::Bold)
    $lblTitle.Location = New-Object System.Drawing.Point(14, 10)
    $lblTitle.Size = New-Object System.Drawing.Size(($toastWidth - 52), 20)
    $lblTitle.AutoEllipsis = $true
    $inner.Controls.Add($lblTitle)

    $btnClose = New-Object System.Windows.Forms.Label
    $btnClose.Text = 'X'
    $btnClose.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#64748B')
    $btnClose.Font = New-Object System.Drawing.Font('Segoe UI', 9, [System.Drawing.FontStyle]::Bold)
    $btnClose.TextAlign = [System.Drawing.ContentAlignment]::MiddleCenter
    $btnClose.Location = New-Object System.Drawing.Point(($toastWidth - 32), 8)
    $btnClose.Size = New-Object System.Drawing.Size(22, 22)
    $btnClose.Cursor = [System.Windows.Forms.Cursors]::Hand
    $btnClose.Tag = $Key
    $btnClose.Add_Click({
        param($sender, $e)
        Close-FloatingToast -Key ([string]$sender.Tag)
    })
    $inner.Controls.Add($btnClose)

    $lblSub = New-Object System.Windows.Forms.Label
    $lblSub.Text = $Subtitle
    $lblSub.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#0F172A')
    $lblSub.Font = New-Object System.Drawing.Font('Segoe UI', 9, [System.Drawing.FontStyle]::Bold)
    $lblSub.Location = New-Object System.Drawing.Point(14, 34)
    $lblSub.Size = New-Object System.Drawing.Size(($toastWidth - 28), 20)
    $lblSub.AutoEllipsis = $true
    $inner.Controls.Add($lblSub)

    $lblBody = New-Object System.Windows.Forms.Label
    $lblBody.Text = $Body
    $lblBody.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#475569')
    $lblBody.Font = New-Object System.Drawing.Font('Segoe UI', 8.2)
    $lblBody.Location = New-Object System.Drawing.Point(14, 58)
    $lblBody.Size = New-Object System.Drawing.Size(($toastWidth - 28), 20)
    $lblBody.AutoEllipsis = $true
    $inner.Controls.Add($lblBody)

    $openAction = {
        param($sender, $e)
        Close-FloatingToast -Key ([string]$sender.Tag)
        Show-PopupWindow
    }
    foreach ($ctrl in @($inner, $lblTitle, $lblSub, $lblBody)) {
        $ctrl.Tag = $Key
        $ctrl.Add_Click($openAction)
    }

    $toastStack.Insert(0, @{ Key = $Key; Form = $form }) | Out-Null
    Update-ToastStackLayout
    $form.Show()
    [TellMeNative]::ApplyWin11RoundedCorners($form.Handle, 0x00E1D5CB)
    try { [System.Media.SystemSounds]::Asterisk.Play() } catch {}
}

function Ensure-TellMeAumid {
    $aumid = 'TellMe.Desktop'
    try {
        $regPath = "HKCU:\Software\Classes\AppUserModelId\$aumid"
        if (-not (Test-Path $regPath)) {
            New-Item -Path $regPath -Force | Out-Null
        }
        Set-ItemProperty -Path $regPath -Name 'DisplayName' -Value 'TellMe' -ErrorAction SilentlyContinue
        $iconPath = Join-Path $PSScriptRoot 'TellMeApp\app.ico'
        if (Test-Path -LiteralPath $iconPath) {
            Set-ItemProperty -Path $regPath -Name 'IconUri' -Value $iconPath -ErrorAction SilentlyContinue
        }
        $notifReg = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Notifications\Settings\$aumid"
        if (-not (Test-Path $notifReg)) {
            New-Item -Path $notifReg -Force | Out-Null
        }
        Set-ItemProperty -Path $notifReg -Name 'ShowInActionCenter' -Type DWord -Value 1 -ErrorAction SilentlyContinue
    } catch {}
    return $aumid
}

function Send-WindowsSystemToast {
    param(
        [string]$Title,
        [string]$Line1,
        [string]$Line2 = ''
    )
    try {
        $aumid = Ensure-TellMeAumid
        [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
        [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
        $template = if ([string]::IsNullOrWhiteSpace($Line2)) {
            [Windows.UI.Notifications.ToastTemplateType]::ToastText02
        } else {
            [Windows.UI.Notifications.ToastTemplateType]::ToastText04
        }
        $xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent($template)
        $texts = $xml.GetElementsByTagName('text')
        $texts.Item(0).AppendChild($xml.CreateTextNode($Title)) | Out-Null
        $texts.Item(1).AppendChild($xml.CreateTextNode($Line1)) | Out-Null
        if ($texts.Length -ge 3 -and -not [string]::IsNullOrWhiteSpace($Line2)) {
            $texts.Item(2).AppendChild($xml.CreateTextNode($Line2)) | Out-Null
        }
        $toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
        [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($aumid).Show($toast)
        return $true
    } catch {
        return $false
    }
}

function Send-TrayNotification {
    param(
        [System.Windows.Forms.NotifyIcon]$NotifyIcon,
        $Session
    )
    $sessionId = if ($Session.PSObject.Properties['id'] -and $Session.id) { [string]$Session.id } else { [Guid]::NewGuid().ToString() }
    $toolLabel = Get-ToolLabel ([string]$Session.tool)
    $status = [string]$Session.status
    $statusText = switch ($status) {
        'waiting_input' { '等待确认' }
        'error'         { '执行异常' }
        default         { '任务完成' }
    }
    $rawTitle = if ($Session.PSObject.Properties['title'] -and $Session.title) { [string]$Session.title } else { '' }
    $cwd = if ($Session.PSObject.Properties['cwd'] -and $Session.cwd) { [string]$Session.cwd } else { '' }
    $summary = if ($Session.PSObject.Properties['summary'] -and $Session.summary) { [string]$Session.summary } else { '' }
    $hostName = if ($Session.PSObject.Properties['host'] -and $Session.host) { [string]$Session.host } else { '' }

    $formattedTitle = Format-ProjectSessionTitle -RawTitle $rawTitle -Cwd $cwd -FallbackLabel $toolLabel
    $isRemoteHost = (-not [string]::IsNullOrWhiteSpace($hostName)) -and ($hostName.ToLowerInvariant() -ne $env:COMPUTERNAME.ToLowerInvariant())
    $headerTitle = if ($isRemoteHost) { "$toolLabel · $statusText [$hostName]" } else { "$toolLabel · $statusText" }
    $bodyText = if (-not [string]::IsNullOrWhiteSpace($summary)) { $summary } else { '点击卡片打开面板或点 X 手工关闭' }

    # 1) Send to Windows 10/11 Notification Center via registered AUMID WinRT Toast (fallback to BalloonTip)
    $sentWinRt = Send-WindowsSystemToast -Title $headerTitle -Line1 $formattedTitle -Line2 $summary
    if (-not $sentWinRt) {
        try {
            $tipIcon = switch ($status) {
                'waiting_input' { [System.Windows.Forms.ToolTipIcon]::Warning }
                'error'         { [System.Windows.Forms.ToolTipIcon]::Error }
                default         { [System.Windows.Forms.ToolTipIcon]::Info }
            }
            $balloonBody = if (-not [string]::IsNullOrWhiteSpace($summary)) { "$formattedTitle`r`n$summary" } else { $formattedTitle }
            $NotifyIcon.ShowBalloonTip(6000, $headerTitle, $balloonBody, $tipIcon)
        } catch {}
    }

    # 2) Also display sticky stacked floating toast card
    Show-FloatingToast -Key $sessionId -Status $status -Title $headerTitle -Subtitle $formattedTitle -Body $bodyText
}

# Shared state synchronized between SSE worker runspace and WinForms UI thread
$config = Get-TellMeConfig -OverrideUrl $HubUrl -OverrideToken $Token
$shared = [hashtable]::Synchronized(@{
    Queue     = New-Object 'System.Collections.Concurrent.ConcurrentQueue[hashtable]'
    Connected = $false
    Stop      = $false
    HubUrl    = $config.HubUrl
    Token     = $config.Token
})

$appState = @{
    Config        = $config
    Sessions      = @()
    Counts        = @{ waiting_input = 0; completed_unread = 0; error_unread = 0; running = 0; read_idle = 0 }
    Muted         = $false
    Connected     = $false
    Pinned        = $false
    CurrentHandle = [IntPtr]::Zero
    CurrentColor  = ''
}

# Initialize NotifyIcon
$notifyIcon = New-Object System.Windows.Forms.NotifyIcon
$initialDot = New-DotIcon ([System.Drawing.ColorTranslator]::FromHtml('#64748B'))
$notifyIcon.Icon = $initialDot.Icon
$appState.CurrentHandle = $initialDot.Handle
$appState.CurrentColor = '#64748B'
$notifyIcon.Text = 'TellMe - Connecting...'
$notifyIcon.Visible = $true

# Compact Popup Form (WinForms first-class implementation + optional WebView2 enhancement)
$popup = New-Object System.Windows.Forms.Form
$popup.Text = 'TellMe'
$popup.Size = New-Object System.Drawing.Size(408, 536)
$popup.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$popup.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$popup.ShowInTaskbar = $false
$popup.TopMost = $true
$popup.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#F8FAFC')
$popup.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#0F172A')

$borderPanel = New-Object System.Windows.Forms.Panel
$borderPanel.Dock = [System.Windows.Forms.DockStyle]::Fill
$borderPanel.Padding = New-Object System.Windows.Forms.Padding(1)
$borderPanel.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#CBD5E1')
$popup.Controls.Add($borderPanel)

$rootPanel = New-Object System.Windows.Forms.Panel
$rootPanel.Dock = [System.Windows.Forms.DockStyle]::Fill
$rootPanel.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#F8FAFC')
$borderPanel.Controls.Add($rootPanel)

# Header Bar (2 rows, light theme, no overlap & DPI-safe)
$headerPanel = New-Object System.Windows.Forms.Panel
$headerPanel.Dock = [System.Windows.Forms.DockStyle]::Top
$headerPanel.Height = 77
$headerPanel.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#FFFFFF')
$rootPanel.Controls.Add($headerPanel)

$headerDivider = New-Object System.Windows.Forms.Panel
$headerDivider.Dock = [System.Windows.Forms.DockStyle]::Bottom
$headerDivider.Height = 1
$headerDivider.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#E2E8F0')
$headerPanel.Controls.Add($headerDivider)

$titleLabel = New-Object System.Windows.Forms.Label
$titleLabel.Text = 'TellMe'
$titleLabel.Font = New-Object System.Drawing.Font('Segoe UI', 11, [System.Drawing.FontStyle]::Bold)
$titleLabel.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#0F172A')
$titleLabel.Location = New-Object System.Drawing.Point(12, 8)
$titleLabel.AutoSize = $true
$headerPanel.Controls.Add($titleLabel)

$summaryLabel = New-Object System.Windows.Forms.Label
$summaryLabel.Text = '空闲'
$summaryLabel.Font = New-Object System.Drawing.Font('Segoe UI', 8.5)
$summaryLabel.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#475569')
$summaryLabel.Location = New-Object System.Drawing.Point(82, 11)
$summaryLabel.Size = New-Object System.Drawing.Size(312, 20)
$summaryLabel.AutoEllipsis = $true
$headerPanel.Controls.Add($summaryLabel)

$actionRow = New-Object System.Windows.Forms.FlowLayoutPanel
$actionRow.Location = New-Object System.Drawing.Point(10, 38)
$actionRow.Size = New-Object System.Drawing.Size(386, 32)
$actionRow.FlowDirection = [System.Windows.Forms.FlowDirection]::LeftToRight
$actionRow.WrapContents = $false
$actionRow.Margin = New-Object System.Windows.Forms.Padding(0)
$actionRow.Padding = New-Object System.Windows.Forms.Padding(0)
$actionRow.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#FFFFFF')
$headerPanel.Controls.Add($actionRow)

function New-HeaderButton {
    param([string]$Text, [int]$W)
    $btn = New-Object System.Windows.Forms.Button
    $btn.Text = $Text
    $btn.Size = New-Object System.Drawing.Size($W, 28)
    $btn.Margin = New-Object System.Windows.Forms.Padding(0, 0, 8, 0)
    $btn.Padding = New-Object System.Windows.Forms.Padding(0)
    $btn.TextAlign = [System.Drawing.ContentAlignment]::MiddleCenter
    $btn.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
    $btn.FlatAppearance.BorderSize = 1
    $btn.FlatAppearance.BorderColor = [System.Drawing.ColorTranslator]::FromHtml('#CBD5E1')
    $btn.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#F1F5F9')
    $btn.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#0F172A')
    $btn.Font = New-Object System.Drawing.Font('Segoe UI', 8.5)
    return $btn
}

$btnReadAll = New-HeaderButton -Text '已读' -W 70
$btnPair    = New-HeaderButton -Text '手机' -W 70
$btnMute    = New-HeaderButton -Text '静音' -W 70
$btnWeb     = New-HeaderButton -Text '看板' -W 70
$btnPin     = New-HeaderButton -Text '钉住' -W 66
$btnPin.Margin = New-Object System.Windows.Forms.Padding(0)
$actionRow.Controls.Add($btnReadAll)
$actionRow.Controls.Add($btnPair)
$actionRow.Controls.Add($btnMute)
$actionRow.Controls.Add($btnWeb)
$actionRow.Controls.Add($btnPin)

# Body container (WinForms native list by default; optional WebView2 if assembly available)
$bodyPanel = New-Object System.Windows.Forms.Panel
$bodyPanel.Dock = [System.Windows.Forms.DockStyle]::Fill
$bodyPanel.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#F8FAFC')
$rootPanel.Controls.Add($bodyPanel)
$bodyPanel.BringToFront()

$sessionFlow = New-Object System.Windows.Forms.FlowLayoutPanel
$sessionFlow.Dock = [System.Windows.Forms.DockStyle]::Fill
$sessionFlow.AutoScroll = $true
$sessionFlow.FlowDirection = [System.Windows.Forms.FlowDirection]::TopDown
$sessionFlow.WrapContents = $false
$sessionFlow.Padding = New-Object System.Windows.Forms.Padding(10, 8, 10, 8)
$sessionFlow.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#F8FAFC')
$bodyPanel.Controls.Add($sessionFlow)

# Desktop Floating Pill Widget (Win11 native rounded corners + anti-aliased colored dots, clamped to WorkingArea)
$floatForm = New-Object System.Windows.Forms.Form
$floatForm.Text = 'TellMeWidget'
$floatForm.Size = New-Object System.Drawing.Size(96, 34)
$floatForm.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$floatForm.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$floatForm.ShowInTaskbar = $false
$floatForm.TopMost = $true
$floatForm.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#FFFFFF')
$floatForm.Opacity = 0.97

$floatInner = New-Object System.Windows.Forms.Panel
$floatInner.Dock = [System.Windows.Forms.DockStyle]::Fill
$floatInner.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#FFFFFF')
$floatInner.Cursor = [System.Windows.Forms.Cursors]::Hand
$floatForm.Controls.Add($floatInner)

$floatFont = New-Object System.Drawing.Font('Segoe UI', 9, [System.Drawing.FontStyle]::Bold)
$floatInner.Add_Paint({
    param($sender, $e)
    $g = $e.Graphics
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::ClearTypeGridFit

    $h = $sender.ClientSize.Height
    $dotY = [int](($h - 10) / 2)
    $textY = [int](($h - 17) / 2)

    $c = $appState.Counts
    $items = New-Object System.Collections.Generic.List[hashtable]
    if ([int]$c.waiting_input -gt 0)    { $items.Add(@{ Hex = '#D97706'; Num = "$([int]$c.waiting_input)" }) }
    if ([int]$c.completed_unread -gt 0) { $items.Add(@{ Hex = '#059669'; Num = "$([int]$c.completed_unread)" }) }
    if ([int]$c.error_unread -gt 0)     { $items.Add(@{ Hex = '#DC2626'; Num = "$([int]$c.error_unread)" }) }
    if ([int]$c.running -gt 0)          { $items.Add(@{ Hex = '#2563EB'; Num = "$([int]$c.running)" }) }

    $textBrush = New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml('#0F172A'))
    try {
        if ($items.Count -eq 0) {
            $dotBrush = New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml('#94A3B8'))
            try { $g.FillEllipse($dotBrush, 12, $dotY, 10, 10) } finally { $dotBrush.Dispose() }
            $lbl = if ($appState.Connected) { 'TellMe' } else { '重连中' }
            $g.DrawString($lbl, $floatFont, $textBrush, 28, $textY)
        } else {
            $x = 12
            foreach ($it in $items) {
                $dotBrush = New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml($it.Hex))
                try { $g.FillEllipse($dotBrush, $x, $dotY, 10, 10) } finally { $dotBrush.Dispose() }
                $g.DrawString($it.Num, $floatFont, $textBrush, ($x + 13), $textY)
                $numW = [Math]::Max(12, $it.Num.Length * 8 + 4)
                $x += 13 + $numW + 8
            }
        }
    } finally {
        $textBrush.Dispose()
    }
})

function Clamp-FloatLocation {
    param([int]$X, [int]$Y)
    $pt = New-Object System.Drawing.Point(($X + [int]($floatForm.Width / 2)), ($Y + [int]($floatForm.Height / 2)))
    $wa = [System.Windows.Forms.Screen]::FromPoint($pt).WorkingArea
    $clampedX = [Math]::Max($wa.Left + 4, [Math]::Min($X, $wa.Right - $floatForm.Width - 4))
    $clampedY = [Math]::Max($wa.Top + 4, [Math]::Min($Y, $wa.Bottom - $floatForm.Height - 4))
    return (New-Object System.Drawing.Point($clampedX, $clampedY))
}

function Update-FloatPillLayout {
    $c = $appState.Counts
    $nums = @()
    if ([int]$c.waiting_input -gt 0)    { $nums += "$([int]$c.waiting_input)" }
    if ([int]$c.completed_unread -gt 0) { $nums += "$([int]$c.completed_unread)" }
    if ([int]$c.error_unread -gt 0)     { $nums += "$([int]$c.error_unread)" }
    if ([int]$c.running -gt 0)          { $nums += "$([int]$c.running)" }

    if ($nums.Count -eq 0) {
        $targetW = 96
    } else {
        $calcW = 12
        foreach ($n in $nums) {
            $calcW += 13 + [Math]::Max(12, $n.Length * 8 + 4) + 8
        }
        $targetW = [Math]::Max(54, $calcW + 4)
    }

    if ($floatForm.Width -ne $targetW) {
        $rightEdge = $floatForm.Right
        $floatForm.Width = $targetW
        $floatForm.Location = Clamp-FloatLocation -X ($rightEdge - $targetW) -Y $floatForm.Top
    }
    $floatInner.Invalidate()
}

$initWa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$floatForm.Location = New-Object System.Drawing.Point(($initWa.Right - $floatForm.Width - 20), ($initWa.Bottom - $floatForm.Height - 24))
$floatForm.Show()
[TellMeNative]::ApplyWin11RoundedCorners($floatForm.Handle, 0x00E1D5CB)

# Optional WebView2 enhancement when WebView2 WinForms assemblies are explicitly available
$webViewControl = $null
try {
    $wvCandidates = @(@(
        (Join-Path $PSScriptRoot 'webview2\Microsoft.Web.WebView2.WinForms.dll'),
        $(if ($env:TELLME_WEBVIEW2_DIR) { Join-Path $env:TELLME_WEBVIEW2_DIR 'Microsoft.Web.WebView2.WinForms.dll' } else { '' })
    ) | Where-Object { $_ -and (Test-Path -LiteralPath $_) })

    if ($wvCandidates.Count -gt 0) {
        $wvDll = $wvCandidates[0]
        $wvDir = Split-Path -Parent $wvDll
        $coreDll = Join-Path $wvDir 'Microsoft.Web.WebView2.Core.dll'
        if (Test-Path -LiteralPath $coreDll) {
            Add-Type -Path $coreDll
            Add-Type -Path $wvDll
            $wv = New-Object Microsoft.Web.WebView2.WinForms.WebView2
            $wv.Dock = [System.Windows.Forms.DockStyle]::Fill
            $wv.DefaultBackgroundColor = [System.Drawing.ColorTranslator]::FromHtml('#0B0F17')
            $menubarUrl = Build-TellMeUrl -BaseUrl $appState.Config.HubUrl -Path '/' -TokenValue $appState.Config.Token -ExtraQuery @{ mode = 'menubar' }
            $wv.Source = New-Object System.Uri($menubarUrl)
            $bodyPanel.Controls.Clear()
            $bodyPanel.Controls.Add($wv)
            $webViewControl = $wv
        }
    }
} catch {
    $webViewControl = $null
}

function Update-TrayIndicator {
    $c = $appState.Counts
    $w = [int]$c.waiting_input
    $g = [int]$c.completed_unread
    $r = [int]$c.error_unread
    $b = [int]$c.running

    $hex = '#64748B'
    if ($w -gt 0) { $hex = '#F59E0B' }
    elseif ($g -gt 0) { $hex = '#10B981' }
    elseif ($r -gt 0) { $hex = '#EF4444' }
    elseif ($b -gt 0) { $hex = '#3B82F6' }

    if ($appState.CurrentColor -ne $hex) {
        $newDot = New-DotIcon ([System.Drawing.ColorTranslator]::FromHtml($hex))
        $oldHandle = $appState.CurrentHandle
        $notifyIcon.Icon = $newDot.Icon
        $appState.CurrentHandle = $newDot.Handle
        $appState.CurrentColor = $hex
        if ($oldHandle -ne [IntPtr]::Zero) {
            [TellMeNative]::DestroyIcon($oldHandle) | Out-Null
        }
    }

    $parts = New-Object System.Collections.Generic.List[string]
    if ($w -gt 0) { $parts.Add("待审批:$w") }
    if ($g -gt 0) { $parts.Add("完成:$g") }
    if ($r -gt 0) { $parts.Add("异常:$r") }
    if ($b -gt 0) { $parts.Add("运行:$b") }

    $stateText = if ($parts.Count -gt 0) { $parts -join ' ' } else { '全部空闲' }
    $connText = if ($appState.Connected) { '在线' } else { '重连中' }
    $muteText = if ($appState.Muted) { ' [静音]' } else { '' }

    $summaryLabel.Text = "$stateText$muteText"
    $btnMute.Text = if ($appState.Muted) { '解音' } else { '静音' }

    # Sync desktop floating pill indicator (colored dots + counts)
    Update-FloatPillLayout

    $tip = "TellMe ($connText)$muteText - $stateText"
    if ($tip.Length -gt 63) {
        $tip = $tip.Substring(0, 60) + '...'
    }
    $notifyIcon.Text = $tip
}

function Render-SessionList {
    if ($null -ne $webViewControl) { return }
    $sessionFlow.SuspendLayout()
    try {
        while ($sessionFlow.Controls.Count -gt 0) {
            $ctrl = $sessionFlow.Controls[0]
            $sessionFlow.Controls.RemoveAt(0)
            $ctrl.Dispose()
        }

        $sessions = @($appState.Sessions)
        if ($sessions.Count -eq 0) {
            $emptyLbl = New-Object System.Windows.Forms.Label
            $emptyLbl.Text = if ($appState.Connected) { "暂无会话记录`r`n等待 AI 工具事件上报..." } else { "正在连接 TellMe Hub ($($appState.Config.HubUrl))..." }
            $emptyLbl.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#64748B')
            $emptyLbl.Font = New-Object System.Drawing.Font('Segoe UI', 9.5)
            $emptyLbl.Size = New-Object System.Drawing.Size(366, 80)
            $emptyLbl.TextAlign = [System.Drawing.ContentAlignment]::MiddleCenter
            $sessionFlow.Controls.Add($emptyLbl)
            return
        }

        foreach ($s in $sessions) {
            $meta = Get-VisualMeta $s
            $cardWrap = New-Object System.Windows.Forms.Panel
            $cardWrap.Width = 368
            $cardWrap.Height = 70
            $cardWrap.Margin = New-Object System.Windows.Forms.Padding(0, 0, 0, 8)
            $cardWrap.Padding = New-Object System.Windows.Forms.Padding(1)
            $cardWrap.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#E2E8F0')

            $card = New-Object System.Windows.Forms.Panel
            $card.Dock = [System.Windows.Forms.DockStyle]::Fill
            $card.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#FFFFFF')
            $card.Cursor = [System.Windows.Forms.Cursors]::Hand
            $cardWrap.Controls.Add($card)

            $bar = New-Object System.Windows.Forms.Panel
            $bar.Dock = [System.Windows.Forms.DockStyle]::Left
            $bar.Width = 5
            $bar.BackColor = $meta.Color
            $card.Controls.Add($bar)

            $toolText = Get-ToolLabel ([string]$s.tool)
            $hostText = if ($s.PSObject.Properties['host'] -and $s.host) { [string]$s.host } else { '' }
            $topText = "$($meta.Badge) $toolText"
            if ($hostText) { $topText += " · $hostText" }

            $lblTop = New-Object System.Windows.Forms.Label
            $lblTop.Text = $topText
            $lblTop.ForeColor = $meta.Color
            $lblTop.Font = New-Object System.Drawing.Font('Segoe UI', 8.2, [System.Drawing.FontStyle]::Bold)
            $lblTop.Location = New-Object System.Drawing.Point(12, 6)
            $lblTop.Size = New-Object System.Drawing.Size(322, 16)
            $lblTop.AutoEllipsis = $true
            $card.Controls.Add($lblTop)

            $sid = [string]$s.id
            $btnDismiss = New-Object System.Windows.Forms.Label
            $btnDismiss.Text = 'X'
            $btnDismiss.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#94A3B8')
            $btnDismiss.Font = New-Object System.Drawing.Font('Segoe UI', 8.2, [System.Drawing.FontStyle]::Bold)
            $btnDismiss.TextAlign = [System.Drawing.ContentAlignment]::MiddleCenter
            $btnDismiss.Location = New-Object System.Drawing.Point(340, 4)
            $btnDismiss.Size = New-Object System.Drawing.Size(20, 20)
            $btnDismiss.Cursor = [System.Windows.Forms.Cursors]::Hand
            $btnDismiss.Tag = $sid
            $btnDismiss.Add_Click({
                param($sender, $e)
                $delId = [string]$sender.Tag
                if (-not [string]::IsNullOrWhiteSpace($delId)) {
                    Invoke-TellMeApi -Config $appState.Config -Method 'DELETE' -Path "/api/sessions/$([Uri]::EscapeDataString($delId))" | Out-Null
                    $fresh = Invoke-TellMeApi -Config $appState.Config -Method 'GET' -Path '/api/sessions?view=flat'
                    if ($fresh -and (Get-SafeProp $fresh 'ok' $false)) {
                        $appState.Sessions = @(Get-SafeProp $fresh 'sessions' @())
                        $cObj = Get-SafeProp $fresh 'counts' $null
                        if ($null -ne $cObj) {
                            $appState.Counts = Convert-CountsObject $cObj
                        }
                        Update-TrayIndicator
                        Render-SessionList
                    }
                }
            })
            $card.Controls.Add($btnDismiss)

            $rawTitleText = if ($s.PSObject.Properties['title'] -and $s.title) { [string]$s.title } else { '' }
            $rawCwdText = if ($s.PSObject.Properties['cwd'] -and $s.cwd) { [string]$s.cwd } else { '' }
            $titleText = Format-ProjectSessionTitle -RawTitle $rawTitleText -Cwd $rawCwdText -FallbackLabel $toolText
            $lblTitle = New-Object System.Windows.Forms.Label
            $lblTitle.Text = $titleText
            $lblTitle.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#0F172A')
            $lblTitle.Font = New-Object System.Drawing.Font('Segoe UI', 9.2, [System.Drawing.FontStyle]::Bold)
            $lblTitle.Location = New-Object System.Drawing.Point(12, 23)
            $lblTitle.Size = New-Object System.Drawing.Size(344, 18)
            $lblTitle.AutoEllipsis = $true
            $card.Controls.Add($lblTitle)

            $sumText = if ($s.PSObject.Properties['summary'] -and $s.summary) { [string]$s.summary } elseif ($rawCwdText) { $rawCwdText } else { '' }
            $lblSum = New-Object System.Windows.Forms.Label
            $lblSum.Text = $sumText
            $lblSum.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#475569')
            $lblSum.Font = New-Object System.Drawing.Font('Segoe UI', 8.2)
            $lblSum.Location = New-Object System.Drawing.Point(12, 43)
            $lblSum.Size = New-Object System.Drawing.Size(344, 18)
            $lblSum.AutoEllipsis = $true
            $card.Controls.Add($lblSum)

            $clickAction = {
                param($sender, $e)
                $id = [string]$sender.Tag
                if (-not [string]::IsNullOrWhiteSpace($id)) {
                    # Auto-hide popup when focusing target AI tool window
                    $appState.Pinned = $false
                    $btnPin.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#F1F5F9')
                    $btnPin.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#0F172A')
                    $popup.Hide()
                    Invoke-TellMeApi -Config $appState.Config -Method 'POST' -Path "/api/sessions/$([Uri]::EscapeDataString($id))/focus" | Out-Null
                    $fresh = Invoke-TellMeApi -Config $appState.Config -Method 'GET' -Path '/api/sessions?view=flat'
                    if ($fresh -and (Get-SafeProp $fresh 'ok' $false)) {
                        $appState.Sessions = @(Get-SafeProp $fresh 'sessions' @())
                        $cObj = Get-SafeProp $fresh 'counts' $null
                        if ($null -ne $cObj) {
                            $appState.Counts = Convert-CountsObject $cObj
                        }
                        Update-TrayIndicator
                    }
                }
            }

            foreach ($ctrl in @($card, $lblTop, $lblTitle, $lblSum)) {
                $ctrl.Tag = $sid
                $ctrl.Add_Click($clickAction)
            }

            $sessionFlow.Controls.Add($cardWrap)
        }
    } finally {
        $sessionFlow.ResumeLayout()
    }
}

function Show-PopupWindow {
    param([bool]$AnchorToFloat = $false)
    if ($AnchorToFloat -and $null -ne $floatForm -and $floatForm.Visible) {
        $scr = [System.Windows.Forms.Screen]::FromControl($floatForm)
        $workArea = $scr.WorkingArea
        $x = $floatForm.Right - $popup.Width
        if ($x -lt ($workArea.Left + 8)) { $x = $floatForm.Left }
        $x = [Math]::Max($workArea.Left + 8, [Math]::Min($x, $workArea.Right - $popup.Width - 8))

        $yAbove = $floatForm.Top - $popup.Height - 8
        $yBelow = $floatForm.Bottom + 8
        if ($yAbove -ge ($workArea.Top + 8)) {
            $y = $yAbove
        } elseif (($yBelow + $popup.Height) -le ($workArea.Bottom - 8)) {
            $y = $yBelow
        } else {
            $y = [Math]::Max($workArea.Top + 8, $workArea.Bottom - $popup.Height - 12)
        }
    } else {
        $workArea = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
        $x = [Math]::Max($workArea.Left + 8, $workArea.Right - $popup.Width - 12)
        $y = [Math]::Max($workArea.Top + 8, $workArea.Bottom - $popup.Height - 12)
    }
    $popup.Location = New-Object System.Drawing.Point($x, $y)

    if (-not $popup.Visible) {
        $popup.Show()
        [TellMeNative]::ApplyWin11RoundedCorners($popup.Handle, 0x00E1D5CB)
    }
    $popup.Activate()
    Render-SessionList
}

# Button & Form event handlers
$btnReadAll.Add_Click({
    Invoke-TellMeApi -Config $appState.Config -Method 'POST' -Path '/api/sessions/read-all' -Body @{} | Out-Null
    $fresh = Invoke-TellMeApi -Config $appState.Config -Method 'GET' -Path '/api/sessions?view=flat'
    if ($fresh -and (Get-SafeProp $fresh 'ok' $false)) {
        $appState.Sessions = @(Get-SafeProp $fresh 'sessions' @())
        $cObj = Get-SafeProp $fresh 'counts' $null
        if ($null -ne $cObj) {
            $appState.Counts = Convert-CountsObject $cObj
        }
        Update-TrayIndicator
        Render-SessionList
    }
})

$btnMute.Add_Click({
    $targetMuted = -not $appState.Muted
    $res = Invoke-TellMeApi -Config $appState.Config -Method 'POST' -Path '/api/mute' -Body @{ muted = $targetMuted }
    if ($res -and $res.PSObject.Properties['muted']) {
        $appState.Muted = [bool]$res.muted
        Update-TrayIndicator
    }
})

$btnWeb.Add_Click({
    $url = Build-TellMeUrl -BaseUrl $appState.Config.HubUrl -Path '/' -TokenValue $appState.Config.Token
    Open-SafeHttpUrl -Url $url
})

$btnPair.Add_Click({
    $pairUrl = Build-TellMeUrl -BaseUrl $appState.Config.HubUrl -Path '/' -TokenValue $appState.Config.Token -ExtraQuery @{ mode = 'menubar'; tab = 'pair' }
    if ($null -ne $webViewControl) {
        $webViewControl.Source = New-Object System.Uri($pairUrl)
    } else {
        Open-SafeHttpUrl -Url $pairUrl
    }
})

$btnPin.Add_Click({
    $appState.Pinned = -not $appState.Pinned
    if ($appState.Pinned) {
        $btnPin.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#2563EB')
        $btnPin.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#FFFFFF')
    } else {
        $btnPin.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#F1F5F9')
        $btnPin.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#0F172A')
    }
})

$popup.Add_Deactivate({
    if (-not $appState.Pinned) {
        $cur = [System.Windows.Forms.Cursor]::Position
        if ($null -ne $floatForm -and $floatForm.Visible -and $floatForm.Bounds.Contains($cur)) { return }
        $popup.Hide()
    }
})

# Tray Context Menu
$contextMenu = New-Object System.Windows.Forms.ContextMenuStrip
$miOpen    = $contextMenu.Items.Add('打开紧凑面板')
$miFloat   = New-Object System.Windows.Forms.ToolStripMenuItem('显示桌面悬浮条')
$miFloat.Checked = $true
$contextMenu.Items.Add($miFloat) | Out-Null
$miResetFloat = $contextMenu.Items.Add('重置悬浮条位置')
$miPair    = $contextMenu.Items.Add('手机扫码对接 (Web / APK)')
$miBrowser = $contextMenu.Items.Add('在浏览器打开完整看板')
$miTest    = $contextMenu.Items.Add('发送测试通知')
$miReadAll = $contextMenu.Items.Add('全部标为已读')
$miMute    = $contextMenu.Items.Add('切换全局静音')
$contextMenu.Items.Add('-') | Out-Null
$miExit    = $contextMenu.Items.Add('退出 TellMeTray')

$miOpen.Add_Click({ Show-PopupWindow })
$miFloat.Add_Click({
    $miFloat.Checked = -not $miFloat.Checked
    if ($miFloat.Checked) { $floatForm.Show() } else { $floatForm.Hide() }
})
$miResetFloat.Add_Click({
    $wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
    $floatForm.Location = New-Object System.Drawing.Point(($wa.Right - $floatForm.Width - 20), ($wa.Bottom - $floatForm.Height - 24))
    $miFloat.Checked = $true
    $floatForm.Show()
})
$miPair.Add_Click({ $btnPair.PerformClick() })
$miBrowser.Add_Click({
    $url = Build-TellMeUrl -BaseUrl $appState.Config.HubUrl -Path '/' -TokenValue $appState.Config.Token
    Open-SafeHttpUrl -Url $url
})
$miTest.Add_Click({
    $demoSession = [PSCustomObject]@{
        id      = "test-$([Guid]::NewGuid().ToString())"
        tool    = 'antigravity'
        status  = 'completed'
        cwd     = 'C:\workspace\tellme'
        title   = '测试多卡堆叠通知'
        summary = '多条通知从右下角依次堆叠，互不挤掉，点 X 手工关闭'
        host    = $env:COMPUTERNAME
    }
    Send-TrayNotification -NotifyIcon $notifyIcon -Session $demoSession
})
$miReadAll.Add_Click({ $btnReadAll.PerformClick() })
$miMute.Add_Click({ $btnMute.PerformClick() })

# Hover-to-open support on tray icon (guards against stealing focus from right-click menu)
$appState.MenuOpen = $false
$appState.LastHoverPos = [System.Drawing.Point]::Empty

$hoverOpenTimer = New-Object System.Windows.Forms.Timer
$hoverOpenTimer.Interval = 320
$hoverOpenTimer.Add_Tick({
    $hoverOpenTimer.Stop()
    if ($appState.MenuOpen -or $contextMenu.Visible -or $popup.Visible) { return }
    if ([System.Windows.Forms.Control]::MouseButtons -ne [System.Windows.Forms.MouseButtons]::None) { return }
    $cur = [System.Windows.Forms.Cursor]::Position
    $last = $appState.LastHoverPos
    if ([Math]::Abs($cur.X - $last.X) -gt 24 -or [Math]::Abs($cur.Y - $last.Y) -gt 24) { return }
    Show-PopupWindow
})

$contextMenu.Add_Opening({
    $appState.MenuOpen = $true
    $hoverOpenTimer.Stop()
})
$contextMenu.Add_Closed({
    $appState.MenuOpen = $false
    $hoverOpenTimer.Stop()
})

$notifyIcon.ContextMenuStrip = $contextMenu
$notifyIcon.Add_MouseDown({
    param($sender, $e)
    $hoverOpenTimer.Stop()
    if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Right) {
        $appState.MenuOpen = $true
        if ($popup.Visible -and -not $appState.Pinned) {
            $popup.Hide()
        }
    }
})
$notifyIcon.Add_MouseMove({
    if ($appState.MenuOpen -or $contextMenu.Visible -or $popup.Visible) { return }
    if ([System.Windows.Forms.Control]::MouseButtons -ne [System.Windows.Forms.MouseButtons]::None) { return }
    $appState.LastHoverPos = [System.Windows.Forms.Cursor]::Position
    if (-not $hoverOpenTimer.Enabled) {
        $hoverOpenTimer.Start()
    }
})
$notifyIcon.Add_MouseClick({
    param($sender, $e)
    $hoverOpenTimer.Stop()
    if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
        if ($popup.Visible) {
            $popup.Hide()
        } else {
            Show-PopupWindow
        }
    }
})

$notifyIcon.Add_BalloonTipClicked({
    Show-PopupWindow
})

# Desktop Floating Pill hover-to-open, drag-to-move, auto-hide on leave
$appState.FloatDragging = $false
$appState.FloatMoved = $false
$appState.FloatDragOrigin = [System.Drawing.Point]::Empty
$appState.FloatFormOrigin = [System.Drawing.Point]::Empty
$appState.FloatOpenedPopup = $false

$floatHoverTimer = New-Object System.Windows.Forms.Timer
$floatHoverTimer.Interval = 180
$floatHoverTimer.Add_Tick({
    $floatHoverTimer.Stop()
    if ($appState.FloatDragging -or $appState.MenuOpen -or $contextMenu.Visible) { return }
    if (-not $floatForm.Visible) { return }
    $cur = [System.Windows.Forms.Cursor]::Position
    if (-not $floatForm.Bounds.Contains($cur)) { return }
    if (-not $popup.Visible) {
        $appState.FloatOpenedPopup = $true
        Show-PopupWindow -AnchorToFloat $true
    }
})

$floatLeaveTimer = New-Object System.Windows.Forms.Timer
$floatLeaveTimer.Interval = 280
$floatLeaveTimer.Add_Tick({
    if (-not $popup.Visible -or $appState.Pinned -or $appState.MenuOpen -or $contextMenu.Visible) { return }
    if (-not $appState.FloatOpenedPopup) { return }
    $cur = [System.Windows.Forms.Cursor]::Position
    $pBounds = [System.Drawing.Rectangle]::Inflate($popup.Bounds, 14, 14)
    $fBounds = [System.Drawing.Rectangle]::Inflate($floatForm.Bounds, 14, 14)
    if (-not $pBounds.Contains($cur) -and -not $fBounds.Contains($cur)) {
        $appState.FloatOpenedPopup = $false
        $popup.Hide()
    }
})
$floatLeaveTimer.Start()

$floatHoverHandler = {
    if ($appState.FloatDragging -or $appState.MenuOpen -or $contextMenu.Visible) { return }
    if (-not $popup.Visible -and -not $floatHoverTimer.Enabled) {
        $floatHoverTimer.Start()
    }
}
$floatMouseDown = {
    param($sender, $e)
    $floatHoverTimer.Stop()
    if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
        $appState.FloatDragging = $true
        $appState.FloatMoved = $false
        $appState.FloatDragOrigin = [System.Windows.Forms.Cursor]::Position
        $appState.FloatFormOrigin = $floatForm.Location
    } elseif ($e.Button -eq [System.Windows.Forms.MouseButtons]::Right) {
        $appState.MenuOpen = $true
        $contextMenu.Show([System.Windows.Forms.Cursor]::Position)
    }
}
$floatMouseMove = {
    param($sender, $e)
    if ($appState.FloatDragging) {
        $cur = [System.Windows.Forms.Cursor]::Position
        $dx = $cur.X - $appState.FloatDragOrigin.X
        $dy = $cur.Y - $appState.FloatDragOrigin.Y
        if ([Math]::Abs($dx) -gt 4 -or [Math]::Abs($dy) -gt 4) {
            $appState.FloatMoved = $true
            if ($popup.Visible -and -not $appState.Pinned) { $popup.Hide() }
            $floatForm.Location = Clamp-FloatLocation -X ($appState.FloatFormOrigin.X + $dx) -Y ($appState.FloatFormOrigin.Y + $dy)
        }
    } else {
        if (-not $appState.MenuOpen -and -not $contextMenu.Visible -and -not $popup.Visible -and -not $floatHoverTimer.Enabled) {
            $floatHoverTimer.Start()
        }
    }
}
$floatMouseUp = {
    param($sender, $e)
    if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left -and $appState.FloatDragging) {
        $wasMoved = $appState.FloatMoved
        $appState.FloatDragging = $false
        $appState.FloatMoved = $false
        if ($wasMoved) {
            $floatForm.Location = Clamp-FloatLocation -X $floatForm.Left -Y $floatForm.Top
        } else {
            if ($popup.Visible) {
                $appState.FloatOpenedPopup = $false
                $popup.Hide()
            } else {
                $appState.FloatOpenedPopup = $true
                Show-PopupWindow -AnchorToFloat $true
            }
        }
    }
}

foreach ($fc in @($floatForm, $floatInner)) {
    $fc.Add_MouseEnter($floatHoverHandler)
    $fc.Add_MouseDown($floatMouseDown)
    $fc.Add_MouseMove($floatMouseMove)
    $fc.Add_MouseUp($floatMouseUp)
}

# Background SSE + Polling Worker Runspace
$runspace = [System.Management.Automation.Runspaces.RunspaceFactory]::CreateRunspace()
$runspace.Open()
$psWorker = [System.Management.Automation.PowerShell]::Create()
$psWorker.Runspace = $runspace
$psWorker.AddScript({
    param($Shared)
    Add-Type -AssemblyName System.Net.Http
    $backoffSec = 1

    while (-not $Shared.Stop) {
        $hubUrl = [string]$Shared.HubUrl
        $token = [string]$Shared.Token

        $sseUrl = $hubUrl + '/api/stream?client=tray'
        if (-not [string]::IsNullOrWhiteSpace($token)) {
            $sseUrl += '&token=' + [Uri]::EscapeDataString($token)
        }

        $client = New-Object System.Net.Http.HttpClient
        $client.Timeout = [System.Threading.Timeout]::InfiniteTimeSpan
        try {
            $req = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Get, $sseUrl)
            $req.Headers.Accept.ParseAdd('text/event-stream') | Out-Null
            if (-not [string]::IsNullOrWhiteSpace($token)) {
                $req.Headers.Authorization = New-Object System.Net.Http.Headers.AuthenticationHeaderValue('Bearer', $token)
                $req.Headers.Add('X-TellMe-Token', $token)
            }

            $respTask = $client.SendAsync($req, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead)
            $resp = $respTask.GetAwaiter().GetResult()
            if (-not $resp.IsSuccessStatusCode) {
                throw "HTTP $([int]$resp.StatusCode)"
            }

            $Shared.Connected = $true
            $Shared.Queue.Enqueue(@{ Type = '_conn'; Connected = $true })
            $backoffSec = 1

            $stream = $resp.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
            $reader = New-Object System.IO.StreamReader($stream, [System.Text.Encoding]::UTF8)

            $eventName = 'message'
            $dataLines = New-Object System.Collections.Generic.List[string]

            while (-not $Shared.Stop) {
                $line = $reader.ReadLine()
                if ($null -eq $line) { break }

                if ($line -eq '') {
                    if ($dataLines.Count -gt 0) {
                        $payload = ($dataLines -join "`n")
                        $Shared.Queue.Enqueue(@{
                            Type = $eventName
                            Data = $payload
                        })
                        $dataLines.Clear()
                    }
                    $eventName = 'message'
                } elseif ($line.StartsWith(':')) {
                    # heartbeat comment
                } elseif ($line.StartsWith('event:')) {
                    $eventName = $line.Substring(6).Trim()
                } elseif ($line.StartsWith('data:')) {
                    $val = $line.Substring(5)
                    if ($val.StartsWith(' ')) { $val = $val.Substring(1) }
                    $dataLines.Add($val)
                }
            }
            $reader.Dispose()
            $stream.Dispose()
        } catch {
            # Reconnect with backoff
        } finally {
            $client.Dispose()
        }

        if ($Shared.Stop) { break }
        $Shared.Connected = $false
        $Shared.Queue.Enqueue(@{ Type = '_conn'; Connected = $false })

        # Fallback GET /api/sessions before next SSE retry
        try {
            $pollClient = New-Object System.Net.Http.HttpClient
            $pollClient.Timeout = [TimeSpan]::FromSeconds(3)
            $pollUrl = $hubUrl + '/api/sessions?view=flat'
            if (-not [string]::IsNullOrWhiteSpace($token)) {
                $pollClient.DefaultRequestHeaders.Authorization = New-Object System.Net.Http.Headers.AuthenticationHeaderValue('Bearer', $token)
            }
            $jsonStr = $pollClient.GetStringAsync($pollUrl).GetAwaiter().GetResult()
            $Shared.Queue.Enqueue(@{ Type = '_poll'; Data = $jsonStr })
            $pollClient.Dispose()
        } catch {}

        $sleepMs = $backoffSec * 1000
        $elapsed = 0
        while (-not $Shared.Stop -and $elapsed -lt $sleepMs) {
            Start-Sleep -Milliseconds 250
            $elapsed += 250
        }
        $backoffSec = [Math]::Min($backoffSec * 2, 30)
    }
}).AddArgument($shared) | Out-Null

$workerAsync = $psWorker.BeginInvoke()

# UI Timer draining SSE queue
$uiTimer = New-Object System.Windows.Forms.Timer
$uiTimer.Interval = 200
$uiTimer.Add_Tick({
    $item = $null
    $needsRefresh = $false
    while ($shared.Queue.TryDequeue([ref]$item)) {
        $type = [string]$item.Type
        if ($type -eq '_conn') {
            $appState.Connected = [bool]$item.Connected
            $needsRefresh = $true
            continue
        }

        try {
            $obj = ([string]$item.Data) | ConvertFrom-Json
        } catch {
            continue
        }

        switch ($type) {
            { $_ -in @('snapshot', 'state_change', '_poll') } {
                $sess = Get-SafeProp $obj 'sessions' $null
                if ($null -ne $sess) {
                    $appState.Sessions = @($sess)
                }
                $cObj = Get-SafeProp $obj 'counts' $null
                if ($null -ne $cObj) {
                    $appState.Counts = Convert-CountsObject $cObj
                }
                if ($obj.PSObject.Properties['muted']) {
                    $appState.Muted = [bool]$obj.muted
                }
                $needsRefresh = $true
            }
            'session_upsert' {
                $cObj = Get-SafeProp $obj 'counts' $null
                if ($null -ne $cObj) {
                    $appState.Counts = Convert-CountsObject $cObj
                }
                if ($obj.PSObject.Properties['muted']) {
                    $appState.Muted = [bool]$obj.muted
                }

                # Refresh flat list when popup is visible or upsert arrives
                $fresh = Invoke-TellMeApi -Config $appState.Config -Method 'GET' -Path '/api/sessions?view=flat'
                if ($fresh -and (Get-SafeProp $fresh 'ok' $false)) {
                    $sess = Get-SafeProp $fresh 'sessions' $null
                    if ($null -ne $sess) {
                        $appState.Sessions = @($sess)
                    }
                }

                $shouldNotify = [bool](Get-SafeProp $obj 'shouldNotify' $false)
                $upSession = Get-SafeProp $obj 'session' $null
                if ($shouldNotify -and (-not $appState.Muted) -and ($null -ne $upSession)) {
                    Send-TrayNotification -NotifyIcon $notifyIcon -Session $upSession
                }
                $needsRefresh = $true
            }
            'mute_change' {
                if ($obj.PSObject.Properties['muted']) {
                    $appState.Muted = [bool]$obj.muted
                    $needsRefresh = $true
                }
            }
        }
    }

    if ($needsRefresh) {
        Update-TrayIndicator
        if ($popup.Visible) {
            Render-SessionList
        }
    }
})
$uiTimer.Start()

$appContext = New-Object System.Windows.Forms.ApplicationContext

$miExit.Add_Click({
    $shared.Stop = $true
    $uiTimer.Stop()
    $hoverOpenTimer.Stop()
    $floatHoverTimer.Stop()
    $floatLeaveTimer.Stop()
    Close-AllFloatingToasts
    $notifyIcon.Visible = $false
    $notifyIcon.Dispose()
    try { $floatForm.Close(); $floatForm.Dispose() } catch {}
    $popup.Close()
    $appContext.ExitThread()
})

try {
    [System.Windows.Forms.Application]::Run($appContext)
} finally {
    $shared.Stop = $true
    $uiTimer.Stop()
    try { $hoverOpenTimer.Stop() } catch {}
    try { $floatHoverTimer.Stop() } catch {}
    try { $floatLeaveTimer.Stop() } catch {}
    Close-AllFloatingToasts
    $notifyIcon.Visible = $false
    try { $floatForm.Close(); $floatForm.Dispose() } catch {}
    if ($appState.CurrentHandle -ne [IntPtr]::Zero) {
        [TellMeNative]::DestroyIcon($appState.CurrentHandle) | Out-Null
    }
    try { $psWorker.Stop() } catch {}
    try { $psWorker.Dispose() } catch {}
    try { $runspace.Close() } catch {}
}
