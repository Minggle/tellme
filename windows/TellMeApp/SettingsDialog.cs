using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Text;
using System.Windows.Forms;

namespace TellMeApp;

internal sealed class SettingsDiagnostics
{
    public DisplayMode EffectiveMode { get; set; }
    public DensityPreset EffectiveDensity { get; set; }
    public string FallbackReason { get; set; } = "";
    public TaskbarSnapshot Snapshot { get; set; } = new();
    public uint Dpi { get; set; } = 96;
}

internal sealed class SettingsDialogActions
{
    public Action? SendTestToast { get; set; }
    public Action? RequestExitForUpdate { get; set; }
}

internal sealed class SettingsDialog : Form
{
    private const int DwmwaUseImmersiveDarkMode = 20;

    private readonly UiPrefs _initialPrefs;
    private readonly TellMeConfig _initialConfig;
    private readonly UpdateSettings _initialUpdate;
    private readonly bool _initialAutoStart;
    private readonly bool _initialMuted;
    private readonly SettingsDiagnostics _diagnostics;
    private readonly SettingsDialogActions _actions;

    private readonly ThemeTokens _tokens;
    private readonly Color _bg;
    private readonly Color _cardBg;
    private readonly Color _inputBg;
    private readonly Color _border;
    private readonly Color _accent;
    private readonly float _scale;
    private readonly Font _baseFont;
    private readonly Font _boldFont;
    private readonly Font _monoFont;

    private readonly Button[] _tabButtons = new Button[4];
    private readonly Panel[] _tabPages = new Panel[4];
    private int _activeTab;

    // Tab 0: 外观与显示
    private readonly ComboBox _cmbMode;
    private readonly ComboBox _cmbTheme;
    private readonly ComboBox _cmbDensity;
    private readonly ComboBox _cmbAnchor;
    private readonly CheckBox _chkHoverEnabled;
    private readonly NumericUpDown _numHoverDelay;
    private readonly CheckBox _chkFullscreenHide;
    private readonly CheckBox _chkBreathPulse;
    private readonly TrackBar _trkOpacity;
    private readonly Label _lblOpacityVal;
    private readonly CheckBox _chkEdgeSnap;
    private readonly CheckBox _chkAutoCollapse;
    private readonly CheckBox _chkClickThrough;
    private readonly Label _lblResetHint;

    // Tab 1: 通知与行为
    private readonly CheckBox _chkAutoStart;
    private readonly CheckBox _chkMuted;
    private readonly ComboBox _cmbClickAction;

    // Tab 2: 连接与更新
    private readonly TextBox _txtHubUrl;
    private readonly TextBox _txtToken;
    private readonly TextBox _txtProxy;
    private readonly TextBox _txtGithubToken;

    // Tab 3: 高级与诊断
    private readonly TextBox _txtDiag;
    private readonly Label _lblDiagStatus;
    private readonly Button _btnInstallAdapters;

    // Footer
    private readonly Label _lblValidationError;

    private bool _resetFloatingRequested;

    public UiPrefs UpdatedPrefs { get; private set; }
    public TellMeConfig UpdatedConfig { get; private set; }
    public UpdateSettings UpdatedUpdateSettings { get; private set; }
    public bool UpdatedAutoStart { get; private set; }
    public bool UpdatedMuted { get; private set; }
    public bool ResetFloatingRequested => _resetFloatingRequested;

    protected override CreateParams CreateParams
    {
        get
        {
            var cp = base.CreateParams;
            // Ensure normal Alt+Tab taskbar window so user can switch away to copy tokens/proxy URLs.
            cp.ExStyle |= NativeMethods.WS_EX_APPWINDOW;
            cp.ExStyle &= ~NativeMethods.WS_EX_TOOLWINDOW;
            return cp;
        }
    }

    public SettingsDialog(
        UiPrefs currentPrefs,
        TellMeConfig currentConfig,
        UpdateSettings currentUpdateSettings,
        bool currentAutoStart,
        bool currentMuted,
        SettingsDiagnostics diagnostics,
        SettingsDialogActions actions)
    {
        _initialPrefs = ClonePrefs(currentPrefs);
        _initialConfig = currentConfig.Clone();
        _initialUpdate = new UpdateSettings
        {
            ProxyUrl = currentUpdateSettings.ProxyUrl ?? "",
            GithubToken = currentUpdateSettings.GithubToken ?? "",
        };
        _initialAutoStart = currentAutoStart;
        _initialMuted = currentMuted;
        _diagnostics = diagnostics ?? new SettingsDiagnostics();
        _actions = actions ?? new SettingsDialogActions();

        UpdatedPrefs = ClonePrefs(_initialPrefs);
        UpdatedConfig = _initialConfig.Clone();
        UpdatedUpdateSettings = new UpdateSettings { ProxyUrl = _initialUpdate.ProxyUrl, GithubToken = _initialUpdate.GithubToken };
        UpdatedAutoStart = _initialAutoStart;
        UpdatedMuted = _initialMuted;

        _tokens = Palette.ResolveTokens(_initialPrefs.Theme);
        var backdrop = _tokens.IsLight ? Color.White : Color.FromArgb(26, 26, 30);
        _bg = _tokens.IsLight ? Color.FromArgb(247, 248, 250) : Color.FromArgb(26, 27, 31);
        _cardBg = _tokens.IsLight ? Color.White : Color.FromArgb(35, 37, 43);
        _inputBg = _tokens.IsLight ? Color.White : Color.FromArgb(44, 46, 54);
        _border = ContextMenuBuilder.BlendOpaque(_tokens.SurfaceBorder, backdrop);
        _accent = _tokens.Accent;

        var dpi = _diagnostics.Dpi >= 72 ? _diagnostics.Dpi : 96u;
        _scale = dpi / 96f;

        _baseFont = new Font("Microsoft YaHei UI", 9.25f, FontStyle.Regular, GraphicsUnit.Point);
        _boldFont = new Font("Microsoft YaHei UI", 9.25f, FontStyle.Bold, GraphicsUnit.Point);
        _monoFont = new Font("Consolas", 8.5f, FontStyle.Regular, GraphicsUnit.Point);

        Text = "TellMe 设置";
        AutoScaleMode = AutoScaleMode.None;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        StartPosition = FormStartPosition.CenterScreen;
        MaximizeBox = false;
        MinimizeBox = false;
        ShowInTaskbar = true;
        TopMost = false;
        BackColor = _bg;
        ForeColor = _tokens.TextPrimary;
        Font = _baseFont;
        ClientSize = new Size(S(560), S(628));

        try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }

        HandleCreated += (_, _) => ApplyDarkTitleBarIfNeeded(Handle, !_tokens.IsLight);

