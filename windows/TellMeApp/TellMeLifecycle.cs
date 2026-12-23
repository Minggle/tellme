using System.Diagnostics;
using System.Management;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json.Nodes;
using Microsoft.Win32;

namespace TellMeApp;

internal static class TellMeLifecycle
{
    public const string SingleInstanceMutexName = "TellMeApp_SingleInstance_Mutex";
    public const string ShutdownEventName = "TellMeApp_Shutdown_Event";
    public const string RunRegKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    public const string RunValueName = "TellMe";
    public const string ProtocolScheme = "tellme";

    private static readonly string[] LegacyStartupShortcuts =
    {
        "TellMe.lnk",
        "TellMe-Hub.lnk",
        "TellMe-Tray.lnk",
        "TellMe-NotifyWatcher.lnk",
    };

    private static readonly object HubLock = new();
    private static Process? _ownedHubProcess;

    public static void HandleProtocolLaunch(string rawUri)
    {
        try
        {
            if (!Uri.TryCreate(rawUri, UriKind.Absolute, out var uri)) return;
            var host = (uri.Host ?? "").ToLowerInvariant();
            if (host != "focus") return;

            var query = uri.Query.TrimStart('?');
            string sessionId = "";
            foreach (var part in query.Split(new[] { '&' }, StringSplitOptions.RemoveEmptyEntries))
            {
                var idx = part.IndexOf('=');
                if (idx <= 0) continue;
                var k = Uri.UnescapeDataString(part.Substring(0, idx));
                var v = Uri.UnescapeDataString(part.Substring(idx + 1));
                if (string.Equals(k, "id", StringComparison.OrdinalIgnoreCase))
                {
                    sessionId = v.Trim();
                    break;
                }
            }
            if (string.IsNullOrWhiteSpace(sessionId)) return;

            var cfg = TellMeConfig.Load();
            using var client = new HttpClient { Timeout = TimeSpan.FromSeconds(4) };
            using var req = new HttpRequestMessage(HttpMethod.Post, $"{cfg.HubUrl}/api/sessions/{Uri.EscapeDataString(sessionId)}/focus");
            if (!string.IsNullOrWhiteSpace(cfg.Token))
            {
                req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", cfg.Token);
                req.Headers.Add("X-TellMe-Token", cfg.Token);
            }
            req.Content = new StringContent("{}", Encoding.UTF8, "application/json");
            client.SendAsync(req).GetAwaiter().GetResult();
        }
        catch { }
    }

    public static void EnsureProtocolRegistered()
    {
        try
        {
            var exePath = Application.ExecutablePath;
            if (string.IsNullOrWhiteSpace(exePath)) return;

            using var proto = Registry.CurrentUser.CreateSubKey($@"Software\Classes\{ProtocolScheme}");
            proto?.SetValue("", "URL:TellMe Protocol", RegistryValueKind.String);
            proto?.SetValue("URL Protocol", "", RegistryValueKind.String);
            using var cmd = Registry.CurrentUser.CreateSubKey($@"Software\Classes\{ProtocolScheme}\shell\open\command");
            cmd?.SetValue("", $"\"{exePath}\" \"%1\"", RegistryValueKind.String);
        }
        catch { }
    }

    public static bool IsAutoStartEnabled()
    {
        try
        {
            using var key = Registry.CurrentUser.OpenSubKey(RunRegKey, writable: false);
            return key?.GetValue(RunValueName) is string val && !string.IsNullOrWhiteSpace(val);
        }
        catch
        {
            return false;
        }
    }

    public static void SetAutoStart(bool enabled)
    {
        try
        {
            using var key = Registry.CurrentUser.OpenSubKey(RunRegKey, writable: true) ?? Registry.CurrentUser.CreateSubKey(RunRegKey);
            if (!enabled)
            {
                key?.DeleteValue(RunValueName, throwOnMissingValue: false);
            }
            else
            {
                var exePath = Application.ExecutablePath;
                key?.SetValue(RunValueName, $"\"{exePath}\"", RegistryValueKind.String);
            }
        }
        catch { }
    }

    public static bool IsLoopbackHub(TellMeConfig cfg, out Uri? uri)
    {
        uri = null;
        if (!Uri.TryCreate(cfg.HubUrl, UriKind.Absolute, out var parsed)) return false;
        var host = parsed.Host.ToLowerInvariant();
        if (host != "127.0.0.1" && host != "localhost") return false;
        uri = parsed;
        return true;
    }

