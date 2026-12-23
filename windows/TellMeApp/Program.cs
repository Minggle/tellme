using System.Collections.Concurrent;
using System.Diagnostics;
using System.Drawing.Drawing2D;
using System.Management;
using System.Media;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Win32;

namespace TellMeApp;

internal static class Program
{
    [STAThread]
    private static void Main(string[] args)
    {
        if (args.Length > 0 && args[0].StartsWith("tellme://", StringComparison.OrdinalIgnoreCase))
        {
            HandleProtocolLaunch(args[0]);
            return;
        }

        if (Array.Exists(args, a => string.Equals(a, "--uninstall-cleanup", StringComparison.OrdinalIgnoreCase)))
        {
            TellMeLifecycle.RunUninstallCleanup();
            return;
        }

        bool forceRestartHub = Array.Exists(args, a => string.Equals(a, "--restart-hub", StringComparison.OrdinalIgnoreCase));

        using var mutex = new Mutex(true, TellMeLifecycle.SingleInstanceMutexName, out bool isNew);
        if (!isNew)
        {
            return;
        }

        try
        {
            System.Net.ServicePointManager.SecurityProtocol |= System.Net.SecurityProtocolType.Tls12;
            try { System.Net.ServicePointManager.SecurityProtocol |= (System.Net.SecurityProtocolType)12288; } catch { }
        }
        catch { }

        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new TellMeTrayContext(forceRestartHub));
    }

    private static void HandleProtocolLaunch(string rawUri)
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
}

internal sealed class TellMeConfig
{
    public string HubUrl { get; set; } = "http://127.0.0.1:3789";
    public string Token { get; set; } = "";

    public static string ConfigPath
    {
        get
        {
            var custom = Environment.GetEnvironmentVariable("TELLME_CONFIG_PATH");
            if (!string.IsNullOrWhiteSpace(custom)) return custom;
            var dataDir = Environment.GetEnvironmentVariable("TELLME_DATA_DIR");
            if (string.IsNullOrWhiteSpace(dataDir))
            {
                dataDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".tellme");
            }
            return Path.Combine(dataDir, "config.json");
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
                    if (!string.IsNullOrWhiteSpace(u)) cfg.HubUrl = u;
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
        Token = Token.Trim();
        var path = ConfigPath;
        var dir = Path.GetDirectoryName(path);
        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);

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
        File.WriteAllText(path, root.ToJsonString(new JsonSerializerOptions { WriteIndented = true }), Encoding.UTF8);
    }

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
}

internal sealed class CountsState
{
    public int WaitingInput { get; set; }
    public int CompletedUnread { get; set; }
    public int ErrorUnread { get; set; }
    public int Running { get; set; }
}

internal static class AppleUi
{
    public static GraphicsPath RoundedRect(RectangleF bounds, float radius)
    {
        var path = new GraphicsPath();
        var d = Math.Max(1f, Math.Min(radius * 2f, Math.Min(bounds.Width, bounds.Height)));
        path.AddArc(bounds.X, bounds.Y, d, d, 180, 90);
        path.AddArc(bounds.Right - d, bounds.Y, d, d, 270, 90);
        path.AddArc(bounds.Right - d, bounds.Bottom - d, d, d, 0, 90);
        path.AddArc(bounds.X, bounds.Bottom - d, d, d, 90, 90);
        path.CloseFigure();
        return path;
    }
}

internal sealed class ApplePillButton : Control
{
    private bool _hover;
    private bool _pressed;
    private bool _active;
    private readonly float _radius;

    public bool Active
    {
        get => _active;
        set { if (_active != value) { _active = value; Invalidate(); } }
    }

    public ApplePillButton(string text, int w, int h, float radius, int marginRight)
    {
        SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.UserPaint | ControlStyles.ResizeRedraw, true);
        Text = text;
        Size = new Size(w, h);
        Margin = new Padding(0, 0, marginRight, 0);
        Font = new Font("Microsoft YaHei UI", 8.5f, FontStyle.Regular);
        Cursor = Cursors.Hand;
        _radius = radius;
    }

    protected override void OnMouseEnter(EventArgs e) { _hover = true; Invalidate(); base.OnMouseEnter(e); }
    protected override void OnMouseLeave(EventArgs e) { _hover = false; _pressed = false; Invalidate(); base.OnMouseLeave(e); }
    protected override void OnMouseDown(MouseEventArgs e) { if (e.Button == MouseButtons.Left) { _pressed = true; Invalidate(); } base.OnMouseDown(e); }
    protected override void OnMouseUp(MouseEventArgs e) { _pressed = false; Invalidate(); base.OnMouseUp(e); }

    protected override void OnPaint(PaintEventArgs e)
    {
        var g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;
        g.Clear(Parent?.BackColor ?? Color.White);

        var rect = new RectangleF(0.5f, 0.5f, Width - 1.5f, Height - 1.5f);
        var bg = _active
            ? (_pressed ? ColorTranslator.FromHtml("#0062CC") : ColorTranslator.FromHtml("#007AFF"))
            : (_pressed ? ColorTranslator.FromHtml("#D8D8DF") : (_hover ? ColorTranslator.FromHtml("#E8E8ED") : ColorTranslator.FromHtml("#F2F2F7")));
        var fg = _active ? Color.White : ColorTranslator.FromHtml("#1D1D1F");

        using var path = AppleUi.RoundedRect(rect, _radius);
        using var fill = new SolidBrush(bg);
        g.FillPath(fill, path);

        using var textBrush = new SolidBrush(fg);
        using var sf = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center };
        g.DrawString(Text, Font, textBrush, rect, sf);
    }
}

internal sealed class AppleSessionCard : Control
{
    private readonly float _dpi;
    private readonly Color _pillBg;
    private readonly Color _accent;
    private readonly string _badge;
    private readonly string _metaText;
    private readonly string _hostOs;
    private readonly string _titleText;
    private readonly string _summaryText;
    private readonly string _projectText;
    private readonly string _timeText;
    private readonly string _modelBadge;
    private readonly Action _onFocus;
    private readonly Action _onDismiss;
    private bool _hover;
    private bool _hoverClose;
    private RectangleF _closeRect;

    private static readonly Font FontBadge = new("Microsoft YaHei UI", 7.8f, FontStyle.Bold);
    private static readonly Font FontOsBadge = new("Microsoft YaHei UI", 7.3f, FontStyle.Bold);
    private static readonly Font FontMeta = new("Microsoft YaHei UI", 8.0f, FontStyle.Regular);
    private static readonly Font FontTitle = new("Microsoft YaHei UI", 9.5f, FontStyle.Bold);
    private static readonly Font FontSummary = new("Microsoft YaHei UI", 8.4f, FontStyle.Regular);
    private static readonly Font FontFooter = new("Microsoft YaHei UI", 7.4f, FontStyle.Regular);

    public AppleSessionCard(
        float dpi,
        int width,
        int height,
        Color pillBg,
        Color accent,
        string badge,
        string metaText,
        string hostOs,
        string titleText,
        string summaryText,
        string projectText,
        string timeText,
        string modelBadge,
        Action onFocus,
        Action onDismiss)
    {
        SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.UserPaint | ControlStyles.ResizeRedraw, true);
        _dpi = dpi;
        _pillBg = pillBg;
        _accent = accent;
        _badge = badge;
        _metaText = metaText;
        _hostOs = hostOs;
        _titleText = titleText;
        _summaryText = summaryText;
        _projectText = projectText;
        _timeText = timeText;
        _modelBadge = modelBadge;
        _onFocus = onFocus;
        _onDismiss = onDismiss;
        Size = new Size(width, height);
        Margin = new Padding(0, 0, 0, (int)Math.Round(10 * dpi));
        Cursor = Cursors.Hand;
    }

    private float F(float px) => px * _dpi;

    private static (string Label, Color Bg, Color Fg, Color Border)? GetHostOsBadge(string hostOs)
    {
        var key = (hostOs ?? "").Trim().ToLowerInvariant();
        if (key is "win32" or "windows" or "win")
        {
            return ("Win", ColorTranslator.FromHtml("#E0F2FE"), ColorTranslator.FromHtml("#0369A1"), ColorTranslator.FromHtml("#BAE6FD"));
        }
        if (key == "linux")
        {
            return ("Linux", ColorTranslator.FromHtml("#FFEDD5"), ColorTranslator.FromHtml("#C2410C"), ColorTranslator.FromHtml("#FED7AA"));
        }
        if (key is "darwin" or "macos" or "mac")
        {
            return ("Mac", ColorTranslator.FromHtml("#EDE9FE"), ColorTranslator.FromHtml("#6D28D9"), ColorTranslator.FromHtml("#DDD6FE"));
        }
        return null;
    }

    protected override void OnMouseEnter(EventArgs e) { _hover = true; Invalidate(); base.OnMouseEnter(e); }
    protected override void OnMouseLeave(EventArgs e) { _hover = false; _hoverClose = false; Invalidate(); base.OnMouseLeave(e); }
    protected override void OnMouseMove(MouseEventArgs e)
    {
        var hc = _closeRect.Contains(e.Location);
        if (hc != _hoverClose) { _hoverClose = hc; Invalidate(); }
        base.OnMouseMove(e);
    }
    protected override void OnMouseClick(MouseEventArgs e)
    {
        if (e.Button == MouseButtons.Left)
        {
            if (_closeRect.Contains(e.Location)) _onDismiss();
            else _onFocus();
        }
        base.OnMouseClick(e);
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        var g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;
        g.Clear(Parent?.BackColor ?? ColorTranslator.FromHtml("#F5F5F7"));

        var cardRect = new RectangleF(1f, 1f, Width - 2.5f, Height - 2.5f);
        var radius = F(14f);
        using var cardPath = AppleUi.RoundedRect(cardRect, radius);
        using var bgBrush = new SolidBrush(_hover ? ColorTranslator.FromHtml("#FAFAFC") : Color.White);
        using var borderPen = new Pen(_hover ? ColorTranslator.FromHtml("#D2D2D7") : ColorTranslator.FromHtml("#E5E5EA"), 1f);
        g.FillPath(bgBrush, cardPath);

        // Row 1 full-width left-to-right status gradient banner clipped cleanly to card rounded corners
        var headerH = F(34f);
        var headerRect = new RectangleF(cardRect.X, cardRect.Y, cardRect.Width, headerH);
        var isIdle = _badge == "空闲";
        var savedState = g.Save();
        g.SetClip(cardPath);
        using (var gradBrush = new LinearGradientBrush(
            headerRect,
            Color.FromArgb(isIdle ? 30 : 78, _accent),
            Color.FromArgb(0, _accent),
            LinearGradientMode.Horizontal))
        {
            gradBrush.InterpolationColors = new ColorBlend
            {
                Colors = new[]
                {
                    Color.FromArgb(isIdle ? 32 : 82, _accent),
                    Color.FromArgb(isIdle ? 14 : 34, _accent),
                    Color.FromArgb(0, _accent),
                },
                Positions = new[] { 0f, 0.55f, 1f },
            };
            g.FillRectangle(gradBrush, headerRect);
        }
        using (var sepPen = new Pen(Color.FromArgb(isIdle ? 22 : 36, _accent), 1f))
        {
            g.DrawLine(sepPen, cardRect.Left, cardRect.Top + headerH, cardRect.Right, cardRect.Top + headerH);
        }
        g.Restore(savedState);
        g.DrawPath(borderPen, cardPath);

        var padX = F(14f);
        var row1Y = F(7.5f);

        // Status dot + bold label directly on the gradient banner
        var badgeSize = g.MeasureString(_badge, FontBadge);
        var dotD = F(7f);
        var row1H = F(20f);
        using (var dotBrush = new SolidBrush(_accent))
        {
            g.FillEllipse(dotBrush, padX, row1Y + (row1H - dotD) / 2f, dotD, dotD);
        }
        using (var badgeBrush = new SolidBrush(_accent))
        using (var sfLeft = new StringFormat { Alignment = StringAlignment.Near, LineAlignment = StringAlignment.Center, Trimming = StringTrimming.EllipsisCharacter, FormatFlags = StringFormatFlags.NoWrap })
        {
            var badgeX = padX + dotD + F(6f);
            g.DrawString(_badge, FontBadge, badgeBrush, new RectangleF(badgeX, row1Y, badgeSize.Width + F(4f), row1H), sfLeft);

            // Close circle button (top-right)
            var closeD = F(22f);
            _closeRect = new RectangleF(Width - padX - closeD, row1Y - F(1f), closeD, closeD);
            if (_hoverClose)
            {
                using var closeBg = new SolidBrush(ColorTranslator.FromHtml("#FDECEC"));
                g.FillEllipse(closeBg, _closeRect);
            }
            using var xPen = new Pen(_hoverClose ? ColorTranslator.FromHtml("#FF3B30") : ColorTranslator.FromHtml("#AEAEB2"), F(1.4f)) { StartCap = LineCap.Round, EndCap = LineCap.Round };
            var inset = F(6.5f);
            g.DrawLine(xPen, _closeRect.Left + inset, _closeRect.Top + inset, _closeRect.Right - inset, _closeRect.Bottom - inset);
            g.DrawLine(xPen, _closeRect.Right - inset, _closeRect.Top + inset, _closeRect.Left + inset, _closeRect.Bottom - inset);

            // Meta text (Tool · Host) + colored OS badge (Win / Linux / Mac)
            var metaX = badgeX + badgeSize.Width + F(10f);
            var availableMetaW = Math.Max(0f, _closeRect.Left - metaX - F(6f));
            var osInfo = GetHostOsBadge(_hostOs);
            float osPillW = 0f;
            float osGap = 0f;
            if (osInfo.HasValue)
            {
                var osTextSize = g.MeasureString(osInfo.Value.Label, FontOsBadge);
                osPillW = osTextSize.Width + F(10f);
                osGap = F(6f);
            }

            var maxMetaTextW = Math.Max(0f, availableMetaW - (osPillW > 0f ? osPillW + osGap : 0f));
            float actualMetaW = 0f;
            if (maxMetaTextW > F(20f) && !string.IsNullOrWhiteSpace(_metaText))
            {
                var measuredMeta = g.MeasureString(_metaText, FontMeta);
                actualMetaW = Math.Min(measuredMeta.Width + F(2f), maxMetaTextW);
                using var metaBrush = new SolidBrush(ColorTranslator.FromHtml("#6E6E73"));
                g.DrawString(_metaText, FontMeta, metaBrush, new RectangleF(metaX, row1Y, actualMetaW, row1H), sfLeft);
            }

            if (osInfo.HasValue && availableMetaW >= osPillW)
            {
                var osX = actualMetaW > 0f ? metaX + actualMetaW + osGap : metaX;
                var osH = F(17f);
                var osY = row1Y + (row1H - osH) / 2f;
                var osRect = new RectangleF(osX, osY, osPillW, osH);
                using var osPath = AppleUi.RoundedRect(osRect, osH / 2f);
                using var osBgBrush = new SolidBrush(osInfo.Value.Bg);
                using var osBorderPen = new Pen(osInfo.Value.Border, 1f);
                using var osTextBrush = new SolidBrush(osInfo.Value.Fg);
                using var sfCenter = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center, FormatFlags = StringFormatFlags.NoWrap };
                g.FillPath(osBgBrush, osPath);
                g.DrawPath(osBorderPen, osPath);
                g.DrawString(osInfo.Value.Label, FontOsBadge, osTextBrush, osRect, sfCenter);
            }

            // Row 2: Title
            var contentW = Width - padX * 2f;
            using var titleBrush = new SolidBrush(ColorTranslator.FromHtml("#1D1D1F"));
            g.DrawString(_titleText, FontTitle, titleBrush, new RectangleF(padX, F(40f), contentW, F(22f)), sfLeft);

            // Row 3: Summary / latest user prompt (full width)
            using var sumBrush = new SolidBrush(ColorTranslator.FromHtml("#6E6E73"));
            g.DrawString(_summaryText, FontSummary, sumBrush, new RectangleF(padX, F(64f), contentW, F(20f)), sfLeft);

            // Row 4: Footer (left: project name pill + relative time, right: model badge)
            var footerY = F(88f);
            var footerH = F(18f);
            float modelPillW = 0f;
            float modelGap = 0f;
            if (!string.IsNullOrWhiteSpace(_modelBadge))
            {
                var mSize = g.MeasureString(_modelBadge, FontOsBadge);
                modelPillW = Math.Min(F(118f), mSize.Width + F(10f));
                modelGap = F(8f);
            }

            var leftAvailW = Math.Max(0f, contentW - (modelPillW > 0f ? modelPillW + modelGap : 0f));
            var cursorX = padX;

            if (!string.IsNullOrWhiteSpace(_projectText) && leftAvailW > F(28f))
            {
                var timeReserve = !string.IsNullOrWhiteSpace(_timeText)
                    ? Math.Min(F(64f), g.MeasureString(_timeText, FontFooter).Width + F(8f))
                    : 0f;
                var maxProjW = Math.Max(F(36f), leftAvailW - timeReserve);
                var projMeasured = g.MeasureString(_projectText, FontFooter).Width + F(10f);
                var projW = Math.Min(maxProjW, Math.Min(F(150f), projMeasured));
                var projRect = new RectangleF(cursorX, footerY + F(0.5f), projW, footerH - F(1f));
                using var projPath = AppleUi.RoundedRect(projRect, F(4f));
                using var projBg = new SolidBrush(ColorTranslator.FromHtml("#F2F2F7"));
                using var projFg = new SolidBrush(ColorTranslator.FromHtml("#55555C"));
                g.FillPath(projBg, projPath);
                g.DrawString(_projectText, FontFooter, projFg, new RectangleF(projRect.X + F(4f), projRect.Y, projRect.Width - F(8f), projRect.Height), sfLeft);
                cursorX += projW + F(6f);
            }

            if (!string.IsNullOrWhiteSpace(_timeText))
            {
                var timeAvailW = Math.Max(0f, (padX + leftAvailW) - cursorX);
                if (timeAvailW > F(16f))
                {
                    using var timeBrush = new SolidBrush(ColorTranslator.FromHtml("#8E8E93"));
                    g.DrawString(_timeText, FontFooter, timeBrush, new RectangleF(cursorX, footerY, timeAvailW, footerH), sfLeft);
                }
            }

            if (modelPillW > 0f)
            {
                var mH = F(17f);
                var mY = footerY + (footerH - mH) / 2f;
                var mX = Width - padX - modelPillW;
                var mRect = new RectangleF(mX, mY, modelPillW, mH);
                using var mPath = AppleUi.RoundedRect(mRect, F(4f));
                using var mBg = new SolidBrush(Color.FromArgb(26, 99, 102, 241));
                using var mBorder = new Pen(Color.FromArgb(56, 99, 102, 241), 1f);
                using var mFg = new SolidBrush(ColorTranslator.FromHtml("#4338CA"));
                using var sfCenter = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center, Trimming = StringTrimming.EllipsisCharacter, FormatFlags = StringFormatFlags.NoWrap };
                g.FillPath(mBg, mPath);
                g.DrawPath(mBorder, mPath);
                g.DrawString(_modelBadge, FontOsBadge, mFg, mRect, sfCenter);
            }
        }
    }
}