        // Top nav bar
        var navPanel = new Panel
        {
            Dock = DockStyle.Top,
            Height = S(48),
            BackColor = _cardBg,
            Padding = new Padding(S(16), S(8), S(16), S(8)),
        };
        var navDivider = new Panel
        {
            Dock = DockStyle.Bottom,
            Height = 1,
            BackColor = _border,
        };
        var navFlow = new TableLayoutPanel
        {
            Dock = DockStyle.Fill,
            ColumnCount = 4,
            RowCount = 1,
            BackColor = _cardBg,
            Margin = new Padding(0),
            Padding = new Padding(0),
        };
        string[] tabNames = { "外观与显示", "通知与行为", "连接与更新", "高级与诊断" };
        for (int i = 0; i < 4; i++)
        {
            navFlow.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 25f));
            var idx = i;
            var btn = new Button
            {
                Text = tabNames[i],
                Dock = DockStyle.Fill,
                FlatStyle = FlatStyle.Flat,
                Font = _boldFont,
                Margin = new Padding(i == 0 ? 0 : S(4), 0, i == 3 ? 0 : S(4), 0),
                Cursor = Cursors.Hand,
                TabStop = true,
            };
            btn.FlatAppearance.BorderSize = 1;
            btn.Click += (_, _) => SwitchTab(idx);
            _tabButtons[i] = btn;
            navFlow.Controls.Add(btn, i, 0);
        }
        navPanel.Controls.Add(navFlow);
        navPanel.Controls.Add(navDivider);

        // Bottom footer
        var footer = new Panel
        {
            Dock = DockStyle.Bottom,
            Height = S(58),
            BackColor = _cardBg,
            Padding = new Padding(S(20), S(10), S(20), S(10)),
        };
        var footerDivider = new Panel
        {
            Dock = DockStyle.Top,
            Height = 1,
            BackColor = _border,
        };
        var footerTable = new TableLayoutPanel
        {
            Dock = DockStyle.Fill,
            ColumnCount = 3,
            RowCount = 1,
            BackColor = _cardBg,
            Margin = new Padding(0),
            Padding = new Padding(0, S(2), 0, 0),
        };
        footerTable.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
        footerTable.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        footerTable.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));

        _lblValidationError = new Label
        {
            Text = "",
            ForeColor = Palette.Error,
            AutoSize = true,
            Anchor = AnchorStyles.Left,
            Margin = new Padding(0, S(6), S(8), 0),
        };
        var btnSave = CreatePrimaryButton("保存", S(92), S(32));
        btnSave.Margin = new Padding(0, 0, S(8), 0);
        btnSave.Click += (_, _) => OnSaveClicked();

        var btnCancel = CreateSecondaryButton("取消", S(84), S(32));
        btnCancel.DialogResult = DialogResult.Cancel;
        btnCancel.Margin = new Padding(0);

        footerTable.Controls.Add(_lblValidationError, 0, 0);
        footerTable.Controls.Add(btnSave, 1, 0);
        footerTable.Controls.Add(btnCancel, 2, 0);
        footer.Controls.Add(footerTable);
        footer.Controls.Add(footerDivider);

        // Body host
        var bodyHost = new Panel
        {
            Dock = DockStyle.Fill,
            BackColor = _bg,
            Padding = new Padding(S(18), S(14), S(18), S(10)),
        };

        // ── Tab 0: 外观与显示 ──────────────────────────────────
        var page0 = CreateScrollPage();
        var cardDisplay = CreateCard(S(500));
        var tblDisplay = CreateKeyValueTable(2, 6);
        tblDisplay.Controls.Add(CreateKeyLabel("显示模式"), 0, 0);
        _cmbMode = CreateCombo(new[] { "任务栏紧凑条", "桌面悬浮胶囊", "仅系统托盘" }, ModeToIndex(_initialPrefs.Mode));
        tblDisplay.Controls.Add(_cmbMode, 1, 0);

        tblDisplay.Controls.Add(CreateKeyLabel("主题风格"), 0, 1);
        _cmbTheme = CreateCombo(new[] { "跟随系统", "浅色", "深色" }, ThemeToIndex(_initialPrefs.Theme));
        tblDisplay.Controls.Add(_cmbTheme, 1, 1);

        tblDisplay.Controls.Add(CreateKeyLabel("显示密度"), 0, 2);
        _cmbDensity = CreateCombo(new[] { "完整（4 态数字）", "智能（仅活跃项）", "极简（最高优）" }, DensityToIndex(_initialPrefs.Density));
        tblDisplay.Controls.Add(_cmbDensity, 1, 2);

        tblDisplay.Controls.Add(CreateKeyLabel("任务栏停靠"), 0, 3);
        _cmbAnchor = CreateCombo(new[] { "托盘左侧", "居中图标左侧" }, _initialPrefs.TaskbarAnchor == TaskbarAnchor.LeftOfCenter ? 1 : 0);
        tblDisplay.Controls.Add(_cmbAnchor, 1, 3);

        var hoverRow = new FlowLayoutPanel
        {
            AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink,
            WrapContents = true,
            MaximumSize = new Size(S(346), 0),
            FlowDirection = FlowDirection.LeftToRight,
            Anchor = AnchorStyles.Left,
            Margin = new Padding(0, S(2), 0, S(2)),
            BackColor = _cardBg,
        };
        _chkHoverEnabled = CreateCheckBox("悬停展开面板", _initialPrefs.HoverEnabled);
        _chkHoverEnabled.Margin = new Padding(0, S(3), S(12), 0);
        var lblDelay = new Label
        {
            Text = "延迟(ms)",
            ForeColor = _tokens.TextMuted,
            AutoSize = true,
            Margin = new Padding(0, S(5), S(6), 0),
        };
        _numHoverDelay = new NumericUpDown
        {
            Minimum = 200,
            Maximum = 1200,
            Increment = 20,
            Value = MathUtil.Clamp(_initialPrefs.HoverDelayMs, 200, 1200),
            Width = S(72),
            BackColor = _inputBg,
            ForeColor = _tokens.TextPrimary,
            Margin = new Padding(0, S(1), 0, 0),
        };
        _chkHoverEnabled.CheckedChanged += (_, _) => _numHoverDelay.Enabled = _chkHoverEnabled.Checked;
        _numHoverDelay.Enabled = _chkHoverEnabled.Checked;
        hoverRow.Controls.Add(_chkHoverEnabled);
        hoverRow.Controls.Add(lblDelay);
        hoverRow.Controls.Add(_numHoverDelay);
        tblDisplay.Controls.Add(CreateKeyLabel("悬停交互"), 0, 4);
        tblDisplay.Controls.Add(hoverRow, 1, 4);

        var flagsRow = new FlowLayoutPanel
        {
            AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink,
            WrapContents = true,
            MaximumSize = new Size(S(346), 0),
            FlowDirection = FlowDirection.LeftToRight,
            Anchor = AnchorStyles.Left,
            Margin = new Padding(0, S(2), 0, S(2)),
            BackColor = _cardBg,
        };
        _chkFullscreenHide = CreateCheckBox("全屏自动隐藏", _initialPrefs.FullscreenAutoHide);
        _chkFullscreenHide.Margin = new Padding(0, S(2), S(16), S(2));
        _chkBreathPulse = CreateCheckBox("等待确认呼吸提醒", _initialPrefs.BreathPulseEnabled);
        _chkBreathPulse.Margin = new Padding(0, S(2), 0, S(2));
        flagsRow.Controls.Add(_chkFullscreenHide);
        flagsRow.Controls.Add(_chkBreathPulse);
        tblDisplay.Controls.Add(CreateKeyLabel("智能行为"), 0, 5);
        tblDisplay.Controls.Add(flagsRow, 1, 5);

        AddCardContent(cardDisplay, "外观与任务栏停靠", tblDisplay);

        var cardFloat = CreateCard(S(500));
        var tblFloat = CreateKeyValueTable(2, 3);
        tblFloat.Controls.Add(CreateKeyLabel("空闲不透明度"), 0, 0);
        var opacityPanel = new TableLayoutPanel
        {
            ColumnCount = 2,
            RowCount = 1,
            Dock = DockStyle.Fill,
            AutoSize = true,
            BackColor = _cardBg,
            Margin = new Padding(0),
            Padding = new Padding(0),
        };
        opacityPanel.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
        opacityPanel.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, S(48)));
        var opacityPct = MathUtil.Clamp((int)Math.Round(_initialPrefs.FloatIdleOpacity * 100.0), 35, 100);
        _trkOpacity = new TrackBar
        {
            Minimum = 35,
            Maximum = 100,
            TickFrequency = 10,
            SmallChange = 5,
            LargeChange = 10,
            Value = opacityPct,
            Dock = DockStyle.Fill,
            AutoSize = false,
            Height = S(28),
            BackColor = _cardBg,
            Margin = new Padding(0),
        };
        _lblOpacityVal = new Label
        {
            Text = $"{opacityPct}%",
            ForeColor = _tokens.TextMuted,
            TextAlign = ContentAlignment.MiddleRight,
            Dock = DockStyle.Fill,
            Margin = new Padding(0),
        };
        _trkOpacity.ValueChanged += (_, _) => _lblOpacityVal.Text = $"{_trkOpacity.Value}%";
        opacityPanel.Controls.Add(_trkOpacity, 0, 0);
        opacityPanel.Controls.Add(_lblOpacityVal, 1, 0);
        tblFloat.Controls.Add(opacityPanel, 1, 0);

        var floatChecks = new FlowLayoutPanel
        {
            AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink,
            WrapContents = true,
            MaximumSize = new Size(S(346), 0),
            FlowDirection = FlowDirection.LeftToRight,
            Anchor = AnchorStyles.Left,
            BackColor = _cardBg,
            Margin = new Padding(0, S(2), 0, S(2)),
        };
        _chkEdgeSnap = CreateCheckBox("贴边磁吸", _initialPrefs.FloatEdgeSnap);
        _chkEdgeSnap.Margin = new Padding(0, S(2), S(14), S(2));
        _chkAutoCollapse = CreateCheckBox("空闲自动贴边收起", _initialPrefs.FloatAutoCollapse);
        _chkAutoCollapse.Margin = new Padding(0, S(2), S(14), S(2));
        _chkClickThrough = CreateCheckBox("鼠标穿透", _initialPrefs.FloatClickThrough);
        _chkClickThrough.Margin = new Padding(0, S(2), 0, S(2));
        floatChecks.Controls.Add(_chkEdgeSnap);
        floatChecks.Controls.Add(_chkAutoCollapse);
        floatChecks.Controls.Add(_chkClickThrough);
        tblFloat.Controls.Add(CreateKeyLabel("悬浮特性"), 0, 1);
        tblFloat.Controls.Add(floatChecks, 1, 1);

        var resetRow = new FlowLayoutPanel
        {
            AutoSize = true,
            WrapContents = false,
            FlowDirection = FlowDirection.LeftToRight,
            BackColor = _cardBg,
            Margin = new Padding(0, S(4), 0, 0),
        };
        var btnResetFloat = CreateSecondaryButton("重置位置", S(104), S(28));
        _lblResetHint = new Label
        {
            Text = "",
            ForeColor = _accent,
            AutoSize = true,
            Margin = new Padding(S(10), S(6), 0, 0),
        };
        btnResetFloat.Click += (_, _) =>
        {
            _resetFloatingRequested = true;
            _lblResetHint.Text = "将在点击「保存」后重置悬浮位置";
        };
        resetRow.Controls.Add(btnResetFloat);
        resetRow.Controls.Add(_lblResetHint);
        tblFloat.Controls.Add(CreateKeyLabel("默认坐标"), 0, 2);
        tblFloat.Controls.Add(resetRow, 1, 2);

        AddCardContent(cardFloat, "悬浮胶囊选项", tblFloat);

        page0.Controls.Add(cardDisplay);
        page0.Controls.Add(cardFloat);
        _tabPages[0] = page0;

        // ── Tab 1: 通知与行为 ──────────────────────────────────
        var page1 = CreateScrollPage();
        var cardNotify = CreateCard(S(500));
        var tblNotify = CreateKeyValueTable(2, 4);

        _chkAutoStart = CreateCheckBox("开机自动启动 TellMe", _initialAutoStart);
        tblNotify.Controls.Add(CreateKeyLabel("启动项"), 0, 0);
        tblNotify.Controls.Add(_chkAutoStart, 1, 0);

        _chkMuted = CreateCheckBox("全局静音通知（保留状态指示）", _initialMuted);
        tblNotify.Controls.Add(CreateKeyLabel("通知声音"), 0, 1);
        tblNotify.Controls.Add(_chkMuted, 1, 1);

        _cmbClickAction = CreateCombo(new[] { "展开面板", "直达最紧急会话" }, _initialPrefs.LeftClickAction == ClickAction.FocusUrgent ? 1 : 0);
        tblNotify.Controls.Add(CreateKeyLabel("左键行为"), 0, 2);
        tblNotify.Controls.Add(_cmbClickAction, 1, 2);

        var btnTestToast = CreateSecondaryButton("发送测试通知", S(124), S(30));
        btnTestToast.Margin = new Padding(0, S(4), 0, 0);
        btnTestToast.Click += (_, _) => _actions.SendTestToast?.Invoke();
        tblNotify.Controls.Add(CreateKeyLabel("验证通知"), 0, 3);
        tblNotify.Controls.Add(btnTestToast, 1, 3);

        AddCardContent(cardNotify, "系统通知与交互行为", tblNotify);

        var cardNotifyNote = CreateCard(S(500));
        var lblNote = new Label
        {
            Text = "通知使用 Windows 原生 Action Center（无需启动 powershell.exe），点击通知可直接唤醒对应 AI 会话（原生活动中心通知）。取消或关闭此窗口不会写入任何修改。",
            ForeColor = _tokens.TextMuted,
            AutoSize = true,
            MaximumSize = new Size(S(464), 0),
            Margin = new Padding(0),
        };
        AddCardContent(cardNotifyNote, "说明", lblNote);

        page1.Controls.Add(cardNotify);
        page1.Controls.Add(cardNotifyNote);
        _tabPages[1] = page1;

        // ── Tab 2: 连接与更新 ──────────────────────────────────
        var page2 = CreateScrollPage();
        var cardConn = CreateCard(S(500));
        var tblConn = CreateKeyValueTable(2, 5);

        _txtHubUrl = CreateTextBox(_initialConfig.HubUrl);
        NativeMethods.SetPlaceholder(_txtHubUrl, "如 http://127.0.0.1:3789");
        tblConn.Controls.Add(CreateKeyLabel("Hub 地址"), 0, 0);
        tblConn.Controls.Add(_txtHubUrl, 1, 0);

        _txtToken = CreateTextBox(_initialConfig.Token);
        _txtToken.UseSystemPasswordChar = true;
        NativeMethods.SetPlaceholder(_txtToken, "无鉴权可留空");
        tblConn.Controls.Add(CreateKeyLabel("TELLME_TOKEN"), 0, 1);
        tblConn.Controls.Add(WrapPasswordBox(_txtToken), 1, 1);

        _txtProxy = CreateTextBox(_initialUpdate.ProxyUrl);
        NativeMethods.SetPlaceholder(_txtProxy, "可选，http:// https:// socks5://127.0.0.1:1080");
        tblConn.Controls.Add(CreateKeyLabel("更新代理"), 0, 2);
        tblConn.Controls.Add(_txtProxy, 1, 2);

        _txtGithubToken = CreateTextBox(_initialUpdate.GithubToken);
        _txtGithubToken.UseSystemPasswordChar = true;
        NativeMethods.SetPlaceholder(_txtGithubToken, "可选，ghp_... / github_pat_...（提升限额）");
        tblConn.Controls.Add(CreateKeyLabel("GitHub Token"), 0, 3);
        tblConn.Controls.Add(WrapPasswordBox(_txtGithubToken), 1, 3);

        var btnCheckUpdate = CreateSecondaryButton("检查更新…", S(116), S(30));
        btnCheckUpdate.Margin = new Padding(0, S(4), 0, 0);
        btnCheckUpdate.Click += (_, _) =>
        {
            var previewSettings = new UpdateSettings
            {
                ProxyUrl = (_txtProxy.Text ?? "").Trim(),
                GithubToken = (_txtGithubToken.Text ?? "").Trim(),
            };
            using var about = new AboutDialog(previewSettings, _initialPrefs.Theme, _actions.RequestExitForUpdate);
            about.ShowDialog(this);
        };
        tblConn.Controls.Add(CreateKeyLabel("版本更新"), 0, 4);
        tblConn.Controls.Add(btnCheckUpdate, 1, 4);

        AddCardContent(cardConn, "Hub 连接与 GitHub 更新代理", tblConn);
        page2.Controls.Add(cardConn);
        _tabPages[2] = page2;

        // ── Tab 3: 高级与诊断 ──────────────────────────────────
        var page3 = CreateScrollPage();
        var cardDiag = CreateCard(S(500));
        _txtDiag = new TextBox
        {
            Multiline = true,
            ReadOnly = true,
            ScrollBars = ScrollBars.Vertical,
            Font = _monoFont,
            BackColor = _inputBg,
            ForeColor = _tokens.TextPrimary,
            BorderStyle = BorderStyle.FixedSingle,
            Width = S(464),
            Height = S(188),
            Text = BuildDiagnosticText(_diagnostics),
            Margin = new Padding(0, 0, 0, S(8)),
        };

        _lblDiagStatus = new Label
        {
            Text = "",
            ForeColor = _tokens.TextMuted,
            AutoSize = true,
            MaximumSize = new Size(S(464), 0),
            Margin = new Padding(0, S(6), 0, 0),
        };

        var diagBtns = new FlowLayoutPanel
        {
            AutoSize = true,
            WrapContents = true,
            MaximumSize = new Size(S(464), 0),
            FlowDirection = FlowDirection.LeftToRight,
            BackColor = _cardBg,
            Margin = new Padding(0),
        };
        var btnCopyDiag = CreateSecondaryButton("复制诊断信息", S(108), S(30));
        btnCopyDiag.Margin = new Padding(0, 0, S(6), S(4));
        btnCopyDiag.Click += (_, _) =>
        {
            try
            {
                Clipboard.SetText(_txtDiag.Text);
                _lblDiagStatus.ForeColor = Palette.Completed;
                _lblDiagStatus.Text = "诊断信息已复制到剪贴板";
            }
            catch (Exception ex)
            {
                _lblDiagStatus.ForeColor = Palette.Error;
                _lblDiagStatus.Text = $"复制失败：{ex.Message}";
            }
        };

        _btnInstallAdapters = CreateSecondaryButton("安装/修复 AI 工具适配器", S(172), S(30));
        _btnInstallAdapters.Margin = new Padding(0, 0, S(6), S(4));
        _btnInstallAdapters.Click += async (_, _) => await RunInstallAdaptersAsync();

        var btnOpenDataDir = CreateSecondaryButton("打开配置目录 (~/.tellme)", S(158), S(30));
        btnOpenDataDir.Margin = new Padding(0, 0, 0, S(4));
        btnOpenDataDir.Click += (_, _) => OpenDataDir();

        diagBtns.Controls.Add(btnCopyDiag);
        diagBtns.Controls.Add(_btnInstallAdapters);
        diagBtns.Controls.Add(btnOpenDataDir);

        var diagStack = new FlowLayoutPanel
        {
            FlowDirection = FlowDirection.TopDown,
            WrapContents = false,
            AutoSize = true,
            BackColor = _cardBg,
            Margin = new Padding(0),
        };
        diagStack.Controls.Add(_txtDiag);
        diagStack.Controls.Add(diagBtns);
        diagStack.Controls.Add(_lblDiagStatus);

        AddCardContent(cardDiag, "运行环境与任务栏探测诊断", diagStack);
        page3.Controls.Add(cardDiag);
        _tabPages[3] = page3;

        foreach (var page in _tabPages)
        {
            page.Dock = DockStyle.Fill;
            page.Visible = false;
            bodyHost.Controls.Add(page);
        }

        Controls.Add(bodyHost);
        Controls.Add(navPanel);
        Controls.Add(footer);

        AcceptButton = btnSave;
        CancelButton = btnCancel;
        SwitchTab(0);
    }

    private void SwitchTab(int index)
    {
        _activeTab = MathUtil.Clamp(index, 0, _tabPages.Length - 1);
        for (int i = 0; i < _tabPages.Length; i++)
        {
            var selected = i == _activeTab;
            _tabPages[i].Visible = selected;
            var btn = _tabButtons[i];
            btn.BackColor = selected ? _accent : _bg;
            btn.ForeColor = selected ? Color.White : _tokens.TextPrimary;
            btn.FlatAppearance.BorderColor = selected ? _accent : _border;
        }
    }

    private void OnSaveClicked()
    {
        _lblValidationError.Text = "";

        var normalizedHub = TellMeConfig.NormalizeHubUrl(_txtHubUrl.Text);
        if (!Uri.TryCreate(normalizedHub, UriKind.Absolute, out var hubUri) ||
            (hubUri.Scheme != "http" && hubUri.Scheme != "https"))
        {
            SwitchTab(2);
            _lblValidationError.Text = "Hub 地址格式无效（需以 http:// 或 https:// 开头）";
            return;
        }

        var proxyRaw = (_txtProxy.Text ?? "").Trim();
        try
        {
            UpdateChecker.ParseUpdateProxy(proxyRaw);
        }
        catch (Exception ex)
        {
            SwitchTab(2);
            _lblValidationError.Text = ex.Message;
            return;
        }

        var prefs = ClonePrefs(_initialPrefs);
        prefs.Mode = IndexToMode(_cmbMode.SelectedIndex);
        prefs.Theme = IndexToTheme(_cmbTheme.SelectedIndex);
        prefs.Density = IndexToDensity(_cmbDensity.SelectedIndex);
        prefs.TaskbarAnchor = _cmbAnchor.SelectedIndex == 1 ? TaskbarAnchor.LeftOfCenter : TaskbarAnchor.RightNearTray;
        prefs.HoverEnabled = _chkHoverEnabled.Checked;
        prefs.HoverDelayMs = MathUtil.Clamp((int)_numHoverDelay.Value, 200, 1200);
        prefs.FullscreenAutoHide = _chkFullscreenHide.Checked;
        prefs.BreathPulseEnabled = _chkBreathPulse.Checked;
        prefs.FloatIdleOpacity = MathUtil.Clamp(_trkOpacity.Value / 100.0, 0.35, 1.0);
        prefs.FloatEdgeSnap = _chkEdgeSnap.Checked;
        prefs.FloatAutoCollapse = _chkAutoCollapse.Checked;
        prefs.FloatClickThrough = _chkClickThrough.Checked;
        prefs.LeftClickAction = _cmbClickAction.SelectedIndex == 1 ? ClickAction.FocusUrgent : ClickAction.ToggleFlyout;
        prefs.Normalize();

        var cfg = new TellMeConfig
        {
            HubUrl = normalizedHub,
            Token = (_txtToken.Text ?? "").Trim(),
        };

        var upd = new UpdateSettings
        {
            ProxyUrl = proxyRaw,
            GithubToken = (_txtGithubToken.Text ?? "").Trim(),
        };

        var autoStart = _chkAutoStart.Checked;
        var muted = _chkMuted.Checked;

        try
        {
            UiPrefsStore.Save(prefs);
            cfg.Save();
            upd.Save();
            TellMeLifecycle.SetAutoStart(autoStart);
        }
        catch (Exception ex)
        {
            _lblValidationError.Text = $"保存失败：{ex.Message}";
            return;
        }

        UpdatedPrefs = prefs;
        UpdatedConfig = cfg;
        UpdatedUpdateSettings = upd;
        UpdatedAutoStart = autoStart;
        UpdatedMuted = muted;

        DialogResult = DialogResult.OK;
        Close();
    }

    private async Task RunInstallAdaptersAsync()
    {
        var appDir = TellMeLifecycle.ResolveAppDir();
        var scriptPath = string.IsNullOrWhiteSpace(appDir)
            ? ""
            : Path.Combine(appDir!, "adapters", "install-adapters.mjs");
        if (string.IsNullOrWhiteSpace(scriptPath) || !File.Exists(scriptPath))
        {
            _lblDiagStatus.ForeColor = Palette.Error;
            _lblDiagStatus.Text = "未找到 adapters\\install-adapters.mjs";
            return;
        }

        var nodeExe = TellMeLifecycle.FindNodeExe();
        if (string.IsNullOrWhiteSpace(nodeExe))
        {
            _lblDiagStatus.ForeColor = Palette.Error;
            _lblDiagStatus.Text = "未找到 node.exe，请先安装 Node.js (>= 22)";
            return;
        }

        _btnInstallAdapters.Enabled = false;
        _lblDiagStatus.ForeColor = _tokens.TextMuted;
        _lblDiagStatus.Text = "正在安装/修复 AI 工具适配器…";

        try
        {
            var result = await Task.Run(() =>
            {
                var psi = new ProcessStartInfo
                {
                    FileName = nodeExe,
                    Arguments = $"\"{scriptPath}\"",
                    WorkingDirectory = appDir!,
                    UseShellExecute = false,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    CreateNoWindow = true,
                    StandardOutputEncoding = Encoding.UTF8,
                    StandardErrorEncoding = Encoding.UTF8,
                };
                using var proc = Process.Start(psi) ?? throw new InvalidOperationException("无法启动 node.exe");
                var outTask = proc.StandardOutput.ReadToEndAsync();
                var errTask = proc.StandardError.ReadToEndAsync();
                var exited = proc.WaitForExit(30000);
                if (!exited)
                {
                    try { proc.Kill(); } catch { }
                    return (-1, "", "执行超时（30s）");
                }
                return (proc.ExitCode, outTask.GetAwaiter().GetResult(), errTask.GetAwaiter().GetResult());
            }).ConfigureAwait(true);

            if (IsDisposed) return;

            if (result.Item1 == 0)
            {
                _lblDiagStatus.ForeColor = Palette.Completed;
                var summary = string.IsNullOrWhiteSpace(result.Item2) ? "完成" : FirstLine(result.Item2);
                _lblDiagStatus.Text = $"适配器安装/修复成功：{summary}";
            }
            else
            {
                _lblDiagStatus.ForeColor = Palette.Error;
                var err = !string.IsNullOrWhiteSpace(result.Item3) ? FirstLine(result.Item3) : $"退出码 {result.Item1}";
                _lblDiagStatus.Text = $"适配器安装失败：{err}";
            }
        }
        catch (Exception ex)
        {
            if (!IsDisposed)
            {
                _lblDiagStatus.ForeColor = Palette.Error;
                _lblDiagStatus.Text = $"适配器安装异常：{ex.Message}";
            }
        }
        finally
        {
            if (!IsDisposed) _btnInstallAdapters.Enabled = true;
        }
    }

    private void OpenDataDir()
    {
        try
        {
            var dir = TellMeConfig.DataDir;
            Directory.CreateDirectory(dir);
            Process.Start(new ProcessStartInfo { FileName = "explorer.exe", Arguments = $"\"{dir}\"", UseShellExecute = true });
        }
        catch (Exception ex)
        {
            _lblDiagStatus.ForeColor = Palette.Error;
            _lblDiagStatus.Text = $"无法打开目录：{ex.Message}";
        }
    }

    private static string BuildDiagnosticText(SettingsDiagnostics d)
    {
        var snap = d.Snapshot ?? new TaskbarSnapshot();
        var sb = new StringBuilder();
        sb.AppendLine($"TellMe Version : v{SessionFormatters.GetAppVersionString()} ({SessionFormatters.GetAppBuildTimeString()})");
        sb.AppendLine($"OS Version     : {Environment.OSVersion}");
        sb.AppendLine($"DPI            : {d.Dpi} ({d.Dpi / 96.0:P0})");
        sb.AppendLine($"EffectiveMode  : {d.EffectiveMode}");
        sb.AppendLine($"EffectiveDens. : {d.EffectiveDensity}");
        sb.AppendLine($"FallbackReason : {(string.IsNullOrEmpty(d.FallbackReason) ? "(none)" : d.FallbackReason)}");
        sb.AppendLine($"ProbeSource    : {snap.ProbeSource}");
        sb.AppendLine($"TaskbarEdge    : {snap.Edge} (AutoHide={snap.IsAutoHide}, Sliver={snap.IsHiddenOrSliver})");
        sb.AppendLine($"TaskbarRect    : {snap.TaskbarRect}");
        sb.AppendLine($"TrayNotifyRect : {snap.TrayNotifyRect}");
        sb.AppendLine($"LeftGap        : {(snap.LeftGap.HasValue ? snap.LeftGap.Value.ToString() : "null")}");
        sb.AppendLine($"RightGap       : {(snap.RightGap.HasValue ? snap.RightGap.Value.ToString() : "null")}");
        sb.AppendLine($"Summary        : {snap.DiagnosticSummary}");
        sb.AppendLine($"DataDir        : {TellMeConfig.DataDir}");
        return sb.ToString();
    }

    private Panel CreateScrollPage()
    {
        var flow = new FlowLayoutPanel
        {
            FlowDirection = FlowDirection.TopDown,
            WrapContents = false,
            AutoScroll = true,
            BackColor = _bg,
            Padding = new Padding(0, 0, S(4), S(6)),
            Margin = new Padding(0),
        };
        return flow;
    }

    private Panel CreateCard(int width)
    {
        var card = new Panel
        {
            Width = width,
            MinimumSize = new Size(width, 0),
            MaximumSize = new Size(width, 0),
            AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink,
            BackColor = _cardBg,
            Padding = new Padding(S(16), S(12), S(16), S(14)),
            Margin = new Padding(0, 0, 0, S(12)),
        };
        card.Paint += (_, e) =>
        {
            using var pen = new Pen(_border, 1f);
            e.Graphics.DrawRectangle(pen, 0, 0, card.Width - 1, card.Height - 1);
        };
        return card;
    }

    private void AddCardContent(Panel card, string headerText, Control content)
    {
        var innerWidth = Math.Max(S(120), card.Width - card.Padding.Horizontal);
        content.MaximumSize = new Size(innerWidth, 0);
        if (content is TableLayoutPanel)
        {
            content.Width = innerWidth;
        }
        var stack = new TableLayoutPanel
        {
            ColumnCount = 1,
            RowCount = 2,
            AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink,
            Dock = DockStyle.None,
            Location = new Point(card.Padding.Left, card.Padding.Top),
            Width = innerWidth,
            MinimumSize = new Size(innerWidth, 0),
            MaximumSize = new Size(innerWidth, 0),
            BackColor = _cardBg,
            Margin = new Padding(0),
            Padding = new Padding(0),
        };
        stack.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
        stack.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        stack.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        var header = new Label
        {
            Text = headerText,
            Font = _boldFont,
            ForeColor = _tokens.TextPrimary,
            AutoSize = true,
            Margin = new Padding(0, 0, 0, S(8)),
        };
        stack.Controls.Add(header, 0, 0);
        stack.Controls.Add(content, 0, 1);
        card.Controls.Add(stack);
    }

    private TableLayoutPanel CreateKeyValueTable(int cols, int rows)
    {
        var tbl = new TableLayoutPanel
        {
            ColumnCount = cols,
            RowCount = rows,
            AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink,
            MinimumSize = new Size(S(464), 0),
            MaximumSize = new Size(S(464), 0),
            Width = S(464),
            BackColor = _cardBg,
            Margin = new Padding(0),
            Padding = new Padding(0),
        };
        tbl.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, S(112)));
        tbl.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
        for (int r = 0; r < rows; r++)
        {
            tbl.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        }
        return tbl;
    }

    private Label CreateKeyLabel(string text) => new()
    {
        Text = text,
        ForeColor = _tokens.TextMuted,
        AutoSize = true,
        Anchor = AnchorStyles.Left,
        Margin = new Padding(0, S(6), S(8), S(6)),
    };

    private ComboBox CreateCombo(string[] items, int selectedIndex)
    {
        var cb = new ComboBox
        {
            DropDownStyle = ComboBoxStyle.DropDownList,
            FlatStyle = FlatStyle.Flat,
            BackColor = _inputBg,
            ForeColor = _tokens.TextPrimary,
            Dock = DockStyle.Fill,
            Margin = new Padding(0, S(3), 0, S(3)),
        };
        cb.Items.AddRange(items);
        cb.SelectedIndex = MathUtil.Clamp(selectedIndex, 0, items.Length - 1);
        return cb;
    }

    private CheckBox CreateCheckBox(string text, bool isChecked) => new()
    {
        Text = text,
        Checked = isChecked,
        AutoSize = true,
        ForeColor = _tokens.TextPrimary,
        BackColor = _cardBg,
        Margin = new Padding(0, S(4), 0, S(4)),
    };

    private TextBox CreateTextBox(string text) => new()
    {
        Text = text ?? "",
        BackColor = _inputBg,
        ForeColor = _tokens.TextPrimary,
        BorderStyle = BorderStyle.FixedSingle,
        Dock = DockStyle.Fill,
        Margin = new Padding(0, S(4), 0, S(4)),
    };

    private Control WrapPasswordBox(TextBox tb)
    {
        var row = new TableLayoutPanel
        {
            ColumnCount = 2,
            RowCount = 1,
            Dock = DockStyle.Fill,
            AutoSize = true,
            BackColor = _cardBg,
            Margin = new Padding(0),
            Padding = new Padding(0),
        };
        row.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
        row.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));

        var toggle = CreateSecondaryButton("显示", S(54), S(24));
        toggle.Margin = new Padding(S(6), S(3), 0, S(3));
        toggle.Click += (_, _) =>
        {
            tb.UseSystemPasswordChar = !tb.UseSystemPasswordChar;
            toggle.Text = tb.UseSystemPasswordChar ? "显示" : "隐藏";
        };

        row.Controls.Add(tb, 0, 0);
        row.Controls.Add(toggle, 1, 0);
        return row;
    }

    private Button CreatePrimaryButton(string text, int w, int h)
    {
        var btn = new Button
        {
            Text = text,
            Size = new Size(w, h),
            FlatStyle = FlatStyle.Flat,
            BackColor = _accent,
            ForeColor = Color.White,
            Cursor = Cursors.Hand,
        };
        btn.FlatAppearance.BorderSize = 0;
        btn.FlatAppearance.MouseOverBackColor = _tokens.AccentHover;
        return btn;
    }

    private Button CreateSecondaryButton(string text, int w, int h)
    {
        var btn = new Button
        {
            Text = text,
            Size = new Size(w, h),
            FlatStyle = FlatStyle.Flat,
            BackColor = _inputBg,
            ForeColor = _tokens.TextPrimary,
            Cursor = Cursors.Hand,
        };
        btn.FlatAppearance.BorderSize = 1;
        btn.FlatAppearance.BorderColor = _border;
        return btn;
    }

    private int S(int px) => Math.Max(1, (int)Math.Round(px * _scale));

    private static string FirstLine(string text)
    {
        var trimmed = (text ?? "").Trim();
        var nl = trimmed.IndexOfAny(new[] { '\r', '\n' });
        var line = nl >= 0 ? trimmed.Substring(0, nl) : trimmed;
        return line.Length > 72 ? line.Substring(0, 72) + "…" : line;
    }

    private static int ModeToIndex(DisplayMode m) => m switch
    {
        DisplayMode.FloatingCapsule => 1,
        DisplayMode.TrayOnly => 2,
        _ => 0,
    };

    private static DisplayMode IndexToMode(int i) => i switch
    {
        1 => DisplayMode.FloatingCapsule,
        2 => DisplayMode.TrayOnly,
        _ => DisplayMode.TaskbarCompact,
    };

    private static int ThemeToIndex(ThemePreference t) => t switch
    {
        ThemePreference.Light => 1,
        ThemePreference.Dark => 2,
        _ => 0,
    };

    private static ThemePreference IndexToTheme(int i) => i switch
    {
        1 => ThemePreference.Light,
        2 => ThemePreference.Dark,
        _ => ThemePreference.System,
    };

    private static int DensityToIndex(DensityPreset d) => d switch
    {
        DensityPreset.Balanced => 1,
        DensityPreset.Minimal => 2,
        _ => 0,
    };

    private static DensityPreset IndexToDensity(int i) => i switch
    {
        1 => DensityPreset.Balanced,
        2 => DensityPreset.Minimal,
        _ => DensityPreset.Full,
    };

    private static UiPrefs ClonePrefs(UiPrefs p) => new()
    {
        Mode = p.Mode,
        Density = p.Density,
        TaskbarAnchor = p.TaskbarAnchor,
        Theme = p.Theme,
        HoverEnabled = p.HoverEnabled,
        HoverDelayMs = p.HoverDelayMs,
        FullscreenAutoHide = p.FullscreenAutoHide,
        BreathPulseEnabled = p.BreathPulseEnabled,
        LeftClickAction = p.LeftClickAction,
        FloatMonitorDevice = p.FloatMonitorDevice,
        FloatNormX = p.FloatNormX,
        FloatNormY = p.FloatNormY,
        FloatIdleOpacity = p.FloatIdleOpacity,
        FloatEdgeSnap = p.FloatEdgeSnap,
        FloatAutoCollapse = p.FloatAutoCollapse,
        FloatClickThrough = p.FloatClickThrough,
        FlyoutPinned = p.FlyoutPinned,
        FirstRunNoticeShown = p.FirstRunNoticeShown,
        TaskbarOffsetRatio = p.TaskbarOffsetRatio,
        LastFallbackReason = p.LastFallbackReason,
    };

    internal static void ApplyDarkTitleBarIfNeeded(IntPtr hwnd, bool dark)
    {
        if (hwnd == IntPtr.Zero || !dark) return;
        try
        {
            int useDark = 1;
            NativeMethods.DwmSetWindowAttribute(hwnd, DwmwaUseImmersiveDarkMode, ref useDark, sizeof(int));
        }
        catch { }
    }

    protected override void Dispose(bool disposing)
    {
        base.Dispose(disposing);
        if (disposing)
        {
            _baseFont.Dispose();
            _boldFont.Dispose();
            _monoFont.Dispose();
        }
    }
}