    public static string? ResolveAppDir()
    {
        var baseDir = AppContext.BaseDirectory.TrimEnd('\\', '/');
        if (File.Exists(Path.Combine(baseDir, "src", "server.mjs")))
        {
            return baseDir;
        }
        var parentDir = Path.GetDirectoryName(baseDir);
        if (!string.IsNullOrWhiteSpace(parentDir) && File.Exists(Path.Combine(parentDir, "src", "server.mjs")))
        {
            return parentDir;
        }
        return null;
    }

    public static string? ReadPackageVersion(string appDir)
    {
        try
        {
            var pkgPath = Path.Combine(appDir, "package.json");
            if (!File.Exists(pkgPath)) return null;
            var obj = JsonNode.Parse(File.ReadAllText(pkgPath, Encoding.UTF8))?.AsObject();
            var ver = obj?["version"]?.GetValue<string>()?.Trim();
            return string.IsNullOrWhiteSpace(ver) ? null : ver;
        }
        catch
        {
            return null;
        }
    }

    public static string? FindNodeExe()
    {
        var candidates = new List<string>();
        var pf64 = Environment.GetEnvironmentVariable("ProgramW6432");
        if (!string.IsNullOrWhiteSpace(pf64)) candidates.Add(Path.Combine(pf64, "nodejs", "node.exe"));
        var pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        if (!string.IsNullOrWhiteSpace(pf)) candidates.Add(Path.Combine(pf, "nodejs", "node.exe"));
        var pf86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
        if (!string.IsNullOrWhiteSpace(pf86)) candidates.Add(Path.Combine(pf86, "nodejs", "node.exe"));
        var localApp = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        if (!string.IsNullOrWhiteSpace(localApp)) candidates.Add(Path.Combine(localApp, "Programs", "nodejs", "node.exe"));
        var nvmSymlink = Environment.GetEnvironmentVariable("NVM_SYMLINK");
        if (!string.IsNullOrWhiteSpace(nvmSymlink)) candidates.Add(Path.Combine(nvmSymlink, "node.exe"));

        var pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
        foreach (var part in pathEnv.Split(new[] { Path.PathSeparator }, StringSplitOptions.RemoveEmptyEntries))
        {
            var trimmed = part.Trim().Trim('"');
            if (!string.IsNullOrWhiteSpace(trimmed))
            {
                candidates.Add(Path.Combine(trimmed, "node.exe"));
            }
        }
        foreach (var candidate in candidates)
        {
            try
            {
                if (File.Exists(candidate)) return candidate;
            }
            catch { }
        }
        return null;
    }

    public static (bool Alive, string Version) ProbeLocalHealth(TellMeConfig cfg, int timeoutMs = 1200)
    {
        try
        {
            using var client = new HttpClient { Timeout = TimeSpan.FromMilliseconds(timeoutMs) };
            var json = client.GetStringAsync($"{cfg.HubUrl}/api/health").GetAwaiter().GetResult();
            var obj = JsonNode.Parse(json)?.AsObject();
            var ok = obj?["ok"]?.GetValue<bool>() ?? false;
            var ver = obj?["version"]?.GetValue<string>()?.Trim() ?? "";
            return (ok, ver);
        }
        catch
        {
            return (false, "");
        }
    }

    public static bool TryRequestLocalShutdown(TellMeConfig cfg, int timeoutMs = 1200)
    {
        if (!IsLoopbackHub(cfg, out _)) return false;
        try
        {
            using var client = new HttpClient { Timeout = TimeSpan.FromMilliseconds(timeoutMs) };
            using var req = new HttpRequestMessage(HttpMethod.Post, $"{cfg.HubUrl}/api/shutdown");
            if (!string.IsNullOrWhiteSpace(cfg.Token))
            {
                req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", cfg.Token);
                req.Headers.Add("X-TellMe-Token", cfg.Token);
            }
            req.Content = new StringContent("{}", Encoding.UTF8, "application/json");
            using var resp = client.SendAsync(req).GetAwaiter().GetResult();
            return resp.IsSuccessStatusCode;
        }
        catch
        {
            return false;
        }
    }

