using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Text.Json.Nodes;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace TellMeApp;

internal sealed class FlyoutForm : Form
{
    private const int DesiredLogicalWidth = 420;
    private const int DesiredLogicalHeight = 560;
    private const int HeaderLogicalHeight = 32;
    private const string WebView2DownloadUrl = "https://go.microsoft.com/fwlink/p/?LinkId=2124703";

    private TellMeConfig _config;
    private ThemePreference _theme;
    private CountsState _counts = new();
    private HubConnectionState _connState = HubConnectionState.Connecting;
    private bool _pinned;
    private bool _openedByHover;
    private bool _nextShowNoActivate;
    private bool _suppressAutoDismiss;
    private bool _pendingPairTab;
    private bool _webInitializing;
    private bool _webReady;
    private bool _webFailed;
    private bool _allowRealClose;
    private uint _dpi = 96;
    private uint _appliedFontDpi;
    private Rectangle _lastAnchorRect;
    private string _lastFallbackDetail = "";

    private readonly Panel _headerPanel;
    private readonly Panel _statusDotPanel;
    private readonly Label _statusLabel;
    private readonly FlowLayoutPanel _headerButtons;
    private readonly Button _pairBtn;
    private readonly Button _webBtn;
    private readonly Button _settingsBtn;
    private readonly Button _pinBtn;
    private readonly Button _closeBtn;
    private readonly Panel _bodyPanel;
    private readonly Panel _fallbackPanel;
    private readonly Label _fallbackTitleLabel;
    private readonly Label _fallbackCountsLabel;
    private readonly Label _fallbackDetailLabel;
    private readonly Button _fallbackDashboardBtn;
    private readonly Button _fallbackDownloadBtn;
    private readonly Button _fallbackRetryBtn;
    private Font? _statusFont;
    private Font? _headerBtnFont;
    private Font? _fallbackTitleFont;
    private Font? _fallbackBodyFont;
    private Font? _fallbackBtnFont;
    private readonly List<Font> _retiredFonts = new();
    private WebView2? _webView;

    public event Action? RequestOpenSettings;
    public event Action? RequestOpenDashboard;
    public event Action<bool>? PinnedChanged;
    public event Action<bool, Rectangle>? VisibilityChanged;

    public bool OpenedByHover => _openedByHover;
    public bool Pinned => _pinned;

    protected override bool ShowWithoutActivation => _nextShowNoActivate;

    protected override CreateParams CreateParams
    {
        get
        {
            var cp = base.CreateParams;
            cp.Style |= NativeMethods.WS_POPUP;
            // NEVER set WS_EX_NOACTIVATE here so WebView2 caret, typing, and Ctrl+C/V work cleanly
            cp.ExStyle |= NativeMethods.WS_EX_TOOLWINDOW | NativeMethods.WS_EX_TOPMOST;
            cp.ExStyle &= ~NativeMethods.WS_EX_APPWINDOW;
            return cp;
        }
    }