internal sealed class AboutDialog : Form
{
    private readonly UpdateSettings _settings;
    private readonly Action? _onRequestExit;
    private readonly ThemeTokens _tokens;
    private readonly Color _bg;
    private readonly Color _cardBg;
    private readonly Color _border;
    private readonly float _scale;
    private readonly Font _baseFont;
    private readonly Font _titleFont;

    private ReleaseCheckResult? _latestRelease;

    protected override CreateParams CreateParams
    {
        get
        {
            var cp = base.CreateParams;
            cp.ExStyle |= NativeMethods.WS_EX_APPWINDOW;
            cp.ExStyle &= ~NativeMethods.WS_EX_TOOLWINDOW;
            return cp;
        }
    }

    public AboutDialog(UpdateSettings settings, ThemePreference theme, Action? onRequestExit = null)
    {
        _settings = new UpdateSettings
        {
            ProxyUrl = settings?.ProxyUrl ?? "",
            GithubToken = settings?.GithubToken ?? "",
        };
        _onRequestExit = onRequestExit;
        _tokens = Palette.ResolveTokens(theme);
        var backdrop = _tokens.IsLight ? Color.White : Color.FromArgb(26, 26, 30);
        _bg = _tokens.IsLight ? Color.White : Color.FromArgb(26, 27, 31);
        _cardBg = _tokens.IsLight ? Color.FromArgb(245, 246, 248) : Color.FromArgb(35, 37, 43);
        _border = ContextMenuBuilder.BlendOpaque(_tokens.SurfaceBorder, backdrop);

        uint dpi = 96;
        try
        {
            using var g = CreateGraphics();
            if (g.DpiX >= 72) dpi = (uint)Math.Round(g.DpiX);
        }
        catch { }
        _scale = dpi / 96f;

        _baseFont = new Font("Microsoft YaHei UI", 9.25f, FontStyle.Regular, GraphicsUnit.Point);
        _titleFont = new Font("Microsoft YaHei UI", 14.5f, FontStyle.Bold, GraphicsUnit.Point);

        var currentVersion = SessionFormatters.GetAppVersionString();
        var buildTime = SessionFormatters.GetAppBuildTimeString();
        var contentWidth = S(440);

        Text = "关于 TellMe";
        AutoScaleMode = AutoScaleMode.None;
        AutoSize = true;
        AutoSizeMode = AutoSizeMode.GrowAndShrink;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        StartPosition = FormStartPosition.CenterScreen;
        MaximizeBox = false;
        MinimizeBox = false;
        ShowInTaskbar = true;
        TopMost = false;
        BackColor = _bg;
        ForeColor = _tokens.TextPrimary;
        Font = _baseFont;

        try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }
        HandleCreated += (_, _) => SettingsDialog.ApplyDarkTitleBarIfNeeded(Handle, !_tokens.IsLight);

