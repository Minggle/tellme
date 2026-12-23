using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using Microsoft.Win32;

namespace TellMeApp;

internal static class AtomicFileWriter
{
    private static readonly Encoding Utf8NoBom = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false);

    public static void WriteAllText(string path, string content)
    {
        var dir = Path.GetDirectoryName(path);
        if (!string.IsNullOrEmpty(dir))
        {
            Directory.CreateDirectory(dir);
        }

        var tmpPath = path + ".tmp." + Process.GetCurrentProcess().Id + "." + Guid.NewGuid().ToString("N").Substring(0, 8);
        try
        {
            using (var fs = new FileStream(tmpPath, FileMode.Create, FileAccess.Write, FileShare.None))
            using (var writer = new StreamWriter(fs, Utf8NoBom))
            {
                writer.Write(content);
                writer.Flush();
                fs.Flush(flushToDisk: true);
            }

            if (File.Exists(path))
            {
                try
                {
                    File.Replace(tmpPath, path, destinationBackupFileName: null, ignoreMetadataErrors: true);
                    return;
                }
                catch (IOException)
                {
                    File.Copy(tmpPath, path, overwrite: true);
                    TryDelete(tmpPath);
                    return;
                }
            }

            File.Move(tmpPath, path);
        }
        catch
        {
            TryDelete(tmpPath);
            throw;
        }
    }

    private static void TryDelete(string path)
    {
        try
        {
            if (File.Exists(path)) File.Delete(path);
        }
        catch { }
    }
}

internal sealed class TellMeConfig
{
    public string HubUrl { get; set; } = "http://127.0.0.1:3789";
    public string Token { get; set; } = "";

    public static string DataDir
    {
        get
        {
            var dataDir = Environment.GetEnvironmentVariable("TELLME_DATA_DIR");
            if (string.IsNullOrWhiteSpace(dataDir))
            {
                dataDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".tellme");
            }
            return dataDir;
        }
    }

    public static string ConfigPath
    {
        get
        {
            var custom = Environment.GetEnvironmentVariable("TELLME_CONFIG_PATH");
            if (!string.IsNullOrWhiteSpace(custom)) return custom;
            return Path.Combine(DataDir, "config.json");
        }
    }

    public static TellMeConfig Load()
    {
        var cfg = new TellMeConfig();
        try
        {
            if (File.Exists(ConfigPath))
            {
                var raw = File.ReadAllText(ConfigPath, Encoding.UTF8);
                var node = JsonNode.Parse(raw)?.AsObject();
                if (node is not null)
                {
                    var u = node["hubUrl"]?.GetValue<string>();
                    if (!string.IsNullOrWhiteSpace(u)) cfg.HubUrl = u!;
                    var t = node["token"]?.GetValue<string>();
                    if (t is not null) cfg.Token = t;
                }
            }
        }
        catch { }

        var envUrl = Environment.GetEnvironmentVariable("TELLME_URL")
            ?? Environment.GetEnvironmentVariable("TELLME_HUB_URL");
        if (!string.IsNullOrWhiteSpace(envUrl)) cfg.HubUrl = envUrl;

        var envToken = Environment.GetEnvironmentVariable("TELLME_TOKEN");
        if (!string.IsNullOrWhiteSpace(envToken)) cfg.Token = envToken;

        cfg.HubUrl = NormalizeHubUrl(cfg.HubUrl);
        cfg.Token = cfg.Token.Trim();
        return cfg;
    }

    public void Save()
    {
        HubUrl = NormalizeHubUrl(HubUrl);
        Token = (Token ?? "").Trim();
        var path = ConfigPath;

        JsonObject root = new();
        try
        {
            if (File.Exists(path))
            {
                root = JsonNode.Parse(File.ReadAllText(path, Encoding.UTF8))?.AsObject() ?? new JsonObject();
            }
        }
        catch { }

        root["hubUrl"] = HubUrl;
        root["token"] = Token;
        AtomicFileWriter.WriteAllText(path, root.ToJsonString(new JsonSerializerOptions { WriteIndented = true }));
    }

    public TellMeConfig Clone() => new() { HubUrl = HubUrl, Token = Token };

    public static string NormalizeHubUrl(string? raw)
    {
        var s = (raw ?? "").Trim().TrimEnd('/');
        if (string.IsNullOrEmpty(s)) return "http://127.0.0.1:3789";
        if (!s.StartsWith("http://", StringComparison.OrdinalIgnoreCase) &&
            !s.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
        {
            s = "http://" + s;
        }
        return s;
    }

    public string BuildUrl(string path, Dictionary<string, string>? query = null)
    {
        var parts = new List<string>();
        if (query is not null)
        {
            foreach (var kv in query)
            {
                parts.Add($"{Uri.EscapeDataString(kv.Key)}={Uri.EscapeDataString(kv.Value)}");
            }
        }
        if (!string.IsNullOrWhiteSpace(Token))
        {
            parts.Add($"token={Uri.EscapeDataString(Token)}");
        }
        return parts.Count > 0 ? $"{HubUrl}{path}?{string.Join("&", parts)}" : $"{HubUrl}{path}";
    }
}

internal enum DisplayMode
{
    TaskbarCompact,
    FloatingCapsule,
    TrayOnly,
}