    public FlyoutForm(TellMeConfig config, UiPrefs prefs)
    {
        _config = config?.Clone() ?? new TellMeConfig();
        _theme = prefs?.Theme ?? ThemePreference.System;
        _pinned = prefs?.FlyoutPinned ?? false;

        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        StartPosition = FormStartPosition.Manual;
        AutoScaleMode = AutoScaleMode.None;
        TopMost = true;
        Padding = new Padding(1);
        Text = "TellMe";
        KeyPreview = true;

        _headerPanel = new Panel
        {
            Dock = DockStyle.Top,
            Height = HeaderLogicalHeight,
            Padding = new Padding(10, 0, 6, 0),
        };

        _statusDotPanel = new Panel
        {
            Width = 10,
            Height = 10,
            BackColor = Color.Transparent,
        };
        _statusDotPanel.Paint += OnStatusDotPaint;

        _statusLabel = new Label
        {
            AutoSize = true,
            Text = "TellMe",
            TextAlign = ContentAlignment.MiddleLeft,
        };

        _headerButtons = new FlowLayoutPanel
        {
            Dock = DockStyle.Right,
            FlowDirection = FlowDirection.LeftToRight,
            WrapContents = false,
            AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink,
            Margin = Padding.Empty,
            Padding = new Padding(0, 3, 0, 0),
            BackColor = Color.Transparent,
        };

        _pairBtn = CreateHeaderButton("手机", (_, _) => HandlePairButtonClick());
        _webBtn = CreateHeaderButton("网页版", (_, _) => RequestOpenDashboard?.Invoke());
        _settingsBtn = CreateHeaderButton("设置", (_, _) => RequestOpenSettings?.Invoke());
        _pinBtn = CreateHeaderButton("钉住", (_, _) => TogglePinFromHeader());
        _closeBtn = CreateHeaderButton("×", (_, _) => HideFlyout());

        _headerButtons.Controls.Add(_pairBtn);
        _headerButtons.Controls.Add(_webBtn);
        _headerButtons.Controls.Add(_settingsBtn);
        _headerButtons.Controls.Add(_pinBtn);
        _headerButtons.Controls.Add(_closeBtn);

        _headerPanel.Controls.Add(_statusLabel);
        _headerPanel.Controls.Add(_statusDotPanel);
        _headerPanel.Controls.Add(_headerButtons);
        _headerPanel.Resize += (_, _) => LayoutHeaderLeft();

        _bodyPanel = new Panel
        {
            Dock = DockStyle.Fill,
            Margin = Padding.Empty,
            Padding = Padding.Empty,
        };

        _fallbackPanel = new Panel
        {
            Dock = DockStyle.Fill,
            Padding = new Padding(20),
            Visible = false,
        };

        _fallbackTitleLabel = new Label
        {
            AutoSize = false,
            Dock = DockStyle.Top,
            Height = 32,
            Text = "正在加载 TellMe 面板…",
            TextAlign = ContentAlignment.MiddleLeft,
        };

        _fallbackCountsLabel = new Label
        {
            AutoSize = false,
            Dock = DockStyle.Top,
            Height = 44,
            Text = "",
            TextAlign = ContentAlignment.MiddleLeft,
        };

        _fallbackDetailLabel = new Label
        {
            AutoSize = false,
            Dock = DockStyle.Top,
            Height = 52,
            Text = "",
            TextAlign = ContentAlignment.TopLeft,
        };

        var fallbackActions = new FlowLayoutPanel
        {
            Dock = DockStyle.Top,
            AutoSize = true,
            FlowDirection = FlowDirection.TopDown,
            WrapContents = false,
            Padding = new Padding(0, 8, 0, 0),
        };

        _fallbackDashboardBtn = CreateFallbackButton("打开完整看板", (_, _) => RequestOpenDashboard?.Invoke());
        _fallbackDownloadBtn = CreateFallbackButton("下载 WebView2 Runtime", (_, _) => SessionFormatters.OpenSafeHttpUrl(WebView2DownloadUrl));
        _fallbackRetryBtn = CreateFallbackButton("刷新重试", (_, _) => RetryWebViewInitialization());

        fallbackActions.Controls.Add(_fallbackDashboardBtn);
        fallbackActions.Controls.Add(_fallbackDownloadBtn);
        fallbackActions.Controls.Add(_fallbackRetryBtn);

        _fallbackPanel.Controls.Add(fallbackActions);
        _fallbackPanel.Controls.Add(_fallbackDetailLabel);
        _fallbackPanel.Controls.Add(_fallbackCountsLabel);
        _fallbackPanel.Controls.Add(_fallbackTitleLabel);

        _bodyPanel.Controls.Add(_fallbackPanel);
        Controls.Add(_bodyPanel);
        Controls.Add(_headerPanel);

        ApplyThemeVisuals();
        UpdateHeaderStatusText();
        UpdateFallbackCountsText();
        UpdatePinButtonVisual();
    }