    public static bool WaitForLocalHubExit(TellMeConfig cfg, int maxWaitMs = 2500)
    {
        var deadline = Environment.TickCount + maxWaitMs;
        while (unchecked(deadline - Environment.TickCount) > 0)
        {
            if (!ProbeLocalHealth(cfg, 400).Alive)
            {
                return true;
            }
            Thread.Sleep(150);
        }
        return !ProbeLocalHealth(cfg, 400).Alive;
    }

    public static void KillMatchingCompanionProcesses(string appDir, bool includeLegacyScripts = true)
    {
        if (string.IsNullOrWhiteSpace(appDir)) return;
        var currentPid = Process.GetCurrentProcess().Id;
        var normalizedDir = appDir.TrimEnd('\\', '/');
        try
        {
            using var searcher = new ManagementObjectSearcher(
                "SELECT ProcessId, CommandLine FROM Win32_Process WHERE Name = 'node.exe' OR Name = 'powershell.exe'");
            using var results = searcher.Get();
            foreach (ManagementObject obj in results)
            {
                using (obj)
                {
                    var cmd = obj["CommandLine"] as string;
                    if (string.IsNullOrWhiteSpace(cmd)) continue;
                    var cmdText = cmd!;
                    var pidObj = obj["ProcessId"];
                    if (pidObj is null) continue;
                    var pid = Convert.ToInt32(pidObj);
                    if (pid == currentPid || pid <= 0) continue;

                    bool inAppDir = cmdText.IndexOf(normalizedDir, StringComparison.OrdinalIgnoreCase) >= 0;
                    bool isServer = cmdText.IndexOf(@"src\server.mjs", StringComparison.OrdinalIgnoreCase) >= 0
                        || cmdText.IndexOf("src/server.mjs", StringComparison.OrdinalIgnoreCase) >= 0;
                    bool isLegacyScript = includeLegacyScripts && (
                        cmdText.IndexOf("win-notify-watcher.ps1", StringComparison.OrdinalIgnoreCase) >= 0
                        || cmdText.IndexOf("TellMeTray.ps1", StringComparison.OrdinalIgnoreCase) >= 0);

                    if (inAppDir && (isServer || isLegacyScript))
                    {
                        try
                        {
                            using var proc = Process.GetProcessById(pid);
                            proc.Kill();
                            proc.WaitForExit(1500);
                        }
                        catch { }
                    }
                }
            }
        }
        catch { }
    }

    public static Process? StartLocalHubProcess(string appDir)
    {
        var serverPath = Path.Combine(appDir, "src", "server.mjs");
        if (!File.Exists(serverPath)) return null;
        var nodeExe = FindNodeExe();
        if (string.IsNullOrWhiteSpace(nodeExe)) return null;

        try
        {
            var psi = new ProcessStartInfo
            {
                FileName = nodeExe,
                Arguments = $"\"{serverPath}\"",
                WorkingDirectory = appDir,
                UseShellExecute = false,
                CreateNoWindow = true,
            };
            psi.Environment["TELLME_PARENT_PID"] = Process.GetCurrentProcess().Id.ToString();
            return Process.Start(psi);
        }
        catch
        {
            return null;
        }
    }

    public static Task EnsureLocalHubRunningAsync(TellMeConfig cfg, bool forceRestart, Func<bool> isExiting)
    {
        var snapshot = cfg.Clone();
        return Task.Run(() =>
        {
            try
            {
                if (isExiting() || !IsLoopbackHub(snapshot, out _)) return;
                var appDir = ResolveAppDir();
                if (string.IsNullOrWhiteSpace(appDir)) return;

                var targetVersion = ReadPackageVersion(appDir!) ?? SessionFormatters.GetAppVersionString();
                var health = ProbeLocalHealth(snapshot, 1000);
                if (health.Alive)
                {
                    var versionMatches = !string.IsNullOrEmpty(health.Version) &&
                        string.Equals(health.Version, targetVersion, StringComparison.OrdinalIgnoreCase);
                    if (!forceRestart && versionMatches)
                    {
                        return;
                    }

                    if (TryRequestLocalShutdown(snapshot, 1200))
                    {
                        WaitForLocalHubExit(snapshot, 2500);
                    }

                    if (ProbeLocalHealth(snapshot, 400).Alive)
                    {
                        KillMatchingCompanionProcesses(appDir!, includeLegacyScripts: false);
                        WaitForLocalHubExit(snapshot, 2000);
                    }
                }

                if (isExiting()) return;
                if (ProbeLocalHealth(snapshot, 400).Alive) return;

                var proc = StartLocalHubProcess(appDir!);
                if (proc is not null)
                {
                    lock (HubLock)
                    {
                        if (isExiting())
                        {
                            try { if (!proc.HasExited) proc.Kill(); } catch { }
                            proc.Dispose();
                        }
                        else
                        {
                            _ownedHubProcess?.Dispose();
                            _ownedHubProcess = proc;
                        }
                    }
                }
            }
            catch { }
        });
    }