internal enum DensityPreset
{
    Full,
    Balanced,
    Minimal,
}

internal enum TaskbarAnchor
{
    RightNearTray,
    LeftOfCenter,
}

internal enum ThemePreference
{
    System,
    Light,
    Dark,
}

internal enum ClickAction
{
    ToggleFlyout,
    FocusUrgent,
}

internal enum HubConnectionState
{
    Connecting,
    Connected,
    Disconnected,
    Unauthorized,
}

internal sealed class UiPrefs
{
    public DisplayMode Mode { get; set; } = DisplayMode.TaskbarCompact;
    public DensityPreset Density { get; set; } = DensityPreset.Full;
    public TaskbarAnchor TaskbarAnchor { get; set; } = TaskbarAnchor.RightNearTray;
    public ThemePreference Theme { get; set; } = ThemePreference.System;
    public bool HoverEnabled { get; set; } = true;
    public int HoverDelayMs { get; set; } = 380;
    public bool FullscreenAutoHide { get; set; } = true;
    public bool BreathPulseEnabled { get; set; } = true;
    public ClickAction LeftClickAction { get; set; } = ClickAction.ToggleFlyout;
    public string FloatMonitorDevice { get; set; } = "";
    public double FloatNormX { get; set; } = 0.98;
    public double FloatNormY { get; set; } = 0.96;
    public double FloatIdleOpacity { get; set; } = 0.92;
    public bool FloatEdgeSnap { get; set; } = true;
    public bool FloatAutoCollapse { get; set; } = false;
    public bool FloatClickThrough { get; set; } = false;
    public bool FlyoutPinned { get; set; } = false;
    public bool FirstRunNoticeShown { get; set; } = false;
    public double TaskbarOffsetRatio { get; set; } = 0.0;
    public string LastFallbackReason { get; set; } = "";

    public void Normalize()
    {
        HoverDelayMs = MathUtil.Clamp(HoverDelayMs, 100, 1500);
        FloatNormX = MathUtil.Clamp(FloatNormX, 0.0, 1.0);
        FloatNormY = MathUtil.Clamp(FloatNormY, 0.0, 1.0);
        FloatIdleOpacity = MathUtil.Clamp(FloatIdleOpacity, 0.35, 1.0);
        TaskbarOffsetRatio = MathUtil.Clamp(TaskbarOffsetRatio, 0.0, 1.0);
        FloatMonitorDevice ??= "";
        LastFallbackReason ??= "";
    }
}

internal static class UiPrefsStore
{
    private static readonly JsonSerializerOptions SerializerOptions = new()
    {
        WriteIndented = true,
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        Converters = { new JsonStringEnumConverter(JsonNamingPolicy.CamelCase) },
        AllowTrailingCommas = true,
        ReadCommentHandling = JsonCommentHandling.Skip,
    };

    public static string PrefsPath => Path.Combine(TellMeConfig.DataDir, "windows-ui.json");

    public static UiPrefs Load()
    {
        try
        {
            var path = PrefsPath;
            if (File.Exists(path))
            {
                var raw = File.ReadAllText(path, Encoding.UTF8);
                var parsed = JsonSerializer.Deserialize<UiPrefs>(raw, SerializerOptions);
                if (parsed is not null)
                {
                    parsed.Normalize();
                    return parsed;
                }
            }
        }
        catch { }
        return new UiPrefs();
    }

    public static void Save(UiPrefs prefs)
    {
        try
        {
            prefs.Normalize();
            var json = JsonSerializer.Serialize(prefs, SerializerOptions);
            AtomicFileWriter.WriteAllText(PrefsPath, json);
        }
        catch { }
    }
}

internal static class MathUtil
{
    public static int Clamp(int value, int min, int max)
    {
        if (max < min) return min;
        if (value < min) return min;
        if (value > max) return max;
        return value;
    }

    public static double Clamp(double value, double min, double max)
    {
        if (double.IsNaN(value) || double.IsInfinity(value)) return min;
        if (max < min) return min;
        if (value < min) return min;
        if (value > max) return max;
        return value;
    }
}

internal sealed class SessionItem
{
    public string Id { get; set; } = "";
    public string Tool { get; set; } = "";
    public string Status { get; set; } = "idle";
    public bool Unread { get; set; }
    public string Title { get; set; } = "";
    public string Summary { get; set; } = "";
    public string Cwd { get; set; } = "";
    public string Host { get; set; } = "";
    public string HostOs { get; set; } = "";
    public string Model { get; set; } = "";
    public string ReasoningEffort { get; set; } = "";
    public long UpdatedAt { get; set; }

    public int Priority
    {
        get
        {
            if (Status == "waiting_input") return 1;
            if (Status == "completed" && Unread) return 2;
            if (Status == "error" && Unread) return 3;
            if (Status == "running") return 4;
            return 5;
        }
    }
}

internal sealed class CountsState
{
    public int WaitingInput { get; set; }
    public int CompletedUnread { get; set; }
    public int ErrorUnread { get; set; }
    public int Running { get; set; }
    public int ReadIdle { get; set; }
    public int UnreadTotal { get; set; }
    public int Total { get; set; }

