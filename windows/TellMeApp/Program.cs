using System.Collections.Concurrent;
using System.Diagnostics;
using System.Drawing.Drawing2D;
using System.Media;
using System.Net.Http.Headers;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Win32;

namespace TellMeApp;

internal static class Program
{
    [STAThread]
    private static void Main()
    {
        using var mutex = new Mutex(true, "TellMeApp_SingleInstance_Mutex", out bool isNew);
        if (!isNew)
        {
            return;
        }

        ApplicationConfiguration.Initialize();
        Application.Run(new TellMeTrayContext());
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
}

internal sealed class CountsState
{
    public int WaitingInput { get; set; }
    public int CompletedUnread { get; set; }
    public int ErrorUnread { get; set; }
    public int Running { get; set; }
}

internal sealed class TellMeTrayContext : ApplicationContext
{
    [DllImport("user32.dll", CharSet = CharSet.Auto)]
    private static extern bool DestroyIcon(IntPtr handle);

    private const string RunRegKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    private const string RunValueName = "TellMe";

    private TellMeConfig _config;
    private readonly NotifyIcon _notifyIcon;
    private readonly Form _popup;
    private readonly FlowLayoutPanel _sessionFlow;
    private readonly Label _summaryLabel;
    private readonly Button _btnMute;
    private readonly Button _btnPin;
    private readonly ToolStripMenuItem _miStartup;
    private readonly System.Windows.Forms.Timer _uiTimer;
    private readonly System.Windows.Forms.Timer _hoverOpenTimer;

    private readonly ConcurrentQueue<(string Type, string Data)> _queue = new();
    private CancellationTokenSource _cts = new();
    private readonly List<(string Key, Form Form)> _toastStack = new();

    private List<SessionItem> _sessions = new();
    private CountsState _counts = new();
    private bool _muted;
    private bool _connected;
    private bool _pinned;
    private IntPtr _currentIconHandle = IntPtr.Zero;
    private string _currentColorHex = "";

