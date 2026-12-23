using System.Drawing;
using System.Drawing.Drawing2D;
using System.Windows.Forms;

namespace TellMeApp;

internal sealed class ContextMenuState
{
    public DisplayMode Mode { get; set; } = DisplayMode.TaskbarCompact;
    public DisplayMode EffectiveMode { get; set; } = DisplayMode.TaskbarCompact;
    public DensityPreset Density { get; set; } = DensityPreset.Full;
    public TaskbarAnchor TaskbarAnchor { get; set; } = TaskbarAnchor.RightNearTray;
    public ThemePreference Theme { get; set; } = ThemePreference.System;
    public bool FlyoutPinned { get; set; }
    public bool FloatClickThrough { get; set; }
    public bool Muted { get; set; }
    public int UnreadCount { get; set; }
    public uint Dpi { get; set; } = 96;
    public string FallbackReason { get; set; } = "";
}

internal sealed class ContextMenuCallbacks
{
    public Action? HideUnpinnedFlyout { get; set; }
    public Action<DisplayMode>? SelectMode { get; set; }
    public Action<DensityPreset>? SelectDensity { get; set; }
    public Action<TaskbarAnchor>? SelectTaskbarAnchor { get; set; }
    public Action<bool>? SetPinned { get; set; }
    public Action<bool>? SetClickThrough { get; set; }
    public Action? ResetFloatingPosition { get; set; }
    public Action? MarkAllRead { get; set; }
    public Action<bool>? SetMuted { get; set; }
    public Action? OpenDashboard { get; set; }
    public Action? OpenPairTab { get; set; }
    public Action? OpenSettings { get; set; }
    public Action? OpenAbout { get; set; }
    public Action? ExitApp { get; set; }
    public Action<bool>? MenuOpenChanged { get; set; }
}

internal static class ContextMenuBuilder
{
    internal static int Scale(int px, uint dpi)
    {
        var d = dpi >= 72 ? dpi : 96u;
        return Math.Max(1, (int)Math.Round(px * (d / 96.0)));
    }

    internal static Color BlendOpaque(Color fg, Color backdrop)
    {
        if (fg.A >= 255) return fg;
        var a = fg.A / 255.0;
        var r = MathUtil.Clamp((int)Math.Round(fg.R * a + backdrop.R * (1.0 - a)), 0, 255);
        var g = MathUtil.Clamp((int)Math.Round(fg.G * a + backdrop.G * (1.0 - a)), 0, 255);
        var b = MathUtil.Clamp((int)Math.Round(fg.B * a + backdrop.B * (1.0 - a)), 0, 255);
        return Color.FromArgb(255, r, g, b);
    }