internal static class TellMeLifecycle
{
    public const string SingleInstanceMutexName = "TellMeApp_SingleInstance_Mutex";
    public const string ShutdownEventName = "TellMeApp_Shutdown_Event";
    public const string RunRegKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    private static readonly string[] LegacyStartupShortcuts =
    {
        "TellMe.lnk",
        "TellMe-Hub.lnk",
        "TellMe-Tray.lnk",
        "TellMe-NotifyWatcher.lnk",
    };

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
        if (!string.IsNullOrWhiteSpace(pf64))
        {
            candidates.Add(Path.Combine(pf64, "nodejs", "node.exe"));
        }
        var pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        if (!string.IsNullOrWhiteSpace(pf))
        {
            candidates.Add(Path.Combine(pf, "nodejs", "node.exe"));
        }
        var pf86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
        if (!string.IsNullOrWhiteSpace(pf86))
        {
            candidates.Add(Path.Combine(pf86, "nodejs", "node.exe"));
        }
        var localApp = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        if (!string.IsNullOrWhiteSpace(localApp))
        {
            candidates.Add(Path.Combine(localApp, "Programs", "nodejs", "node.exe"));
        }
        var nvmSymlink = Environment.GetEnvironmentVariable("NVM_SYMLINK");
        if (!string.IsNullOrWhiteSpace(nvmSymlink))
        {
            candidates.Add(Path.Combine(nvmSymlink, "node.exe"));
        }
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
                    var pidObj = obj["ProcessId"];
                    if (pidObj is null) continue;
                    var pid = Convert.ToInt32(pidObj);
                    if (pid == currentPid || pid <= 0) continue;

                    bool inAppDir = cmd.IndexOf(normalizedDir, StringComparison.OrdinalIgnoreCase) >= 0;
                    bool isServer = cmd.IndexOf(@"src\server.mjs", StringComparison.OrdinalIgnoreCase) >= 0
                        || cmd.IndexOf("src/server.mjs", StringComparison.OrdinalIgnoreCase) >= 0;
                    bool isLegacyScript = includeLegacyScripts && (
                        cmd.IndexOf("win-notify-watcher.ps1", StringComparison.OrdinalIgnoreCase) >= 0
                        || cmd.IndexOf("TellMeTray.ps1", StringComparison.OrdinalIgnoreCase) >= 0);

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
            using var key = Registry.CurrentUser.OpenSubKey(RunRegKey, true);
            if (key is not null)
            {
                foreach (var valueName in key.GetValueNames())
                {
                    if (valueName.StartsWith("TellMe", StringComparison.OrdinalIgnoreCase))
                    {
                        try { key.DeleteValue(valueName, false); } catch { }
                    }
                }
            }
        }
        catch { }
    }

    public static void RunUninstallCleanup()
    {
        try { RemoveStartupEntries(); } catch { }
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
            KillMatchingCompanionProcesses(appDir, includeLegacyScripts: true);
        }
    }
}