    public static Task StopLocalCompanionProcessesAsync(TellMeConfig cfg)
    {
        var snapshot = cfg.Clone();
        return Task.Run(() =>
        {
            try
            {
                Process? owned;
                lock (HubLock)
                {
                    owned = _ownedHubProcess;
                    _ownedHubProcess = null;
                }

                if (owned is not null)
                {
                    try
                    {
                        if (!owned.HasExited)
                        {
                            owned.Kill();
                            owned.WaitForExit(1500);
                        }
                    }
                    catch { }
                    finally
                    {
                        owned.Dispose();
                    }
                }

                if (!IsLoopbackHub(snapshot, out _)) return;

                var appDir = ResolveAppDir();
                bool shutdownHandled;
                if (!ProbeLocalHealth(snapshot, 400).Alive)
                {
                    shutdownHandled = true;
                }
                else if (TryRequestLocalShutdown(snapshot, 1200))
                {
                    shutdownHandled = WaitForLocalHubExit(snapshot, 2000);
                }
                else
                {
                    shutdownHandled = false;
                }

                if (!shutdownHandled && !string.IsNullOrWhiteSpace(appDir))
                {
                    KillMatchingCompanionProcesses(appDir!, includeLegacyScripts: true);
                }
            }
            catch { }
        });
    }

    public static void SignalRunningAppShutdownAndWait(int maxWaitMs = 3000)
    {
        try
        {
            if (EventWaitHandle.TryOpenExisting(ShutdownEventName, out var ev))
            {
                using (ev)
                {
                    ev.Set();
                }
            }
            else
            {
                return;
            }
        }
        catch
        {
            return;
        }

        var deadline = Environment.TickCount + maxWaitMs;
        while (unchecked(deadline - Environment.TickCount) > 0)
        {
            try
            {
                if (Mutex.TryOpenExisting(SingleInstanceMutexName, out var existingMutex))
                {
                    existingMutex.Dispose();
                    Thread.Sleep(100);
                    continue;
                }
                return;
            }
            catch
            {
                return;
            }
        }
    }

    public static void RemoveStartupEntries()
    {
        try
        {
            var startupDir = Environment.GetFolderPath(Environment.SpecialFolder.Startup);
            if (!string.IsNullOrWhiteSpace(startupDir) && Directory.Exists(startupDir))
            {
                foreach (var name in LegacyStartupShortcuts)
                {
                    var lnk = Path.Combine(startupDir, name);
                    try
                    {
                        if (File.Exists(lnk)) File.Delete(lnk);
                    }
                    catch { }
                }
            }
        }
        catch { }

        try
        {
            using var key = Registry.CurrentUser.OpenSubKey(RunRegKey, writable: true);
            if (key is not null)
            {
                foreach (var valueName in key.GetValueNames())
                {
                    if (valueName.StartsWith("TellMe", StringComparison.OrdinalIgnoreCase))
                    {
                        try { key.DeleteValue(valueName, throwOnMissingValue: false); } catch { }
                    }
                }
            }
        }
        catch { }
    }

    public static void RunUninstallCleanup()
    {
        try { RemoveStartupEntries(); } catch { }
        try { NotificationService.UninstallCompat(); } catch { }
        try { SignalRunningAppShutdownAndWait(3000); } catch { }

        var cfg = TellMeConfig.Load();
        if (IsLoopbackHub(cfg, out _))
        {
            if (TryRequestLocalShutdown(cfg, 1200))
            {
                WaitForLocalHubExit(cfg, 2000);
            }
        }

        var appDir = ResolveAppDir();
        if (!string.IsNullOrWhiteSpace(appDir))
        {
            KillMatchingCompanionProcesses(appDir!, includeLegacyScripts: true);
        }
    }
}