    public static ContextMenuStrip Build(
        ContextMenuState state,
        ContextMenuCallbacks callbacks,
        Action<Action> postAction,
        out Font menuFont)
    {
        var tokens = Palette.ResolveTokens(state.Theme);
        var backdrop = tokens.IsLight ? Color.White : Color.FromArgb(28, 28, 32);
        var palette = MenuPalette.FromTokens(tokens, backdrop);
        var renderer = new ThemedMenuRenderer(palette, state.Dpi);
        var font = new Font("Microsoft YaHei UI", 9f, FontStyle.Regular, GraphicsUnit.Point);
        menuFont = font;

        var minWidth = Scale(218, state.Dpi);
        var itemPadding = new Padding(Scale(8, state.Dpi), Scale(2, state.Dpi), Scale(10, state.Dpi), Scale(2, state.Dpi));
        var itemMargin = new Padding(Scale(4, state.Dpi), 0, Scale(4, state.Dpi), 0);

        var menu = CreateStyledMenu(palette, renderer, font, minWidth, state.Dpi);

        ToolStripMenuItem MakeItem(string text, Action? onClick, bool isChecked = false, bool enabled = true)
        {
            var mi = new ToolStripMenuItem(text)
            {
                Checked = isChecked,
                Enabled = enabled,
                ForeColor = enabled ? palette.TextPrimary : palette.TextDisabled,
                BackColor = palette.Surface,
                Font = font,
                Padding = itemPadding,
                Margin = itemMargin,
                AutoSize = true,
            };
            if (onClick is not null)
            {
                mi.Click += (_, _) => postAction(onClick);
            }
            return mi;
        }

        ToolStripMenuItem MakeSubMenu(string text, int subMinWidth)
        {
            var mi = new ToolStripMenuItem(text)
            {
                ForeColor = palette.TextPrimary,
                BackColor = palette.Surface,
                Font = font,
                Padding = itemPadding,
                Margin = itemMargin,
                AutoSize = true,
            };
            var dd = new ToolStripDropDownMenu
            {
                ShowImageMargin = false,
                ShowCheckMargin = true,
                Renderer = renderer,
                BackColor = palette.Surface,
                ForeColor = palette.TextPrimary,
                Font = font,
                Padding = new Padding(0, Scale(3, state.Dpi), 0, Scale(3, state.Dpi)),
                MinimumSize = new Size(subMinWidth, 0),
                DropShadowEnabled = true,
            };
            dd.HandleCreated += (_, _) =>
            {
                try { NativeMethods.ApplyWin11RoundedCorners(dd.Handle, ToColorRef(palette.Border)); } catch { }
            };
            mi.DropDown = dd;
            return mi;
        }

        ToolStripSeparator MakeSep() => new()
        {
            Margin = new Padding(Scale(8, state.Dpi), Scale(2, state.Dpi), Scale(8, state.Dpi), Scale(2, state.Dpi)),
            AutoSize = false,
            Height = Scale(5, state.Dpi),
        };

        // 1. 显示模式 ▸ (nest mode-specific placement/floating options here to keep top-level <= 10 rows)
        var modeMenu = MakeSubMenu("显示模式", Scale(196, state.Dpi));
        var isFallbackToTray = state.Mode == DisplayMode.TaskbarCompact &&
            (state.EffectiveMode != DisplayMode.TaskbarCompact || !string.IsNullOrEmpty(state.FallbackReason));
        var compactText = isFallbackToTray
            ? "任务栏紧凑条（已回退托盘）"
            : "任务栏紧凑条";
        modeMenu.DropDownItems.Add(MakeItem(
            compactText,
            () => callbacks.SelectMode?.Invoke(DisplayMode.TaskbarCompact),
            isChecked: state.Mode == DisplayMode.TaskbarCompact));
        modeMenu.DropDownItems.Add(MakeItem(
            "桌面悬浮胶囊",
            () => callbacks.SelectMode?.Invoke(DisplayMode.FloatingCapsule),
            isChecked: state.Mode == DisplayMode.FloatingCapsule));
        modeMenu.DropDownItems.Add(MakeItem(
            "仅系统托盘",
            () => callbacks.SelectMode?.Invoke(DisplayMode.TrayOnly),
            isChecked: state.Mode == DisplayMode.TrayOnly));

        if (state.Mode == DisplayMode.TaskbarCompact)
        {
            modeMenu.DropDownItems.Add(MakeSep());
            var anchorMenu = MakeSubMenu("停靠位置", Scale(156, state.Dpi));
            anchorMenu.DropDownItems.Add(MakeItem(
                "托盘左侧",
                () => callbacks.SelectTaskbarAnchor?.Invoke(TaskbarAnchor.RightNearTray),
                isChecked: state.TaskbarAnchor == TaskbarAnchor.RightNearTray));
            anchorMenu.DropDownItems.Add(MakeItem(
                "居中图标左侧",
                () => callbacks.SelectTaskbarAnchor?.Invoke(TaskbarAnchor.LeftOfCenter),
                isChecked: state.TaskbarAnchor == TaskbarAnchor.LeftOfCenter));
            modeMenu.DropDownItems.Add(anchorMenu);
        }
        else if (state.Mode == DisplayMode.FloatingCapsule)
        {
            modeMenu.DropDownItems.Add(MakeSep());
            var nextClickThrough = !state.FloatClickThrough;
            modeMenu.DropDownItems.Add(MakeItem("鼠标穿透", () => callbacks.SetClickThrough?.Invoke(nextClickThrough), isChecked: state.FloatClickThrough));
            modeMenu.DropDownItems.Add(MakeItem("重置悬浮位置", () => callbacks.ResetFloatingPosition?.Invoke()));
        }
        menu.Items.Add(modeMenu);

        // 2. 显示密度 ▸ (hidden when TrayOnly)
        if (state.Mode != DisplayMode.TrayOnly)
        {
            var densityMenu = MakeSubMenu("显示密度", Scale(168, state.Dpi));
            densityMenu.DropDownItems.Add(MakeItem(
                "完整（4 态数字）",
                () => callbacks.SelectDensity?.Invoke(DensityPreset.Full),
                isChecked: state.Density == DensityPreset.Full));
            densityMenu.DropDownItems.Add(MakeItem(
                "智能（仅活跃项）",
                () => callbacks.SelectDensity?.Invoke(DensityPreset.Balanced),
                isChecked: state.Density == DensityPreset.Balanced));
            densityMenu.DropDownItems.Add(MakeItem(
                "极简（最高优）",
                () => callbacks.SelectDensity?.Invoke(DensityPreset.Minimal),
                isChecked: state.Density == DensityPreset.Minimal));
            menu.Items.Add(densityMenu);
        }

        // 3. 钉住面板
        var nextPinned = !state.FlyoutPinned;
        menu.Items.Add(MakeItem("钉住面板", () => callbacks.SetPinned?.Invoke(nextPinned), isChecked: state.FlyoutPinned));

        menu.Items.Add(MakeSep());

        // 5-6. 全部标为已读 (N) / 静音通知
        var unread = Math.Max(0, state.UnreadCount);
        menu.Items.Add(MakeItem($"全部标为已读 ({unread})", () => callbacks.MarkAllRead?.Invoke(), enabled: unread > 0));
        var nextMuted = !state.Muted;
        menu.Items.Add(MakeItem("静音通知", () => callbacks.SetMuted?.Invoke(nextMuted), isChecked: state.Muted));

        menu.Items.Add(MakeSep());

        // 7-8. 快捷入口
        menu.Items.Add(MakeItem("打开完整看板", () => callbacks.OpenDashboard?.Invoke()));
        menu.Items.Add(MakeItem("手机扫码 / 云端同步", () => callbacks.OpenPairTab?.Invoke()));
        menu.Items.Add(MakeItem("设置…", () => callbacks.OpenSettings?.Invoke()));
        menu.Items.Add(MakeItem("关于 / 检查更新", () => callbacks.OpenAbout?.Invoke()));

        menu.Items.Add(MakeSep());

        // 9. 退出
        menu.Items.Add(MakeItem("退出 TellMe", () => callbacks.ExitApp?.Invoke()));

        return menu;
    }

