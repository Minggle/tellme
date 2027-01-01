import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { TOOL_META } from './protocol.mjs';

const execFileAsync = promisify(execFile);

function parseIpv4Octets(ip) {
  if (typeof ip !== 'string') return null;
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums;
}

export function isCgnatIpv4(ip) {
  const o = parseIpv4Octets(ip);
  return Boolean(o && o[0] === 100 && o[1] >= 64 && o[1] <= 127);
}

export function isLinkLocalIpv4(ip) {
  const o = parseIpv4Octets(ip);
  return Boolean(o && o[0] === 169 && o[1] === 254);
}

export function isBenchmarkOrProxyTunIpv4(ip) {
  const o = parseIpv4Octets(ip);
  return Boolean(o && o[0] === 198 && (o[1] === 18 || o[1] === 19));
}

export function isPrivateLanIpv4(ip) {
  const o = parseIpv4Octets(ip);
  if (!o) return false;
  if (o[0] === 192 && o[1] === 168) return true;
  if (o[0] === 10) return true;
  if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return true;
  return false;
}

function getInterfaceRank(ifName, ip) {
  const nameLower = String(ifName || '').toLowerCase();
  let score = 0;
  if (/^(en0|wi-?fi|wlan0|ethernet)$/.test(nameLower)) score += 100;
  else if (/^(en\d+|eth\d+|wl)/.test(nameLower)) score += 60;
  else if (/^(utun|tun|tap|veth|bridge|docker)/.test(nameLower)) score -= 50;

  if (ip.startsWith('192.168.')) score += 30;
  else if (ip.startsWith('10.')) score += 20;
  else if (ip.startsWith('172.')) score += 10;
  return score;
}

export function extractLanAndCgnatFromInterfaces(interfaces = os.networkInterfaces()) {
  const lanCandidates = [];
  const cgnatCandidates = [];

  for (const [ifName, entries] of Object.entries(interfaces || {})) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!entry || entry.internal) continue;
      const isV4 = entry.family === 'IPv4' || entry.family === 4;
      if (!isV4 || !entry.address) continue;

      const ip = entry.address;
      if (isCgnatIpv4(ip)) {
        if (!cgnatCandidates.includes(ip)) {
          cgnatCandidates.push(ip);
        }
        continue;
      }
      if (isLinkLocalIpv4(ip) || isBenchmarkOrProxyTunIpv4(ip)) {
        continue;
      }
      if (isPrivateLanIpv4(ip)) {
        lanCandidates.push({ ifName, ip, score: getInterfaceRank(ifName, ip) });
      }
    }
  }

  lanCandidates.sort((a, b) => b.score - a.score || a.ip.localeCompare(b.ip));
  const lanIps = [];
  for (const item of lanCandidates) {
    if (!lanIps.includes(item.ip)) lanIps.push(item.ip);
  }

  return { lanIps, cgnatIps: cgnatCandidates };
}