    public TellMeTrayContext()
    {
        _config = TellMeConfig.Load();

        _notifyIcon = new NotifyIcon { Visible = true, Text = "TellMe - 连接中..." };
        UpdateTrayDotIcon("#64748B");

        // Frameless compact popup
        _popup = new Form
        {
            Text = "TellMe",
            Size = new Size(394, 520),
            FormBorderStyle = FormBorderStyle.None,
            StartPosition = FormStartPosition.Manual,
            ShowInTaskbar = false,
            TopMost = true,
            BackColor = ColorTranslator.FromHtml("#0B0F17"),
            ForeColor = ColorTranslator.FromHtml("#F8FAFC"),
        };

        var border = new Panel
        {
            Dock = DockStyle.Fill,
            Padding = new Padding(1),
            BackColor = ColorTranslator.FromHtml("#1E293B"),
        };
        _popup.Controls.Add(border);

        var root = new Panel
        {
            Dock = DockStyle.Fill,
            BackColor = ColorTranslator.FromHtml("#0B0F17"),
        };
        border.Controls.Add(root);

        var header = new Panel
        {
            Dock = DockStyle.Top,
            Height = 46,
            BackColor = ColorTranslator.FromHtml("#131A26"),
        };
        root.Controls.Add(header);

        var titleLbl = new Label
        {
            Text = "TellMe",
            Font = new Font("Segoe UI", 11f, FontStyle.Bold),
            ForeColor = ColorTranslator.FromHtml("#F8FAFC"),
            Location = new Point(12, 12),
            AutoSize = true,
        };
        header.Controls.Add(titleLbl);

        _summaryLabel = new Label
        {
            Text = "空闲",
            Font = new Font("Segoe UI", 8.5f),
            ForeColor = ColorTranslator.FromHtml("#94A3B8"),
            Location = new Point(72, 15),
            Size = new Size(100, 18),
        };
        header.Controls.Add(_summaryLabel);

        var btnReadAll = CreateHeaderButton("已读", 176, 44);
        var btnPair = CreateHeaderButton("手机", 224, 44);
        _btnMute = CreateHeaderButton("静音", 272, 44);
        var btnWeb = CreateHeaderButton("看板", 320, 42);
        _btnPin = CreateHeaderButton("钉", 365, 22);
        header.Controls.AddRange(new Control[] { btnReadAll, btnPair, _btnMute, btnWeb, _btnPin });

        _sessionFlow = new FlowLayoutPanel
        {
            Dock = DockStyle.Fill,
            AutoScroll = true,
            FlowDirection = FlowDirection.TopDown,
            WrapContents = false,
            Padding = new Padding(8),
            BackColor = ColorTranslator.FromHtml("#0B0F17"),
        };
        root.Controls.Add(_sessionFlow);
        _sessionFlow.BringToFront();

        btnReadAll.Click += async (_, _) => await MarkAllReadAsync();
        btnPair.Click += (_, _) => OpenSafeHttpUrl(_config.BuildUrl("/", new Dictionary<string, string> { ["mode"] = "menubar", ["tab"] = "pair" }));
        _btnMute.Click += async (_, _) => await ToggleMuteAsync();
        btnWeb.Click += (_, _) => OpenSafeHttpUrl(_config.BuildUrl("/"));
        _btnPin.Click += (_, _) =>
        {
            _pinned = !_pinned;
            _btnPin.BackColor = ColorTranslator.FromHtml(_pinned ? "#3B82F6" : "#1E293B");
        };

        _popup.Deactivate += (_, _) =>
        {
            if (!_pinned) _popup.Hide();
        };

        // Tray context menu
        var menu = new ContextMenuStrip();
        menu.Items.Add("打开紧凑面板", null, (_, _) => ShowPopup());
        menu.Items.Add("手机扫码对接 (Web / APK)", null, (_, _) =>
            OpenSafeHttpUrl(_config.BuildUrl("/", new Dictionary<string, string> { ["mode"] = "menubar", ["tab"] = "pair" })));
        menu.Items.Add("在浏览器打开完整看板", null, (_, _) => OpenSafeHttpUrl(_config.BuildUrl("/")));
        menu.Items.Add("发送测试通知", null, (_, _) => ShowTestNotification());
        menu.Items.Add("连接设置 (Hub 地址 / Token)", null, (_, _) => ShowSettingsDialog());
        _miStartup = new ToolStripMenuItem("开机自动启动") { Checked = IsAutoStartEnabled() };
        _miStartup.Click += (_, _) => ToggleAutoStart();
        menu.Items.Add(_miStartup);
        menu.Items.Add("全部标为已读", null, async (_, _) => await MarkAllReadAsync());
        menu.Items.Add("切换全局静音", null, async (_, _) => await ToggleMuteAsync());
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("退出 TellMe", null, (_, _) => ExitApp());

        _notifyIcon.ContextMenuStrip = menu;

        _hoverOpenTimer = new System.Windows.Forms.Timer { Interval = 320 };
        _hoverOpenTimer.Tick += (_, _) =>
        {
            _hoverOpenTimer.Stop();
            if (!_popup.Visible) ShowPopup();
        };

        _notifyIcon.MouseMove += (_, _) =>
        {
            if (!_popup.Visible && !_hoverOpenTimer.Enabled) _hoverOpenTimer.Start();
        };
        _notifyIcon.MouseClick += (_, e) =>
        {
            _hoverOpenTimer.Stop();
            if (e.Button == MouseButtons.Left)
            {
                if (_popup.Visible) _popup.Hide();
                else ShowPopup();
            }
        };

        _uiTimer = new System.Windows.Forms.Timer { Interval = 200 };
        _uiTimer.Tick += (_, _) => DrainQueue();
        _uiTimer.Start();

        StartSseWorker();
    }

    private static Button CreateHeaderButton(string text, int x, int w) => new()
    {
        Text = text,
        Location = new Point(x, 9),
        Size = new Size(w, 28),
        FlatStyle = FlatStyle.Flat,
        BackColor = ColorTranslator.FromHtml("#1E293B"),
        ForeColor = ColorTranslator.FromHtml("#E2E8F0"),
        Font = new Font("Segoe UI", 8f),
        FlatAppearance = { BorderSize = 1, BorderColor = ColorTranslator.FromHtml("#334155") },
    };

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