    private static ContextMenuStrip CreateStyledMenu(
        MenuPalette palette,
        ThemedMenuRenderer renderer,
        Font menuFont,
        int minWidth,
        uint dpi)
    {
        var menu = new ContextMenuStrip
        {
            ShowImageMargin = false,
            ShowCheckMargin = true,
            Renderer = renderer,
            BackColor = palette.Surface,
            ForeColor = palette.TextPrimary,
            Font = menuFont,
            Padding = new Padding(0, Scale(3, dpi), 0, Scale(3, dpi)),
            MinimumSize = new Size(minWidth, 0),
            DropShadowEnabled = true,
        };
        menu.HandleCreated += (_, _) =>
        {
            try { NativeMethods.ApplyWin11RoundedCorners(menu.Handle, ToColorRef(palette.Border)); } catch { }
        };
        return menu;
    }

    private static int ToColorRef(Color c) => c.R | (c.G << 8) | (c.B << 16);

    private sealed class MenuPalette
    {
        public bool IsLight { get; private set; }
        public Color Surface { get; private set; }
        public Color Hover { get; private set; }
        public Color Border { get; private set; }
        public Color Divider { get; private set; }
        public Color TextPrimary { get; private set; }
        public Color TextMuted { get; private set; }
        public Color TextDisabled { get; private set; }
        public Color Accent { get; private set; }

        public static MenuPalette FromTokens(ThemeTokens tokens, Color backdrop)
        {
            return new MenuPalette
            {
                IsLight = tokens.IsLight,
                Surface = BlendOpaque(tokens.Surface, backdrop),
                Hover = tokens.IsLight ? Color.FromArgb(234, 240, 248) : Color.FromArgb(56, 60, 68),
                Border = BlendOpaque(tokens.SurfaceBorder, backdrop),
                Divider = BlendOpaque(tokens.Divider, backdrop),
                TextPrimary = tokens.TextPrimary,
                TextMuted = tokens.TextMuted,
                TextDisabled = tokens.TextDim,
                Accent = tokens.Accent,
            };
        }
    }

