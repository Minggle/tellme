using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json.Nodes;
using Microsoft.Win32;

namespace TellMeApp;

internal sealed class UpdateSettings
{
    public const string RegKeyPath = @"Software\TellMe";

    public string ProxyUrl { get; set; } = "";
    public string GithubToken { get; set; } = "";

    public static UpdateSettings Load()
    {
        try
        {
            using var key = Registry.CurrentUser.OpenSubKey(RegKeyPath, writable: false);
            return new UpdateSettings
            {
                ProxyUrl = (key?.GetValue("UpdateProxyUrl") as string)?.Trim() ?? "",
                GithubToken = (key?.GetValue("UpdateGitHubToken") as string)?.Trim() ?? "",
            };
        }
        catch
        {
            return new UpdateSettings();
        }
    }

    public void Save()
    {
        try
        {
            using var key = Registry.CurrentUser.CreateSubKey(RegKeyPath);
            key?.SetValue("UpdateProxyUrl", (ProxyUrl ?? "").Trim(), RegistryValueKind.String);
            key?.SetValue("UpdateGitHubToken", (GithubToken ?? "").Trim(), RegistryValueKind.String);
        }
        catch { }
    }
}

internal sealed class ReleaseCheckResult
{
    public string LatestTag { get; set; } = "";
    public string ReleasePageUrl { get; set; } = "";
    public string SetupDownloadUrl { get; set; } = "";
    public string PublishedLocal { get; set; } = "";
    public bool HasUpdate { get; set; }
}

internal static class UpdateChecker
{
    public const string RepoUrl = "https://github.com/Minggle/tellme";
    public const string LatestReleaseApiUrl = "https://api.github.com/repos/Minggle/tellme/releases/latest";

    public static (Uri? ProxyUri, bool IsSocks) ParseUpdateProxy(string proxyRaw)
    {
        var trimmed = (proxyRaw ?? "").Trim();
        if (string.IsNullOrEmpty(trimmed)) return (null, false);

        var normalized = trimmed;
        if (normalized.StartsWith("socks://", StringComparison.OrdinalIgnoreCase))
        {
            normalized = "socks5://" + normalized.Substring("socks://".Length);
        }
        else if (normalized.IndexOf("://", StringComparison.Ordinal) < 0)
        {
            normalized = "http://" + normalized;
        }

        if (!Uri.TryCreate(normalized, UriKind.Absolute, out var proxyUri) ||
            string.IsNullOrWhiteSpace(proxyUri.Host))
        {
            throw new InvalidOperationException("代理地址格式无效，支持 http://、https://、socks5:// 等格式");
        }

        var scheme = proxyUri.Scheme.ToLowerInvariant();
        if (scheme is not ("http" or "https" or "socks4" or "socks4a" or "socks5" or "socks5h"))
        {
            throw new InvalidOperationException($"不支持的代理协议：{scheme}（仅支持 http / https / socks）");
        }

        return (proxyUri, scheme.StartsWith("socks", StringComparison.Ordinal));
    }

    public static HttpClient CreateUpdateHttpClient(
        TimeSpan timeout,
        Uri? proxyUri,
        string githubToken,
        string userAgent,
        bool includeGithubAuth)
    {
        var handler = new HttpClientHandler
        {
            AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Deflate,
        };

        if (proxyUri is not null)
        {
            var webProxy = new WebProxy(proxyUri);
            if (!string.IsNullOrEmpty(proxyUri.UserInfo))
            {
                var sep = proxyUri.UserInfo.IndexOf(':');
                var user = sep >= 0 ? Uri.UnescapeDataString(proxyUri.UserInfo.Substring(0, sep)) : Uri.UnescapeDataString(proxyUri.UserInfo);
                var pass = sep >= 0 ? Uri.UnescapeDataString(proxyUri.UserInfo.Substring(sep + 1)) : "";
                webProxy.Credentials = new NetworkCredential(user, pass);
            }
            handler.Proxy = webProxy;
            handler.UseProxy = true;
        }

        var client = new HttpClient(handler, disposeHandler: true)
        {
            Timeout = timeout,
        };
        client.DefaultRequestHeaders.UserAgent.ParseAdd(userAgent);
        if (includeGithubAuth && !string.IsNullOrWhiteSpace(githubToken))
        {
            client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", githubToken.Trim());
        }
        return client;
    }