    public int TopPriority
    {
        get
        {
            if (WaitingInput > 0) return 1;
            if (CompletedUnread > 0) return 2;
            if (ErrorUnread > 0) return 3;
            if (Running > 0) return 4;
            return 5;
        }
    }

    public string DisplayColorHex => Palette.HexForPriority(TopPriority);

    public bool IsIdle => WaitingInput == 0 && CompletedUnread == 0 && ErrorUnread == 0 && Running == 0;

    public CountsState Clone() => new()
    {
        WaitingInput = WaitingInput,
        CompletedUnread = CompletedUnread,
        ErrorUnread = ErrorUnread,
        Running = Running,
        ReadIdle = ReadIdle,
        UnreadTotal = UnreadTotal,
        Total = Total,
    };
}

internal sealed class ThemeTokens
{
    public bool IsLight { get; }
    public Color Surface { get; }
    public Color SurfaceHover { get; }
    public Color SurfaceBorder { get; }
    public Color TextPrimary { get; }
    public Color TextMuted { get; }
    public Color TextDim { get; }
    public Color Divider { get; }
    public Color Accent { get; }
    public Color AccentHover { get; }

    public ThemeTokens(
        bool isLight,
        Color surface,
        Color surfaceHover,
        Color surfaceBorder,
        Color textPrimary,
        Color textMuted,
        Color textDim,
        Color divider,
        Color accent,
        Color accentHover)
    {
        IsLight = isLight;
        Surface = surface;
        SurfaceHover = surfaceHover;
        SurfaceBorder = surfaceBorder;
        TextPrimary = textPrimary;
        TextMuted = textMuted;
        TextDim = textDim;
        Divider = divider;
        Accent = accent;
        AccentHover = accentHover;
    }
}

internal static class Palette
{
    // Single source of truth aligned with src/protocol.mjs
    public const string WaitingHex = "#F59E0B";
    public const string CompletedHex = "#10B981";
    public const string ErrorHex = "#EF4444";
    public const string RunningHex = "#3B82F6";
    public const string IdleHex = "#64748B";

    public static readonly Color Waiting = ColorTranslator.FromHtml(WaitingHex);
    public static readonly Color Completed = ColorTranslator.FromHtml(CompletedHex);
    public static readonly Color Error = ColorTranslator.FromHtml(ErrorHex);
    public static readonly Color Running = ColorTranslator.FromHtml(RunningHex);
    public static readonly Color Idle = ColorTranslator.FromHtml(IdleHex);

    public static readonly ThemeTokens Light = new(
        isLight: true,
        surface: Color.FromArgb(238, 250, 250, 252),
        surfaceHover: Color.FromArgb(248, 255, 255, 255),
        surfaceBorder: Color.FromArgb(46, 0, 0, 0),
        textPrimary: Color.FromArgb(255, 29, 29, 31),
        textMuted: Color.FromArgb(255, 110, 110, 115),
        textDim: Color.FromArgb(255, 148, 163, 184),
        divider: Color.FromArgb(255, 229, 229, 234),
        accent: Color.FromArgb(255, 0, 122, 255),
        accentHover: Color.FromArgb(255, 0, 98, 204));

    public static readonly ThemeTokens Dark = new(
        isLight: false,
        surface: Color.FromArgb(228, 32, 32, 36),
        surfaceHover: Color.FromArgb(244, 44, 44, 48),
        surfaceBorder: Color.FromArgb(52, 255, 255, 255),
        textPrimary: Color.FromArgb(255, 245, 245, 247),
        textMuted: Color.FromArgb(255, 174, 174, 178),
        textDim: Color.FromArgb(255, 110, 118, 129),
        divider: Color.FromArgb(32, 255, 255, 255),
        accent: Color.FromArgb(255, 59, 130, 246),
        accentHover: Color.FromArgb(255, 37, 99, 235));

    public static string HexForPriority(int priority) => priority switch
    {
        1 => WaitingHex,
        2 => CompletedHex,
        3 => ErrorHex,
        4 => RunningHex,
        _ => IdleHex,
    };

    public static Color ColorForPriority(int priority) => priority switch
    {
        1 => Waiting,
        2 => Completed,
        3 => Error,
        4 => Running,
        _ => Idle,
    };

    public static string LabelForPriority(int priority) => priority switch
    {
        1 => "等待确认",
        2 => "已完成",
        3 => "异常",
        4 => "进行中",
        _ => "空闲",
    };

    public static bool ResolveIsLight(ThemePreference pref)
    {
        if (pref == ThemePreference.Light) return true;
        if (pref == ThemePreference.Dark) return false;
        try
        {
            using var key = Registry.CurrentUser.OpenSubKey(
                @"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize",
                writable: false);
            var val = key?.GetValue("SystemUsesLightTheme");
            if (val is int i) return i != 0;
        }
        catch { }
        return true;
    }

    public static ThemeTokens ResolveTokens(ThemePreference pref) => ResolveIsLight(pref) ? Light : Dark;
}

internal static class SessionFormatters
{
    public static string GetToolLabel(string tool) => tool switch
    {
        "claude" => "Claude Code",
        "antigravity" => "Antigravity",
        "agy" => "agy CLI",
        "codex" => "Codex",
        "deepseek_harness" => "DSH",
        "chatgpt" => "ChatGPT",
        "kimi_code" => "Kimi Code",
        "opencode" => "OpenCode",
        _ => string.IsNullOrWhiteSpace(tool) ? "AI" : tool,
    };