    private sealed class ThemedColorTable : ProfessionalColorTable
    {
        private readonly MenuPalette _p;

        public ThemedColorTable(MenuPalette p)
        {
            _p = p;
            UseSystemColors = false;
        }

        public override Color ToolStripDropDownBackground => _p.Surface;
        public override Color MenuBorder => _p.Border;
        public override Color MenuItemBorder => Color.Transparent;
        public override Color MenuItemSelected => _p.Hover;
        public override Color MenuItemSelectedGradientBegin => _p.Hover;
        public override Color MenuItemSelectedGradientEnd => _p.Hover;
        public override Color ImageMarginGradientBegin => _p.Surface;
        public override Color ImageMarginGradientMiddle => _p.Surface;
        public override Color ImageMarginGradientEnd => _p.Surface;
        public override Color SeparatorDark => _p.Divider;
        public override Color SeparatorLight => Color.Transparent;
    }

    private sealed class ThemedMenuRenderer : ToolStripProfessionalRenderer
    {
        private readonly MenuPalette _p;
        private readonly uint _dpi;

        public ThemedMenuRenderer(MenuPalette palette, uint dpi)
            : base(new ThemedColorTable(palette))
        {
            _p = palette;
            _dpi = dpi;
            RoundedEdges = false;
        }

        protected override void OnRenderToolStripBorder(ToolStripRenderEventArgs e)
        {
            var r = new Rectangle(0, 0, e.ToolStrip.Width - 1, e.ToolStrip.Height - 1);
            using var pen = new Pen(_p.Border, 1f);
            e.Graphics.DrawRectangle(pen, r);
        }

        protected override void OnRenderMenuItemBackground(ToolStripItemRenderEventArgs e)
        {
            var g = e.Graphics;
            var rect = new Rectangle(Scale(4, _dpi), 0, Math.Max(1, e.Item.Width - Scale(8, _dpi)), e.Item.Height);
            if (e.Item.Selected && e.Item.Enabled)
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                using var path = CreateRoundedRect(rect, Scale(5, _dpi));
                using var brush = new SolidBrush(_p.Hover);
                g.FillPath(brush, path);
            }
            else
            {
                using var brush = new SolidBrush(_p.Surface);
                g.FillRectangle(brush, e.Item.ContentRectangle);
            }
        }

        protected override void OnRenderItemText(ToolStripItemTextRenderEventArgs e)
        {
            e.TextColor = e.Item.Enabled ? _p.TextPrimary : _p.TextDisabled;
            base.OnRenderItemText(e);
        }

        protected override void OnRenderItemCheck(ToolStripItemImageRenderEventArgs e)
        {
            var g = e.Graphics;
            var prev = g.SmoothingMode;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            var r = e.ImageRectangle;
            var cx = r.Left + r.Width / 2f;
            var cy = r.Top + r.Height / 2f;
            var s = Math.Max(3f, Scale(4, _dpi));
            using var pen = new Pen(_p.Accent, Math.Max(1.6f, _dpi / 96f * 1.6f))
            {
                StartCap = LineCap.Round,
                EndCap = LineCap.Round,
                LineJoin = LineJoin.Round,
            };
            g.DrawLines(pen, new[]
            {
                new PointF(cx - s, cy + s * 0.05f),
                new PointF(cx - s * 0.25f, cy + s * 0.8f),
                new PointF(cx + s * 1.05f, cy - s * 0.7f),
            });
            g.SmoothingMode = prev;
        }

        protected override void OnRenderArrow(ToolStripArrowRenderEventArgs e)
        {
            var g = e.Graphics;
            var prev = g.SmoothingMode;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            var r = e.ArrowRectangle;
            var cx = r.Left + r.Width / 2f;
            var cy = r.Top + r.Height / 2f;
            var half = Math.Max(2.5f, Scale(3, _dpi));
            var color = e.Item.Enabled ? _p.TextMuted : _p.TextDisabled;
            using var pen = new Pen(color, Math.Max(1.3f, _dpi / 96f * 1.3f))
            {
                StartCap = LineCap.Round,
                EndCap = LineCap.Round,
                LineJoin = LineJoin.Round,
            };
            g.DrawLines(pen, new[]
            {
                new PointF(cx - half * 0.6f, cy - half),
                new PointF(cx + half * 0.6f, cy),
                new PointF(cx - half * 0.6f, cy + half),
            });
            g.SmoothingMode = prev;
        }