    public void ShowAnchored(Rectangle anchorRect, Rectangle workArea, bool openedByHover, bool pinned)
    {
        if (IsDisposed) return;

        _lastAnchorRect = anchorRect;
        _openedByHover = openedByHover;
        _pinned = pinned;
        UpdatePinButtonVisual();

        var screen = Screen.FromRectangle(anchorRect);
        var targetDpi = EstimateDpi(screen);
        if (targetDpi != _dpi)
        {
            _dpi = targetDpi;
            ApplyDpiLayout();
        }

        var desired = new Size(ScalePx(DesiredLogicalWidth), ScalePx(DesiredLogicalHeight));
        var bounds = FlyoutPlacementSolver.ComputeBounds(anchorRect, workArea, desired);

        if (!IsHandleCreated)
        {
            CreateControl();
            CreateHandle();
        }

        _suppressAutoDismiss = true;
        try
        {
            if (openedByHover)
            {
                _nextShowNoActivate = true;
                Bounds = bounds;
                if (!Visible)
                {
                    Show();
                }
                NativeMethods.SetWindowPos(
                    Handle,
                    NativeMethods.HWND_TOPMOST,
                    bounds.X,
                    bounds.Y,
                    bounds.Width,
                    bounds.Height,
                    NativeMethods.SWP_NOACTIVATE | NativeMethods.SWP_SHOWWINDOW);
                _nextShowNoActivate = false;
            }
            else
            {
                _nextShowNoActivate = false;
                Bounds = bounds;
                if (!Visible)
                {
                    Show();
                }
                NativeMethods.SetWindowPos(
                    Handle,
                    NativeMethods.HWND_TOPMOST,
                    bounds.X,
                    bounds.Y,
                    bounds.Width,
                    bounds.Height,
                    NativeMethods.SWP_SHOWWINDOW);
                Activate();
            }
        }
        finally
        {
            _suppressAutoDismiss = false;
        }

        var handleDpi = NativeMethods.SafeGetDpiForWindow(Handle);
        if (handleDpi >= 72 && handleDpi != _dpi)
        {
            _dpi = handleDpi;
            ApplyDpiLayout();
        }

        ApplyRoundedCorners();
        LayoutHeaderLeft();
        VisibilityChanged?.Invoke(true, Bounds);

        if (!_webReady && !_webInitializing && !_webFailed)
        {
            _ = EnsureWebViewInitializedAsync();
        }
        else if (_webReady && _pendingPairTab)
        {
            _ = TriggerPairViewScriptAsync();
        }
    }

    public void HideFlyout()
    {
        if (IsDisposed || !Visible) return;
        _openedByHover = false;
        Hide();
        VisibilityChanged?.Invoke(false, Rectangle.Empty);
    }

    public void HideIfHoverOwned()
    {
        if (IsDisposed || !Visible) return;
        if (_openedByHover && !_pinned)
        {
            HideFlyout();
        }
    }

    public void SetPinned(bool pinned)
    {
        if (IsDisposed) return;
        if (_pinned == pinned) return;
        _pinned = pinned;
        if (_pinned)
        {
            _openedByHover = false;
        }
        UpdatePinButtonVisual();
        PinnedChanged?.Invoke(_pinned);
    }

    public void ApplyTheme(ThemePreference theme)
    {
        if (IsDisposed) return;
        _theme = theme;
        ApplyThemeVisuals();
        ApplyRoundedCorners();

        if (_webView is not null)
        {
            _webView.DefaultBackgroundColor = GetWebBackgroundColor();
        }

        if (_webReady && _webView?.CoreWebView2 is not null)
        {
            var mode = Palette.ResolveIsLight(_theme) ? "light" : "dark";
            _ = SafeExecuteScriptAsync($"window.__tellmeSetTheme && window.__tellmeSetTheme('{mode}')");
        }
    }

    public void ReconfigureHub(TellMeConfig config)
    {
        if (IsDisposed || config is null) return;
        var next = config.Clone();
        next.HubUrl = TellMeConfig.NormalizeHubUrl(next.HubUrl);
        next.Token = (next.Token ?? "").Trim();

        var changed = !string.Equals(_config.HubUrl, next.HubUrl, StringComparison.OrdinalIgnoreCase)
            || !string.Equals(_config.Token, next.Token, StringComparison.Ordinal);
        _config = next;

        if (!changed) return;
        _webReady = false;

        if (_webView?.CoreWebView2 is not null)
        {
            try
            {
                _webView.CoreWebView2.Navigate(BuildDashboardUrl(includePairTab: _pendingPairTab));
            }
            catch { }
        }
    }

    public void ApplyState(CountsState counts, HubConnectionState connState)
    {
        if (IsDisposed) return;
        _counts = counts?.Clone() ?? new CountsState();
        _connState = connState;
        UpdateHeaderStatusText();
        UpdateFallbackCountsText();
        _statusDotPanel.Invalidate();
    }

    public void OpenPairTab(Rectangle anchorRect, Rectangle workArea)
    {
        if (IsDisposed) return;
        _pendingPairTab = true;
        ShowAnchored(anchorRect, workArea, openedByHover: false, pinned: _pinned);
        if (_webReady && _webView?.CoreWebView2 is not null)
        {
            _ = TriggerPairViewScriptAsync();
        }
    }