    public static string NormalizeEffortShort(string raw)
    {
        var s = (raw ?? "").Trim().ToLowerInvariant().Replace(' ', '-').Replace('_', '-');
        return s switch
        {
            "" or "off" or "none" => "",
            "minimal" or "min" => "min",
            "low" => "low",
            "medium" or "med" => "med",
            "high" => "high",
            "xhigh" or "extra-high" or "very-high" => "xhigh",
            "max" => "max",
            "thinking" or "think" => "think",
            _ => s,
        };
    }

    public static string FormatModelBadge(string rawModel, string rawEffort)
    {
        var m = (rawModel ?? "").Trim();
        var effort = NormalizeEffortShort(rawEffort);
        if (string.IsNullOrEmpty(m) && string.IsNullOrEmpty(effort)) return "";

        var slashIdx = m.LastIndexOf('/');
        if (slashIdx > 0 && slashIdx < m.Length - 1)
        {
            m = m.Substring(slashIdx + 1).Trim();
        }

        var parenMatch = Regex.Match(
            m,
            @"\s*\((minimal|min|low|medium|med|high|xhigh|extra[\s_-]?high|max|thinking)\)\s*$",
            RegexOptions.IgnoreCase);
        if (parenMatch.Success)
        {
            if (string.IsNullOrEmpty(effort)) effort = NormalizeEffortShort(parenMatch.Groups[1].Value);
            m = m.Substring(0, parenMatch.Index).Trim();
        }

        var suffixMatch = Regex.Match(
            m,
            @"[\s_-]+(minimal|low|medium|med|high|xhigh|extra[\s_-]?high|max|thinking)$",
            RegexOptions.IgnoreCase);
        if (suffixMatch.Success)
        {
            if (string.IsNullOrEmpty(effort)) effort = NormalizeEffortShort(suffixMatch.Groups[1].Value);
            m = m.Substring(0, suffixMatch.Index).Trim();
        }

        m = Regex.Replace(m, @"-\d{8}$", "");
        m = Regex.Replace(m, @"-preview(?:-\d{2}-\d{2})?$", "", RegexOptions.IgnoreCase);
        m = Regex.Replace(m, @"-free$", "", RegexOptions.IgnoreCase).Trim();

        var lower = m.ToLowerInvariant();
        string shortModel;
        if (lower.IndexOf("neon", StringComparison.Ordinal) >= 0)
        {
            shortModel = "Neon";
        }
        else if (lower.StartsWith("gemini", StringComparison.Ordinal))
        {
            var rest = Regex.Replace(m, @"^gemini[\s_-]*", "", RegexOptions.IgnoreCase)
                .Replace('-', ' ').Replace('_', ' ').Trim();
            shortModel = string.IsNullOrEmpty(rest) ? "Gemini" : $"Gem {rest}";
        }
        else if (lower.IndexOf("claude", StringComparison.Ordinal) >= 0)
        {
            var fm = Regex.Match(lower, @"(opus|sonnet|haiku)[\s_-]*(\d+(?:[.-]\d+)?)?");
            if (fm.Success)
            {
                var fam = char.ToUpperInvariant(fm.Groups[1].Value[0]) + fm.Groups[1].Value.Substring(1);
                var ver = fm.Groups[2].Value.Replace('-', '.');
                shortModel = string.IsNullOrEmpty(ver) ? fam : $"{fam} {ver}";
            }
            else
            {
                shortModel = "Claude";
            }
        }
        else if (lower.StartsWith("gpt", StringComparison.Ordinal))
        {
            var gm = Regex.Match(lower, @"^gpt[-_\s]?(\d+(?:\.\d+)?)(?:[-_\s]+(mini|nano|turbo))?");
            shortModel = gm.Success
                ? (string.IsNullOrEmpty(gm.Groups[2].Value) ? $"GPT-{gm.Groups[1].Value}" : $"GPT-{gm.Groups[1].Value} {gm.Groups[2].Value}")
                : m.ToUpperInvariant();
        }
        else if (lower.StartsWith("deepseek", StringComparison.Ordinal))
        {
            if (lower.IndexOf("reasoner", StringComparison.Ordinal) >= 0 || lower.IndexOf("r1", StringComparison.Ordinal) >= 0) shortModel = "DS-R1";
            else if (lower.IndexOf("v3", StringComparison.Ordinal) >= 0) shortModel = "DS-V3";
            else if (lower.IndexOf("chat", StringComparison.Ordinal) >= 0) shortModel = "DS-Chat";
            else
            {
                var dsRest = Regex.Replace(m, @"^deepseek[-_\s]*", "", RegexOptions.IgnoreCase);
                shortModel = string.IsNullOrEmpty(dsRest) ? "DS" : $"DS-{dsRest}";
                if (shortModel.Length > 16) shortModel = shortModel.Substring(0, 15) + "…";
            }
        }
        else if (lower.StartsWith("kimi", StringComparison.Ordinal))
        {
            var rest = Regex.Replace(m, @"^kimi[-_\s]*", "", RegexOptions.IgnoreCase)
                .Replace('-', ' ').Replace('_', ' ').Trim();
            shortModel = string.IsNullOrEmpty(rest) ? "Kimi" : $"Kimi {rest.ToUpperInvariant()}";
        }
        else
        {
            shortModel = m.Length > 16 ? m.Substring(0, 15) + "…" : m;
        }

        return string.IsNullOrEmpty(effort) ? shortModel : (string.IsNullOrEmpty(shortModel) ? effort : $"{shortModel} {effort}");
    }