        protected override void OnRenderSeparator(ToolStripSeparatorRenderEventArgs e)
        {
            var g = e.Graphics;
            var y = e.Item.Height / 2;
            using var pen = new Pen(_p.Divider, 1f);
            g.DrawLine(pen, Scale(6, _dpi), y, Math.Max(Scale(6, _dpi), e.Item.Width - Scale(6, _dpi)), y);
        }

        private static GraphicsPath CreateRoundedRect(Rectangle bounds, int radius)
        {
            var path = new GraphicsPath();
            var d = Math.Max(2, radius * 2);
            if (d > bounds.Width) d = bounds.Width;
            if (d > bounds.Height) d = bounds.Height;
            path.AddArc(bounds.Left, bounds.Top, d, d, 180, 90);
            path.AddArc(bounds.Right - d, bounds.Top, d, d, 270, 90);
            path.AddArc(bounds.Right - d, bounds.Bottom - d, d, d, 0, 90);
            path.AddArc(bounds.Left, bounds.Bottom - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }
    }
}

internal sealed class ContextMenuHost : IDisposable
{
    private readonly ContextMenuCallbacks _callbacks;
    private MenuOwnerForm? _menuOwner;
    private ContextMenuStrip? _menu;
    private Font? _menuFont;
    private bool _isOpen;
    private bool _disposed;

    public bool IsOpen => _isOpen;

    public ContextMenuHost(ContextMenuCallbacks callbacks)
    {
        _callbacks = callbacks ?? new ContextMenuCallbacks();
    }

    public void HideMenu()
    {
        var menu = _menu;
        if (menu is not null && !menu.IsDisposed)
        {
            try
            {
                if (menu.Visible) menu.Close(ToolStripDropDownCloseReason.AppFocusChange);
            }
            catch { }
        }
        HideMenuOwner();
    }

    public void ShowContextMenu(
        Control ownerHost,
        Point screenAnchor,
        Rectangle widgetAnchorRect,
        bool fromTray,
        ContextMenuState state)
    {
        if (_disposed || ownerHost.IsDisposed) return;

        // 1) Hide unpinned flyout FIRST so it never competes with the context menu.
        try { _callbacks.HideUnpinnedFlyout?.Invoke(); } catch { }

        DisposeCurrentMenu();

        void PostToUi(Action action)
        {
            if (_disposed || ownerHost.IsDisposed) return;
            try
            {
                if (ownerHost.IsHandleCreated)
                {
                    ownerHost.BeginInvoke(action);
                    return;
                }
            }
            catch { }
            action();
        }

        var menu = ContextMenuBuilder.Build(state, _callbacks, PostToUi, out var font);
        _menu = menu;
        _menuFont = font;

        menu.Opening += (_, _) =>
        {
            if (!ReferenceEquals(_menu, menu)) return;
            _isOpen = true;
            _callbacks.MenuOpenChanged?.Invoke(true);
        };
        menu.Closed += (_, _) =>
        {
            if (!ReferenceEquals(_menu, menu)) return;
            _isOpen = false;
            HideMenuOwner();
            _callbacks.MenuOpenChanged?.Invoke(false);
        };

        // 2) Measure and compute non-overlapping position inside the active monitor's working area.
        var menuSize = menu.GetPreferredSize(Size.Empty);
        if (menuSize.Width < 120 || menuSize.Height < 60)
        {
            menuSize = new Size(
                Math.Max(ContextMenuBuilder.Scale(218, state.Dpi), menuSize.Width),
                Math.Max(ContextMenuBuilder.Scale(240, state.Dpi), menuSize.Height));
        }

        var screen = widgetAnchorRect.Width > 0 && widgetAnchorRect.Height > 0
            ? Screen.FromRectangle(widgetAnchorRect)
            : Screen.FromPoint(screenAnchor);
        var workArea = screen.WorkingArea;

        Rectangle anchorRect;
        int gapPx;
        if (fromTray)
        {
            gapPx = 4;
            if (widgetAnchorRect.Width > 0 && widgetAnchorRect.Height > 0)
            {
                anchorRect = widgetAnchorRect;
            }
            else
            {
                // Anchor near cursor X flush against the nearest screen work-area edge (typically bottom taskbar).
                var y = screenAnchor.Y >= workArea.Bottom - 2 ? workArea.Bottom : screenAnchor.Y;
                anchorRect = new Rectangle(screenAnchor.X, y, 1, 1);
            }
        }
        else
        {
            gapPx = 6;
            anchorRect = widgetAnchorRect.Width > 0 && widgetAnchorRect.Height > 0
                ? widgetAnchorRect
                : new Rectangle(screenAnchor.X, screenAnchor.Y, 1, 1);
        }

        var placement = FlyoutPlacementSolver.ComputeContextMenuAnchor(anchorRect, workArea, menuSize, gapPx);
        var topLeft = new Point(placement.Left, placement.Top);

        // 3) Win32 KB 135788-compliant owner: visible 1x1 near-invisible WS_EX_TOOLWINDOW
        //    (NO WS_EX_APPWINDOW, NO WS_EX_NOACTIVATE) so SetForegroundWindow succeeds and
        //    click-outside always dismisses ContextMenuStrip reliably without appearing in Alt+Tab.
        var menuOwner = EnsureMenuOwner();
        menuOwner.Location = topLeft;
        menuOwner.Show();
        try
        {
            NativeMethods.SetForegroundWindow(menuOwner.Handle);
            menuOwner.Activate();
        }
        catch { }

        _isOpen = true;
        _callbacks.MenuOpenChanged?.Invoke(true);
        menu.Show(menuOwner, Point.Empty, ToolStripDropDownDirection.BelowRight);
    }