internal sealed class TellMeTrayContext : ApplicationContext
{
    [DllImport("user32.dll", CharSet = CharSet.Auto)]
    private static extern bool DestroyIcon(IntPtr handle);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, [MarshalAs(UnmanagedType.LPWStr)] string lParam);

    private static void SetPlaceholder(TextBox tb, string placeholder)
    {
        const int EM_SETCUEBANNER = 0x1501;
        void Apply()
        {
            if (tb.IsHandleCreated)
            {
                SendMessage(tb.Handle, EM_SETCUEBANNER, IntPtr.Zero, placeholder);
            }
        }
        tb.HandleCreated += (_, _) => Apply();
        Apply();
    }

    [DllImport("dwmapi.dll", PreserveSig = true)]
    private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

    private static void ApplyWin11RoundedCorners(IntPtr hwnd, int borderColorRef = 0x00E1D5CB)
    {
        try
        {
            int pref = 2; // DWMWCP_ROUND
            DwmSetWindowAttribute(hwnd, 33, ref pref, sizeof(int));
            DwmSetWindowAttribute(hwnd, 34, ref borderColorRef, sizeof(int));
        }
        catch { }
    }

    private const string RunRegKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    private const string RunValueName = "TellMe";

    private TellMeConfig _config;
    private readonly NotifyIcon _notifyIcon;
    private readonly float _dpiScale;
    private readonly Form _popup;
    private readonly Form _floatForm;
    private readonly Panel _floatInner;
    private readonly Font _floatFont = new("Segoe UI", 9f, FontStyle.Bold);
    private readonly FlowLayoutPanel _sessionFlow;

    private int S(int px) => (int)Math.Round(px * _dpiScale);
    private readonly Panel _headerDotsPanel;
    private readonly Panel _webPanel;
    private WebView2? _webView;
    private bool _webViewInitializing;
    private string _activeView = "sessions"; // "sessions" | "pair"
    private readonly ApplePillButton _btnPair;
    private readonly ApplePillButton _btnMute;
    private readonly ApplePillButton _btnWeb;
    private readonly ApplePillButton _btnPin;
    private readonly ToolStripMenuItem _miPin;
    private readonly System.Windows.Forms.Timer _uiTimer;
    private readonly System.Windows.Forms.Timer _floatHoverTimer;
    private readonly System.Windows.Forms.Timer _floatLeaveTimer;

    private readonly ConcurrentQueue<(string Type, string Data)> _queue = new();
    private CancellationTokenSource _cts = new();
    private readonly List<(string Key, Form Form)> _toastStack = new();
    private readonly object _hubLock = new();
    private Process? _localHubProcess;
    private EventWaitHandle? _shutdownEvent;
    private volatile bool _exiting;

    private List<SessionItem> _sessions = new();
    private CountsState _counts = new();
    private bool _muted;
    private bool _connected;
    private bool _pinned;
    private bool _menuOpen;
    private bool _floatDragging;
    private bool _floatMoved;
    private bool _floatOpenedPopup;
    private Point _floatDragOrigin = Point.Empty;
    private Point _floatFormOrigin = Point.Empty;
    private IntPtr _currentIconHandle = IntPtr.Zero;
    private string _currentColorHex = "";

    public TellMeTrayContext(bool forceRestartHub = false)
    {
        _config = TellMeConfig.Load();
        using (var tmpG = Graphics.FromHwnd(IntPtr.Zero))
        {
            _dpiScale = Math.Max(1.0f, tmpG.DpiX / 96f);
        }

        _notifyIcon = new NotifyIcon { Visible = true, Text = "TellMe - 连接中..." };
        UpdateTrayDotIcon("#64748B");

        var initWa = Screen.PrimaryScreen?.WorkingArea ?? new Rectangle(0, 0, 1440, 900);
        var popupHeight = Math.Min(S(760), Math.Max(S(560), initWa.Height - S(68)));

        // Frameless compact popup (Apple / macOS Sonoma light style, DPI-scaled)
        _popup = new Form
        {
            Text = "TellMe",
            AutoScaleMode = AutoScaleMode.None,
            Size = new Size(S(424), popupHeight),
            FormBorderStyle = FormBorderStyle.None,
            StartPosition = FormStartPosition.Manual,
            ShowInTaskbar = false,
            TopMost = true,
            BackColor = ColorTranslator.FromHtml("#F5F5F7"),
            ForeColor = ColorTranslator.FromHtml("#1D1D1F"),
        };

        var root = new Panel
        {
            Dock = DockStyle.Fill,
            BackColor = ColorTranslator.FromHtml("#F5F5F7"),
        };
        _popup.Controls.Add(root);

        var header = new Panel
        {
            Dock = DockStyle.Top,
            Height = S(92),
            BackColor = ColorTranslator.FromHtml("#FFFFFF"),
        };
        root.Controls.Add(header);
        header.Controls.Add(new Panel { Dock = DockStyle.Bottom, Height = 1, BackColor = ColorTranslator.FromHtml("#E5E5EA") });

        var titleLbl = new Label
        {
            Text = "TellMe",
            Font = new Font("Microsoft YaHei UI", 12f, FontStyle.Bold),
            ForeColor = ColorTranslator.FromHtml("#1D1D1F"),
            Location = new Point(S(16), S(12)),
            AutoSize = true,
        };
        header.Controls.Add(titleLbl);

        _headerDotsPanel = new Panel
        {
            Location = new Point(S(210), S(12)),
            Size = new Size(S(198), S(24)),
            BackColor = ColorTranslator.FromHtml("#FFFFFF"),
        };
        _headerDotsPanel.Paint += (_, e) => PaintHeaderDots(e.Graphics);
        header.Controls.Add(_headerDotsPanel);

        var actionRow = new FlowLayoutPanel
        {
            Location = new Point(S(16), S(48)),
            Size = new Size(S(392), S(34)),
            FlowDirection = FlowDirection.LeftToRight,
            WrapContents = false,
            Margin = new Padding(0),
            Padding = new Padding(0),
            BackColor = ColorTranslator.FromHtml("#FFFFFF"),
        };
        header.Controls.Add(actionRow);

        var btnReadAll = CreateHeaderButton("全已读", S(72));
        _btnPair = CreateHeaderButton("手机", S(72));
        _btnMute = CreateHeaderButton("静音", S(72));
        _btnWeb = CreateHeaderButton("网页版", S(72));
        _btnPin = CreateHeaderButton("钉住", S(72));
        _btnPin.Margin = new Padding(0);
        actionRow.Controls.AddRange(new Control[] { btnReadAll, _btnPair, _btnMute, _btnWeb, _btnPin });

        var headerTip = new ToolTip();
        headerTip.SetToolTip(btnReadAll, "将所有未读已完成/异常会话全部标为已读");
        headerTip.SetToolTip(_btnPair, "在框内切换手机扫码配对与多机云端设置（再次点击返回会话列表）");
        headerTip.SetToolTip(_btnMute, "切换全局通知静音");
        headerTip.SetToolTip(_btnWeb, "在默认浏览器中打开完整 Web 看板");
        headerTip.SetToolTip(_btnPin, "钉住窗口（点击其他地方也不关闭）");

        _sessionFlow = new FlowLayoutPanel
        {
            Dock = DockStyle.Fill,
            AutoScroll = true,
            FlowDirection = FlowDirection.TopDown,
            WrapContents = false,
            Padding = new Padding(S(16), S(12), S(16), S(12)),
            BackColor = ColorTranslator.FromHtml("#F5F5F7"),
        };
        root.Controls.Add(_sessionFlow);
        _sessionFlow.BringToFront();

        _webPanel = new Panel
        {
            Dock = DockStyle.Fill,
            BackColor = ColorTranslator.FromHtml("#F5F5F7"),
            Visible = false,
        };
        root.Controls.Add(_webPanel);
        _webPanel.BringToFront();

        // Desktop Floating Pill Widget (Win11 native rounded corners + always-visible 4 colored dots, DPI-scaled)
        _floatForm = new Form
        {
            Text = "TellMeWidget",
            AutoScaleMode = AutoScaleMode.None,
            Size = new Size(S(156), S(34)),
            FormBorderStyle = FormBorderStyle.None,
            StartPosition = FormStartPosition.Manual,
            ShowInTaskbar = false,
            TopMost = true,
            BackColor = ColorTranslator.FromHtml("#FFFFFF"),
            Opacity = 0.97,
        };
        _floatInner = new Panel
        {
            Dock = DockStyle.Fill,
            BackColor = ColorTranslator.FromHtml("#FFFFFF"),
            Cursor = Cursors.Hand,
        };
        _floatInner.Paint += (_, e) => PaintFloatPill(e.Graphics);
        _floatForm.Controls.Add(_floatInner);

        _floatForm.Location = new Point(initWa.Right - _floatForm.Width - 20, initWa.Bottom - _floatForm.Height - 24);
        _floatForm.Show();
        ApplyWin11RoundedCorners(_floatForm.Handle);

        btnReadAll.Click += async (_, _) => await MarkAllReadAsync();
        _btnPair.Click += async (_, _) => await ToggleInlineViewAsync("pair");
        _btnMute.Click += async (_, _) => await ToggleMuteAsync();
        _btnWeb.Click += (_, _) =>
        {
            if (!_pinned) _popup.Hide();
            OpenSafeHttpUrl(_config.BuildUrl("/"));
        };
        _btnPin.Click += (_, _) =>
        {
            _pinned = !_pinned;
            _btnPin.Active = _pinned;
        };

        _popup.Deactivate += (_, _) =>
        {
            if (!_pinned)
            {
                if (_floatForm.Visible && _floatForm.Bounds.Contains(Cursor.Position)) return;
                _popup.Hide();
            }
        };

        // Tray context menu (clean 4-item menu: Pin, Settings, About, Exit)
        var menu = new ContextMenuStrip { ShowImageMargin = false, ShowCheckMargin = true };
        _miPin = new ToolStripMenuItem("钉住弹窗") { Checked = _pinned };
        _miPin.Click += (_, _) =>
        {
            _pinned = !_pinned;
            _btnPin.Active = _pinned;
            _miPin.Checked = _pinned;
            _miPin.Text = _pinned ? "取消钉住弹窗" : "钉住弹窗";
            if (_pinned && !_popup.Visible)
            {
                ShowPopup();
            }
            else if (!_pinned && _popup.Visible)
            {
                _popup.Hide();
            }
        };
        menu.Items.Add(_miPin);
        menu.Items.Add("设置…", null, (_, _) => ShowSettingsDialog());
        menu.Items.Add("关于 TellMe / 检查更新", null, (_, _) => ShowAboutDialog());
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("退出 TellMe", null, (_, _) => ExitApp());

        menu.Opening += (_, _) =>
        {
            _menuOpen = true;
            _miPin.Checked = _pinned;
            _miPin.Text = _pinned ? "取消钉住弹窗" : "钉住弹窗";
        };
        menu.Closed += (_, _) => _menuOpen = false;

        _notifyIcon.ContextMenuStrip = menu;

        // Tray icon: click-only (no hover auto-open since desktop floating pill handles hover)
        _notifyIcon.MouseDown += (_, e) =>
        {
            if (e.Button == MouseButtons.Right)
            {
                _menuOpen = true;
                if (_popup.Visible && !_pinned) _popup.Hide();
            }
        };
        _notifyIcon.MouseClick += (_, e) =>
        {
            if (e.Button == MouseButtons.Left)
            {
                if (_popup.Visible) _popup.Hide();
                else ShowPopup();
            }
        };

        _notifyIcon.BalloonTipClicked += (_, _) => ShowPopup();

        _floatHoverTimer = new System.Windows.Forms.Timer { Interval = 180 };
        _floatHoverTimer.Tick += (_, _) =>
        {
            _floatHoverTimer.Stop();
            if (_floatDragging || _menuOpen || menu.Visible || !_floatForm.Visible) return;
            if (!_floatForm.Bounds.Contains(Cursor.Position)) return;
            if (!_popup.Visible)
            {
                _floatOpenedPopup = true;
                ShowPopup(anchorToFloat: true);
            }
        };

        _floatLeaveTimer = new System.Windows.Forms.Timer { Interval = 280 };
        _floatLeaveTimer.Tick += (_, _) =>
        {
            if (!_popup.Visible || _pinned || _menuOpen || menu.Visible || !_floatOpenedPopup) return;
            var cur = Cursor.Position;
            var pBounds = Rectangle.Inflate(_popup.Bounds, 14, 14);
            var fBounds = Rectangle.Inflate(_floatForm.Bounds, 14, 14);
            if (!pBounds.Contains(cur) && !fBounds.Contains(cur))
            {
                _floatOpenedPopup = false;
                _popup.Hide();
            }
        };
        _floatLeaveTimer.Start();

        EventHandler floatEnter = (_, _) =>
        {
            if (_floatDragging || _menuOpen || menu.Visible) return;
            if (!_popup.Visible && !_floatHoverTimer.Enabled) _floatHoverTimer.Start();
        };
        MouseEventHandler floatDown = (_, e) =>
        {
            _floatHoverTimer.Stop();
            if (e.Button == MouseButtons.Left)
            {
                _floatDragging = true;
                _floatMoved = false;
                _floatDragOrigin = Cursor.Position;
                _floatFormOrigin = _floatForm.Location;
            }
            else if (e.Button == MouseButtons.Right)
            {
                _menuOpen = true;
                menu.Show(Cursor.Position);
            }
        };
        MouseEventHandler floatMove = (_, _) =>
        {
            if (_floatDragging)
            {
                var cur = Cursor.Position;
                var dx = cur.X - _floatDragOrigin.X;
                var dy = cur.Y - _floatDragOrigin.Y;
                if (Math.Abs(dx) > 4 || Math.Abs(dy) > 4)
                {
                    _floatMoved = true;
                    if (_popup.Visible && !_pinned) _popup.Hide();
                    _floatForm.Location = ClampFloatLocation(_floatFormOrigin.X + dx, _floatFormOrigin.Y + dy);
                }
            }
            else if (!_menuOpen && !menu.Visible && !_popup.Visible && !_floatHoverTimer.Enabled)
            {
                _floatHoverTimer.Start();
            }
        };
        MouseEventHandler floatUp = (_, e) =>
        {
            if (e.Button == MouseButtons.Left && _floatDragging)
            {
                var wasMoved = _floatMoved;
                _floatDragging = false;
                _floatMoved = false;
                if (wasMoved)
                {
                    _floatForm.Location = ClampFloatLocation(_floatForm.Left, _floatForm.Top);
                }
                else
                {
                    if (_popup.Visible && !_floatOpenedPopup)
                    {
                        _popup.Hide();
                    }
                    else
                    {
                        // Click-sticky mode: stays open when mouse leaves, closes only on outside click
                        _floatOpenedPopup = false;
                        ShowPopup(anchorToFloat: true);
                    }
                }
            }
        };
        foreach (Control fc in new Control[] { _floatForm, _floatInner })
        {
            fc.MouseEnter += floatEnter;
            fc.MouseDown += floatDown;
            fc.MouseMove += floatMove;
            fc.MouseUp += floatUp;
        }

        _uiTimer = new System.Windows.Forms.Timer { Interval = 200 };
        _uiTimer.Tick += (_, _) => DrainQueue();
        _uiTimer.Start();

        StartShutdownEventListener();
        StartLocalHubBootstrap(forceRestartHub);
        StartSseWorker();
    }

    private async Task ToggleInlineViewAsync(string targetView)
    {
        if (_activeView == targetView)
        {
            SwitchToNativeSessionsView();
            return;
        }

        var url = _config.BuildUrl("/", new Dictionary<string, string>
        {
            ["mode"] = "menubar",
            ["tab"] = "pair",
            ["embed"] = "pair",
        });

        _floatOpenedPopup = false;
        _activeView = "pair";
        _btnPair.Active = true;
        _btnWeb.Active = false;
        _sessionFlow.Visible = false;
        _webPanel.Visible = true;
        _webPanel.BringToFront();

        try
        {
            if (_webView is null && !_webViewInitializing)
            {
                _webViewInitializing = true;
                var userDataDir = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "TellMe",
                    "WebView2");
                Directory.CreateDirectory(userDataDir);
                var env = await CoreWebView2Environment.CreateAsync(null, userDataDir);
                var wv = new WebView2
                {
                    Dock = DockStyle.Fill,
                    DefaultBackgroundColor = ColorTranslator.FromHtml("#F5F5F7"),
                };
                _webPanel.Controls.Clear();
                _webPanel.Controls.Add(wv);
                await wv.EnsureCoreWebView2Async(env);
                _webView = wv;
                _webViewInitializing = false;
            }

            if (_webView is not null)
            {
                _webView.Source = new Uri(url);
            }
        }
        catch
        {
            _webViewInitializing = false;
            SwitchToNativeSessionsView();
            OpenSafeHttpUrl(url);
        }
    }

    private void SwitchToNativeSessionsView()
    {
        _activeView = "sessions";
        _btnPair.Active = false;
        _btnWeb.Active = false;
        _webPanel.Visible = false;
        _sessionFlow.Visible = true;
        _sessionFlow.BringToFront();
        RenderSessions();
    }

    private ApplePillButton CreateHeaderButton(string text, int w) =>
        new(text, w, S(30), S(9), S(8));

    private static void OpenSafeHttpUrl(string url)
    {
        if (string.IsNullOrWhiteSpace(url)) return;
        if (!url.StartsWith("http://", StringComparison.OrdinalIgnoreCase) &&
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

    private static string GetToolLabel(string tool) => tool switch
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

    private static string NormalizeEffortShort(string raw)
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

    private static string FormatModelBadge(string rawModel, string rawEffort)
    {
        var m = (rawModel ?? "").Trim();
        var effort = NormalizeEffortShort(rawEffort);
        if (string.IsNullOrEmpty(m) && string.IsNullOrEmpty(effort)) return "";

        var slashIdx = m.LastIndexOf('/');
        if (slashIdx > 0 && slashIdx < m.Length - 1)
        {
            m = m.Substring(slashIdx + 1).Trim();
        }

        var parenMatch = System.Text.RegularExpressions.Regex.Match(
            m,
            @"\s*\((minimal|min|low|medium|med|high|xhigh|extra[\s_-]?high|max|thinking)\)\s*$",
            System.Text.RegularExpressions.RegexOptions.IgnoreCase);
        if (parenMatch.Success)
        {
            if (string.IsNullOrEmpty(effort)) effort = NormalizeEffortShort(parenMatch.Groups[1].Value);
            m = m.Substring(0, parenMatch.Index).Trim();
        }

        var suffixMatch = System.Text.RegularExpressions.Regex.Match(
            m,
            @"[\s_-]+(minimal|low|medium|med|high|xhigh|extra[\s_-]?high|max|thinking)$",
            System.Text.RegularExpressions.RegexOptions.IgnoreCase);
        if (suffixMatch.Success)
        {
            if (string.IsNullOrEmpty(effort)) effort = NormalizeEffortShort(suffixMatch.Groups[1].Value);
            m = m.Substring(0, suffixMatch.Index).Trim();
        }

        m = System.Text.RegularExpressions.Regex.Replace(m, @"-\d{8}$", "");
        m = System.Text.RegularExpressions.Regex.Replace(m, @"-preview(?:-\d{2}-\d{2})?$", "", System.Text.RegularExpressions.RegexOptions.IgnoreCase);
        m = System.Text.RegularExpressions.Regex.Replace(m, @"-free$", "", System.Text.RegularExpressions.RegexOptions.IgnoreCase).Trim();

        var lower = m.ToLowerInvariant();
        string shortModel;
        if (lower.Contains("neon"))
        {
            shortModel = "Neon";
        }
        else if (lower.StartsWith("gemini"))
        {
            var rest = System.Text.RegularExpressions.Regex.Replace(m, @"^gemini[\s_-]*", "", System.Text.RegularExpressions.RegexOptions.IgnoreCase)
                .Replace('-', ' ').Replace('_', ' ').Trim();
            shortModel = string.IsNullOrEmpty(rest) ? "Gemini" : $"Gem {rest}";
        }
        else if (lower.Contains("claude"))
        {
            var fm = System.Text.RegularExpressions.Regex.Match(lower, @"(opus|sonnet|haiku)[\s_-]*(\d+(?:[.-]\d+)?)?");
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
        else if (lower.StartsWith("gpt"))
        {
            var gm = System.Text.RegularExpressions.Regex.Match(lower, @"^gpt[-_\s]?(\d+(?:\.\d+)?)(?:[-_\s]+(mini|nano|turbo))?");
            shortModel = gm.Success
                ? (string.IsNullOrEmpty(gm.Groups[2].Value) ? $"GPT-{gm.Groups[1].Value}" : $"GPT-{gm.Groups[1].Value} {gm.Groups[2].Value}")
                : m.ToUpperInvariant();
        }
        else if (lower.StartsWith("deepseek"))
        {
            if (lower.Contains("reasoner") || lower.Contains("r1")) shortModel = "DS-R1";
            else if (lower.Contains("v3")) shortModel = "DS-V3";
            else if (lower.Contains("chat")) shortModel = "DS-Chat";
            else
            {
                var dsRest = System.Text.RegularExpressions.Regex.Replace(m, @"^deepseek[-_\s]*", "", System.Text.RegularExpressions.RegexOptions.IgnoreCase);
                shortModel = string.IsNullOrEmpty(dsRest) ? "DS" : $"DS-{dsRest}";
                if (shortModel.Length > 16) shortModel = shortModel.Substring(0, 15) + "…";
            }
        }
        else if (lower.StartsWith("kimi"))
        {
            var rest = System.Text.RegularExpressions.Regex.Replace(m, @"^kimi[-_\s]*", "", System.Text.RegularExpressions.RegexOptions.IgnoreCase)
                .Replace('-', ' ').Replace('_', ' ').Trim();
            shortModel = string.IsNullOrEmpty(rest) ? "Kimi" : $"Kimi {rest.ToUpperInvariant()}";
        }
        else
        {
            shortModel = m.Length > 16 ? m.Substring(0, 15) + "…" : m;
        }

        return string.IsNullOrEmpty(effort) ? shortModel : (string.IsNullOrEmpty(shortModel) ? effort : $"{shortModel} {effort}");
    }

    private static string FormatProjectSessionTitle(string rawTitle, string cwd, string fallback)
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
            if (clean.StartsWith("【")) return clean;
            if (string.IsNullOrEmpty(clean) || string.Equals(clean, project, StringComparison.OrdinalIgnoreCase))
            {
                return $"【{project}】新会话";
            }
            return $"【{project}】{clean}";
        }
        return !string.IsNullOrEmpty(clean) ? clean : fallback;
    }

    private void UpdateTrayDotIcon(string hex)
    {
        if (_currentColorHex == hex) return;
        using var bmp = new Bitmap(24, 24);
        using (var g = Graphics.FromImage(bmp))
        {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.Clear(Color.Transparent);
            using var ring = new SolidBrush(Color.FromArgb(220, 15, 23, 42));
            g.FillEllipse(ring, 2, 2, 20, 20);
            using var dot = new SolidBrush(ColorTranslator.FromHtml(hex));
            g.FillEllipse(dot, 4, 4, 16, 16);
            using var pen = new Pen(Color.FromArgb(140, 255, 255, 255), 1.2f);
            g.DrawEllipse(pen, 4, 4, 16, 16);
        }
        var hIcon = bmp.GetHicon();
        var oldHandle = _currentIconHandle;
        _notifyIcon.Icon = Icon.FromHandle(hIcon);
        _currentIconHandle = hIcon;
        _currentColorHex = hex;
        if (oldHandle != IntPtr.Zero) DestroyIcon(oldHandle);
    }

    private void UpdateTrayIndicator()
    {
        var hex = "#64748B";
        if (_counts.WaitingInput > 0) hex = "#F59E0B";
        else if (_counts.CompletedUnread > 0) hex = "#10B981";
        else if (_counts.ErrorUnread > 0) hex = "#EF4444";
        else if (_counts.Running > 0) hex = "#3B82F6";
        UpdateTrayDotIcon(hex);

        var parts = new List<string>();
        if (_counts.WaitingInput > 0) parts.Add($"审:{_counts.WaitingInput}");
        if (_counts.CompletedUnread > 0) parts.Add($"完:{_counts.CompletedUnread}");
        if (_counts.ErrorUnread > 0) parts.Add($"错:{_counts.ErrorUnread}");
        if (_counts.Running > 0) parts.Add($"行:{_counts.Running}");
        var stateText = parts.Count > 0 ? string.Join(" ", parts) : "全部空闲";
        var connText = _connected ? "在线" : "重连中";
        var muteText = _muted ? " [静音]" : "";

        _headerDotsPanel.Invalidate();
        _btnMute.Text = _muted ? "已静音" : "静音";
        _btnMute.Active = _muted;
        _btnMute.Invalidate();

        UpdateFloatPillLayout();

        var tip = $"TellMe ({connText}){muteText} - {stateText}";
        _notifyIcon.Text = tip.Length > 63 ? tip.Substring(0, 60) + "..." : tip;
    }

    private void PaintHeaderDots(Graphics g)
    {
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;
        g.Clear(Color.White);

        var h = _headerDotsPanel.ClientSize.Height;
        var dotSize = S(8);
        var dotY = (h - dotSize) / 2;
        var textH = (int)Math.Ceiling(g.MeasureString("8", _floatFont).Height);
        var textY = Math.Max(0, (h - textH) / 2);

        using var activeBrush = new SolidBrush(ColorTranslator.FromHtml("#1D1D1F"));
        using var zeroBrush = new SolidBrush(ColorTranslator.FromHtml("#AEAEB2"));

        if (!_connected)
        {
            using var sf = new StringFormat { Alignment = StringAlignment.Far, LineAlignment = StringAlignment.Center };
            g.DrawString("重连中...", _floatFont, zeroBrush, new RectangleF(0, 0, _headerDotsPanel.Width, h), sf);
            return;
        }

        var items = new (string Hex, int Val)[]
        {
            ("#FF9500", _counts.WaitingInput),
            ("#34C759", _counts.CompletedUnread),
            ("#FF3B30", _counts.ErrorUnread),
            ("#007AFF", _counts.Running),
        };
        int totalW = 0;
        foreach (var (_, val) in items)
        {
            var n = val.ToString();
            totalW += S(11) + Math.Max(S(12), n.Length * S(8) + S(4)) + S(8);
        }
        int x = Math.Max(0, _headerDotsPanel.Width - totalW + S(8));
        foreach (var (hex, val) in items)
        {
            var num = val.ToString();
            using var dotBrush = new SolidBrush(ColorTranslator.FromHtml(hex));
            g.FillEllipse(dotBrush, x, dotY, dotSize, dotSize);
            g.DrawString(num, _floatFont, val > 0 ? activeBrush : zeroBrush, x + S(11), textY);
            x += S(11) + Math.Max(S(12), num.Length * S(8) + S(4)) + S(8);
        }
    }

    private Point ClampFloatLocation(int x, int y)
    {
        var center = new Point(x + _floatForm.Width / 2, y + _floatForm.Height / 2);
        var wa = Screen.FromPoint(center).WorkingArea;
        var cx = Math.Max(wa.Left + 4, Math.Min(x, wa.Right - _floatForm.Width - 4));
        var cy = Math.Max(wa.Top + 4, Math.Min(y, wa.Bottom - _floatForm.Height - 4));
        return new Point(cx, cy);
    }

    private void UpdateFloatPillLayout()
    {
        int targetW;
        if (!_connected)
        {
            targetW = S(104);
        }
        else
        {
            var nums = new[]
            {
                _counts.WaitingInput.ToString(),
                _counts.CompletedUnread.ToString(),
                _counts.ErrorUnread.ToString(),
                _counts.Running.ToString(),
            };
            int calcW = S(12);
            foreach (var n in nums) calcW += S(14) + Math.Max(S(14), n.Length * S(9) + S(4)) + S(8);
            targetW = Math.Max(S(156), calcW + S(4));
        }

        if (_floatForm.Width != targetW)
        {
            var rightEdge = _floatForm.Right;
            _floatForm.Width = targetW;
            _floatForm.Location = ClampFloatLocation(rightEdge - targetW, _floatForm.Top);
        }
        _floatInner.Invalidate();
    }

    private void PaintFloatPill(Graphics g)
    {
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;

        var h = _floatInner.ClientSize.Height;
        var dotSize = S(10);
        var dotY = (h - dotSize) / 2;
        var textH = (int)Math.Ceiling(g.MeasureString("8", _floatFont).Height);
        var textY = Math.Max(0, (h - textH) / 2);

        using var activeTextBrush = new SolidBrush(ColorTranslator.FromHtml("#0F172A"));
        using var zeroTextBrush = new SolidBrush(ColorTranslator.FromHtml("#94A3B8"));

        if (!_connected)
        {
            using var dotBrush = new SolidBrush(ColorTranslator.FromHtml("#94A3B8"));
            g.FillEllipse(dotBrush, S(12), dotY, dotSize, dotSize);
            g.DrawString("重连中", _floatFont, zeroTextBrush, S(28), textY);
            return;
        }

        var items = new (string Hex, int Val)[]
        {
            ("#FF9500", _counts.WaitingInput),
            ("#34C759", _counts.CompletedUnread),
            ("#FF3B30", _counts.ErrorUnread),
            ("#007AFF", _counts.Running),
        };

        int x = S(12);
        foreach (var (hex, val) in items)
        {
            var num = val.ToString();
            using var dotBrush = new SolidBrush(ColorTranslator.FromHtml(hex));
            g.FillEllipse(dotBrush, x, dotY, dotSize, dotSize);
            g.DrawString(num, _floatFont, val > 0 ? activeTextBrush : zeroTextBrush, x + S(14), textY);
            x += S(14) + Math.Max(S(14), num.Length * S(9) + S(4)) + S(8);
        }
    }

    private void ShowPopup(bool anchorToFloat = false)
    {
        Rectangle wa;
        int x, y;
        if (anchorToFloat && _floatForm.Visible)
        {
            wa = Screen.FromControl(_floatForm).WorkingArea;
            x = _floatForm.Right - _popup.Width;
            if (x < wa.Left + 8) x = _floatForm.Left;
            x = Math.Max(wa.Left + 8, Math.Min(x, wa.Right - _popup.Width - 8));
            var yAbove = _floatForm.Top - _popup.Height - 8;
            var yBelow = _floatForm.Bottom + 8;
            if (yAbove >= wa.Top + 8) y = yAbove;
            else if (yBelow + _popup.Height <= wa.Bottom - 8) y = yBelow;
            else y = Math.Max(wa.Top + 8, wa.Bottom - _popup.Height - 12);
        }
        else
        {
            wa = Screen.PrimaryScreen?.WorkingArea ?? new Rectangle(0, 0, 1440, 900);
            x = Math.Max(wa.Left + 8, wa.Right - _popup.Width - 12);
            y = Math.Max(wa.Top + 8, wa.Bottom - _popup.Height - 12);
        }
        _popup.Location = new Point(x, y);
        if (!_popup.Visible)
        {
            _popup.Show();
            ApplyWin11RoundedCorners(_popup.Handle);
        }
        _popup.Activate();
        RenderSessions();
    }

    private void RenderSessions()
    {
        _sessionFlow.SuspendLayout();
        try
        {
            while (_sessionFlow.Controls.Count > 0)
            {
                var c = _sessionFlow.Controls[0];
                _sessionFlow.Controls.RemoveAt(0);
                c.Dispose();
            }

            var cardW = Math.Max(S(340), _sessionFlow.ClientSize.Width - S(32));

            if (_sessions.Count == 0)
            {
                _sessionFlow.Controls.Add(new Label
                {
                    Text = _connected ? "暂无活跃会话\r\n等待 AI 工具事件上报..." : $"正在连接 TellMe Hub ({_config.HubUrl})...",
                    ForeColor = ColorTranslator.FromHtml("#86868B"),
                    Font = new Font("Microsoft YaHei UI", 9.5f),
                    Size = new Size(cardW, S(92)),
                    TextAlign = ContentAlignment.MiddleCenter,
                });
                return;
            }

            foreach (var s in _sessions)
            {
                var (pillBg, accentColor, badge) = GetVisualMeta(s);
                var toolLabel = GetToolLabel(s.Tool);
                var metaText = string.IsNullOrWhiteSpace(s.Host) ? toolLabel : $"{toolLabel} · {s.Host}";
                var titleText = FormatProjectSessionTitle(s.Title, s.Cwd, toolLabel);
                var sumText = !string.IsNullOrWhiteSpace(s.Summary) ? s.Summary : s.Cwd;
                var projectText = ExtractProjectShortName(s.Cwd);
                var timeText = FormatRelativeTime(s.UpdatedAt);
                var modelBadge = FormatModelBadge(s.Model, s.ReasoningEffort);
                var sid = s.Id;

                var card = new AppleSessionCard(
                    _dpiScale,
                    cardW,
                    S(114),
                    pillBg,
                    accentColor,
                    badge,
                    metaText,
                    s.HostOs,
                    titleText,
                    sumText,
                    projectText,
                    timeText,
                    modelBadge,
                    onFocus: () =>
                    {
                        _pinned = false;
                        _btnPin.Active = false;
                        _popup.Hide();
                        _ = FocusSessionAsync(sid);
                    },
                    onDismiss: () => _ = DeleteSessionAsync(sid));

                _sessionFlow.Controls.Add(card);
            }
        }
        finally
        {
            _sessionFlow.ResumeLayout();
        }
    }

    private static (Color PillBg, Color Accent, string Badge) GetVisualMeta(SessionItem s)
    {
        if (s.Status == "waiting_input") return (ColorTranslator.FromHtml("#FFF3D6"), ColorTranslator.FromHtml("#C97A00"), "等待确认");
        if (s.Status == "completed" && s.Unread) return (ColorTranslator.FromHtml("#E6F7EC"), ColorTranslator.FromHtml("#1F8B4C"), "已完成");
        if (s.Status == "error" && s.Unread) return (ColorTranslator.FromHtml("#FDECEC"), ColorTranslator.FromHtml("#D92D20"), "异常");
        if (s.Status == "running") return (ColorTranslator.FromHtml("#EBF3FF"), ColorTranslator.FromHtml("#007AFF"), "进行中");
        return (ColorTranslator.FromHtml("#F2F2F7"), ColorTranslator.FromHtml("#8E8E93"), "空闲");
    }

    // Dispatch native Windows 10/11 Notification Center toast with click-to-focus protocol launch
    private void ShowFloatingToast(SessionItem s)
    {
        var toolLabel = GetToolLabel(s.Tool);
        var statusText = s.Status switch
        {
            "waiting_input" => "等待确认",
            "error" => "执行异常",
            _ => "任务完成",
        };
        var isRemote = !string.IsNullOrWhiteSpace(s.Host) &&
            !string.Equals(s.Host, Environment.MachineName, StringComparison.OrdinalIgnoreCase);
        var header = isRemote ? $"{toolLabel} · {statusText} [{s.Host}]" : $"{toolLabel} · {statusText}";
        var subtitle = FormatProjectSessionTitle(s.Title, s.Cwd, toolLabel);

        SendWindowsSystemToast(s.Id, header, subtitle, s.Summary);
    }

    private void SendWindowsSystemToast(string sessionId, string title, string line1, string? line2)
    {
        _ = Task.Run(() =>
        {
            try
            {
                const string aumid = "TellMe.Desktop";
                using (var key = Registry.CurrentUser.CreateSubKey($@"Software\Classes\AppUserModelId\{aumid}"))
                {
                    key?.SetValue("DisplayName", "TellMe");
                }
                using (var nKey = Registry.CurrentUser.CreateSubKey($@"Software\Microsoft\Windows\CurrentVersion\Notifications\Settings\{aumid}"))
                {
                    nKey?.SetValue("ShowInActionCenter", 1, RegistryValueKind.DWord);
                }

                var exePath = Application.ExecutablePath;
                if (!string.IsNullOrWhiteSpace(exePath))
                {
                    using var proto = Registry.CurrentUser.CreateSubKey(@"Software\Classes\tellme");
                    proto?.SetValue("", "URL:TellMe Protocol");
                    proto?.SetValue("URL Protocol", "");
                    using var cmd = Registry.CurrentUser.CreateSubKey(@"Software\Classes\tellme\shell\open\command");
                    cmd?.SetValue("", $"\"{exePath}\" \"%1\"");
                }

                var launchUri = string.IsNullOrWhiteSpace(sessionId)
                    ? ""
                    : $"tellme://focus?id={Uri.EscapeDataString(sessionId)}";

                const string psScript = @"
$aumid = 'TellMe.Desktop'
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
$xml = [Windows.Data.Xml.Dom.XmlDocument]::new()
$esc = { param($s) [System.Security.SecurityElement]::Escape([string]$s) }
$t0 = & $esc $env:TELLME_T0
$t1 = & $esc $env:TELLME_T1
$t2 = & $esc $env:TELLME_T2
$launch = & $esc $env:TELLME_LAUNCH
$launchAttrs = if ([string]::IsNullOrWhiteSpace($launch)) { '' } else { ' activationType=""protocol"" launch=""' + $launch + '""' }
$line2Xml = if ([string]::IsNullOrWhiteSpace($t2)) { '' } else { '<text>' + $t2 + '</text>' }
$rawXml = '<toast' + $launchAttrs + '><visual><binding template=""ToastGeneric""><text>' + $t0 + '</text><text>' + $t1 + '</text>' + $line2Xml + '</binding></visual></toast>'
$xml.LoadXml($rawXml)
$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($aumid).Show($toast)
";
                var psi = new ProcessStartInfo
                {
                    FileName = "powershell.exe",
                    Arguments = $"-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -Command \"{psScript.Replace("\r", " ").Replace("\n", "; ").Replace("\"", "\\\"")}\"",
                    UseShellExecute = false,
                    CreateNoWindow = true,
                };
                psi.Environment["TELLME_T0"] = title;
                psi.Environment["TELLME_T1"] = line1;
                psi.Environment["TELLME_T2"] = line2 ?? "";
                psi.Environment["TELLME_LAUNCH"] = launchUri;
                using var p = Process.Start(psi);
                p?.WaitForExit(3500);
            }
            catch { }
        });
    }

    private void CloseFloatingToast(string key)
    {
        for (int i = _toastStack.Count - 1; i >= 0; i--)
        {
            if (_toastStack[i].Key == key)
            {
                var item = _toastStack[i];
                _toastStack.RemoveAt(i);
                try { item.Form.Close(); item.Form.Dispose(); } catch { }
            }
        }
        RelayoutToasts();
    }

    private void RelayoutToasts()
    {
        var wa = Screen.PrimaryScreen?.WorkingArea ?? new Rectangle(0, 0, 1440, 900);
        var x = Math.Max(wa.Left + 8, wa.Right - 356 - 16);
        var bottomY = wa.Bottom - 14;
        foreach (var item in _toastStack)
        {
            var y = Math.Max(wa.Top + 8, bottomY - 92);
            try { item.Form.Location = new Point(x, y); } catch { }
            bottomY = y - 10;
        }
    }

    private void ShowTestNotification()
    {
        ShowFloatingToast(new SessionItem
        {
            Id = $"test-{Guid.NewGuid()}",
            Tool = "antigravity",
            Status = "completed",
            Cwd = @"C:\workspace\tellme",
            Title = "测试多卡堆叠通知",
            Summary = "多条通知从右下角依次堆叠，互不挤掉，点 X 手工关闭",
            Host = Environment.MachineName,
        });
    }

    private void ShowSettingsDialog()
    {
        var savedUpdate = LoadUpdateSettings();
        var contentWidth = S(460);

        using var baseFont = new Font("Microsoft YaHei UI", 9.5f);
        using var sectionFont = new Font("Microsoft YaHei UI", 9.5f, FontStyle.Bold);
        using var dlg = new Form
        {
            Text = "TellMe 设置",
            AutoScaleMode = AutoScaleMode.None,
            AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink,
            StartPosition = FormStartPosition.CenterScreen,
            FormBorderStyle = FormBorderStyle.FixedDialog,
            MaximizeBox = false,
            MinimizeBox = false,
            TopMost = true,
            BackColor = Color.White,
            Font = baseFont,
        };
        try { dlg.Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }

        var root = new TableLayoutPanel
        {
            Location = Point.Empty,
            ColumnCount = 1,
            RowCount = 9,
            AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink,
            Padding = new Padding(S(20), S(16), S(20), S(16)),
            Margin = new Padding(0),
            BackColor = Color.White,
        };
        root.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, contentWidth));

        Label MakeSectionLabel(string text) => new()
        {
            Text = text,
            Font = sectionFont,
            ForeColor = Color.FromArgb(29, 29, 31),
            AutoSize = true,
            Margin = new Padding(0, S(6), 0, S(6)),
        };

        Label MakeKeyLabel(string text) => new()
        {
            Text = text,
            ForeColor = Color.FromArgb(99, 102, 106),
            AutoSize = true,
            Margin = new Padding(0, S(5), S(8), S(5)),
            Anchor = AnchorStyles.Left,
        };

        Panel MakeDivider() => new()
        {
            Height = 1,
            Width = contentWidth,
            BackColor = Color.FromArgb(229, 229, 234),
            Margin = new Padding(0, S(8), 0, S(6)),
        };

        // 1) Connection & Update settings
        var cfgTable = new TableLayoutPanel
        {
            ColumnCount = 2,
            RowCount = 4,
            AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink,
            MinimumSize = new Size(contentWidth, 0),
            Margin = new Padding(0),
            Padding = new Padding(0),
            BackColor = Color.White,
        };
        cfgTable.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        cfgTable.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));

        var txtUrl = new TextBox
        {
            Text = _config.HubUrl,
            Dock = DockStyle.Fill,
            Margin = new Padding(0, S(3), 0, S(3)),
        };
        SetPlaceholder(txtUrl, "如 http://127.0.0.1:3789");
        var txtTok = new TextBox
        {
            Text = _config.Token,
            UseSystemPasswordChar = true,
            Dock = DockStyle.Fill,
            Margin = new Padding(0, S(3), 0, S(3)),
        };
        SetPlaceholder(txtTok, "无鉴权可留空");
        var txtProxy = new TextBox
        {
            Text = savedUpdate.ProxyUrl,
            Dock = DockStyle.Fill,
            Margin = new Padding(0, S(3), 0, S(3)),
        };
        SetPlaceholder(txtProxy, "可选，支持 http:// https:// socks5://127.0.0.1:1080");
        var txtGithubToken = new TextBox
        {
            Text = savedUpdate.GithubToken,
            UseSystemPasswordChar = true,
            Dock = DockStyle.Fill,
            Margin = new Padding(0, S(3), 0, S(3)),
        };
        SetPlaceholder(txtGithubToken, "可选，ghp_... / github_pat_...（提升 API 限额）");

        cfgTable.Controls.Add(MakeKeyLabel("Hub 地址："), 0, 0);
        cfgTable.Controls.Add(txtUrl, 1, 0);
        cfgTable.Controls.Add(MakeKeyLabel("TELLME_TOKEN："), 0, 1);
        cfgTable.Controls.Add(txtTok, 1, 1);
        cfgTable.Controls.Add(MakeKeyLabel("更新代理地址："), 0, 2);
        cfgTable.Controls.Add(txtProxy, 1, 2);
        cfgTable.Controls.Add(MakeKeyLabel("GitHub Key："), 0, 3);
        cfgTable.Controls.Add(txtGithubToken, 1, 3);

        // 2) Toggles
        var toggleFlow = new FlowLayoutPanel
        {
            AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink,
            MinimumSize = new Size(contentWidth, 0),
            FlowDirection = FlowDirection.LeftToRight,
            WrapContents = true,
            Margin = new Padding(0, S(2), 0, S(2)),
            BackColor = Color.White,
        };
        var chkFloat = new CheckBox
        {
            Text = "显示桌面悬浮条",
            Checked = _floatForm.Visible,
            AutoSize = true,
            Margin = new Padding(0, S(2), S(18), S(2)),
        };
        chkFloat.CheckedChanged += (_, _) =>
        {
            if (chkFloat.Checked) _floatForm.Show();
            else _floatForm.Hide();
        };
        var chkStartup = new CheckBox
        {
            Text = "开机自动启动",
            Checked = IsAutoStartEnabled(),
            AutoSize = true,
            Margin = new Padding(0, S(2), S(18), S(2)),
        };
        chkStartup.CheckedChanged += (_, _) => SetAutoStart(chkStartup.Checked);
        var chkMute = new CheckBox
        {
            Text = "全局静音通知",
            Checked = _muted,
            AutoSize = true,
            Margin = new Padding(0, S(2), 0, S(2)),
        };
        chkMute.Click += async (_, _) =>
        {
            await ToggleMuteAsync();
            chkMute.Checked = _muted;
        };
        toggleFlow.Controls.Add(chkFloat);
        toggleFlow.Controls.Add(chkStartup);
        toggleFlow.Controls.Add(chkMute);

        // 3) Quick Actions
        var actionGrid = new TableLayoutPanel
        {
            ColumnCount = 2,
            RowCount = 3,
            AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink,
            MinimumSize = new Size(contentWidth, 0),
            Margin = new Padding(0, S(2), 0, S(4)),
            Padding = new Padding(0),
            BackColor = Color.White,
        };
        actionGrid.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 50f));
        actionGrid.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 50f));

        Button MakeActionBtn(string text, EventHandler onClick)
        {
            var b = new Button
            {
                Text = text,
                Dock = DockStyle.Fill,
                Height = S(32),
                FlatStyle = FlatStyle.System,
                Margin = new Padding(S(3)),
            };
            b.Click += onClick;
            return b;
        }

        actionGrid.Controls.Add(MakeActionBtn("打开紧凑面板", (_, _) => ShowPopup()), 0, 0);
        actionGrid.Controls.Add(MakeActionBtn("重置悬浮条位置", (_, _) =>
        {
            var wa = Screen.PrimaryScreen?.WorkingArea ?? new Rectangle(0, 0, 1440, 900);
            _floatForm.Location = new Point(wa.Right - _floatForm.Width - 20, wa.Bottom - _floatForm.Height - 24);
            _floatForm.Show();
            chkFloat.Checked = true;
        }), 1, 0);
        actionGrid.Controls.Add(MakeActionBtn("在浏览器打开完整看板", (_, _) => OpenSafeHttpUrl(_config.BuildUrl("/"))), 0, 1);
        actionGrid.Controls.Add(MakeActionBtn("手机扫码对接 (Web / APK)", (_, _) =>
            OpenSafeHttpUrl(_config.BuildUrl("/", new Dictionary<string, string> { ["mode"] = "menubar", ["tab"] = "pair" }))), 1, 1);
        actionGrid.Controls.Add(MakeActionBtn("发送测试通知", (_, _) => ShowTestNotification()), 0, 2);
        actionGrid.Controls.Add(MakeActionBtn("全部标为已读", async (_, _) => await MarkAllReadAsync()), 1, 2);

        // 4) Bottom bar
        var btnBar = new TableLayoutPanel
        {
            ColumnCount = 3,
            RowCount = 1,
            AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink,
            MinimumSize = new Size(contentWidth, 0),
            Margin = new Padding(0, S(10), 0, 0),
            BackColor = Color.White,
        };
        btnBar.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
        btnBar.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        btnBar.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));

        var lblSaved = new Label
        {
            Text = "",
            ForeColor = Color.FromArgb(22, 163, 74),
            AutoSize = true,
            Anchor = AnchorStyles.Left,
            Margin = new Padding(0, S(8), 0, 0),
        };
        var btnSave = new Button
        {
            Text = "保存配置",
            AutoSize = true,
            MinimumSize = new Size(S(96), S(34)),
            Padding = new Padding(S(10), 0, S(10), 0),
            FlatStyle = FlatStyle.System,
            Margin = new Padding(0, 0, S(8), 0),
        };
        var btnClose = new Button
        {
            Text = "关闭",
            DialogResult = DialogResult.Cancel,
            AutoSize = true,
            MinimumSize = new Size(S(78), S(34)),
            Padding = new Padding(S(10), 0, S(10), 0),
            FlatStyle = FlatStyle.System,
            Margin = new Padding(0),
        };
        btnSave.Click += (_, _) =>
        {
            var hubChanged = !string.Equals(_config.HubUrl, txtUrl.Text.Trim(), StringComparison.Ordinal) ||
                             !string.Equals(_config.Token, txtTok.Text.Trim(), StringComparison.Ordinal);
            _config.HubUrl = txtUrl.Text;
            _config.Token = txtTok.Text;
            _config.Save();
            SaveUpdateSettings(txtProxy.Text, txtGithubToken.Text);
            if (hubChanged)
            {
                RestartSseWorker();
            }
            lblSaved.Text = hubChanged ? "配置已保存并重新连接 Hub" : "配置已保存";
        };
        dlg.FormClosing += (_, _) => SaveUpdateSettings(txtProxy.Text, txtGithubToken.Text);

        btnBar.Controls.Add(lblSaved, 0, 0);
        btnBar.Controls.Add(btnSave, 1, 0);
        btnBar.Controls.Add(btnClose, 2, 0);

        root.Controls.Add(MakeSectionLabel("连接与更新配置"), 0, 0);
        root.Controls.Add(cfgTable, 0, 1);
        root.Controls.Add(MakeDivider(), 0, 2);
        root.Controls.Add(MakeSectionLabel("通用开关"), 0, 3);
        root.Controls.Add(toggleFlow, 0, 4);
        root.Controls.Add(MakeDivider(), 0, 5);
        root.Controls.Add(MakeSectionLabel("工具与操作"), 0, 6);
        root.Controls.Add(actionGrid, 0, 7);
        root.Controls.Add(btnBar, 0, 8);

        dlg.Controls.Add(root);
        dlg.AcceptButton = btnSave;
        dlg.CancelButton = btnClose;
        dlg.ShowDialog();
    }

    private const string RepoUrl = "https://github.com/Minggle/tellme";
    private const string LatestReleaseApiUrl = "https://api.github.com/repos/Minggle/tellme/releases/latest";

    private static string GetAppVersionString()
    {
        var ver = Assembly.GetExecutingAssembly().GetName().Version;
        if (ver != null)
        {
            return $"{ver.Major}.{ver.Minor}.{Math.Max(0, ver.Build)}";
        }
        return "0.0.12";
    }

    private static string GetAppBuildTimeString()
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

    private static int CompareSemVer(string a, string b)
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

    private const string UpdateSettingsRegKey = @"Software\TellMe";

    private static (string ProxyUrl, string GithubToken) LoadUpdateSettings()
    {
        try
        {
            using var key = Registry.CurrentUser.OpenSubKey(UpdateSettingsRegKey, false);
            var proxy = (key?.GetValue("UpdateProxyUrl") as string)?.Trim() ?? "";
            var token = (key?.GetValue("UpdateGitHubToken") as string)?.Trim() ?? "";
            return (proxy, token);
        }
        catch
        {
            return ("", "");
        }
    }

    private static void SaveUpdateSettings(string proxyUrl, string githubToken)
    {
        try
        {
            using var key = Registry.CurrentUser.CreateSubKey(UpdateSettingsRegKey);
            key?.SetValue("UpdateProxyUrl", proxyUrl.Trim(), RegistryValueKind.String);
            key?.SetValue("UpdateGitHubToken", githubToken.Trim(), RegistryValueKind.String);
        }
        catch { }
    }

    private static (Uri? ProxyUri, bool IsSocks) ParseUpdateProxy(string proxyRaw)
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

        var isSocks = scheme.StartsWith("socks", StringComparison.Ordinal);
        return (proxyUri, isSocks);
    }

    private static HttpClient CreateUpdateHttpClient(
        TimeSpan timeout,
        Uri? proxyUri,
        string githubToken,
        string userAgent,
        bool includeGithubAuth)
    {
        var handler = new HttpClientHandler
        {
            AutomaticDecompression = System.Net.DecompressionMethods.GZip | System.Net.DecompressionMethods.Deflate,
        };

        if (proxyUri is not null)
        {
            var webProxy = new System.Net.WebProxy(proxyUri);
            if (!string.IsNullOrEmpty(proxyUri.UserInfo))
            {
                var sep = proxyUri.UserInfo.IndexOf(':');
                var user = sep >= 0 ? Uri.UnescapeDataString(proxyUri.UserInfo.Substring(0, sep)) : Uri.UnescapeDataString(proxyUri.UserInfo);
                var pass = sep >= 0 ? Uri.UnescapeDataString(proxyUri.UserInfo.Substring(sep + 1)) : "";
                webProxy.Credentials = new System.Net.NetworkCredential(user, pass);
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

    private static string QuoteCliArg(string value)
    {
        if (string.IsNullOrEmpty(value)) return "\"\"";
        return "\"" + value.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"";
    }

    private static async Task<(int HttpStatus, string Body)> CurlGetJsonViaSocksAsync(
        string url,
        Uri proxyUri,
        string userAgent,
        string githubToken,
        int timeoutSeconds)
    {
        var curlPath = Path.Combine(Environment.SystemDirectory, "curl.exe");
        if (!File.Exists(curlPath)) curlPath = "curl.exe";

        var args = new StringBuilder();
        args.Append("-sS -L ");
        args.Append("--max-time ").Append(timeoutSeconds).Append(' ');
        args.Append("--proxy ").Append(QuoteCliArg(proxyUri.AbsoluteUri)).Append(' ');
        args.Append("-A ").Append(QuoteCliArg(userAgent)).Append(' ');
        args.Append("-H ").Append(QuoteCliArg("Accept: application/vnd.github+json")).Append(' ');
        if (!string.IsNullOrWhiteSpace(githubToken))
        {
            args.Append("-H ").Append(QuoteCliArg("Authorization: Bearer " + githubToken.Trim())).Append(' ');
        }
        args.Append("-w ").Append(QuoteCliArg("\n%{http_code}")).Append(' ');
        args.Append(QuoteCliArg(url));

        var psi = new ProcessStartInfo
        {
            FileName = curlPath,
            Arguments = args.ToString(),
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
        };

        using var proc = Process.Start(psi) ?? throw new InvalidOperationException("无法启动系统 curl.exe");
        var stdoutTask = proc.StandardOutput.ReadToEndAsync();
        var stderrTask = proc.StandardError.ReadToEndAsync();
        await Task.Run(() => proc.WaitForExit());
        var stdout = await stdoutTask;
        var stderr = await stderrTask;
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

    private static async Task CurlDownloadFileViaSocksAsync(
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

        var args = new StringBuilder();
        args.Append("-sS -L -f ");
        args.Append("--max-time 300 ");
        args.Append("--proxy ").Append(QuoteCliArg(proxyUri.AbsoluteUri)).Append(' ');
        args.Append("-A ").Append(QuoteCliArg(userAgent)).Append(' ');
        args.Append("-o ").Append(QuoteCliArg(targetFile)).Append(' ');
        args.Append(QuoteCliArg(url));

        var psi = new ProcessStartInfo
        {
            FileName = curlPath,
            Arguments = args.ToString(),
            UseShellExecute = false,
            RedirectStandardError = true,
            CreateNoWindow = true,
            StandardErrorEncoding = Encoding.UTF8,
        };

        using var proc = Process.Start(psi) ?? throw new InvalidOperationException("无法启动系统 curl.exe");
        var stderrTask = proc.StandardError.ReadToEndAsync();
        var exitTask = Task.Run(() => proc.WaitForExit());
        while (!exitTask.IsCompleted)
        {
            await Task.Delay(250);
            try
            {
                if (File.Exists(targetFile))
                {
                    onProgress(new FileInfo(targetFile).Length);
                }
            }
            catch { }
        }
        await exitTask;
        var stderr = await stderrTask;
        if (proc.ExitCode != 0)
        {
            var errMsg = string.IsNullOrWhiteSpace(stderr) ? $"curl 退出码 {proc.ExitCode}" : stderr.Trim();
            throw new HttpRequestException($"SOCKS 代理下载失败：{errMsg}");
        }
    }

    private void ShowAboutDialog()
    {
        var currentVersion = GetAppVersionString();
        var buildTime = GetAppBuildTimeString();
        string? latestTag = null;
        string? setupDownloadUrl = null;
        string? releasePageUrl = RepoUrl + "/releases/latest";

        var contentWidth = S(460);
        var statusInnerWidth = contentWidth - S(24);

        using var baseFont = new Font("Microsoft YaHei UI", 9.5f);
        using var titleFont = new Font("Microsoft YaHei UI", 14.5f, FontStyle.Bold);
        using var dlg = new Form
        {
            Text = "关于 TellMe",
            AutoScaleMode = AutoScaleMode.None,
            AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink,
            StartPosition = FormStartPosition.CenterScreen,
            FormBorderStyle = FormBorderStyle.FixedDialog,
            MaximizeBox = false,
            MinimizeBox = false,
            TopMost = true,
            BackColor = Color.White,
            Font = baseFont,
        };
        try { dlg.Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }

        var root = new TableLayoutPanel
        {
            Location = Point.Empty,
            ColumnCount = 1,
            RowCount = 6,
            AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink,
            Padding = new Padding(S(24), S(20), S(24), S(20)),
            Margin = new Padding(0),
            BackColor = Color.White,
        };
        root.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, contentWidth));

        var lblTitle = new Label
        {
            Text = $"TellMe  v{currentVersion}",
            Font = titleFont,
            ForeColor = Color.FromArgb(29, 29, 31),
            AutoSize = true,
            Margin = new Padding(0, 0, 0, S(4)),
        };
        var lblDesc = new Label
        {
            Text = "跨平台多 AI 工具会话进度监控与通知聚合中心",
            ForeColor = Color.FromArgb(99, 102, 106),
            AutoSize = true,
            MaximumSize = new Size(contentWidth, 0),
            Margin = new Padding(0, 0, 0, S(14)),
        };

        var divider = new Panel
        {
            Height = 1,
            Width = contentWidth,
            BackColor = Color.FromArgb(229, 229, 234),
            Margin = new Padding(0, 0, 0, S(14)),
        };

        var infoTable = new TableLayoutPanel
        {
            ColumnCount = 2,
            RowCount = 3,
            AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink,
            MinimumSize = new Size(contentWidth, 0),
            Margin = new Padding(0, 0, 0, S(14)),
            Padding = new Padding(0),
            BackColor = Color.White,
        };
        infoTable.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        infoTable.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));

        Label MakeKeyLabel(string text) => new()
        {
            Text = text,
            ForeColor = Color.FromArgb(99, 102, 106),
            AutoSize = true,
            Margin = new Padding(0, S(3), S(8), S(3)),
            Anchor = AnchorStyles.Left,
        };
        Label MakeValLabel(string text) => new()
        {
            Text = text,
            ForeColor = Color.FromArgb(29, 29, 31),
            AutoSize = true,
            Margin = new Padding(0, S(3), 0, S(3)),
            Anchor = AnchorStyles.Left,
        };

        var linkRepo = new LinkLabel
        {
            Text = RepoUrl,
            AutoSize = true,
            LinkColor = Color.FromArgb(0, 122, 255),
            ActiveLinkColor = Color.FromArgb(0, 98, 204),
            Margin = new Padding(0, S(3), 0, S(3)),
            Anchor = AnchorStyles.Left,
        };
        linkRepo.LinkClicked += (_, _) => OpenSafeHttpUrl(RepoUrl);

        infoTable.Controls.Add(MakeKeyLabel("当前版本："), 0, 0);
        infoTable.Controls.Add(MakeValLabel($"v{currentVersion}"), 1, 0);
        infoTable.Controls.Add(MakeKeyLabel("更新时间："), 0, 1);
        infoTable.Controls.Add(MakeValLabel(buildTime), 1, 1);
        infoTable.Controls.Add(MakeKeyLabel("GitHub 地址："), 0, 2);
        infoTable.Controls.Add(linkRepo, 1, 2);

        var statusPanel = new TableLayoutPanel
        {
            ColumnCount = 1,
            RowCount = 2,
            AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink,
            MinimumSize = new Size(contentWidth, S(52)),
            BackColor = Color.FromArgb(245, 245, 247),
            Padding = new Padding(S(12), S(10), S(12), S(10)),
            Margin = new Padding(0, 0, 0, S(16)),
        };
        statusPanel.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, statusInnerWidth));

        var lblStatus = new Label
        {
            Text = "点击「检查更新」获取 GitHub 最新版本信息（可在「设置」中配置代理与 GitHub Key）。",
            ForeColor = Color.FromArgb(71, 85, 105),
            AutoSize = true,
            MaximumSize = new Size(statusInnerWidth, 0),
            Margin = new Padding(0),
        };

        var progressBar = new ProgressBar
        {
            Size = new Size(statusInnerWidth, S(14)),
            Style = ProgressBarStyle.Continuous,
            Visible = false,
            Margin = new Padding(0, S(8), 0, 0),
        };
        statusPanel.Controls.Add(lblStatus, 0, 0);
        statusPanel.Controls.Add(progressBar, 0, 1);

        var btnBar = new TableLayoutPanel
        {
            ColumnCount = 3,
            RowCount = 1,
            AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink,
            MinimumSize = new Size(contentWidth, 0),
            Margin = new Padding(0),
            Padding = new Padding(0),
            BackColor = Color.White,
        };
        btnBar.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        btnBar.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
        btnBar.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));

        var btnCheck = new Button
        {
            Text = "检查更新",
            AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink,
            MinimumSize = new Size(S(100), S(34)),
            Padding = new Padding(S(10), 0, S(10), 0),
            FlatStyle = FlatStyle.System,
            Margin = new Padding(0),
        };
        var btnInstall = new Button
        {
            Text = "安装更新",
            AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink,
            MinimumSize = new Size(S(108), S(34)),
            Padding = new Padding(S(10), 0, S(10), 0),
            Enabled = false,
            FlatStyle = FlatStyle.System,
            Margin = new Padding(S(10), 0, S(10), 0),
            Anchor = AnchorStyles.Left,
        };
        var btnClose = new Button
        {
            Text = "关闭",
            DialogResult = DialogResult.Cancel,
            AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink,
            MinimumSize = new Size(S(82), S(34)),
            Padding = new Padding(S(10), 0, S(10), 0),
            FlatStyle = FlatStyle.System,
            Margin = new Padding(0),
            Anchor = AnchorStyles.Right,
        };
        btnBar.Controls.Add(btnCheck, 0, 0);
        btnBar.Controls.Add(btnInstall, 1, 0);
        btnBar.Controls.Add(btnClose, 2, 0);

        btnCheck.Click += async (_, _) =>
        {
            var cfg = LoadUpdateSettings();
            var proxyVal = cfg.ProxyUrl;
            var tokenVal = cfg.GithubToken;

            btnCheck.Enabled = false;
            btnInstall.Enabled = false;
            lblStatus.ForeColor = Color.FromArgb(71, 85, 105);
            lblStatus.Text = string.IsNullOrEmpty(proxyVal)
                ? "正在连接 GitHub 检查最新版本…"
                : "正在通过代理连接 GitHub 检查最新版本…";
            try
            {
                var (proxyUri, isSocks) = ParseUpdateProxy(proxyVal);
                string json;
                if (isSocks && proxyUri is not null)
                {
                    var (code, body) = await CurlGetJsonViaSocksAsync(
                        LatestReleaseApiUrl,
                        proxyUri,
                        $"TellMe-Windows/{currentVersion}",
                        tokenVal,
                        15);
                    if (code < 200 || code >= 300)
                    {
                        if (code == 403 || code == 429)
                            throw new HttpRequestException($"GitHub API 限流 (HTTP {code})，可在「设置」中填写 GitHub Key");
                        if (code == 401)
                            throw new HttpRequestException("GitHub Key 无效或已过期 (HTTP 401)");
                        throw new HttpRequestException($"GitHub API 返回 HTTP {code}");
                    }
                    json = body;
                }
                else
                {
                    using var client = CreateUpdateHttpClient(
                        TimeSpan.FromSeconds(15),
                        proxyUri,
                        tokenVal,
                        $"TellMe-Windows/{currentVersion}",
                        includeGithubAuth: true);
                    client.DefaultRequestHeaders.Accept.ParseAdd("application/vnd.github+json");
                    var resp = await client.GetAsync(LatestReleaseApiUrl);
                    if (!resp.IsSuccessStatusCode)
                    {
                        var code = (int)resp.StatusCode;
                        if (code == 403 || code == 429)
                            throw new HttpRequestException($"GitHub API 限流 (HTTP {code})，可在「设置」中填写 GitHub Key");
                        if (code == 401)
                            throw new HttpRequestException("GitHub Key 无效或已过期 (HTTP 401)");
                        resp.EnsureSuccessStatusCode();
                    }
                    json = await resp.Content.ReadAsStringAsync();
                }
                var root = JsonNode.Parse(json)?.AsObject();
                latestTag = root?["tag_name"]?.GetValue<string>()?.Trim() ?? "";
                releasePageUrl = root?["html_url"]?.GetValue<string>()?.Trim() ?? (RepoUrl + "/releases/latest");
                var publishedRaw = root?["published_at"]?.GetValue<string>() ?? "";
                string publishedLocal = publishedRaw;
                if (DateTimeOffset.TryParse(publishedRaw, out var dto))
                {
                    publishedLocal = dto.ToLocalTime().ToString("yyyy-MM-dd HH:mm");
                }

                setupDownloadUrl = null;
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

                if (string.IsNullOrWhiteSpace(latestTag))
                {
                    lblStatus.ForeColor = Color.FromArgb(180, 83, 9);
                    lblStatus.Text = "未获取到有效版本号，可点击上方 GitHub 链接查看发布页。";
                }
                else
                {
                    var cmp = CompareSemVer(latestTag, currentVersion);
                    if (cmp > 0)
                    {
                        lblStatus.ForeColor = Color.FromArgb(22, 163, 74);
                        lblStatus.Text = $"发现新版本 {latestTag}（发布于 {publishedLocal}），点击「安装更新」即可下载升级。";
                        btnInstall.Text = $"安装更新 ({latestTag})";
                        btnInstall.Enabled = !string.IsNullOrWhiteSpace(setupDownloadUrl);
                    }
                    else
                    {
                        lblStatus.ForeColor = Color.FromArgb(37, 99, 235);
                        lblStatus.Text = $"当前已是最新版本（{latestTag} · 发布于 {publishedLocal}）。";
                        btnInstall.Text = "重新安装";
                        btnInstall.Enabled = !string.IsNullOrWhiteSpace(setupDownloadUrl);
                    }
                }
            }
            catch (Exception ex)
            {
                lblStatus.ForeColor = Color.FromArgb(220, 38, 38);
                lblStatus.Text = $"检查更新失败：{ex.Message}";
            }
            finally
            {
                btnCheck.Enabled = true;
            }
        };

        btnInstall.Click += async (_, _) =>
        {
            var cfg = LoadUpdateSettings();
            var proxyVal = cfg.ProxyUrl;
            var tokenVal = cfg.GithubToken;

            if (string.IsNullOrWhiteSpace(setupDownloadUrl))
            {
                OpenSafeHttpUrl(releasePageUrl ?? RepoUrl);
                return;
            }
            btnCheck.Enabled = false;
            btnInstall.Enabled = false;
            progressBar.Visible = true;
            progressBar.Value = 0;
            lblStatus.ForeColor = Color.FromArgb(37, 99, 235);
            lblStatus.Text = string.IsNullOrEmpty(proxyVal)
                ? "正在下载最新安装包…"
                : "正在通过代理下载最新安装包…";
            try
            {
                var safeTag = string.IsNullOrWhiteSpace(latestTag) ? "latest" : latestTag.Replace("/", "_").Replace("\\", "_");
                var targetFile = Path.Combine(Path.GetTempPath(), $"TellMe-Setup-{safeTag}.exe");
                var (proxyUri, isSocks) = ParseUpdateProxy(proxyVal);
                var downloadUrl = setupDownloadUrl!;
                if (isSocks && proxyUri is not null)
                {
                    progressBar.Style = ProgressBarStyle.Marquee;
                    await CurlDownloadFileViaSocksAsync(
                        downloadUrl,
                        targetFile,
                        proxyUri,
                        $"TellMe-Windows/{currentVersion}",
                        bytes =>
                        {
                            lblStatus.Text = $"正在通过 SOCKS 代理下载更新… ({bytes / 1048576.0:F1} MB)";
                        });
                    progressBar.Style = ProgressBarStyle.Continuous;
                    progressBar.Value = 100;
                }
                else
                {
                    using var client = CreateUpdateHttpClient(
                        TimeSpan.FromMinutes(5),
                        proxyUri,
                        tokenVal,
                        $"TellMe-Windows/{currentVersion}",
                        includeGithubAuth: false);
                    using var resp = await client.GetAsync(downloadUrl, HttpCompletionOption.ResponseHeadersRead);
                    resp.EnsureSuccessStatusCode();
                    var totalBytes = resp.Content.Headers.ContentLength ?? -1L;
                    using (var src = await resp.Content.ReadAsStreamAsync())
                    using (var dst = new FileStream(targetFile, FileMode.Create, FileAccess.Write, FileShare.None, 81920, true))
                    {
                        var buffer = new byte[81920];
                        long downloaded = 0;
                        int read;
                        while ((read = await src.ReadAsync(buffer, 0, buffer.Length)) > 0)
                        {
                            await dst.WriteAsync(buffer, 0, read);
                            downloaded += read;
                            if (totalBytes > 0)
                            {
                                var pct = (int)Math.Min(100, (downloaded * 100L) / totalBytes);
                                progressBar.Value = pct;
                                lblStatus.Text = $"正在下载更新… {pct}% ({downloaded / 1048576.0:F1} / {totalBytes / 1048576.0:F1} MB)";
                            }
                            else
                            {
                                lblStatus.Text = $"正在下载更新… ({downloaded / 1048576.0:F1} MB)";
                            }
                        }
                    }
                }

                lblStatus.ForeColor = Color.FromArgb(22, 163, 74);
                lblStatus.Text = "下载完成，正在启动安装程序…";
                Process.Start(new ProcessStartInfo
                {
                    FileName = targetFile,
                    UseShellExecute = true,
                });
                dlg.Close();
                ExitApp();
            }
            catch (Exception ex)
            {
                lblStatus.ForeColor = Color.FromArgb(220, 38, 38);
                lblStatus.Text = $"下载更新失败：{ex.Message}";
                progressBar.Visible = false;
                btnCheck.Enabled = true;
                btnInstall.Enabled = true;
            }
        };

        root.Controls.Add(lblTitle, 0, 0);
        root.Controls.Add(lblDesc, 0, 1);
        root.Controls.Add(divider, 0, 2);
        root.Controls.Add(infoTable, 0, 3);
        root.Controls.Add(statusPanel, 0, 4);
        root.Controls.Add(btnBar, 0, 5);
        dlg.Controls.Add(root);
        dlg.CancelButton = btnClose;
        dlg.ShowDialog();
    }

    private static bool IsAutoStartEnabled()
    {
        try
        {
            using var key = Registry.CurrentUser.OpenSubKey(RunRegKey, false);
            return key?.GetValue(RunValueName) is string val && !string.IsNullOrWhiteSpace(val);
        }
        catch { return false; }
    }

    private static void SetAutoStart(bool enabled)
    {
        try
        {
            using var key = Registry.CurrentUser.OpenSubKey(RunRegKey, true) ?? Registry.CurrentUser.CreateSubKey(RunRegKey);
            if (!enabled)
            {
                key?.DeleteValue(RunValueName, false);
            }
            else
            {
                var exePath = Application.ExecutablePath;
                key?.SetValue(RunValueName, $"\"{exePath}\"");
            }
        }
        catch { }
    }

    private HttpClient CreateHttpClient(TimeSpan timeout)
    {
        var client = new HttpClient { Timeout = timeout };
        if (!string.IsNullOrWhiteSpace(_config.Token))
        {
            client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", _config.Token);
        }
        return client;
    }

    private async Task MarkAllReadAsync()
    {
        try
        {
            using var client = CreateHttpClient(TimeSpan.FromSeconds(3));
            using var content = new StringContent("{}", Encoding.UTF8, "application/json");
            await client.PostAsync($"{_config.HubUrl}/api/sessions/read-all", content);
            await RefreshSessionsAsync();
        }
        catch { }
    }

    private async Task ToggleMuteAsync()
    {
        try
        {
            using var client = CreateHttpClient(TimeSpan.FromSeconds(3));
            using var content = new StringContent(JsonSerializer.Serialize(new { muted = !_muted }), Encoding.UTF8, "application/json");
            await client.PostAsync($"{_config.HubUrl}/api/mute", content);
        }
        catch { }
    }

    private async Task FocusSessionAsync(string id)
    {
        try
        {
            using var client = CreateHttpClient(TimeSpan.FromSeconds(3));
            using var content = new StringContent("{}", Encoding.UTF8, "application/json");
            await client.PostAsync($"{_config.HubUrl}/api/sessions/{Uri.EscapeDataString(id)}/focus", content);
            await RefreshSessionsAsync();
        }
        catch { }
    }

    private async Task DeleteSessionAsync(string id)
    {
        try
        {
            using var client = CreateHttpClient(TimeSpan.FromSeconds(3));
            await client.DeleteAsync($"{_config.HubUrl}/api/sessions/{Uri.EscapeDataString(id)}");
            await RefreshSessionsAsync();
        }
        catch { }
    }

    private async Task RefreshSessionsAsync()
    {
        try
        {
            using var client = CreateHttpClient(TimeSpan.FromSeconds(3));
            var json = await client.GetStringAsync($"{_config.HubUrl}/api/sessions?view=flat");
            _queue.Enqueue(("snapshot", json));
        }
        catch { }
    }

    private void RestartSseWorker()
    {
        try { _cts.Cancel(); } catch { }
        _cts = new CancellationTokenSource();
        StartSseWorker();
    }

    private void StartSseWorker()
    {
        var token = _cts.Token;
        Task.Run(async () =>
        {
            int backoff = 2;
            while (!token.IsCancellationRequested)
            {
                try
                {
                    using var client = CreateHttpClient(Timeout.InfiniteTimeSpan);
                    using var req = new HttpRequestMessage(HttpMethod.Get, $"{_config.HubUrl}/api/stream?client=tray");
                    req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("text/event-stream"));
                    using var resp = await client.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, token);
                    resp.EnsureSuccessStatusCode();

                    backoff = 2;
                    _queue.Enqueue(("_conn", "1"));

                    using var cancelReg = token.Register(() => { try { resp.Dispose(); } catch { } });
                    using var stream = await resp.Content.ReadAsStreamAsync();
                    using var reader = new StreamReader(stream, Encoding.UTF8);
                    string eventName = "message";
                    var data = new StringBuilder();

                    while (!token.IsCancellationRequested)
                    {
                        var line = await reader.ReadLineAsync();
                        if (line is null) break;
                        if (line.StartsWith(":", StringComparison.Ordinal)) continue;
                        if (line.StartsWith("event:", StringComparison.Ordinal)) eventName = line.Substring(6).Trim();
                        else if (line.StartsWith("data:", StringComparison.Ordinal))
                        {
                            if (data.Length > 0) data.Append('\n');
                            data.Append(line.Substring(5).TrimStart());
                        }
                        else if (line.Length == 0 && data.Length > 0)
                        {
                            _queue.Enqueue((eventName, data.ToString()));
                            data.Clear();
                            eventName = "message";
                        }
                    }
                }
                catch when (token.IsCancellationRequested)
                {
                    break;
                }
                catch
                {
                    _queue.Enqueue(("_conn", "0"));
                    try { await Task.Delay(TimeSpan.FromSeconds(backoff), token); } catch { break; }
                    backoff = Math.Min(backoff * 2, 30);
                }
            }
        }, token);
    }

    private void DrainQueue()
    {
        bool changed = false;
        while (_queue.TryDequeue(out var item))
        {
            if (item.Type == "_conn")
            {
                _connected = item.Data == "1";
                changed = true;
                continue;
            }

            try
            {
                var node = JsonNode.Parse(item.Data)?.AsObject();
                if (node is null) continue;

                if (node["counts"] is JsonObject cObj)
                {
                    _counts = new CountsState
                    {
                        WaitingInput = cObj["waiting_input"]?.GetValue<int>() ?? 0,
                        CompletedUnread = cObj["completed_unread"]?.GetValue<int>() ?? 0,
                        ErrorUnread = cObj["error_unread"]?.GetValue<int>() ?? 0,
                        Running = cObj["running"]?.GetValue<int>() ?? 0,
                    };
                    changed = true;
                }
                if (node["muted"] is JsonValue mVal && mVal.TryGetValue<bool>(out var muted))
                {
                    _muted = muted;
                    changed = true;
                }
                if (node["sessions"] is JsonArray arr)
                {
                    _sessions = ParseSessions(arr);
                    changed = true;
                }

                if (item.Type == "session_upsert")
                {
                    var shouldNotify = node["shouldNotify"]?.GetValue<bool>() ?? false;
                    if (node["session"] is JsonObject sObj)
                    {
                        var sess = ParseSession(sObj);
                        if (shouldNotify && !_muted)
                        {
                            ShowFloatingToast(sess);
                        }
                    }
                    _ = RefreshSessionsAsync();
                    changed = true;
                }
            }
            catch { }
        }

        if (changed)
        {
            UpdateTrayIndicator();
            if (_popup.Visible) RenderSessions();
        }
    }

    private static List<SessionItem> ParseSessions(JsonArray arr)
    {
        var list = new List<SessionItem>();
        foreach (var el in arr)
        {
            if (el is JsonObject obj) list.Add(ParseSession(obj));
        }
        return list;
    }

    private static SessionItem ParseSession(JsonObject obj)
    {
        var meta = obj["meta"] as JsonObject;
        return new SessionItem
        {
            Id = obj["id"]?.GetValue<string>() ?? "",
            Tool = obj["tool"]?.GetValue<string>() ?? "",
            Status = obj["status"]?.GetValue<string>() ?? "idle",
            Unread = obj["unread"]?.GetValue<bool>() ?? false,
            Title = obj["title"]?.GetValue<string>() ?? "",
            Summary = obj["summary"]?.GetValue<string>() ?? "",
            Cwd = obj["cwd"]?.GetValue<string>() ?? "",
            Host = obj["host"]?.GetValue<string>() ?? "",
            HostOs = obj["hostOs"]?.GetValue<string>() ?? obj["host_os"]?.GetValue<string>() ?? "",
            Model = obj["model"]?.GetValue<string>() ?? meta?["model"]?.GetValue<string>() ?? "",
            ReasoningEffort = obj["reasoningEffort"]?.GetValue<string>() ?? meta?["reasoningEffort"]?.GetValue<string>() ?? meta?["effort"]?.GetValue<string>() ?? "",
            UpdatedAt = ParseTimestampMs(obj["updatedAt"] ?? obj["updated_at"]),
        };
    }

    private static long ParseTimestampMs(JsonNode? node)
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

    private static string ExtractProjectShortName(string cwd)
    {
        var cleaned = (cwd ?? "").Trim().TrimEnd('/', '\\');
        if (string.IsNullOrEmpty(cleaned)) return "";
        var idx = cleaned.LastIndexOfAny(new[] { '/', '\\' });
        var name = idx >= 0 ? cleaned.Substring(idx + 1) : cleaned;
        return name.Trim();
    }

    private static string FormatRelativeTime(long updatedAtMs)
    {
        if (updatedAtMs <= 0) return "";
        var diffSec = (DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - updatedAtMs) / 1000;
        if (diffSec < 45) return "刚刚";
        if (diffSec < 3600) return $"{Math.Max(1, diffSec / 60)}分钟前";
        if (diffSec < 86400) return $"{Math.Max(1, diffSec / 3600)}小时前";
        return $"{Math.Max(1, diffSec / 86400)}天前";
    }

    private void StartShutdownEventListener()
    {
        try
        {
            var ev = new EventWaitHandle(false, EventResetMode.ManualReset, TellMeLifecycle.ShutdownEventName);
            _shutdownEvent = ev;
            var thread = new Thread(() =>
            {
                try
                {
                    ev.WaitOne();
                    if (_exiting) return;
                    if (!_floatForm.IsDisposed && _floatForm.IsHandleCreated)
                    {
                        _floatForm.BeginInvoke((Action)ExitApp);
                    }
                }
                catch { }
                finally
                {
                    try { ev.Dispose(); } catch { }
                    if (ReferenceEquals(_shutdownEvent, ev))
                    {
                        _shutdownEvent = null;
                    }
                }
            })
            {
                IsBackground = true,
                Name = "TellMeShutdownListener",
            };
            thread.Start();
        }
        catch { }
    }

    private void StartLocalHubBootstrap(bool forceRestart)
    {
        var cfgSnapshot = new TellMeConfig { HubUrl = _config.HubUrl, Token = _config.Token };
        _ = Task.Run(() => EnsureLocalHubRunning(cfgSnapshot, forceRestart));
    }

    private void EnsureLocalHubRunning(TellMeConfig cfg, bool forceRestart)
    {
        try
        {
            if (_exiting || !TellMeLifecycle.IsLoopbackHub(cfg, out _)) return;
            var appDir = TellMeLifecycle.ResolveAppDir();
            if (string.IsNullOrWhiteSpace(appDir)) return;

            var targetVersion = TellMeLifecycle.ReadPackageVersion(appDir) ?? GetAppVersionString();
            var health = TellMeLifecycle.ProbeLocalHealth(cfg, 1000);
            if (health.Alive)
            {
                var versionMatches = !string.IsNullOrEmpty(health.Version) &&
                    string.Equals(health.Version, targetVersion, StringComparison.OrdinalIgnoreCase);
                if (!forceRestart && versionMatches)
                {
                    return;
                }

                if (TellMeLifecycle.TryRequestLocalShutdown(cfg, 1200))
                {
                    TellMeLifecycle.WaitForLocalHubExit(cfg, 2500);
                }

                if (TellMeLifecycle.ProbeLocalHealth(cfg, 400).Alive)
                {
                    TellMeLifecycle.KillMatchingCompanionProcesses(appDir, includeLegacyScripts: false);
                    TellMeLifecycle.WaitForLocalHubExit(cfg, 2000);
                }
            }

            if (_exiting) return;
            if (TellMeLifecycle.ProbeLocalHealth(cfg, 400).Alive) return;

            var proc = TellMeLifecycle.StartLocalHubProcess(appDir);
            if (proc is not null)
            {
                lock (_hubLock)
                {
                    if (_exiting)
                    {
                        try { if (!proc.HasExited) proc.Kill(); } catch { }
                        proc.Dispose();
                    }
                    else
                    {
                        _localHubProcess = proc;
                    }
                }
            }
        }
        catch { }
    }

    private void StopLocalCompanionProcesses()
    {
        try
        {
            Process? ownedProc;
            lock (_hubLock)
            {
                ownedProc = _localHubProcess;
                _localHubProcess = null;
            }

            if (ownedProc is not null)
            {
                try
                {
                    if (!ownedProc.HasExited)
                    {
                        ownedProc.Kill();
                        ownedProc.WaitForExit(1500);
                    }
                }
                catch { }
                finally
                {
                    ownedProc.Dispose();
                }
            }

            var cfgSnapshot = new TellMeConfig { HubUrl = _config.HubUrl, Token = _config.Token };
            if (!TellMeLifecycle.IsLoopbackHub(cfgSnapshot, out _)) return;

            var appDir = TellMeLifecycle.ResolveAppDir();
            var shutdownHandled = Task.Run(() =>
            {
                if (!TellMeLifecycle.ProbeLocalHealth(cfgSnapshot, 400).Alive)
                {
                    return true;
                }
                if (TellMeLifecycle.TryRequestLocalShutdown(cfgSnapshot, 1200))
                {
                    return TellMeLifecycle.WaitForLocalHubExit(cfgSnapshot, 2000);
                }
                return false;
            }).GetAwaiter().GetResult();

            if (!shutdownHandled && !string.IsNullOrWhiteSpace(appDir))
            {
                TellMeLifecycle.KillMatchingCompanionProcesses(appDir, includeLegacyScripts: true);
            }
        }
        catch { }
    }

    private void ExitApp()
    {
        if (_exiting) return;
        _exiting = true;
        try { _shutdownEvent?.Set(); } catch { }
        try { _cts.Cancel(); } catch { }
        _uiTimer.Stop();
        _floatHoverTimer.Stop();
        _floatLeaveTimer.Stop();
        try { _webView?.Dispose(); } catch { }
        while (_toastStack.Count > 0)
        {
            var t = _toastStack[0];
            _toastStack.RemoveAt(0);
            try { t.Form.Close(); t.Form.Dispose(); } catch { }
        }
        _notifyIcon.Visible = false;
        _notifyIcon.Dispose();
        if (_currentIconHandle != IntPtr.Zero) DestroyIcon(_currentIconHandle);
        try { _floatForm.Close(); _floatForm.Dispose(); } catch { }
        _popup.Close();
        StopLocalCompanionProcesses();
        ExitThread();
    }
}