    public static string FormatProjectSessionTitle(string rawTitle, string cwd, string fallback)
    {
        var clean = string.Join(" ", (rawTitle ?? "").Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries)).Trim();
        var trimmedCwd = (cwd ?? "").Trim().TrimEnd('\\', '/');
        var project = "";
        if (!string.IsNullOrEmpty(trimmedCwd))
        {
            var parts = trimmedCwd.Split(new[] { '/', '\\' }, StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length > 0) project = parts[parts.Length - 1];
        }
        if (!string.IsNullOrEmpty(project))
        {
            if (clean.StartsWith("【", StringComparison.Ordinal)) return clean;
            if (string.IsNullOrEmpty(clean) || string.Equals(clean, project, StringComparison.OrdinalIgnoreCase))
            {
                return $"【{project}】新会话";
            }
            return $"【{project}】{clean}";
        }
        return !string.IsNullOrEmpty(clean) ? clean : fallback;
    }

    public static string ExtractProjectShortName(string cwd)
    {
        var cleaned = (cwd ?? "").Trim().TrimEnd('/', '\\');
        if (string.IsNullOrEmpty(cleaned)) return "";
        var idx = cleaned.LastIndexOfAny(new[] { '/', '\\' });
        var name = idx >= 0 ? cleaned.Substring(idx + 1) : cleaned;
        return name.Trim();
    }

    public static string FormatRelativeTime(long updatedAtMs)
    {
        if (updatedAtMs <= 0) return "";
        var diffSec = (DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - updatedAtMs) / 1000;
        if (diffSec < 45) return "刚刚";
        if (diffSec < 3600) return $"{Math.Max(1, diffSec / 60)}分钟前";
        if (diffSec < 86400) return $"{Math.Max(1, diffSec / 3600)}小时前";
        return $"{Math.Max(1, diffSec / 86400)}天前";
    }

    public static long ParseTimestampMs(JsonNode? node)
    {
        if (node is null) return 0;
        if (node is JsonValue val)
        {
            if (val.TryGetValue<long>(out var l)) return l;
            if (val.TryGetValue<double>(out var d) && !double.IsNaN(d) && !double.IsInfinity(d)) return (long)Math.Round(d);
            if (val.TryGetValue<string>(out var s) && long.TryParse(s, out var parsed)) return parsed;
        }
        return 0;
    }

    public static int CompareSemVer(string a, string b)
    {
        static int[] ParseParts(string v)
        {
            var cleaned = (v ?? "").Trim().TrimStart('v', 'V');
            var dash = cleaned.IndexOf('-');
            if (dash >= 0) cleaned = cleaned.Substring(0, dash);
            var segs = cleaned.Split(new[] { '.' }, StringSplitOptions.RemoveEmptyEntries);
            var nums = new int[3];
            for (int i = 0; i < Math.Min(3, segs.Length); i++)
            {
                int.TryParse(segs[i], out nums[i]);
            }
            return nums;
        }
        var pa = ParseParts(a);
        var pb = ParseParts(b);
        for (int i = 0; i < 3; i++)
        {
            if (pa[i] != pb[i]) return pa[i].CompareTo(pb[i]);
        }
        return 0;
    }

    public static string GetAppVersionString()
    {
        var ver = Assembly.GetExecutingAssembly().GetName().Version;
        if (ver is not null)
        {
            return $"{ver.Major}.{ver.Minor}.{Math.Max(0, ver.Build)}";
        }
        return "0.0.16";
    }

    public static string GetAppBuildTimeString()
    {
        try
        {
            var exePath = Application.ExecutablePath;
            if (!string.IsNullOrWhiteSpace(exePath) && File.Exists(exePath))
            {
                return File.GetLastWriteTime(exePath).ToString("yyyy-MM-dd HH:mm");
            }
        }
        catch { }
        return DateTime.Now.ToString("yyyy-MM-dd HH:mm");
    }

    public static void OpenSafeHttpUrl(string? url)
    {
        if (string.IsNullOrWhiteSpace(url)) return;
        if (!url!.StartsWith("http://", StringComparison.OrdinalIgnoreCase) &&
            !url.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
        {
            return;
        }
        try
        {
            Process.Start(new ProcessStartInfo { FileName = url, UseShellExecute = true });
        }
        catch { }
    }
}