    private static string FormatProjectSessionTitle(string rawTitle, string cwd, string fallback)
    {
        var clean = string.Join(" ", (rawTitle ?? "").Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries)).Trim();
        var trimmedCwd = (cwd ?? "").Trim().TrimEnd('\\', '/');
        var project = "";
        if (!string.IsNullOrEmpty(trimmedCwd))
        {
            var parts = trimmedCwd.Split(new[] { '/', '\\' }, StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length > 0) project = parts[^1];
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

        _summaryLabel.Text = $"{stateText}{muteText}";
        _btnMute.Text = _muted ? "解音" : "静音";

        var tip = $"TellMe ({connText}){muteText} - {stateText}";
        _notifyIcon.Text = tip.Length > 63 ? tip[..60] + "..." : tip;
    }

    private void ShowPopup()
    {
        var wa = Screen.PrimaryScreen?.WorkingArea ?? new Rectangle(0, 0, 1440, 900);
        var x = Math.Max(wa.Left + 8, wa.Right - _popup.Width - 12);
        var y = Math.Max(wa.Top + 8, wa.Bottom - _popup.Height - 12);
        _popup.Location = new Point(x, y);
        if (!_popup.Visible) _popup.Show();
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

            if (_sessions.Count == 0)
            {
                _sessionFlow.Controls.Add(new Label
                {
                    Text = _connected ? "暂无会话记录\r\n等待 AI 工具事件上报..." : $"正在连接 TellMe Hub ({_config.HubUrl})...",
                    ForeColor = ColorTranslator.FromHtml("#94A3B8"),
                    Font = new Font("Segoe UI", 9.5f),
                    Size = new Size(358, 84),
                    TextAlign = ContentAlignment.MiddleCenter,
                });
                return;
            }

            foreach (var s in _sessions)
            {
                var (accentColor, badge) = GetVisualMeta(s);
                var card = new Panel
                {
                    Width = 358,
                    Height = 68,
                    Margin = new Padding(0, 0, 0, 6),
                    BackColor = ColorTranslator.FromHtml("#131A26"),
                    Cursor = Cursors.Hand,
                };
                card.Controls.Add(new Panel { Dock = DockStyle.Left, Width = 5, BackColor = accentColor });

                var toolLabel = GetToolLabel(s.Tool);
                var topText = string.IsNullOrWhiteSpace(s.Host) ? $"{badge} {toolLabel}" : $"{badge} {toolLabel} · {s.Host}";
                var lblTop = new Label
                {
                    Text = topText,
                    ForeColor = accentColor,
                    Font = new Font("Segoe UI", 8.2f, FontStyle.Bold),
                    Location = new Point(12, 6),
                    Size = new Size(312, 16),
                    AutoEllipsis = true,
                };
                card.Controls.Add(lblTop);

                var sid = s.Id;
                var btnX = new Label
                {
                    Text = "X",
                    ForeColor = ColorTranslator.FromHtml("#64748B"),
                    Font = new Font("Segoe UI", 8.2f, FontStyle.Bold),
                    TextAlign = ContentAlignment.MiddleCenter,
                    Location = new Point(332, 4),
                    Size = new Size(20, 20),
                    Cursor = Cursors.Hand,
                };
                btnX.Click += async (_, _) => await DeleteSessionAsync(sid);
                card.Controls.Add(btnX);

                var lblTitle = new Label
                {
                    Text = FormatProjectSessionTitle(s.Title, s.Cwd, toolLabel),
                    ForeColor = ColorTranslator.FromHtml("#F8FAFC"),
                    Font = new Font("Segoe UI", 9.2f, FontStyle.Bold),
                    Location = new Point(12, 23),
                    Size = new Size(338, 18),
                    AutoEllipsis = true,
                };
                card.Controls.Add(lblTitle);

                var lblSum = new Label
                {
                    Text = !string.IsNullOrWhiteSpace(s.Summary) ? s.Summary : s.Cwd,
                    ForeColor = ColorTranslator.FromHtml("#94A3B8"),
                    Font = new Font("Segoe UI", 8.2f),
                    Location = new Point(12, 43),
                    Size = new Size(338, 18),
                    AutoEllipsis = true,
                };
                card.Controls.Add(lblSum);

                EventHandler focusHandler = async (_, _) =>
                {
                    _pinned = false;
                    _btnPin.BackColor = ColorTranslator.FromHtml("#1E293B");
                    _popup.Hide();
                    await FocusSessionAsync(sid);
                };
                card.Click += focusHandler;
                lblTop.Click += focusHandler;
                lblTitle.Click += focusHandler;
                lblSum.Click += focusHandler;

                _sessionFlow.Controls.Add(card);
            }
        }
        finally
        {
            _sessionFlow.ResumeLayout();
        }
    }

