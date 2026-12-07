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
    private readonly Label _summaryLabel;
    private readonly Button _btnMute;
    private readonly Button _btnPin;
    private readonly ToolStripMenuItem _miStartup;
    private readonly ToolStripMenuItem _miFloat;
    private readonly System.Windows.Forms.Timer _uiTimer;
    private readonly System.Windows.Forms.Timer _hoverOpenTimer;
    private readonly System.Windows.Forms.Timer _floatHoverTimer;
    private readonly System.Windows.Forms.Timer _floatLeaveTimer;

    private readonly ConcurrentQueue<(string Type, string Data)> _queue = new();
    private CancellationTokenSource _cts = new();
    private readonly List<(string Key, Form Form)> _toastStack = new();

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
    private Point _lastHoverPos = Point.Empty;
    private IntPtr _currentIconHandle = IntPtr.Zero;
    private string _currentColorHex = "";

    public TellMeTrayContext()
    {
        _config = TellMeConfig.Load();
        using (var tmpG = Graphics.FromHwnd(IntPtr.Zero))
        {
            _dpiScale = Math.Max(1.0f, tmpG.DpiX / 96f);
        }

        _notifyIcon = new NotifyIcon { Visible = true, Text = "TellMe - 连接中..." };
        UpdateTrayDotIcon("#64748B");

        // Frameless compact popup (Windows 11 light theme, DPI-scaled)
        _popup = new Form
        {
            Text = "TellMe",
            AutoScaleMode = AutoScaleMode.None,
            Size = new Size(S(416), S(544)),
            FormBorderStyle = FormBorderStyle.None,
            StartPosition = FormStartPosition.Manual,
            ShowInTaskbar = false,
            TopMost = true,
            BackColor = ColorTranslator.FromHtml("#F8FAFC"),
            ForeColor = ColorTranslator.FromHtml("#0F172A"),
        };

        var border = new Panel
        {
            Dock = DockStyle.Fill,
            Padding = new Padding(1),
            BackColor = ColorTranslator.FromHtml("#CBD5E1"),
        };
        _popup.Controls.Add(border);

        var root = new Panel
        {
            Dock = DockStyle.Fill,
            BackColor = ColorTranslator.FromHtml("#F8FAFC"),
        };
        border.Controls.Add(root);

        var header = new Panel
        {
            Dock = DockStyle.Top,
            Height = S(84),
            BackColor = ColorTranslator.FromHtml("#FFFFFF"),
        };
        root.Controls.Add(header);
        header.Controls.Add(new Panel { Dock = DockStyle.Bottom, Height = 1, BackColor = ColorTranslator.FromHtml("#E2E8F0") });

        var titleLbl = new Label
        {
            Text = "TellMe",
            Font = new Font("Segoe UI", 11f, FontStyle.Bold),
            ForeColor = ColorTranslator.FromHtml("#0F172A"),
            Location = new Point(S(12), S(9)),
            AutoSize = true,
        };
        header.Controls.Add(titleLbl);

        _summaryLabel = new Label
        {
            Text = "空闲",
            Font = new Font("Segoe UI", 8.8f),
            ForeColor = ColorTranslator.FromHtml("#475569"),
            Location = new Point(S(92), S(12)),
            Size = new Size(S(310), S(22)),
            AutoEllipsis = true,
        };
        header.Controls.Add(_summaryLabel);

        var actionRow = new FlowLayoutPanel
        {
            Location = new Point(S(12), S(42)),
            Size = new Size(S(392), S(34)),
            FlowDirection = FlowDirection.LeftToRight,
            WrapContents = false,
            Margin = new Padding(0),
            Padding = new Padding(0),
            BackColor = ColorTranslator.FromHtml("#FFFFFF"),
        };
        header.Controls.Add(actionRow);

        var btnReadAll = CreateHeaderButton("已读", S(72));
        var btnPair = CreateHeaderButton("手机", S(72));
        _btnMute = CreateHeaderButton("静音", S(72));
        var btnWeb = CreateHeaderButton("看板", S(72));
        _btnPin = CreateHeaderButton("钉住", S(68));
        _btnPin.Margin = new Padding(0);
        actionRow.Controls.AddRange(new Control[] { btnReadAll, btnPair, _btnMute, btnWeb, _btnPin });

        _sessionFlow = new FlowLayoutPanel
        {
            Dock = DockStyle.Fill,
            AutoScroll = true,
            FlowDirection = FlowDirection.TopDown,
            WrapContents = false,
            Padding = new Padding(S(10), S(8), S(10), S(8)),
            BackColor = ColorTranslator.FromHtml("#F8FAFC"),
        };
        root.Controls.Add(_sessionFlow);
        _sessionFlow.BringToFront();

        // Desktop Floating Pill Widget (Win11 native rounded corners + anti-aliased colored dots, DPI-scaled)
        _floatForm = new Form
        {
            Text = "TellMeWidget",
            AutoScaleMode = AutoScaleMode.None,
            Size = new Size(S(98), S(34)),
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

        var initWa = Screen.PrimaryScreen?.WorkingArea ?? new Rectangle(0, 0, 1440, 900);
        _floatForm.Location = new Point(initWa.Right - _floatForm.Width - 20, initWa.Bottom - _floatForm.Height - 24);
        _floatForm.Show();
        ApplyWin11RoundedCorners(_floatForm.Handle);

        btnReadAll.Click += async (_, _) => await MarkAllReadAsync();
        btnPair.Click += (_, _) => OpenSafeHttpUrl(_config.BuildUrl("/", new Dictionary<string, string> { ["mode"] = "menubar", ["tab"] = "pair" }));
        _btnMute.Click += async (_, _) => await ToggleMuteAsync();
        btnWeb.Click += (_, _) => OpenSafeHttpUrl(_config.BuildUrl("/"));
        _btnPin.Click += (_, _) =>
        {
            _pinned = !_pinned;
            _btnPin.BackColor = ColorTranslator.FromHtml(_pinned ? "#2563EB" : "#F1F5F9");
            _btnPin.ForeColor = ColorTranslator.FromHtml(_pinned ? "#FFFFFF" : "#0F172A");
        };

        _popup.Deactivate += (_, _) =>
        {
            if (!_pinned)
            {
                if (_floatForm.Visible && _floatForm.Bounds.Contains(Cursor.Position)) return;
                _popup.Hide();
            }
        };

        // Tray context menu
        var menu = new ContextMenuStrip();
        menu.Items.Add("打开紧凑面板", null, (_, _) => ShowPopup());
        _miFloat = new ToolStripMenuItem("显示桌面悬浮条") { Checked = true };
        _miFloat.Click += (_, _) =>
        {
            _miFloat.Checked = !_miFloat.Checked;
            if (_miFloat.Checked) _floatForm.Show(); else _floatForm.Hide();
        };
        menu.Items.Add(_miFloat);
        menu.Items.Add("重置悬浮条位置", null, (_, _) =>
        {
            var wa = Screen.PrimaryScreen?.WorkingArea ?? new Rectangle(0, 0, 1440, 900);
            _floatForm.Location = new Point(wa.Right - _floatForm.Width - 20, wa.Bottom - _floatForm.Height - 24);
            _miFloat.Checked = true;
            _floatForm.Show();
        });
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

        menu.Opening += (_, _) =>
        {
            _menuOpen = true;
            _hoverOpenTimer.Stop();
        };
        menu.Closed += (_, _) =>
        {
            _menuOpen = false;
            _hoverOpenTimer.Stop();
        };

        _notifyIcon.ContextMenuStrip = menu;

        _hoverOpenTimer = new System.Windows.Forms.Timer { Interval = 320 };
        _hoverOpenTimer.Tick += (_, _) =>
        {
            _hoverOpenTimer.Stop();
            if (_menuOpen || menu.Visible || _popup.Visible) return;
            if (Control.MouseButtons != MouseButtons.None) return;
            var cur = Cursor.Position;
            if (Math.Abs(cur.X - _lastHoverPos.X) > 24 || Math.Abs(cur.Y - _lastHoverPos.Y) > 24) return;
            ShowPopup();
        };

        _notifyIcon.MouseDown += (_, e) =>
        {
            _hoverOpenTimer.Stop();
            if (e.Button == MouseButtons.Right)
            {
                _menuOpen = true;
                if (_popup.Visible && !_pinned) _popup.Hide();
            }
        };
        _notifyIcon.MouseMove += (_, _) =>
        {
            if (_menuOpen || menu.Visible || _popup.Visible) return;
            if (Control.MouseButtons != MouseButtons.None) return;
            _lastHoverPos = Cursor.Position;
            if (!_hoverOpenTimer.Enabled) _hoverOpenTimer.Start();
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
                    if (_popup.Visible) { _floatOpenedPopup = false; _popup.Hide(); }
                    else { _floatOpenedPopup = true; ShowPopup(anchorToFloat: true); }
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

        StartSseWorker();
    }

    private Button CreateHeaderButton(string text, int w) => new()
    {
        Text = text,
        Size = new Size(w, S(30)),
        Margin = new Padding(0, 0, S(8), 0),
        Padding = new Padding(0),
        TextAlign = ContentAlignment.MiddleCenter,
        FlatStyle = FlatStyle.Flat,
        BackColor = ColorTranslator.FromHtml("#F1F5F9"),
        ForeColor = ColorTranslator.FromHtml("#0F172A"),
        Font = new Font("Segoe UI", 8.5f),
        FlatAppearance = { BorderSize = 1, BorderColor = ColorTranslator.FromHtml("#CBD5E1") },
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

        UpdateFloatPillLayout();

        var tip = $"TellMe ({connText}){muteText} - {stateText}";
        _notifyIcon.Text = tip.Length > 63 ? tip[..60] + "..." : tip;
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
        var nums = new List<string>();
        if (_counts.WaitingInput > 0) nums.Add(_counts.WaitingInput.ToString());
        if (_counts.CompletedUnread > 0) nums.Add(_counts.CompletedUnread.ToString());
        if (_counts.ErrorUnread > 0) nums.Add(_counts.ErrorUnread.ToString());
        if (_counts.Running > 0) nums.Add(_counts.Running.ToString());

        int targetW;
        if (nums.Count == 0)
        {
            targetW = S(98);
        }
        else
        {
            int calcW = S(12);
            foreach (var n in nums) calcW += S(14) + Math.Max(S(14), n.Length * S(9) + S(4)) + S(8);
            targetW = Math.Max(S(56), calcW + S(4));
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

        var items = new List<(string Hex, string Num)>();
        if (_counts.WaitingInput > 0) items.Add(("#D97706", _counts.WaitingInput.ToString()));
        if (_counts.CompletedUnread > 0) items.Add(("#059669", _counts.CompletedUnread.ToString()));
        if (_counts.ErrorUnread > 0) items.Add(("#DC2626", _counts.ErrorUnread.ToString()));
        if (_counts.Running > 0) items.Add(("#2563EB", _counts.Running.ToString()));

        using var textBrush = new SolidBrush(ColorTranslator.FromHtml("#0F172A"));
        if (items.Count == 0)
        {
            using var dotBrush = new SolidBrush(ColorTranslator.FromHtml("#94A3B8"));
            g.FillEllipse(dotBrush, S(12), dotY, dotSize, dotSize);
            g.DrawString(_connected ? "TellMe" : "重连中", _floatFont, textBrush, S(28), textY);
            return;
        }

        int x = S(12);
        foreach (var (hex, num) in items)
        {
            using var dotBrush = new SolidBrush(ColorTranslator.FromHtml(hex));
            g.FillEllipse(dotBrush, x, dotY, dotSize, dotSize);
            g.DrawString(num, _floatFont, textBrush, x + S(14), textY);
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

            if (_sessions.Count == 0)
            {
                _sessionFlow.Controls.Add(new Label
                {
                    Text = _connected ? "暂无会话记录\r\n等待 AI 工具事件上报..." : $"正在连接 TellMe Hub ({_config.HubUrl})...",
                    ForeColor = ColorTranslator.FromHtml("#64748B"),
                    Font = new Font("Segoe UI", 9.5f),
                    Size = new Size(S(374), S(84)),
                    TextAlign = ContentAlignment.MiddleCenter,
                });
                return;
            }

            foreach (var s in _sessions)
            {
                var (accentColor, badge) = GetVisualMeta(s);
                var cardWrap = new Panel
                {
                    Width = S(376),
                    Height = S(82),
                    Margin = new Padding(0, 0, 0, S(8)),
                    Padding = new Padding(1),
                    BackColor = ColorTranslator.FromHtml("#E2E8F0"),
                };
                var card = new Panel
                {
                    Dock = DockStyle.Fill,
                    BackColor = ColorTranslator.FromHtml("#FFFFFF"),
                    Cursor = Cursors.Hand,
                };
                cardWrap.Controls.Add(card);
                card.Controls.Add(new Panel { Dock = DockStyle.Left, Width = S(5), BackColor = accentColor });

                var toolLabel = GetToolLabel(s.Tool);
                var topText = string.IsNullOrWhiteSpace(s.Host) ? $"{badge} {toolLabel}" : $"{badge} {toolLabel} · {s.Host}";
                var lblTop = new Label
                {
                    Text = topText,
                    ForeColor = accentColor,
                    Font = new Font("Segoe UI", 8.2f, FontStyle.Bold),
                    Location = new Point(S(12), S(7)),
                    Size = new Size(S(328), S(20)),
                    AutoEllipsis = true,
                };
                card.Controls.Add(lblTop);

                var sid = s.Id;
                var btnX = new Label
                {
                    Text = "X",
                    ForeColor = ColorTranslator.FromHtml("#94A3B8"),
                    Font = new Font("Segoe UI", 8.5f, FontStyle.Bold),
                    TextAlign = ContentAlignment.MiddleCenter,
                    Location = new Point(S(346), S(5)),
                    Size = new Size(S(22), S(22)),
                    Cursor = Cursors.Hand,
                };
                btnX.Click += async (_, _) => await DeleteSessionAsync(sid);
                card.Controls.Add(btnX);

                var lblTitle = new Label
                {
                    Text = FormatProjectSessionTitle(s.Title, s.Cwd, toolLabel),
                    ForeColor = ColorTranslator.FromHtml("#0F172A"),
                    Font = new Font("Segoe UI", 9.2f, FontStyle.Bold),
                    Location = new Point(S(12), S(29)),
                    Size = new Size(S(350), S(22)),
                    AutoEllipsis = true,
                };
                card.Controls.Add(lblTitle);

                var lblSum = new Label
                {
                    Text = !string.IsNullOrWhiteSpace(s.Summary) ? s.Summary : s.Cwd,
                    ForeColor = ColorTranslator.FromHtml("#475569"),
                    Font = new Font("Segoe UI", 8.2f),
                    Location = new Point(S(12), S(54)),
                    Size = new Size(S(350), S(20)),
                    AutoEllipsis = true,
                };
                card.Controls.Add(lblSum);

                EventHandler focusHandler = async (_, _) =>
                {
                    _pinned = false;
                    _btnPin.BackColor = ColorTranslator.FromHtml("#F1F5F9");
                    _btnPin.ForeColor = ColorTranslator.FromHtml("#0F172A");
                    _popup.Hide();
                    await FocusSessionAsync(sid);
                };
                card.Click += focusHandler;
                lblTop.Click += focusHandler;
                lblTitle.Click += focusHandler;
                lblSum.Click += focusHandler;

                _sessionFlow.Controls.Add(cardWrap);
            }
        }
        finally
        {
            _sessionFlow.ResumeLayout();
        }
    }

    private static (Color Color, string Badge) GetVisualMeta(SessionItem s)
    {
        if (s.Status == "waiting_input") return (ColorTranslator.FromHtml("#D97706"), "[等待确认]");
        if (s.Status == "completed" && s.Unread) return (ColorTranslator.FromHtml("#059669"), "[已完成]");
        if (s.Status == "error" && s.Unread) return (ColorTranslator.FromHtml("#DC2626"), "[异常]");
        if (s.Status == "running") return (ColorTranslator.FromHtml("#2563EB"), "[进行中]");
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
            "waiting_input" => "#D97706",
            "error" => "#DC2626",
            _ => "#059669",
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

        // 1) Push to Windows 10/11 Notification Center via registered AUMID WinRT Toast
        SendWindowsSystemToast(header, subtitle, s.Summary);

        // 2) Light-theme sticky floating toast card (DPI-scaled)
        var w = S(364);
        var h = S(98);
        var form = new Form
        {
            AutoScaleMode = AutoScaleMode.None,
            FormBorderStyle = FormBorderStyle.None,
            StartPosition = FormStartPosition.Manual,
            ShowInTaskbar = false,
            TopMost = true,
            Size = new Size(w, h),
            BackColor = ColorTranslator.FromHtml("#CBD5E1"),
        };

        var inner = new Panel
        {
            Location = new Point(1, 1),
            Size = new Size(w - 2, h - 2),
            BackColor = ColorTranslator.FromHtml("#FFFFFF"),
            Cursor = Cursors.Hand,
        };
        form.Controls.Add(inner);
        inner.Controls.Add(new Panel { Dock = DockStyle.Left, Width = S(5), BackColor = accent });

        var lblTitle = new Label
        {
            Text = header,
            ForeColor = accent,
            Font = new Font("Segoe UI", 9.5f, FontStyle.Bold),
            Location = new Point(S(14), S(10)),
            Size = new Size(w - S(52), S(22)),
            AutoEllipsis = true,
        };
        inner.Controls.Add(lblTitle);

        var btnClose = new Label
        {
            Text = "X",
            ForeColor = ColorTranslator.FromHtml("#64748B"),
            Font = new Font("Segoe UI", 9f, FontStyle.Bold),
            TextAlign = ContentAlignment.MiddleCenter,
            Location = new Point(w - S(32), S(8)),
            Size = new Size(S(22), S(22)),
            Cursor = Cursors.Hand,
        };
        btnClose.Click += (_, _) => CloseFloatingToast(key);
        inner.Controls.Add(btnClose);

        var lblSub = new Label
        {
            Text = subtitle,
            ForeColor = ColorTranslator.FromHtml("#0F172A"),
            Font = new Font("Segoe UI", 9f, FontStyle.Bold),
            Location = new Point(S(14), S(36)),
            Size = new Size(w - S(28), S(22)),
            AutoEllipsis = true,
        };
        inner.Controls.Add(lblSub);

        var lblBody = new Label
        {
            Text = body,
            ForeColor = ColorTranslator.FromHtml("#475569"),
            Font = new Font("Segoe UI", 8.2f),
            Location = new Point(S(14), S(62)),
            Size = new Size(w - S(28), S(22)),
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
        ApplyWin11RoundedCorners(form.Handle);
        try { SystemSounds.Asterisk.Play(); } catch { }
    }

    private void SendWindowsSystemToast(string title, string line1, string? line2)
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

                const string psScript = @"
$aumid = 'TellMe.Desktop'
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
$tpl = if ([string]::IsNullOrWhiteSpace($env:TELLME_T2)) { [Windows.UI.Notifications.ToastTemplateType]::ToastText02 } else { [Windows.UI.Notifications.ToastTemplateType]::ToastText04 }
$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent($tpl)
$texts = $xml.GetElementsByTagName('text')
$texts.Item(0).AppendChild($xml.CreateTextNode($env:TELLME_T0)) | Out-Null
$texts.Item(1).AppendChild($xml.CreateTextNode($env:TELLME_T1)) | Out-Null
if ($texts.Length -ge 3 -and -not [string]::IsNullOrWhiteSpace($env:TELLME_T2)) { $texts.Item(2).AppendChild($xml.CreateTextNode($env:TELLME_T2)) | Out-Null }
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
        _floatHoverTimer.Stop();
        _floatLeaveTimer.Stop();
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
        ExitThread();
    }
}