internal static class FlyoutPlacementSolver
{
    public static Rectangle ComputeBounds(
        Rectangle widgetRect,
        Rectangle workArea,
        Size desiredSize,
        int gapPx = 8,
        int minHeightPx = 260)
    {
        const int edgePad = 4;
        var maxW = Math.Max(120, workArea.Width - edgePad * 2);
        var maxH = Math.Max(120, workArea.Height - edgePad * 2);
        var w = MathUtil.Clamp(desiredSize.Width, 120, maxW);
        var h = MathUtil.Clamp(desiredSize.Height, 120, maxH);

        int AlignX()
        {
            var rightAligned = widgetRect.Right - w;
            if (rightAligned >= workArea.Left + edgePad && rightAligned + w <= workArea.Right - edgePad)
            {
                return rightAligned;
            }
            var leftAligned = widgetRect.Left;
            return MathUtil.Clamp(leftAligned, workArea.Left + edgePad, workArea.Right - w - edgePad);
        }

        // 1) Above widget
        var aboveSpace = widgetRect.Top - gapPx - (workArea.Top + edgePad);
        if (aboveSpace >= h)
        {
            return new Rectangle(AlignX(), widgetRect.Top - gapPx - h, w, h);
        }

        // 2) Below widget
        var belowSpace = (workArea.Bottom - edgePad) - (widgetRect.Bottom + gapPx);
        if (belowSpace >= h)
        {
            return new Rectangle(AlignX(), widgetRect.Bottom + gapPx, w, h);
        }

        // 3) Side placement (pick wider horizontal side, vertically centered & clamped)
        var rightSpace = (workArea.Right - edgePad) - (widgetRect.Right + gapPx);
        var leftSpace = widgetRect.Left - gapPx - (workArea.Left + edgePad);
        if (rightSpace >= w || leftSpace >= w)
        {
            var placeRight = rightSpace >= leftSpace;
            var sideX = placeRight ? widgetRect.Right + gapPx : widgetRect.Left - gapPx - w;
            var centeredY = widgetRect.Top + (widgetRect.Height - h) / 2;
            var sideY = MathUtil.Clamp(centeredY, workArea.Top + edgePad, workArea.Bottom - h - edgePad);
            return new Rectangle(sideX, sideY, w, h);
        }

        // 4) Dynamic height shrink into the larger above/below vertical gap (never overlaps widgetRect)
        var preferAbove = aboveSpace >= belowSpace;
        var available = preferAbove ? aboveSpace : belowSpace;
        if (available >= 80)
        {
            var shrunkH = Math.Min(h, available);
            if (available >= minHeightPx)
            {
                shrunkH = Math.Max(minHeightPx, shrunkH);
            }
            var shrunkY = preferAbove ? widgetRect.Top - gapPx - shrunkH : widgetRect.Bottom + gapPx;
            return new Rectangle(AlignX(), shrunkY, w, shrunkH);
        }

        // Ultra-tiny fallback: pick largest horizontal sliver without intersecting widgetRect
        var useRight = rightSpace >= leftSpace;
        var availW = Math.Max(80, useRight ? rightSpace : leftSpace);
        var fw = Math.Min(w, availW);
        var fx = useRight ? widgetRect.Right + gapPx : widgetRect.Left - gapPx - fw;
        var fy = MathUtil.Clamp(widgetRect.Top, workArea.Top + edgePad, workArea.Bottom - h - edgePad);
        return new Rectangle(fx, fy, fw, h);
    }

    public static Rectangle ComputeContextMenuAnchor(
        Rectangle widgetRect,
        Rectangle workArea,
        Size menuSize,
        int gapPx = 6)
    {
        const int edgePad = 4;
        var mw = Math.Max(60, menuSize.Width);
        var mh = Math.Max(40, menuSize.Height);

        var x = MathUtil.Clamp(widgetRect.Right - mw, workArea.Left + edgePad, workArea.Right - mw - edgePad);
        var aboveY = widgetRect.Top - gapPx - mh;
        var belowY = widgetRect.Bottom + gapPx;
        int y;
        if (aboveY >= workArea.Top + edgePad)
        {
            y = aboveY;
        }
        else if (belowY + mh <= workArea.Bottom - edgePad)
        {
            y = belowY;
        }
        else
        {
            var rightX = widgetRect.Right + gapPx;
            var leftX = widgetRect.Left - gapPx - mw;
            x = rightX + mw <= workArea.Right - edgePad ? rightX : Math.Max(workArea.Left + edgePad, leftX);
            y = MathUtil.Clamp(widgetRect.Top, workArea.Top + edgePad, workArea.Bottom - mh - edgePad);
        }
        return new Rectangle(x, y, mw, mh);
    }
}

internal enum DragHoverState
{
    Idle,
    HoverArmed,
    PressPending,
    Dragging,
    DropCooldown,
}

internal enum PointerUpOutcome
{
    None,
    ClickToggle,
    DragEnded,
}

internal sealed class DragHoverStateMachine
{
    public const int DragThresholdPx = 6;
    public const int DropCooldownMs = 600;

    private DragHoverState _state = DragHoverState.Idle;
    private Point _dragOrigin = Point.Empty;
    private long _hoverArmedAtMs;
    private long _cooldownUntilMs;
    private bool _pointerInside;
    private bool _needsReenter;
    private bool _hoverFired;

    public DragHoverState State => _state;
    public Point DragOrigin => _dragOrigin;
    public bool NeedsReenter => _needsReenter;
    public int HoverDelayMs { get; set; } = 380;