    private static (Color Color, string Badge) GetVisualMeta(SessionItem s)
    {
        if (s.Status == "waiting_input") return (ColorTranslator.FromHtml("#F59E0B"), "[等待确认]");
        if (s.Status == "completed" && s.Unread) return (ColorTranslator.FromHtml("#10B981"), "[已完成]");
        if (s.Status == "error" && s.Unread) return (ColorTranslator.FromHtml("#EF4444"), "[异常]");
        if (s.Status == "running") return (ColorTranslator.FromHtml("#3B82F6"), "[进行中]");
        return (ColorTranslator.FromHtml("#64748B"), "[已读/空闲]");
    }

    // Multi-card sticky floating toasts (bottom-right stack, max 6)
    private void ShowFloatingToast(SessionItem s)
    {
        var key = string.IsNullOrWhiteSpace(s.Id) ? Guid.NewGuid().ToString() : s.Id;
        CloseFloatingToast(key);

        while (_toastStack.Count >= 6)
        {
            var oldest = _toastStack[^1];
            _toastStack.RemoveAt(_toastStack.Count - 1);
            try { oldest.Form.Close(); oldest.Form.Dispose(); } catch { }
        }

        var accentHex = s.Status switch
        {
            "waiting_input" => "#F59E0B",
            "error" => "#EF4444",
            _ => "#10B981",
        };
        var accent = ColorTranslator.FromHtml(accentHex);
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
        var body = !string.IsNullOrWhiteSpace(s.Summary) ? s.Summary : "点击卡片打开面板或点 X 手工关闭";

        const int w = 356;
        const int h = 92;
        var form = new Form
        {
            FormBorderStyle = FormBorderStyle.None,
            StartPosition = FormStartPosition.Manual,
            ShowInTaskbar = false,
            TopMost = true,
            Size = new Size(w, h),
            BackColor = accent,
        };

        var inner = new Panel
        {
            Location = new Point(1, 1),
            Size = new Size(w - 2, h - 2),
            BackColor = ColorTranslator.FromHtml("#111827"),
            Cursor = Cursors.Hand,
        };
        form.Controls.Add(inner);
        inner.Controls.Add(new Panel { Dock = DockStyle.Left, Width = 5, BackColor = accent });

        var lblTitle = new Label
        {
            Text = header,
            ForeColor = ColorTranslator.FromHtml("#F8FAFC"),
            Font = new Font("Segoe UI", 9.5f, FontStyle.Bold),
            Location = new Point(14, 10),
            Size = new Size(w - 52, 20),
            AutoEllipsis = true,
        };
        inner.Controls.Add(lblTitle);

        var btnClose = new Label
        {
            Text = "X",
            ForeColor = ColorTranslator.FromHtml("#94A3B8"),
            Font = new Font("Segoe UI", 9f, FontStyle.Bold),
            TextAlign = ContentAlignment.MiddleCenter,
            Location = new Point(w - 32, 8),
            Size = new Size(22, 22),
            Cursor = Cursors.Hand,
        };
        btnClose.Click += (_, _) => CloseFloatingToast(key);
        inner.Controls.Add(btnClose);

        var lblSub = new Label
        {
            Text = subtitle,
            ForeColor = ColorTranslator.FromHtml("#E2E8F0"),
            Font = new Font("Segoe UI", 9f, FontStyle.Bold),
            Location = new Point(14, 34),
            Size = new Size(w - 28, 20),
            AutoEllipsis = true,
        };
        inner.Controls.Add(lblSub);

        var lblBody = new Label
        {
            Text = body,
            ForeColor = ColorTranslator.FromHtml("#94A3B8"),
            Font = new Font("Segoe UI", 8.2f),
            Location = new Point(14, 58),
            Size = new Size(w - 28, 20),
            AutoEllipsis = true,
        };
        inner.Controls.Add(lblBody);

        EventHandler openHandler = (_, _) =>
        {
            CloseFloatingToast(key);
            ShowPopup();
        };
        inner.Click += openHandler;
        lblTitle.Click += openHandler;
        lblSub.Click += openHandler;
        lblBody.Click += openHandler;

        _toastStack.Insert(0, (key, form));
        RelayoutToasts();
        form.Show();
        try { SystemSounds.Asterisk.Play(); } catch { }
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
        using var dlg = new Form
        {
            Text = "TellMe 连接设置",
            Size = new Size(420, 210),
            StartPosition = FormStartPosition.CenterScreen,
            FormBorderStyle = FormBorderStyle.FixedDialog,
            MaximizeBox = false,
            MinimizeBox = false,
            TopMost = true,
        };
        var lblUrl = new Label { Text = "Hub 地址（如 http://100.64.0.10:3789）：", Location = new Point(16, 16), AutoSize = true };
        var txtUrl = new TextBox { Text = _config.HubUrl, Location = new Point(16, 38), Width = 370 };
        var lblTok = new Label { Text = "TELLME_TOKEN（无鉴权可留空）：", Location = new Point(16, 74), AutoSize = true };
        var txtTok = new TextBox { Text = _config.Token, Location = new Point(16, 96), Width = 370, UseSystemPasswordChar = true };
        var btnSave = new Button { Text = "保存并重连", DialogResult = DialogResult.OK, Location = new Point(216, 134), Width = 92 };
        var btnCancel = new Button { Text = "取消", DialogResult = DialogResult.Cancel, Location = new Point(314, 134), Width = 72 };
        dlg.Controls.AddRange(new Control[] { lblUrl, txtUrl, lblTok, txtTok, btnSave, btnCancel });
        dlg.AcceptButton = btnSave;
        dlg.CancelButton = btnCancel;

        if (dlg.ShowDialog() == DialogResult.OK)
        {
            _config.HubUrl = txtUrl.Text;
            _config.Token = txtTok.Text;
            _config.Save();
            RestartSseWorker();
        }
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

    private void ToggleAutoStart()
    {
        try
        {
            using var key = Registry.CurrentUser.OpenSubKey(RunRegKey, true) ?? Registry.CurrentUser.CreateSubKey(RunRegKey);
            if (IsAutoStartEnabled())
            {
                key?.DeleteValue(RunValueName, false);
                _miStartup.Checked = false;
            }
            else
            {
                var exePath = Environment.ProcessPath ?? Application.ExecutablePath;
                key?.SetValue(RunValueName, $"\"{exePath}\"");
                _miStartup.Checked = true;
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

                    using var stream = await resp.Content.ReadAsStreamAsync(token);
                    using var reader = new StreamReader(stream, Encoding.UTF8);
                    string eventName = "message";
                    var data = new StringBuilder();

                    while (!token.IsCancellationRequested)
                    {
                        var line = await reader.ReadLineAsync(token);
                        if (line is null) break;
                        if (line.StartsWith(':')) continue;
                        if (line.StartsWith("event:")) eventName = line[6..].Trim();
                        else if (line.StartsWith("data:"))
                        {
                            if (data.Length > 0) data.Append('\n');
                            data.Append(line[5..].TrimStart());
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

    private static SessionItem ParseSession(JsonObject obj) => new()
    {
        Id = obj["id"]?.GetValue<string>() ?? "",
        Tool = obj["tool"]?.GetValue<string>() ?? "",
        Status = obj["status"]?.GetValue<string>() ?? "idle",
        Unread = obj["unread"]?.GetValue<bool>() ?? false,
        Title = obj["title"]?.GetValue<string>() ?? "",
        Summary = obj["summary"]?.GetValue<string>() ?? "",
        Cwd = obj["cwd"]?.GetValue<string>() ?? "",
        Host = obj["host"]?.GetValue<string>() ?? "",
    };

    private void ExitApp()
    {
        try { _cts.Cancel(); } catch { }
        _uiTimer.Stop();
        _hoverOpenTimer.Stop();
        while (_toastStack.Count > 0)
        {
            var t = _toastStack[0];
            _toastStack.RemoveAt(0);
            try { t.Form.Close(); t.Form.Dispose(); } catch { }
        }
        _notifyIcon.Visible = false;
        _notifyIcon.Dispose();
        if (_currentIconHandle != IntPtr.Zero) DestroyIcon(_currentIconHandle);
        _popup.Close();
        ExitThread();
    }
}