    public static async Task<ReleaseCheckResult> CheckLatestReleaseAsync(UpdateSettings settings, string currentVersion)
    {
        var (proxyUri, isSocks) = ParseUpdateProxy(settings.ProxyUrl);
        var userAgent = $"TellMe-Windows/{currentVersion}";
        string json;

        if (isSocks && proxyUri is not null)
        {
            // Feed proxy URL & GitHub token via curl --config - on stdin so credentials never appear in CLI args/WMI.
            var (statusCode, body) = await CurlGetJsonViaStdinConfigAsync(
                LatestReleaseApiUrl,
                proxyUri,
                userAgent,
                settings.GithubToken,
                timeoutSeconds: 15).ConfigureAwait(false);
            ThrowForGithubStatus(statusCode);
            json = body;
        }
        else
        {
            using var client = CreateUpdateHttpClient(
                TimeSpan.FromSeconds(15),
                proxyUri,
                settings.GithubToken,
                userAgent,
                includeGithubAuth: true);
            client.DefaultRequestHeaders.Accept.ParseAdd("application/vnd.github+json");
            using var resp = await client.GetAsync(LatestReleaseApiUrl).ConfigureAwait(false);
            if (!resp.IsSuccessStatusCode)
            {
                ThrowForGithubStatus((int)resp.StatusCode);
            }
            json = await resp.Content.ReadAsStringAsync().ConfigureAwait(false);
        }

        var root = JsonNode.Parse(json)?.AsObject();
        var latestTag = root?["tag_name"]?.GetValue<string>()?.Trim() ?? "";
        var releasePageUrl = root?["html_url"]?.GetValue<string>()?.Trim() ?? (RepoUrl + "/releases/latest");
        var publishedRaw = root?["published_at"]?.GetValue<string>() ?? "";
        var publishedLocal = publishedRaw;
        if (DateTimeOffset.TryParse(publishedRaw, out var dto))
        {
            publishedLocal = dto.ToLocalTime().ToString("yyyy-MM-dd HH:mm");
        }

        string setupDownloadUrl = "";
        if (root?["assets"] is JsonArray assets)
        {
            foreach (var item in assets)
            {
                var name = item?["name"]?.GetValue<string>() ?? "";
                var dl = item?["browser_download_url"]?.GetValue<string>() ?? "";
                if (name.StartsWith("TellMe-Setup", StringComparison.OrdinalIgnoreCase) &&
                    name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) &&
                    !string.IsNullOrWhiteSpace(dl))
                {
                    setupDownloadUrl = dl;
                    break;
                }
            }
        }