    public bool IsPointerInsideWidgetOrFlyout(Rectangle widgetRect, int inflatePx = 14)
    {
        var pt = Cursor.Position;
        if (widgetRect.Width > 0 && widgetRect.Height > 0)
        {
            var wInflated = widgetRect;
            wInflated.Inflate(inflatePx, inflatePx);
            if (wInflated.Contains(pt)) return true;
        }
        if (Visible)
        {
            var fInflated = Bounds;
            fInflated.Inflate(inflatePx, inflatePx);
            if (fInflated.Contains(pt)) return true;
        }
        return false;
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        _dpi = NativeMethods.SafeGetDpiForWindow(Handle);
        ApplyDpiLayout();
        ApplyRoundedCorners();
    }

    protected override void OnDeactivate(EventArgs e)
    {
        base.OnDeactivate(e);
        if (IsDisposed || !Visible || _pinned || _suppressAutoDismiss) return;

        // Ignore deactivation when user is clicking directly on the anchor widget itself
        if (_lastAnchorRect.Width > 0 && _lastAnchorRect.Height > 0)
        {
            var anchorHit = _lastAnchorRect;
            anchorHit.Inflate(2, 2);
            if (anchorHit.Contains(Cursor.Position)) return;
        }

        HideFlyout();
    }

    protected override bool ProcessCmdKey(ref Message msg, Keys keyData)
    {
        if (keyData == Keys.Escape && !_pinned)
        {
            HideFlyout();
            return true;
        }
        return base.ProcessCmdKey(ref msg, keyData);
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        if (!_allowRealClose && e.CloseReason == CloseReason.UserClosing)
        {
            e.Cancel = true;
            HideFlyout();
            return;
        }
        base.OnFormClosing(e);
    }