async function queryTailscaleCli(execImpl = execFileAsync) {
  const candidates =
    process.platform === 'win32'
      ? ['tailscale', 'C:\\Program Files\\Tailscale\\tailscale.exe']
      : process.platform === 'darwin'
        ? ['tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale']
        : ['tailscale'];

  for (const bin of candidates) {
    try {
      const { stdout } = await execImpl(bin, ['status', '--json'], {
        timeout: 1200,
        windowsHide: true,
      });
      if (stdout && stdout.trim()) {
        return JSON.parse(stdout);
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

const NETWORK_INFO_CACHE_TTL_MS = 30_000;
let networkInfoCache = null; // { expiresAt, base }
let networkInfoInFlight = null;

function formatNetworkInfoForPort(base, numericPort) {
  return {
    lanIps: [...base.lanIps],
    tailscaleIps: [...base.tailscaleIps],
    primaryLanIp: base.primaryLanIp,
    primaryTailscaleIp: base.primaryTailscaleIp,
    magicDns: base.magicDns,
    urls: {
      local: `http://127.0.0.1:${numericPort}`,
      lan: base.primaryLanIp ? `http://${base.primaryLanIp}:${numericPort}` : null,
      tailscale: base.primaryTailscaleIp ? `http://${base.primaryTailscaleIp}:${numericPort}` : null,
      magicDns: base.magicDns ? `http://${base.magicDns}:${numericPort}` : null,
    },
  };
}

async function discoverNetworkBase(options = {}) {
  const interfaces = options.interfaces || os.networkInterfaces();
  const { lanIps, cgnatIps } = extractLanAndCgnatFromInterfaces(interfaces);

  let tailscaleStatus = options.tailscaleStatus || null;
  if (!tailscaleStatus && !options.skipTailscaleCli) {
    tailscaleStatus = await queryTailscaleCli(options.execFileAsync || execFileAsync);
  }

  const tailscaleIps = [];
  let magicDns = null;

  if (tailscaleStatus && typeof tailscaleStatus === 'object') {
    const rawIps = Array.isArray(tailscaleStatus.TailscaleIPs)
      ? tailscaleStatus.TailscaleIPs
      : Array.isArray(tailscaleStatus.Self?.TailscaleIPs)
        ? tailscaleStatus.Self.TailscaleIPs
        : [];
    for (const ip of rawIps) {
      if (typeof ip === 'string' && parseIpv4Octets(ip) && !tailscaleIps.includes(ip)) {
        tailscaleIps.push(ip);
      }
    }
    const dnsName = tailscaleStatus.Self?.DNSName;
    if (typeof dnsName === 'string' && dnsName.trim()) {
      magicDns = dnsName.trim().replace(/\.+$/, '');
    }
  }

  for (const ip of cgnatIps) {
    if (!tailscaleIps.includes(ip)) {
      tailscaleIps.push(ip);
    }
  }

  return {
    lanIps,
    tailscaleIps,
    primaryLanIp: lanIps[0] || null,
    primaryTailscaleIp: tailscaleIps[0] || null,
    magicDns,
  };
}

export function clearNetworkInfoCache() {
  networkInfoCache = null;
  networkInfoInFlight = null;
}

export async function getNetworkInfo(port = 3789, options = {}) {
  const numericPort = Number(port) || 3789;
  const hasMockOptions = Boolean(
    options.interfaces ||
      options.tailscaleStatus ||
      options.execFileAsync ||
      options.skipTailscaleCli,
  );
  const forceRefresh = Boolean(options.forceRefresh);

  if (hasMockOptions) {
    const base = await discoverNetworkBase(options);
    return formatNetworkInfoForPort(base, numericPort);
  }

  const now = Date.now();
  if (!forceRefresh && networkInfoCache && now < networkInfoCache.expiresAt) {
    return formatNetworkInfoForPort(networkInfoCache.base, numericPort);
  }

  if (!forceRefresh && networkInfoInFlight) {
    const base = await networkInfoInFlight;
    return formatNetworkInfoForPort(base, numericPort);
  }

  const promise = discoverNetworkBase(options)
    .then((base) => {
      networkInfoCache = {
        expiresAt: Date.now() + NETWORK_INFO_CACHE_TTL_MS,
        base,
      };
      return base;
    })
    .finally(() => {
      if (networkInfoInFlight === promise) {
        networkInfoInFlight = null;
      }
    });

  networkInfoInFlight = promise;
  const base = await promise;
  return formatNetworkInfoForPort(base, numericPort);
}

export async function sendNativeNotification(payload = {}, context = {}) {
  const { title = 'TellMe', body = '', subtitle = '', level = 'info' } = payload;
  const config = context.config || {};
  const platform = context.platform || process.platform;
  const execImpl = context.execFileAsync;

  if (
    config.nativeNotifications === false ||
    process.env.TELLME_NATIVE_NOTIFY === '0' ||
    process.env.TELLME_NATIVE_NOTIFY === 'false' ||
    context.muted === true ||
    config.muted === true
  ) {
    return { sent: false, reason: 'disabled_or_muted' };
  }

  const activeClients = context.activeClients
    ? Array.from(context.activeClients)
    : [];
  if (platform === 'darwin' && activeClients.includes('menubar')) {
    return { sent: false, reason: 'suppressed_by_menubar' };
  }
  if (platform === 'win32' && activeClients.includes('tray')) {
    return { sent: false, reason: 'suppressed_by_tray' };
  }

  if (!execImpl && process.env.NODE_TEST_CONTEXT && !context.forceInTest) {
    return { sent: false, reason: 'test_env' };
  }

  const runner = execImpl || execFileAsync;

  if (platform === 'darwin') {
    const script = [
      'on run argv',
      '  set nTitle to item 1 of argv',
      '  set nSubtitle to item 2 of argv',
      '  set nBody to item 3 of argv',
      '  if nSubtitle is not "" then',
      '    display notification nBody with title nTitle subtitle nSubtitle',
      '  else',
      '    display notification nBody with title nTitle',
      '  end if',
      'end run',
    ].join('\n');

    try {
      await runner(
        '/usr/bin/osascript',
        ['-e', script, String(title), String(subtitle || ''), String(body || level)],
        { timeout: 2500 },
      );
      return { sent: true, method: 'osascript' };
    } catch (err) {
      return { sent: false, reason: 'osascript_failed', error: err?.message };
    }
  }

  if (platform === 'win32') {
    const psScript = `
$t = $env:TELLME_NOTIFY_TITLE
$b = $env:TELLME_NOTIFY_BODY
$aumid = 'TellMe.Desktop'
try {
  $regPath = "HKCU:\\Software\\Classes\\AppUserModelId\\$aumid"
  if (-not (Test-Path $regPath)) { New-Item -Path $regPath -Force | Out-Null }
  Set-ItemProperty -Path $regPath -Name 'DisplayName' -Value 'TellMe' -ErrorAction SilentlyContinue
  $notifReg = "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Notifications\\Settings\\$aumid"
  if (-not (Test-Path $notifReg)) { New-Item -Path $notifReg -Force | Out-Null }
  Set-ItemProperty -Path $notifReg -Name 'ShowInActionCenter' -Type DWord -Value 1 -ErrorAction SilentlyContinue
  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
  $xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
  $texts = $xml.GetElementsByTagName('text')
  $texts.Item(0).AppendChild($xml.CreateTextNode($t)) | Out-Null
  $texts.Item(1).AppendChild($xml.CreateTextNode($b)) | Out-Null
  $toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($aumid).Show($toast)
} catch {
  exit 1
}
`.trim();

    try {
      await runner(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
        {
          timeout: 3000,
          windowsHide: true,
          env: {
            ...process.env,
            TELLME_NOTIFY_TITLE: String(title),
            TELLME_NOTIFY_BODY: String(subtitle ? `${subtitle} — ${body}` : body),
          },
        },
      );
      return { sent: true, method: 'winrt_toast' };
    } catch (err) {
      return { sent: false, reason: 'winrt_failed', error: err?.message };
    }
  }

  return { sent: false, reason: 'unsupported_platform' };
}

async function isMacProcessRunning(processName, runner) {
  try {
    await runner('/usr/bin/pgrep', ['-xi', processName], { timeout: 1000 });
    return true;
  } catch {
    return false;
  }
}

export async function focusToolWindow({ tool, cwd, host } = {}, context = {}) {
  const config = context.config || {};
  const platform = context.platform || process.platform;
  const runner = context.execFileAsync || execFileAsync;

  const localHosts = new Set(
    [config.hostAlias, os.hostname(), 'localhost', '127.0.0.1'].filter(Boolean),
  );
  const isLocalHerdrTool = tool === 'kimi_code' || tool === 'opencode';
  if (host && !localHosts.has(host) && !isLocalHerdrTool) {
    return { focused: false, reason: 'remote_host', method: 'none' };
  }

  if (platform === 'darwin') {
    const candidates = TOOL_META[tool]?.macosApps || ['Terminal'];
    let chosenApp = candidates[0] || 'Terminal';

    if (candidates.length > 1) {
      let foundRunning = false;
      for (const appName of candidates) {
        if (await isMacProcessRunning(appName, runner)) {
          chosenApp = appName;
          foundRunning = true;
          break;
        }
      }
      if (!foundRunning) {
        chosenApp = TOOL_META[tool]?.macosApp || candidates[candidates.length - 1] || 'Terminal';
      }
    }

    const args = ['-a', chosenApp];
    if (tool === 'antigravity' && cwd) {
      args.push(String(cwd));
    }

    try {
      await runner('/usr/bin/open', args, { timeout: 2500 });
      return { focused: true, method: `open:${chosenApp}` };
    } catch (err) {
      // Fallback to Terminal if primary app is not installed
      if (chosenApp !== 'Terminal') {
        try {
          await runner('/usr/bin/open', ['-a', 'Terminal'], { timeout: 2500 });
          return { focused: true, method: 'open:Terminal' };
        } catch {
          // ignore
        }
      }
      return { focused: false, reason: 'open_failed', error: err?.message, method: `open:${chosenApp}` };
    }
  }

  if (platform === 'win32') {
    const processNames = TOOL_META[tool]?.winProcessNames || ['WindowsTerminal'];
    const projectHint = cwd ? path.basename(String(cwd).replace(/[\\/]+$/, '')) : '';
    const psScript = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class WinFocusHelper {
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
}
"@
$targets = ($env:TELLME_FOCUS_TARGETS -split ',')
$hint = [string]$env:TELLME_FOCUS_HINT
$wshell = New-Object -ComObject WScript.Shell
$candidates = @()
foreach ($name in $targets) {
  $procs = Get-Process -Name $name -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }
  if ($procs) { $candidates += $procs }
}
if ($candidates.Count -eq 0) { exit 1 }
$chosen = $null
if (-not [string]::IsNullOrWhiteSpace($hint)) {
  $chosen = $candidates | Where-Object { $_.MainWindowTitle -and $_.MainWindowTitle.IndexOf($hint, [StringComparison]::OrdinalIgnoreCase) -ge 0 } | Select-Object -First 1
}
if ($null -eq $chosen) { $chosen = $candidates[0] }
$hwnd = $chosen.MainWindowHandle
if ([WinFocusHelper]::IsIconic($hwnd)) { [WinFocusHelper]::ShowWindow($hwnd, 9) | Out-Null }
[WinFocusHelper]::BringWindowToTop($hwnd) | Out-Null
[WinFocusHelper]::SetForegroundWindow($hwnd) | Out-Null
try { $wshell.AppActivate($chosen.Id) | Out-Null } catch {}
Write-Output $chosen.ProcessName
exit 0
`.trim();

    try {
      const { stdout } = await runner(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
        {
          timeout: 3500,
          windowsHide: true,
          env: {
            ...process.env,
            TELLME_FOCUS_TARGETS: processNames.join(','),
            TELLME_FOCUS_HINT: projectHint,
          },
        },
      );
      const matched = String(stdout || '').trim() || processNames[0];
      return { focused: true, method: `win:${matched}` };
    } catch (err) {
      return { focused: false, reason: 'win_activate_failed', error: err?.message, method: 'win32' };
    }
  }

  return { focused: false, reason: 'unsupported_platform', method: 'none' };
}