        return new ReleaseCheckResult
        {
            LatestTag = latestTag,
            ReleasePageUrl = releasePageUrl,
            SetupDownloadUrl = setupDownloadUrl,
            PublishedLocal = publishedLocal,
            HasUpdate = !string.IsNullOrWhiteSpace(latestTag) && SessionFormatters.CompareSemVer(latestTag, currentVersion) > 0,
        };
    }

    public static async Task<string> DownloadInstallerAsync(
        UpdateSettings settings,
        ReleaseCheckResult release,
        string currentVersion,
        Action<long, long> onProgress)
    {
        var (proxyUri, isSocks) = ParseUpdateProxy(settings.ProxyUrl);
        var safeTag = string.IsNullOrWhiteSpace(release.LatestTag)
            ? "latest"
            : release.LatestTag.Replace("/", "_").Replace("\\", "_");
        var targetFile = Path.Combine(Path.GetTempPath(), $"TellMe-Setup-{safeTag}.exe");
        var userAgent = $"TellMe-Windows/{currentVersion}";

        if (isSocks && proxyUri is not null)
        {
            await CurlDownloadViaStdinConfigAsync(
                release.SetupDownloadUrl,
                targetFile,
                proxyUri,
                userAgent,
                bytes => onProgress(bytes, -1)).ConfigureAwait(false);
            return targetFile;
        }

        using var client = CreateUpdateHttpClient(
            TimeSpan.FromMinutes(5),
            proxyUri,
            settings.GithubToken,
            userAgent,
            includeGithubAuth: false);
        using var resp = await client.GetAsync(release.SetupDownloadUrl, HttpCompletionOption.ResponseHeadersRead).ConfigureAwait(false);
        resp.EnsureSuccessStatusCode();
        var totalBytes = resp.Content.Headers.ContentLength ?? -1L;

        using (var src = await resp.Content.ReadAsStreamAsync().ConfigureAwait(false))
        using (var dst = new FileStream(targetFile, FileMode.Create, FileAccess.Write, FileShare.None, 81920, useAsync: true))
        {
            var buffer = new byte[81920];
            long downloaded = 0;
            int read;
            while ((read = await src.ReadAsync(buffer, 0, buffer.Length).ConfigureAwait(false)) > 0)
            {
                await dst.WriteAsync(buffer, 0, read).ConfigureAwait(false);
                downloaded += read;
                onProgress(downloaded, totalBytes);
            }
        }
        return targetFile;
    }

    private static void ThrowForGithubStatus(int code)
    {
        if (code >= 200 && code < 300) return;
        if (code == 403 || code == 429)
            throw new HttpRequestException($"GitHub API 限流 (HTTP {code})，可在「设置」中填写 GitHub Key");
        if (code == 401)
            throw new HttpRequestException("GitHub Key 无效或已过期 (HTTP 401)");
        throw new HttpRequestException($"GitHub API 返回 HTTP {code}");
    }

    private static string EscapeCurlConfigValue(string value) =>
        "\"" + (value ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", "").Replace("\n", "") + "\"";

    private static async Task<(int HttpStatus, string Body)> CurlGetJsonViaStdinConfigAsync(
        string url,
        Uri proxyUri,
        string userAgent,
        string githubToken,
        int timeoutSeconds)
    {
        var curlPath = Path.Combine(Environment.SystemDirectory, "curl.exe");
        if (!File.Exists(curlPath)) curlPath = "curl.exe";

        var cfg = new StringBuilder();
        cfg.AppendLine("silent");
        cfg.AppendLine("show-error");
        cfg.AppendLine("location");
        cfg.AppendLine($"max-time = {timeoutSeconds}");
        cfg.AppendLine($"proxy = {EscapeCurlConfigValue(proxyUri.AbsoluteUri)}");
        cfg.AppendLine($"user-agent = {EscapeCurlConfigValue(userAgent)}");
        cfg.AppendLine("header = \"Accept: application/vnd.github+json\"");
        if (!string.IsNullOrWhiteSpace(githubToken))
        {
            cfg.AppendLine($"header = {EscapeCurlConfigValue("Authorization: Bearer " + githubToken.Trim())}");
        }
        cfg.AppendLine("write-out = \"\\n%{http_code}\"");
        cfg.AppendLine($"url = {EscapeCurlConfigValue(url)}");

        var psi = new ProcessStartInfo
        {
            FileName = curlPath,
            Arguments = "--config -",
            UseShellExecute = false,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
        };

        using var proc = Process.Start(psi) ?? throw new InvalidOperationException("无法启动系统 curl.exe");
        using (var stdin = proc.StandardInput)
        {
            await stdin.WriteAsync(cfg.ToString()).ConfigureAwait(false);
        }

        var stdoutTask = proc.StandardOutput.ReadToEndAsync();
        var stderrTask = proc.StandardError.ReadToEndAsync();
        await Task.Run(() => proc.WaitForExit()).ConfigureAwait(false);
        var stdout = await stdoutTask.ConfigureAwait(false);
        var stderr = await stderrTask.ConfigureAwait(false);
        if (proc.ExitCode != 0)
        {
            var errMsg = string.IsNullOrWhiteSpace(stderr) ? $"curl 退出码 {proc.ExitCode}" : stderr.Trim();
            throw new HttpRequestException($"SOCKS 代理请求失败：{errMsg}");
        }

        var lastNl = stdout.LastIndexOf('\n');
        int statusCode = 0;
        string body = stdout;
        if (lastNl >= 0)
        {
            int.TryParse(stdout.Substring(lastNl + 1).Trim(), out statusCode);
            body = stdout.Substring(0, lastNl);
        }
        return (statusCode, body);
    }

    private static async Task CurlDownloadViaStdinConfigAsync(
        string url,
        string targetFile,
        Uri proxyUri,
        string userAgent,
        Action<long> onProgress)
    {
        var curlPath = Path.Combine(Environment.SystemDirectory, "curl.exe");
        if (!File.Exists(curlPath)) curlPath = "curl.exe";

        if (File.Exists(targetFile))
        {
            try { File.Delete(targetFile); } catch { }
        }

        var cfg = new StringBuilder();
        cfg.AppendLine("silent");
        cfg.AppendLine("show-error");
        cfg.AppendLine("location");
        cfg.AppendLine("fail");
        cfg.AppendLine("max-time = 300");
        cfg.AppendLine($"proxy = {EscapeCurlConfigValue(proxyUri.AbsoluteUri)}");
        cfg.AppendLine($"user-agent = {EscapeCurlConfigValue(userAgent)}");
        cfg.AppendLine($"output = {EscapeCurlConfigValue(targetFile)}");
        cfg.AppendLine($"url = {EscapeCurlConfigValue(url)}");

        var psi = new ProcessStartInfo
        {
            FileName = curlPath,
            Arguments = "--config -",
            UseShellExecute = false,
            RedirectStandardInput = true,
            RedirectStandardError = true,
            CreateNoWindow = true,
            StandardErrorEncoding = Encoding.UTF8,
        };

        using var proc = Process.Start(psi) ?? throw new InvalidOperationException("无法启动系统 curl.exe");
        using (var stdin = proc.StandardInput)
        {
            await stdin.WriteAsync(cfg.ToString()).ConfigureAwait(false);
        }

        var stderrTask = proc.StandardError.ReadToEndAsync();
        var exitTask = Task.Run(() => proc.WaitForExit());
        while (!exitTask.IsCompleted)
        {
            await Task.Delay(250).ConfigureAwait(false);
            try
            {
                if (File.Exists(targetFile))
                {
                    onProgress(new FileInfo(targetFile).Length);
                }
            }
            catch { }
        }
        await exitTask.ConfigureAwait(false);
        var stderr = await stderrTask.ConfigureAwait(false);
        if (proc.ExitCode != 0)
        {
            var errMsg = string.IsNullOrWhiteSpace(stderr) ? $"curl 退出码 {proc.ExitCode}" : stderr.Trim();
            throw new HttpRequestException($"SOCKS 代理下载失败：{errMsg}");
        }
    }
}