    private MenuOwnerForm EnsureMenuOwner()
    {
        if (_menuOwner is null || _menuOwner.IsDisposed)
        {
            _menuOwner = new MenuOwnerForm();
            _ = _menuOwner.Handle;
        }
        return _menuOwner;
    }

    private void HideMenuOwner()
    {
        var owner = _menuOwner;
        if (owner is null || owner.IsDisposed) return;
        try
        {
            if (owner.Visible) owner.Hide();
        }
        catch { }
    }

    private void DisposeCurrentMenu()
    {
        var oldMenu = _menu;
        var oldFont = _menuFont;
        _menu = null;
        _menuFont = null;

        if (_isOpen)
        {
            _isOpen = false;
            try { _callbacks.MenuOpenChanged?.Invoke(false); } catch { }
        }

        if (oldMenu is not null)
        {
            try
            {
                if (oldMenu.Visible) oldMenu.Close(ToolStripDropDownCloseReason.AppFocusChange);
            }
            catch { }
            try
            {
                DisposeDropDownsRecursive(oldMenu.Items);
                oldMenu.Dispose();
            }
            catch { }
        }

        HideMenuOwner();

        if (oldFont is not null)
        {
            try { oldFont.Dispose(); } catch { }
        }
    }

    private static void DisposeDropDownsRecursive(ToolStripItemCollection items)
    {
        foreach (ToolStripItem item in items)
        {
            if (item is ToolStripMenuItem mi && mi.HasDropDownItems)
            {
                DisposeDropDownsRecursive(mi.DropDownItems);
                mi.DropDown?.Dispose();
            }
        }
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        DisposeCurrentMenu();
        var owner = _menuOwner;
        _menuOwner = null;
        if (owner is not null)
        {
            try { owner.Dispose(); } catch { }
        }
    }

    private sealed class MenuOwnerForm : Form
    {
        protected override CreateParams CreateParams
        {
            get
            {
                var cp = base.CreateParams;
                cp.ExStyle |= NativeMethods.WS_EX_TOOLWINDOW | NativeMethods.WS_EX_TOPMOST;
                cp.ExStyle &= ~NativeMethods.WS_EX_APPWINDOW;
                cp.ExStyle &= ~NativeMethods.WS_EX_NOACTIVATE;
                return cp;
            }
        }

        public MenuOwnerForm()
        {
            ShowInTaskbar = false;
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            Size = new Size(1, 1);
            MinimumSize = new Size(1, 1);
            Opacity = 0.01;
            TopMost = true;
        }
    }
}