        var root = new TableLayoutPanel
        {
            ColumnCount = 1,
            RowCount = 6,
            AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink,
            Padding = new Padding(S(24), S(20), S(24), S(20)),
            BackColor = _bg,
        };
        root.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, contentWidth));

        var lblTitle = new Label
        {
            Text = $"TellMe  v{currentVersion}",
            Font = _titleFont,
            ForeColor = _tokens.TextPrimary,
            AutoSize = true,
            Margin = new Padding(0, 0, 0, S(4)),
        };
        var lblDesc = new Label
        {
            Text = "跨平台多 AI 工具会话进度监控与通知聚合中心",
            ForeColor = _tokens.TextMuted,
            AutoSize = true,
            MaximumSize = new Size(contentWidth, 0),
            Margin = new Padding(0, 0, 0, S(12)),
        };
        var divider = new Panel
        {
            Height = 1,
            Width = contentWidth,
            BackColor = _border,
            Margin = new Padding(0, 0, 0, S(12)),
        };

        var infoTable = new TableLayoutPanel
        {
            ColumnCount = 2,
            RowCount = 3,
            AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink,
            MinimumSize = new Size(contentWidth, 0),
            Margin = new Padding(0, 0, 0, S(14)),
            BackColor = _bg,
        };
        infoTable.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        infoTable.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));

        Label MakeKey(string t) => new()
        {
            Text = t,
            ForeColor = _tokens.TextMuted,
            AutoSize = true,
            Margin = new Padding(0, S(3), S(10), S(3)),
        };
        Label MakeVal(string t) => new()
        {
            Text = t,
            ForeColor = _tokens.TextPrimary,
            AutoSize = true,
            Margin = new Padding(0, S(3), 0, S(3)),
        };
        var linkRepo = new LinkLabel
        {
            Text = UpdateChecker.RepoUrl,
            AutoSize = true,
            LinkColor = _tokens.Accent,
            ActiveLinkColor = _tokens.AccentHover,
            Margin = new Padding(0, S(3), 0, S(3)),
        };
        linkRepo.LinkClicked += (_, _) => SessionFormatters.OpenSafeHttpUrl(UpdateChecker.RepoUrl);

        infoTable.Controls.Add(MakeKey("当前版本："), 0, 0);
        infoTable.Controls.Add(MakeVal($"v{currentVersion}"), 1, 0);
        infoTable.Controls.Add(MakeKey("构建时间："), 0, 1);
        infoTable.Controls.Add(MakeVal(buildTime), 1, 1);
        infoTable.Controls.Add(MakeKey("项目地址："), 0, 2);
        infoTable.Controls.Add(linkRepo, 1, 2);

        var statusInnerW = contentWidth - S(24);
        var statusPanel = new TableLayoutPanel
        {
            ColumnCount = 1,
            RowCount = 2,
            AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink,
            MinimumSize = new Size(contentWidth, S(54)),
            BackColor = _cardBg,
            Padding = new Padding(S(12), S(10), S(12), S(10)),
            Margin = new Padding(0, 0, 0, S(16)),
        };
        statusPanel.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, statusInnerW));

        var lblStatus = new Label
        {
            Text = "点击「检查更新」获取 GitHub 最新版本信息（可在「设置」中配置代理与 GitHub Token）。",
            ForeColor = _tokens.TextMuted,
            AutoSize = true,
            MaximumSize = new Size(statusInnerW, 0),
            Margin = new Padding(0),
        };
        var progressBar = new ProgressBar
        {
            Size = new Size(statusInnerW, S(14)),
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
            BackColor = _bg,
            Margin = new Padding(0),
        };
        btnBar.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        btnBar.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
        btnBar.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));

        var btnCheck = new Button
        {
            Text = "检查更新",
            MinimumSize = new Size(S(96), S(32)),
            FlatStyle = FlatStyle.Flat,
            BackColor = _tokens.Accent,
            ForeColor = Color.White,
            Cursor = Cursors.Hand,
            Margin = new Padding(0),
        };
        btnCheck.FlatAppearance.BorderSize = 0;

        var btnInstall = new Button
        {
            Text = "安装更新",
            MinimumSize = new Size(S(112), S(32)),
            FlatStyle = FlatStyle.Flat,
            BackColor = _cardBg,
            ForeColor = _tokens.TextPrimary,
            Enabled = false,
            Cursor = Cursors.Hand,
            Margin = new Padding(S(10), 0, S(10), 0),
            Anchor = AnchorStyles.Left,
        };
        btnInstall.FlatAppearance.BorderColor = _border;

        var btnClose = new Button
        {
            Text = "关闭",
            DialogResult = DialogResult.Cancel,
            MinimumSize = new Size(S(80), S(32)),
            FlatStyle = FlatStyle.Flat,
            BackColor = _cardBg,
            ForeColor = _tokens.TextPrimary,
            Cursor = Cursors.Hand,
            Margin = new Padding(0),
            Anchor = AnchorStyles.Right,
        };
        btnClose.FlatAppearance.BorderColor = _border;

        btnCheck.Click += async (_, _) =>
        {
            btnCheck.Enabled = false;
            btnInstall.Enabled = false;
            progressBar.Visible = false;
            lblStatus.ForeColor = _tokens.TextMuted;
            lblStatus.Text = string.IsNullOrEmpty(_settings.ProxyUrl)
                ? "正在连接 GitHub 检查最新版本…"
                : "正在通过代理连接 GitHub 检查最新版本…";
            try
            {
                var result = await UpdateChecker.CheckLatestReleaseAsync(_settings, currentVersion).ConfigureAwait(true);
                if (IsDisposed) return;
                _latestRelease = result;
                if (string.IsNullOrWhiteSpace(result.LatestTag))
                {
                    lblStatus.ForeColor = _tokens.TextMuted;
                    lblStatus.Text = "未检测到已发布的版本标签。";
                }
                else if (result.HasUpdate)
                {
                    lblStatus.ForeColor = Palette.Completed;
                    lblStatus.Text = $"发现新版本 {result.LatestTag}（发布于 {result.PublishedLocal}），点击「安装更新」下载升级。";
                    btnInstall.Text = $"安装更新 ({result.LatestTag})";
                    btnInstall.Enabled = !string.IsNullOrWhiteSpace(result.SetupDownloadUrl);
                }
                else
                {
                    lblStatus.ForeColor = _tokens.Accent;
                    lblStatus.Text = $"当前已是最新版本（{result.LatestTag} · 发布于 {result.PublishedLocal}）。";
                    btnInstall.Text = "重新安装";
                    btnInstall.Enabled = !string.IsNullOrWhiteSpace(result.SetupDownloadUrl);
                }
            }
            catch (Exception ex)
            {
                if (!IsDisposed)
                {
                    lblStatus.ForeColor = Palette.Error;
                    lblStatus.Text = $"检查更新失败：{ex.Message}";
                }
            }
            finally
            {
                if (!IsDisposed) btnCheck.Enabled = true;
            }
        };

        btnInstall.Click += async (_, _) =>
        {
            var rel = _latestRelease;
            if (rel is null || string.IsNullOrWhiteSpace(rel.SetupDownloadUrl))
            {
                SessionFormatters.OpenSafeHttpUrl(rel?.ReleasePageUrl ?? UpdateChecker.RepoUrl);
                return;
            }

            btnCheck.Enabled = false;
            btnInstall.Enabled = false;
            progressBar.Visible = true;
            var (_, isSocks) = UpdateChecker.ParseUpdateProxy(_settings.ProxyUrl);
            progressBar.Style = isSocks ? ProgressBarStyle.Marquee : ProgressBarStyle.Continuous;
            if (!isSocks) progressBar.Value = 0;

            lblStatus.ForeColor = _tokens.Accent;
            lblStatus.Text = string.IsNullOrEmpty(_settings.ProxyUrl)
                ? "正在下载最新安装包…"
                : "正在通过代理下载最新安装包…";

            try
            {
                var installerPath = await UpdateChecker.DownloadInstallerAsync(
                    _settings,
                    rel,
                    currentVersion,
                    (downloaded, total) =>
                    {
                        if (IsDisposed || !IsHandleCreated) return;
                        try
                        {
                            BeginInvoke((Action)(() =>
                            {
                                if (IsDisposed) return;
                                if (total > 0)
                                {
                                    var pct = MathUtil.Clamp((int)((downloaded * 100L) / total), 0, 100);
                                    progressBar.Style = ProgressBarStyle.Continuous;
                                    progressBar.Value = pct;
                                    lblStatus.Text = $"正在下载更新… {pct}% ({downloaded / 1048576.0:F1} / {total / 1048576.0:F1} MB)";
                                }
                                else
                                {
                                    lblStatus.Text = $"正在下载更新… ({downloaded / 1048576.0:F1} MB)";
                                }
                            }));
                        }
                        catch { }
                    }).ConfigureAwait(true);

                if (IsDisposed) return;

                progressBar.Style = ProgressBarStyle.Continuous;
                progressBar.Value = 100;
                lblStatus.ForeColor = Palette.Completed;
                lblStatus.Text = "下载完成，正在启动安装程序…";

                Process.Start(new ProcessStartInfo { FileName = installerPath, UseShellExecute = true });
                Close();
                _onRequestExit?.Invoke();
            }
            catch (Exception ex)
            {
                if (!IsDisposed)
                {
                    progressBar.Visible = false;
                    lblStatus.ForeColor = Palette.Error;
                    lblStatus.Text = $"下载更新失败：{ex.Message}";
                    btnCheck.Enabled = true;
                    btnInstall.Enabled = true;
                }
            }
        };

        btnBar.Controls.Add(btnCheck, 0, 0);
        btnBar.Controls.Add(btnInstall, 1, 0);
        btnBar.Controls.Add(btnClose, 2, 0);

        root.Controls.Add(lblTitle, 0, 0);
        root.Controls.Add(lblDesc, 0, 1);
        root.Controls.Add(divider, 0, 2);
        root.Controls.Add(infoTable, 0, 3);
        root.Controls.Add(statusPanel, 0, 4);
        root.Controls.Add(btnBar, 0, 5);
        Controls.Add(root);
        CancelButton = btnClose;
    }

    private int S(int px) => Math.Max(1, (int)Math.Round(px * _scale));

    protected override void Dispose(bool disposing)
    {
        base.Dispose(disposing);
        if (disposing)
        {
            _baseFont.Dispose();
            _titleFont.Dispose();
        }
    }
}