    public void OnPointerEnter(long nowMs, bool hoverEnabled, bool buttonsDown)
    {
        _pointerInside = true;
        _needsReenter = false;
        if (_state == DragHoverState.DropCooldown && nowMs >= _cooldownUntilMs)
        {
            _state = DragHoverState.Idle;
        }
        if (_state == DragHoverState.Idle && hoverEnabled && !buttonsDown && nowMs >= _cooldownUntilMs)
        {
            _state = DragHoverState.HoverArmed;
            _hoverArmedAtMs = nowMs;
            _hoverFired = false;
        }
    }

    public bool OnPointerMove(Point screenPt, long nowMs, bool hoverEnabled, bool buttonsDown)
    {
        if (_state == DragHoverState.PressPending)
        {
            if (Math.Abs(screenPt.X - _dragOrigin.X) >= DragThresholdPx ||
                Math.Abs(screenPt.Y - _dragOrigin.Y) >= DragThresholdPx)
            {
                _state = DragHoverState.Dragging;
                _hoverFired = false;
                return true;
            }
            return false;
        }

        if (_state == DragHoverState.Dragging)
        {
            return false;
        }

        if (_state == DragHoverState.DropCooldown)
        {
            if (nowMs >= _cooldownUntilMs)
            {
                _state = DragHoverState.Idle;
            }
            else
            {
                return false;
            }
        }

        if (buttonsDown || !hoverEnabled || _needsReenter || !_pointerInside)
        {
            if (_state == DragHoverState.HoverArmed)
            {
                _state = DragHoverState.Idle;
                _hoverFired = false;
            }
            return false;
        }

        if (_state == DragHoverState.Idle && nowMs >= _cooldownUntilMs)
        {
            _state = DragHoverState.HoverArmed;
            _hoverArmedAtMs = nowMs;
            _hoverFired = false;
        }
        return false;
    }

    public void OnPointerDown(Point screenPt, long nowMs)
    {
        _dragOrigin = screenPt;
        _hoverFired = false;
        _hoverArmedAtMs = 0;
        _state = DragHoverState.PressPending;
    }

    public PointerUpOutcome OnPointerUp(Point screenPt, long nowMs)
    {
        if (_state == DragHoverState.Dragging)
        {
            _state = DragHoverState.DropCooldown;
            _cooldownUntilMs = nowMs + DropCooldownMs;
            _needsReenter = true;
            _hoverFired = false;
            return PointerUpOutcome.DragEnded;
        }

        if (_state == DragHoverState.PressPending)
        {
            _state = DragHoverState.Idle;
            _hoverFired = false;
            return PointerUpOutcome.ClickToggle;
        }

        return PointerUpOutcome.None;
    }

    public void OnPointerLeave()
    {
        _pointerInside = false;
        _needsReenter = false;
        _hoverFired = false;
        if (_state == DragHoverState.HoverArmed)
        {
            _state = DragHoverState.Idle;
        }
    }

    public void OnCaptureLost(long nowMs)
    {
        _hoverFired = false;
        if (_state == DragHoverState.Dragging)
        {
            _state = DragHoverState.DropCooldown;
            _cooldownUntilMs = nowMs + DropCooldownMs;
            _needsReenter = true;
        }
        else if (_state == DragHoverState.PressPending)
        {
            _state = DragHoverState.Idle;
        }
    }

    public void CancelPendingHover()
    {
        _hoverFired = false;
        if (_state == DragHoverState.HoverArmed)
        {
            _state = DragHoverState.Idle;
        }
    }

    public bool ShouldFireHover(long nowMs) => ShouldFireHover(nowMs, HoverDelayMs, buttonsDown: false);

    public bool ShouldFireHover(long nowMs, int hoverDelayMs, bool buttonsDown)
    {
        if (buttonsDown || _needsReenter || !_pointerInside || _hoverFired) return false;
        if (_state != DragHoverState.HoverArmed) return false;
        if (nowMs < _cooldownUntilMs) return false;
        if (nowMs - _hoverArmedAtMs < Math.Max(0, hoverDelayMs)) return false;

        _hoverFired = true;
        return true;
    }
}

internal sealed class TaskbarGapResult
{
    public DensityPreset EffectiveDensity { get; set; }
    public Rectangle TargetRect { get; set; }
    public bool FallbackToTray { get; set; }
    public string Reason { get; set; } = "";
}