    private async Task EnsureWebViewInitializedAsync()
    {
        if (IsDisposed || _webInitializing || _webReady) return;
        if (_webView?.CoreWebView2 is not null)
        {
            try
            {
                _webFailed = false;
                _webView.DefaultBackgroundColor = GetWebBackgroundColor();
                _webView.Visible = true;
                _fallbackPanel.Visible = false;
                _webView.BringToFront();
                _webView.CoreWebView2.Navigate(BuildDashboardUrl(includePairTab: _pendingPairTab));
                return;
            }
            catch { }
        }
        _webInitializing = true;
        _webFailed = false;
        ShowFallback("正在加载 TellMe 面板…", showDownload: false, showRetry: false, detail: "");

        try
        {
            if (_webView is null)
            {
                _webView = new WebView2
                {
                    Dock = DockStyle.Fill,
                    DefaultBackgroundColor = GetWebBackgroundColor(),
                };
                _bodyPanel.Controls.Add(_webView);
                _webView.Visible = false;
            }
            else
            {
                _webView.DefaultBackgroundColor = GetWebBackgroundColor();
            }

            var userDataDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "TellMe",
                "WebView2");
            Directory.CreateDirectory(userDataDir);

            var env = await CoreWebView2Environment.CreateAsync(userDataFolder: userDataDir);
            if (IsDisposed) return;

            await _webView.EnsureCoreWebView2Async(env);
            if (IsDisposed || _webView.CoreWebView2 is null) return;

            var core = _webView.CoreWebView2;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.IsZoomControlEnabled = false;
            core.Settings.AreDevToolsEnabled = false;

            core.WebMessageReceived -= OnWebMessageReceived;
            core.WebMessageReceived += OnWebMessageReceived;
            core.NavigationCompleted -= OnNavigationCompleted;
            core.NavigationCompleted += OnNavigationCompleted;
            core.NewWindowRequested -= OnNewWindowRequested;
            core.NewWindowRequested += OnNewWindowRequested;

            _webView.Visible = true;
            _fallbackPanel.Visible = false;
            _webView.BringToFront();

            core.Navigate(BuildDashboardUrl(includePairTab: _pendingPairTab));
        }
        catch (WebView2RuntimeNotFoundException)
        {
            _webFailed = true;
            _lastFallbackDetail = "系统未安装 Microsoft Edge WebView2 Runtime。\n安装后点击「刷新重试」，或直接使用网页版看板。";
            ShowFallback("需要 WebView2 运行时", showDownload: true, showRetry: true, detail: _lastFallbackDetail);
        }
        catch (Exception ex)
        {
            _webFailed = true;
            _lastFallbackDetail = $"内嵌面板初始化失败：{ex.Message}";
            ShowFallback("无法加载内嵌面板", showDownload: true, showRetry: true, detail: _lastFallbackDetail);
        }
        finally
        {
            _webInitializing = false;
        }
    }

    private void RetryWebViewInitialization()
    {
        if (IsDisposed) return;
        _webFailed = false;
        _webReady = false;
        if (_webView?.CoreWebView2 is not null)
        {
            try
            {
                _webView.Visible = true;
                _fallbackPanel.Visible = false;
                _webView.BringToFront();
                _webView.CoreWebView2.Navigate(BuildDashboardUrl(includePairTab: _pendingPairTab));
                return;
            }
            catch { }
        }
        _ = EnsureWebViewInitializedAsync();
    }

    private void OnNavigationCompleted(object? sender, CoreWebView2NavigationCompletedEventArgs e)
    {
        if (IsDisposed) return;
        if (!e.IsSuccess)
        {
            _webReady = false;
            _lastFallbackDetail = $"无法连接 Hub（{_config.HubUrl}）。请确认服务正在运行后重试。";
            ShowFallback("连接面板失败", showDownload: false, showRetry: true, detail: _lastFallbackDetail);
            return;
        }

        _webReady = true;
        _fallbackPanel.Visible = false;
        if (_webView is not null)
        {
            _webView.Visible = true;
            _webView.BringToFront();
        }

        var mode = Palette.ResolveIsLight(_theme) ? "light" : "dark";
        _ = SafeExecuteScriptAsync($"window.__tellmeSetTheme && window.__tellmeSetTheme('{mode}')");

        if (_pendingPairTab)
        {
            _ = TriggerPairViewScriptAsync();
        }
    }

    private void OnWebMessageReceived(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        if (IsDisposed) return;
        try
        {
            var rawJson = e.WebMessageAsJson;
            if (string.IsNullOrWhiteSpace(rawJson)) return;

            var node = JsonNode.Parse(rawJson);
            if (node is JsonValue val && val.TryGetValue<string>(out var innerJson) && !string.IsNullOrWhiteSpace(innerJson))
            {
                node = JsonNode.Parse(innerJson);
            }
            if (node is JsonObject obj)
            {
                var action = obj["action"]?.GetValue<string>();
                if (string.Equals(action, "closePopover", StringComparison.Ordinal))
                {
                    if (!_pinned)
                    {
                        HideFlyout();
                    }
                }
            }
        }
        catch { }
    }

    private void OnNewWindowRequested(object? sender, CoreWebView2NewWindowRequestedEventArgs e)
    {
        e.Handled = true;
        SessionFormatters.OpenSafeHttpUrl(e.Uri);
    }

    private async Task TriggerPairViewScriptAsync()
    {
        if (_webView?.CoreWebView2 is null || !_webReady) return;
        _pendingPairTab = false;
        await SafeExecuteScriptAsync("window.__tellmeSetView && window.__tellmeSetView('pair')");
    }

    private async Task SafeExecuteScriptAsync(string script)
    {
        try
        {
            if (!IsDisposed && _webView?.CoreWebView2 is not null)
            {
                await _webView.CoreWebView2.ExecuteScriptAsync(script);
            }
        }
        catch { }
    }

    private string BuildDashboardUrl(bool includePairTab)
    {
        var query = new Dictionary<string, string>
        {
            ["mode"] = "menubar",
            ["theme"] = Palette.ResolveIsLight(_theme) ? "light" : "dark",
        };
        if (includePairTab)
        {
            query["tab"] = "pair";
        }
        return _config.BuildUrl("/", query);
    }

    private void HandlePairButtonClick()
    {
        _pendingPairTab = true;
        if (_webReady && _webView?.CoreWebView2 is not null)
        {
            _ = TriggerPairViewScriptAsync();
        }
        else if (!_webInitializing && !_webFailed)
        {
            _ = EnsureWebViewInitializedAsync();
        }
        else if (_webFailed)
        {
            RequestOpenDashboard?.Invoke();
        }
    }

    private void TogglePinFromHeader()
    {
        SetPinned(!_pinned);
    }

    private void ShowFallback(string title, bool showDownload, bool showRetry, string detail)
    {
        if (IsDisposed) return;
        _fallbackTitleLabel.Text = title;
        _fallbackDetailLabel.Text = detail;
        _fallbackDownloadBtn.Visible = showDownload;
        _fallbackRetryBtn.Visible = showRetry;
        UpdateFallbackCountsText();
        if (_webView is not null) _webView.Visible = false;
        _fallbackPanel.Visible = true;
        _fallbackPanel.BringToFront();
    }

    private void UpdateFallbackCountsText()
    {
        if (IsDisposed) return;
        _fallbackCountsLabel.Text =
            $"待确认 {_counts.WaitingInput}   已完成 {_counts.CompletedUnread}   异常 {_counts.ErrorUnread}   进行中 {_counts.Running}   空闲 {_counts.ReadIdle}";
    }

    private void UpdateHeaderStatusText()
    {
        if (IsDisposed) return;
        _statusLabel.Text = _connState switch
        {
            HubConnectionState.Unauthorized => "鉴权失败",
            HubConnectionState.Disconnected => "重连中",
            HubConnectionState.Connecting => "连接中",
            _ => "TellMe",
        };
    }

    private void UpdatePinButtonVisual()
    {
        if (IsDisposed) return;
        var isLight = Palette.ResolveIsLight(_theme);
        _pinBtn.Text = _pinned ? "已钉住" : "钉住";
        if (_pinned)
        {
            var accent = isLight ? Palette.Light.Accent : Palette.Dark.Accent;
            _pinBtn.ForeColor = accent;
            _pinBtn.FlatAppearance.BorderColor = Color.FromArgb(90, accent);
            _pinBtn.FlatAppearance.BorderSize = 1;
        }
        else
        {
            _pinBtn.ForeColor = isLight ? Palette.Light.TextMuted : Palette.Dark.TextMuted;
            _pinBtn.FlatAppearance.BorderSize = 0;
        }
    }

    private void ApplyThemeVisuals()
    {
        var isLight = Palette.ResolveIsLight(_theme);
        var bg = GetWebBackgroundColor();
        var headerBg = isLight ? Color.FromArgb(255, 240, 240, 244) : Color.FromArgb(255, 36, 36, 38);
        var border = isLight ? Color.FromArgb(255, 214, 214, 220) : Color.FromArgb(255, 62, 62, 66);
        var textPrimary = isLight ? Palette.Light.TextPrimary : Palette.Dark.TextPrimary;
        var textMuted = isLight ? Palette.Light.TextMuted : Palette.Dark.TextMuted;
        var hoverBg = isLight ? Color.FromArgb(255, 225, 225, 232) : Color.FromArgb(255, 56, 56, 60);
        var btnBg = isLight ? Color.FromArgb(255, 232, 232, 238) : Color.FromArgb(255, 50, 50, 54);

        BackColor = border;
        _headerPanel.BackColor = headerBg;
        _bodyPanel.BackColor = bg;
        _fallbackPanel.BackColor = bg;

        _statusLabel.ForeColor = textPrimary;
        _fallbackTitleLabel.ForeColor = textPrimary;
        _fallbackCountsLabel.ForeColor = textPrimary;
        _fallbackDetailLabel.ForeColor = textMuted;

        foreach (var btn in new[] { _pairBtn, _webBtn, _settingsBtn, _pinBtn, _closeBtn })
        {
            btn.BackColor = headerBg;
            btn.ForeColor = textMuted;
            btn.FlatAppearance.MouseOverBackColor = hoverBg;
            btn.FlatAppearance.MouseDownBackColor = border;
        }
        foreach (var btn in new[] { _fallbackDashboardBtn, _fallbackDownloadBtn, _fallbackRetryBtn })
        {
            btn.BackColor = btnBg;
            btn.ForeColor = textPrimary;
            btn.FlatAppearance.BorderColor = border;
            btn.FlatAppearance.MouseOverBackColor = hoverBg;
        }

        UpdatePinButtonVisual();
        _statusDotPanel.Invalidate();
    }

    private void ApplyDpiLayout()
    {
        _headerPanel.Height = ScalePx(HeaderLogicalHeight);
        _headerPanel.Padding = new Padding(ScalePx(10), 0, ScalePx(6), 0);
        _headerButtons.Padding = new Padding(0, ScalePx(4), 0, 0);

        var dotSize = ScalePx(9);
        _statusDotPanel.Size = new Size(dotSize, dotSize);

        // Recreate fonts ONLY when DPI actually changed — in net48 Control.set_Font skips
        // replacement when oldFont.Equals(newFont) is true, so eagerly disposing oldFont
        // leaves controls holding a disposed Font (nativeFont == 0) causing ArgumentException
        // in MeasureString / OnPaint / Font.get_SizeInPoints().
        if (_appliedFontDpi != _dpi || _statusFont is null || _headerBtnFont is null)
        {
            var headerFontPx = Math.Max(11f, 9f * (96f / 72f) * (_dpi / 96f));
            var btnFontPx = Math.Max(10.5f, 8.5f * (96f / 72f) * (_dpi / 96f));
            var titleFontPx = Math.Max(14f, 11.5f * (96f / 72f) * (_dpi / 96f));
            var bodyFontPx = Math.Max(11.5f, 9.2f * (96f / 72f) * (_dpi / 96f));

            try
            {
                var nextStatus = new Font("Segoe UI", headerFontPx, FontStyle.Bold, GraphicsUnit.Pixel);
                var nextHeaderBtn = new Font("Segoe UI", btnFontPx, FontStyle.Regular, GraphicsUnit.Pixel);
                var nextFallbackTitle = new Font("Segoe UI", titleFontPx, FontStyle.Bold, GraphicsUnit.Pixel);
                var nextFallbackBody = new Font("Segoe UI", bodyFontPx, FontStyle.Regular, GraphicsUnit.Pixel);
                var nextFallbackBtn = new Font("Segoe UI", bodyFontPx, FontStyle.Regular, GraphicsUnit.Pixel);

                RetireFont(_statusFont);
                RetireFont(_headerBtnFont);
                RetireFont(_fallbackTitleFont);
                RetireFont(_fallbackBodyFont);
                RetireFont(_fallbackBtnFont);

                _statusFont = nextStatus;
                _headerBtnFont = nextHeaderBtn;
                _fallbackTitleFont = nextFallbackTitle;
                _fallbackBodyFont = nextFallbackBody;
                _fallbackBtnFont = nextFallbackBtn;

                _statusLabel.Font = _statusFont;
                foreach (var btn in new[] { _pairBtn, _webBtn, _settingsBtn, _pinBtn, _closeBtn })
                {
                    btn.Font = _headerBtnFont;
                }
                _fallbackTitleLabel.Font = _fallbackTitleFont;
                _fallbackCountsLabel.Font = _fallbackBodyFont;
                _fallbackDetailLabel.Font = _fallbackBodyFont;
                foreach (var btn in new[] { _fallbackDashboardBtn, _fallbackDownloadBtn, _fallbackRetryBtn })
                {
                    btn.Font = _fallbackBtnFont;
                }
                _appliedFontDpi = _dpi;
            }
            catch { }
        }

        foreach (var btn in new[] { _pairBtn, _webBtn, _settingsBtn, _pinBtn, _closeBtn })
        {
            btn.Height = ScalePx(24);
            btn.Padding = new Padding(ScalePx(5), 0, ScalePx(5), 0);
            btn.Margin = new Padding(ScalePx(2), 0, 0, 0);
        }
        _closeBtn.AutoSize = false;
        _closeBtn.Width = ScalePx(26);
        _closeBtn.Padding = Padding.Empty;
        foreach (var btn in new[] { _fallbackDashboardBtn, _fallbackDownloadBtn, _fallbackRetryBtn })
        {
            btn.Size = new Size(ScalePx(200), ScalePx(32));
            btn.Margin = new Padding(0, 0, 0, ScalePx(8));
        }

        _fallbackPanel.Padding = new Padding(ScalePx(20));
        _fallbackTitleLabel.Height = ScalePx(32);
        _fallbackCountsLabel.Height = ScalePx(44);
        _fallbackDetailLabel.Height = ScalePx(56);

        LayoutHeaderLeft();
    }

    private void RetireFont(Font? font)
    {
        if (font is not null) _retiredFonts.Add(font);
    }

    private void LayoutHeaderLeft()
    {
        var cy = _headerPanel.Height / 2;
        _statusDotPanel.Location = new Point(ScalePx(10), cy - _statusDotPanel.Height / 2);
        _statusLabel.Location = new Point(_statusDotPanel.Right + ScalePx(6), cy - _statusLabel.Height / 2);
    }

    private void OnStatusDotPaint(object? sender, PaintEventArgs e)
    {
        e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
        var rect = new RectangleF(0.5f, 0.5f, _statusDotPanel.Width - 1.5f, _statusDotPanel.Height - 1.5f);
        if (_connState == HubConnectionState.Connected)
        {
            using var brush = new SolidBrush(Palette.ColorForPriority(_counts.TopPriority));
            e.Graphics.FillEllipse(brush, rect);
        }
        else
        {
            var color = _connState == HubConnectionState.Unauthorized ? Palette.Error : Palette.Idle;
            using var pen = new Pen(color, Math.Max(1.4f, ScalePx(1) * 1.4f));
            e.Graphics.DrawEllipse(pen, rect);
        }
    }

    private void ApplyRoundedCorners()
    {
        if (!IsHandleCreated) return;
        var isLight = Palette.ResolveIsLight(_theme);
        // COLORREF is 0x00BBGGRR
        var borderColorRef = isLight ? 0x00DCD6D6 : 0x00423E3E;
        NativeMethods.ApplyWin11RoundedCorners(Handle, borderColorRef);
    }

    private Color GetWebBackgroundColor()
    {
        return Palette.ResolveIsLight(_theme)
            ? Color.FromArgb(255, 245, 245, 247) // #F5F5F7
            : Color.FromArgb(255, 28, 28, 30);   // #1C1C1E
    }

    private Button CreateHeaderButton(string text, EventHandler onClick)
    {
        var btn = new Button
        {
            Text = text,
            AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink,
            FlatStyle = FlatStyle.Flat,
            TabStop = false,
            Cursor = Cursors.Hand,
            Height = 24,
            Margin = new Padding(2, 0, 0, 0),
            Padding = new Padding(5, 0, 5, 0),
        };
        btn.FlatAppearance.BorderSize = 0;
        btn.Click += onClick;
        return btn;
    }

    private static Button CreateFallbackButton(string text, EventHandler onClick)
    {
        var btn = new Button
        {
            Text = text,
            FlatStyle = FlatStyle.Flat,
            TabStop = true,
            Cursor = Cursors.Hand,
            Size = new Size(200, 32),
            Margin = new Padding(0, 0, 0, 8),
        };
        btn.FlatAppearance.BorderSize = 1;
        btn.Click += onClick;
        return btn;
    }

    private uint EstimateDpi(Screen screen)
    {
        if (IsHandleCreated && string.Equals(Screen.FromHandle(Handle).DeviceName, screen.DeviceName, StringComparison.OrdinalIgnoreCase))
        {
            return NativeMethods.SafeGetDpiForWindow(Handle);
        }
        var tray = NativeMethods.FindWindow("Shell_TrayWnd", null);
        if (tray != IntPtr.Zero)
        {
            var trayDpi = NativeMethods.SafeGetDpiForWindow(tray);
            if (trayDpi >= 72) return trayDpi;
        }
        return _dpi >= 72 ? _dpi : 96;
    }

    private int ScalePx(int logical) => Math.Max(1, (int)Math.Round(logical * (_dpi / 96.0)));

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            _allowRealClose = true;
            if (_webView is not null)
            {
                try
                {
                    if (_webView.CoreWebView2 is not null)
                    {
                        _webView.CoreWebView2.WebMessageReceived -= OnWebMessageReceived;
                        _webView.CoreWebView2.NavigationCompleted -= OnNavigationCompleted;
                        _webView.CoreWebView2.NewWindowRequested -= OnNewWindowRequested;
                    }
                }
                catch { }
                try { _webView.Dispose(); } catch { }
                _webView = null;
            }
        }
        base.Dispose(disposing);
        if (disposing)
        {
            _statusFont?.Dispose();
            _headerBtnFont?.Dispose();
            _fallbackTitleFont?.Dispose();
            _fallbackBodyFont?.Dispose();
            _fallbackBtnFont?.Dispose();
            _statusFont = null;
            _headerBtnFont = null;
            _fallbackTitleFont = null;
            _fallbackBodyFont = null;
            _fallbackBtnFont = null;
            foreach (var rf in _retiredFonts)
            {
                try { rf.Dispose(); } catch { }
            }
            _retiredFonts.Clear();
        }
    }
}