internal static class TaskbarGapSolver
{
    public static TaskbarGapResult Resolve(
        Rectangle taskbarRect,
        Rectangle trayNotifyRect,
        Rectangle? leftGap,
        Rectangle? rightGap,
        TaskbarAnchor anchor,
        DensityPreset preferredDensity,
        int fullWidthPx,
        int balancedWidthPx,
        int minimalWidthPx,
        int widgetHeightPx,
        int marginPx = 6,
        double offsetRatio = 0.0)
    {
        if (taskbarRect.Width <= 0 || taskbarRect.Height <= 0)
        {
            return Fallback("taskbar-unavailable");
        }
        if (taskbarRect.Height > taskbarRect.Width)
        {
            return Fallback("vertical-taskbar");
        }
        if (trayNotifyRect.Width <= 0 || trayNotifyRect.Height <= 0)
        {
            return Fallback("boot-race");
        }

        var densities = BuildFallbackChain(preferredDensity);
        var order = anchor == TaskbarAnchor.RightNearTray
            ? new[] { (Gap: rightGap, IsRight: true), (Gap: leftGap, IsRight: false) }
            : new[] { (Gap: leftGap, IsRight: false), (Gap: rightGap, IsRight: true) };

        foreach (var candidate in order)
        {
            if (!candidate.Gap.HasValue) continue;
            var g = candidate.Gap.Value;
            var usableW = g.Width - marginPx * 2;
            if (usableW <= 0) continue;

            foreach (var density in densities)
            {
                var reqW = WidthForDensity(density, fullWidthPx, balancedWidthPx, minimalWidthPx);
                if (reqW <= usableW)
                {
                    var slack = usableW - reqW;
                    var ratio = MathUtil.Clamp(offsetRatio, 0.0, 1.0);
                    int x = candidate.IsRight
                        ? g.Right - marginPx - reqW - (int)Math.Round(slack * ratio)
                        : g.Left + marginPx + (int)Math.Round(slack * ratio);
                    x = MathUtil.Clamp(x, g.Left + marginPx, g.Right - marginPx - reqW);

                    var h = MathUtil.Clamp(widgetHeightPx, 16, taskbarRect.Height);
                    var y = taskbarRect.Top + (taskbarRect.Height - h) / 2;

                    return new TaskbarGapResult
                    {
                        EffectiveDensity = density,
                        TargetRect = new Rectangle(x, y, reqW, h),
                        FallbackToTray = false,
                        Reason = "",
                    };
                }
            }
        }

        return Fallback("taskbar-crowded");
    }

    public static TaskbarGapResult ResolveFromExcluded(
        Rectangle taskbarRect,
        Rectangle trayNotifyRect,
        IReadOnlyList<Rectangle> excludedRects,
        TaskbarAnchor anchor,
        DensityPreset preferredDensity,
        int fullWidthPx,
        int balancedWidthPx,
        int minimalWidthPx,
        int widgetHeightPx,
        int marginPx = 6,
        double offsetRatio = 0.0)
    {
        if (taskbarRect.Width <= 0 || taskbarRect.Height <= 0) return Fallback("taskbar-unavailable");
        if (taskbarRect.Height > taskbarRect.Width) return Fallback("vertical-taskbar");
        if (trayNotifyRect.Width <= 0 || trayNotifyRect.Height <= 0) return Fallback("boot-race");

        var occupied = new List<(int Left, int Right)>();
        foreach (var r in excludedRects)
        {
            if (r.Width <= 0 || r.Height <= 0) continue;
            var l = Math.Max(taskbarRect.Left, r.Left);
            var ri = Math.Min(taskbarRect.Right, r.Right);
            if (ri > l) occupied.Add((l, ri));
        }
        occupied.Sort((a, b) => a.Left.CompareTo(b.Left));

        var merged = new List<(int Left, int Right)>();
        foreach (var seg in occupied)
        {
            if (merged.Count == 0 || seg.Left > merged[merged.Count - 1].Right)
            {
                merged.Add(seg);
            }
            else
            {
                var last = merged[merged.Count - 1];
                merged[merged.Count - 1] = (last.Left, Math.Max(last.Right, seg.Right));
            }
        }

        var gaps = new List<Rectangle>();
        int cursor = taskbarRect.Left;
        foreach (var seg in merged)
        {
            if (seg.Left > cursor)
            {
                gaps.Add(new Rectangle(cursor, taskbarRect.Top, seg.Left - cursor, taskbarRect.Height));
            }
            cursor = Math.Max(cursor, seg.Right);
        }
        if (cursor < taskbarRect.Right)
        {
            gaps.Add(new Rectangle(cursor, taskbarRect.Top, taskbarRect.Right - cursor, taskbarRect.Height));
        }

        Rectangle? bestRight = null;
        Rectangle? bestLeft = null;
        int center = taskbarRect.Left + taskbarRect.Width / 2;
        foreach (var g in gaps)
        {
            if (g.Left + g.Width / 2 >= center)
            {
                if (!bestRight.HasValue || g.Width > bestRight.Value.Width) bestRight = g;
            }
            else
            {
                if (!bestLeft.HasValue || g.Width > bestLeft.Value.Width) bestLeft = g;
            }
        }

        return Resolve(
            taskbarRect,
            trayNotifyRect,
            bestLeft,
            bestRight,
            anchor,
            preferredDensity,
            fullWidthPx,
            balancedWidthPx,
            minimalWidthPx,
            widgetHeightPx,
            marginPx,
            offsetRatio);
    }

    private static DensityPreset[] BuildFallbackChain(DensityPreset preferred) => preferred switch
    {
        DensityPreset.Full => new[] { DensityPreset.Full, DensityPreset.Balanced, DensityPreset.Minimal },
        DensityPreset.Balanced => new[] { DensityPreset.Balanced, DensityPreset.Minimal },
        _ => new[] { DensityPreset.Minimal },
    };

    private static int WidthForDensity(DensityPreset d, int fullW, int balancedW, int minimalW) => d switch
    {
        DensityPreset.Full => fullW,
        DensityPreset.Balanced => balancedW,
        _ => minimalW,
    };

    private static TaskbarGapResult Fallback(string reason) => new()
    {
        EffectiveDensity = DensityPreset.Minimal,
        TargetRect = Rectangle.Empty,
        FallbackToTray = true,
        Reason = reason,
    };
}
