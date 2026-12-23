using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.Runtime.InteropServices;
using System.Windows.Forms;

namespace TellMeApp;

internal sealed class AmbientWidgetForm : Form
{
    private const int GwlExStyle = NativeMethods.GWL_EXSTYLE;
    private const uint SwpFrameChanged = 0x0020;
    private const int ZOrderWatchdogIntervalMs = 100;
    private const int HoverPollIntervalMs = 50;
    private const int AnimationIntervalMs = 70; // ~14 fps when active; stopped when idle
    private const int EdgeMarginLogical = 8;
    private const int SnapThresholdLogical = 28;
    private const int ShadowPadLogical = 4;
    private const int CollapseSliverLogical = 8;
    private const int MinHitAlpha = 1;

    private readonly DragHoverStateMachine _fsm = new();
    private readonly System.Windows.Forms.Timer _hoverTimer;
    private readonly System.Windows.Forms.Timer _animTimer;
    private readonly System.Windows.Forms.Timer _zOrderTimer;

    private UiPrefs _prefs = new();
    private CountsState _counts = new();
    private HubConnectionState _connState = HubConnectionState.Connecting;
    private bool _muted;
    private TaskbarSnapshot _lastSnapshot = new()
    {
        Valid = false,
        Dpi = 96,
        Edge = TaskbarEdge.Bottom,
        ProbeSource = "unavailable",
    };

    private DensityPreset _effectiveDensity = DensityPreset.Full;
    private string _fallbackReason = "";
    private bool _suppressedByShell;
    private bool _suppressedByFullscreen;
    private bool _clickThroughApplied;
    private bool _hovered;
    private bool _isDragging;
    private bool _flyoutVisible;
    private Rectangle _flyoutBounds;
    private Rectangle _currentBounds;
    private Rectangle _pillRectInWindow;
    private Point _dragStartWindowPos;
    private Point _dragStartCursorPos;
    private IntPtr _lastFgHwnd;
    private uint _currentDpi = 96;
    private double _pulsePhase;
    private double _collapseProgress;
    private bool _disposing;
    private bool _mouseLeavePendingAfterHover;

    public event Action<bool>? RequestShowFlyout;
    public event Action? RequestHideHoverFlyout;
    public event Action? RequestToggleFlyout;
    public event Action? RequestFocusUrgent;
    public event Action<Point>? RequestContextMenu;
    public event Action<double, double, string>? FloatingPositionCommitted;
    public event Action<string>? FallbackStatusChanged;

    public DisplayMode EffectiveMode =>
        _prefs.Mode == DisplayMode.TaskbarCompact && !string.IsNullOrEmpty(_fallbackReason)
            ? DisplayMode.TrayOnly
            : _prefs.Mode;
    public DensityPreset EffectiveDensity => _effectiveDensity;
    public string CurrentFallbackReason => _fallbackReason;
    public bool IsSuppressedByShell => _suppressedByShell;
    public bool IsSuppressedByFullscreen => _suppressedByFullscreen;

    protected override bool ShowWithoutActivation => true;

    protected override CreateParams CreateParams
    {
        get
        {
            var cp = base.CreateParams;
            cp.Style |= NativeMethods.WS_POPUP;
            cp.ExStyle |= NativeMethods.WS_EX_TOPMOST
                | NativeMethods.WS_EX_TOOLWINDOW
                | NativeMethods.WS_EX_NOACTIVATE
                | NativeMethods.WS_EX_LAYERED;
            cp.ExStyle &= ~NativeMethods.WS_EX_APPWINDOW;
            if (_clickThroughApplied)
            {
                cp.ExStyle |= NativeMethods.WS_EX_TRANSPARENT;
            }
            return cp;
        }
    }

    public AmbientWidgetForm()
    {
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        StartPosition = FormStartPosition.Manual;
        AutoScaleMode = AutoScaleMode.None;
        Opacity = 1.0; // Critical: NEVER set Opacity < 1 or TransparencyKey with UpdateLayeredWindow
        TopMost = true;
        DoubleBuffered = false;
        Text = "TellMe Ambient";
        SetStyle(ControlStyles.Selectable, false);

        _hoverTimer = new System.Windows.Forms.Timer { Interval = HoverPollIntervalMs };
        _hoverTimer.Tick += OnHoverTimerTick;

        _animTimer = new System.Windows.Forms.Timer { Interval = AnimationIntervalMs };
        _animTimer.Tick += OnAnimTimerTick;

        _zOrderTimer = new System.Windows.Forms.Timer { Interval = ZOrderWatchdogIntervalMs };
        _zOrderTimer.Tick += (_, _) => ReassertZOrderIfAllowed();

        _fsm.HoverDelayMs = _prefs.HoverDelayMs;
        _collapseProgress = ShouldTargetCollapsed() ? 1.0 : 0.0;
    }

    public void ApplyState(CountsState counts, HubConnectionState connState, bool muted)
    {
        if (_disposing || IsDisposed) return;
        _counts = counts?.Clone() ?? new CountsState();
        _connState = connState;
        _muted = muted;

        if (Visible && IsHandleCreated)
        {
            if (_prefs.Mode == DisplayMode.TaskbarCompact)
            {
                EnsureShownOrHidden();
                return;
            }
            RelayoutAndRender(allowShowHide: false);
        }
        else if (_prefs.Mode == DisplayMode.TaskbarCompact)
        {
            EnsureShownOrHidden();
        }
        SyncAnimationTimer();
    }

    public void ApplyPrefs(UiPrefs prefs)
    {
        if (_disposing || IsDisposed) return;
        var prevMode = _prefs.Mode;
        _prefs = ClonePrefs(prefs);
        _prefs.Normalize();
        _fsm.HoverDelayMs = _prefs.HoverDelayMs;

        if (!_prefs.HoverEnabled)
        {
            _fsm.CancelPendingHover();
            _hoverTimer.Stop();
        }

        if (_prefs.Mode != DisplayMode.FloatingCapsule && _isDragging)
        {
            _isDragging = false;
            Capture = false;
            _fsm.OnCaptureLost(NowMs());
        }

        if (!_prefs.FullscreenAutoHide)
        {
            _suppressedByFullscreen = false;
        }
        else if (_lastFgHwnd != IntPtr.Zero)
        {
            _suppressedByFullscreen = ShellFlyoutDetector.IsFullscreenActive(_lastFgHwnd, GetRelevantMonitorBounds());
        }

        SetClickThrough(_prefs.Mode == DisplayMode.FloatingCapsule && _prefs.FloatClickThrough);

        if (prevMode != _prefs.Mode)
        {
            _hovered = false;
            _fsm.OnPointerLeave();
            _hoverTimer.Stop();
        }

        _collapseProgress = ShouldTargetCollapsed() ? 1.0 : 0.0;
        EnsureShownOrHidden();
        SyncAnimationTimer();
    }

    public void ApplyTaskbarSnapshot(TaskbarSnapshot snapshot)
    {
        if (_disposing || IsDisposed || snapshot is null) return;
        _lastSnapshot = snapshot;
        if (snapshot.Dpi >= 72)
        {
            _currentDpi = snapshot.Dpi;
        }
        EnsureShownOrHidden();
    }

    public void NotifyShellForeground(IntPtr fgHwnd)
    {
        if (_disposing || IsDisposed) return;
        _lastFgHwnd = fgHwnd;
        var prevShell = _suppressedByShell;
        _suppressedByShell = ShellFlyoutDetector.IsShellFlyoutActive(fgHwnd);
        var prevFullscreen = _suppressedByFullscreen;
        _suppressedByFullscreen = _prefs.FullscreenAutoHide
            && ShellFlyoutDetector.IsFullscreenActive(fgHwnd, GetRelevantMonitorBounds());

        if (prevFullscreen != _suppressedByFullscreen)
        {
            EnsureShownOrHidden();
        }
        else if (!_suppressedByShell && !_suppressedByFullscreen)
        {
            ReassertZOrderIfAllowed();
        }
        SyncAnimationTimer();
    }

    public void NotifyFlyoutVisibilityChanged(bool isVisible, Rectangle flyoutBounds)
    {
        if (_disposing || IsDisposed) return;
        _flyoutVisible = isVisible;
        _flyoutBounds = flyoutBounds;
        if (isVisible)
        {
            _mouseLeavePendingAfterHover = false;
        }
        else
        {
            // Re-sync hover flag in case WM_MOUSELEAVE was swallowed while Flyout was open.
            var anchor = GetAnchorScreenBounds();
            if (anchor.Width > 0 && anchor.Height > 0)
            {
                anchor.Inflate(2, 2);
                if (!anchor.Contains(Cursor.Position))
                {
                    _hovered = false;
                    _fsm.OnPointerLeave();
                }
            }
        }
        SyncAnimationTimer();
        if (Visible && IsHandleCreated)
        {
            RenderLayered();
        }
    }

    public void ResetFloatingPosition()
    {
        if (_disposing || IsDisposed) return;
        _prefs.FloatMonitorDevice = "";
        _prefs.FloatNormX = 0.98;
        _prefs.FloatNormY = 0.96;
        if (_prefs.Mode == DisplayMode.FloatingCapsule)
        {
            EnsureShownOrHidden();
        }
        FloatingPositionCommitted?.Invoke(0.98, 0.96, "");
    }

    public void ReassertZOrderIfAllowed()
    {
        if (_disposing || IsDisposed || !IsHandleCreated || !Visible) return;
        if (_isDragging) return;

        // 1) Hover-stuck self-heal: clear hover wash if cursor left without firing WM_MOUSELEAVE.
        if (_hovered && !_flyoutVisible)
        {
            var anchor = GetAnchorScreenBounds();
            if (anchor.Width > 0 && anchor.Height > 0)
            {
                anchor.Inflate(2, 2);
                if (!anchor.Contains(Cursor.Position))
                {
                    _hovered = false;
                    _fsm.OnPointerLeave();
                    SyncAnimationTimer();
                    RenderLayered();
                }
            }
        }

        // 2) Always re-check live foreground so _suppressedByShell can NEVER get stuck true.
        var fg = NativeMethods.GetForegroundWindow();
        if (ShellFlyoutDetector.IsShellFlyoutActive(fg))
        {
            _suppressedByShell = true;
            return;
        }
        _suppressedByShell = false;

        if (_prefs.FullscreenAutoHide && ShellFlyoutDetector.IsFullscreenActive(fg, GetRelevantMonitorBounds()))
        {
            _suppressedByFullscreen = true;
            EnsureShownOrHidden();
            return;
        }
        _suppressedByFullscreen = false;

        // 3) Avoid redundant SetWindowPos in TaskbarCompact unless Shell_TrayWnd actually jumped above us.
        if (_prefs.Mode == DisplayMode.TaskbarCompact && _lastSnapshot.TrayHwnd != IntPtr.Zero)
        {
            if (!IsWindowAbove(Handle, _lastSnapshot.TrayHwnd))
            {
                return;
            }
        }

        NativeMethods.SetWindowPos(
            Handle,
            NativeMethods.HWND_TOPMOST,
            0, 0, 0, 0,
            NativeMethods.SWP_NOACTIVATE
            | NativeMethods.SWP_NOSIZE
            | NativeMethods.SWP_NOMOVE
            | NativeMethods.SWP_NOREDRAW);
    }

    private static bool IsWindowAbove(IntPtr self, IntPtr maybeAbove)
    {
        if (self == IntPtr.Zero || maybeAbove == IntPtr.Zero) return false;
        var cur = self;
        for (int i = 0; i < 256; i++)
        {
            cur = NativeMethods.GetWindow(cur, NativeMethods.GW_HWNDPREV);
            if (cur == IntPtr.Zero) return false;
            if (cur == maybeAbove) return true;
        }
        return false;
    }

    public Rectangle GetAnchorScreenBounds()
    {
        if (_pillRectInWindow.Width > 0 && _pillRectInWindow.Height > 0 && _currentBounds.Width > 0)
        {
            return new Rectangle(
                _currentBounds.X + _pillRectInWindow.X,
                _currentBounds.Y + _pillRectInWindow.Y,
                _pillRectInWindow.Width,
                _pillRectInWindow.Height);
        }
        return _currentBounds.Width > 0 && _currentBounds.Height > 0 ? _currentBounds : Bounds;
    }

    public void EnsureShownOrHidden()
    {
        if (_disposing || IsDisposed) return;
        RelayoutAndRender(allowShowHide: true);
    }

    private void RelayoutAndRender(bool allowShowHide)
    {
        if (_prefs.Mode == DisplayMode.TrayOnly)
        {
            UpdateFallbackReason("");
            HideSurface();
            return;
        }

        if (_prefs.Mode == DisplayMode.TaskbarCompact)
        {
            var reason = ValidateTaskbarSnapshot(_lastSnapshot);
            if (!string.IsNullOrEmpty(reason))
            {
                UpdateFallbackReason(reason);
                HideSurface();
                return;
            }

            var dpi = _lastSnapshot.Dpi >= 72 ? _lastSnapshot.Dpi : _currentDpi;
            _currentDpi = dpi;
            var taskbarH = Math.Max(24, _lastSnapshot.TaskbarRect.Height);
            var fullW = MeasureDensityPillWidth(DensityPreset.Full, dpi, taskbarMode: true);
            var balancedW = MeasureDensityPillWidth(DensityPreset.Balanced, dpi, taskbarMode: true);
            var minimalW = MeasureDensityPillWidth(DensityPreset.Minimal, dpi, taskbarMode: true);

            var gap = TaskbarGapSolver.Resolve(
                _lastSnapshot.TaskbarRect,
                _lastSnapshot.TrayNotifyRect,
                _lastSnapshot.LeftGap,
                _lastSnapshot.RightGap,
                _prefs.TaskbarAnchor,
                _prefs.Density,
                fullW,
                balancedW,
                minimalW,
                taskbarH,
                marginPx: ScalePx(6, dpi),
                offsetRatio: _prefs.TaskbarOffsetRatio);

            if (gap.FallbackToTray)
            {
                UpdateFallbackReason(gap.Reason);
                HideSurface();
                return;
            }

            UpdateFallbackReason("");
            _effectiveDensity = gap.EffectiveDensity;
            _currentBounds = gap.TargetRect;

            var innerH = MathUtil.Clamp(
                Math.Min(taskbarH - ScalePx(6, dpi), ScalePx(36, dpi)),
                ScalePx(20, dpi),
                taskbarH);
            var innerY = (gap.TargetRect.Height - innerH) / 2;
            _pillRectInWindow = new Rectangle(0, innerY, gap.TargetRect.Width, innerH);

            if (_suppressedByFullscreen)
            {
                HideSurface();
                return;
            }

            SetClickThrough(false);
            EnsureHandleCreated();
            RenderLayered();
            if (allowShowHide)
            {
                ShowSurfaceNoActivate();
            }
            SyncAnimationTimer();
            return;
        }

        // FloatingCapsule mode
        UpdateFallbackReason("");
        _effectiveDensity = _prefs.Density;

        var screen = ResolveTargetScreen(_prefs.FloatMonitorDevice);
        var wa = screen.WorkingArea;
        var floatDpi = EstimateScreenDpi(screen);
        _currentDpi = floatDpi;

        var shadowPad = ScalePx(ShadowPadLogical, floatDpi);
        var expandedPillW = MeasureDensityPillWidth(_effectiveDensity, floatDpi, taskbarMode: false);
        var expandedPillH = ScalePx(32, floatDpi);
        var expandedWinSize = new Size(expandedPillW + shadowPad * 2, expandedPillH + shadowPad * 2);

        if (!_isDragging)
        {
            var expandedPos = ComputeFloatingWindowOrigin(expandedWinSize, wa, shadowPad, floatDpi);
            var collapsedRight = IsAnchoredRight(expandedPos.X + expandedWinSize.Width / 2, wa);
            var sliverW = Math.Max(CollapseSliverLogical, ScalePx(CollapseSliverLogical, floatDpi));
            var curPillW = (int)Math.Round(expandedPillW + (sliverW - expandedPillW) * _collapseProgress);
            curPillW = MathUtil.Clamp(curPillW, sliverW, expandedPillW);

            var pillLeftInWin = shadowPad;
            var totalW = curPillW + shadowPad * 2;
            var winX = collapsedRight
                ? (expandedPos.X + expandedWinSize.Width - totalW)
                : expandedPos.X;

            if (_collapseProgress >= 0.99 && _prefs.FloatAutoCollapse)
            {
                // Flush sliver against the snapped working area edge
                winX = collapsedRight
                    ? wa.Right - totalW + shadowPad
                    : wa.Left - shadowPad;
            }

            _currentBounds = new Rectangle(winX, expandedPos.Y, totalW, expandedWinSize.Height);
            _pillRectInWindow = new Rectangle(pillLeftInWin, shadowPad, curPillW, expandedPillH);
        }

        if (_suppressedByFullscreen)
        {
            HideSurface();
            return;
        }

        SetClickThrough(_prefs.FloatClickThrough);
        EnsureHandleCreated();
        RenderLayered();
        if (allowShowHide)
        {
            ShowSurfaceNoActivate();
        }
        SyncAnimationTimer();
    }

    private void ShowSurfaceNoActivate()
    {
        EnsureHandleCreated();
        var wasVisible = Visible;
        var fg = NativeMethods.GetForegroundWindow();
        if (ShellFlyoutDetector.IsShellFlyoutActive(fg))
        {
            _suppressedByShell = true;
        }

        if (!wasVisible)
        {
            Show();
        }
        if (!_suppressedByShell && !_suppressedByFullscreen)
        {
            var flags = NativeMethods.SWP_NOACTIVATE | NativeMethods.SWP_SHOWWINDOW;
            if (wasVisible)
            {
                flags |= NativeMethods.SWP_NOZORDER;
            }
            NativeMethods.SetWindowPos(
                Handle,
                NativeMethods.HWND_TOPMOST,
                _currentBounds.X,
                _currentBounds.Y,
                _currentBounds.Width,
                _currentBounds.Height,
                flags);
        }
        if (!_zOrderTimer.Enabled)
        {
            _zOrderTimer.Start();
        }
    }

    private void HideSurface()
    {
        _hoverTimer.Stop();
        _animTimer.Stop();
        _zOrderTimer.Stop();
        _hovered = false;
        _fsm.OnPointerLeave();
        if (Visible)
        {
            Hide();
        }
    }

    private void EnsureHandleCreated()
    {
        if (!IsHandleCreated)
        {
            CreateHandle();
        }
    }

    private void SetClickThrough(bool enable)
    {
        if (_clickThroughApplied == enable) return;
        _clickThroughApplied = enable;

        if (!IsHandleCreated) return;
        var ex = GetWindowExStyle(Handle);
        var exVal = ex.ToInt64();
        var flag = (long)(uint)NativeMethods.WS_EX_TRANSPARENT;
        var next = new IntPtr(enable
            ? (exVal | flag)
            : (exVal & ~flag));
        if (next != ex)
        {
            SetWindowExStyle(Handle, next);
            NativeMethods.SetWindowPos(
                Handle,
                IntPtr.Zero,
                0, 0, 0, 0,
                SwpFrameChanged
                | NativeMethods.SWP_NOACTIVATE
                | NativeMethods.SWP_NOSIZE
                | NativeMethods.SWP_NOMOVE
                | NativeMethods.SWP_NOZORDER);
        }
    }

    private void RenderLayered()
    {
        if (_disposing || IsDisposed || !IsHandleCreated) return;
        var w = Math.Max(8, _currentBounds.Width);
        var h = Math.Max(8, _currentBounds.Height);

        var screenDc = NativeMethods.GetDC(IntPtr.Zero);
        if (screenDc == IntPtr.Zero) return;

        var memDc = IntPtr.Zero;
        var hBitmap = IntPtr.Zero;
        var oldBitmap = IntPtr.Zero;

        try
        {
            memDc = NativeMethods.CreateCompatibleDC(screenDc);
            if (memDc == IntPtr.Zero) return;

            var bmi = new NativeMethods.BITMAPINFO
            {
                bmiHeader = new NativeMethods.BITMAPINFOHEADER
                {
                    biSize = (uint)Marshal.SizeOf(typeof(NativeMethods.BITMAPINFOHEADER)),
                    biWidth = w,
                    biHeight = -h, // top-down DIB
                    biPlanes = 1,
                    biBitCount = 32,
                    biCompression = 0, // BI_RGB
                },
            };

            hBitmap = NativeMethods.CreateDIBSection(screenDc, ref bmi, 0, out var bits, IntPtr.Zero, 0);
            if (hBitmap == IntPtr.Zero || bits == IntPtr.Zero) return;

            oldBitmap = NativeMethods.SelectObject(memDc, hBitmap);

            using (var bmp = new Bitmap(w, h, w * 4, PixelFormat.Format32bppPArgb, bits))
            using (var g = Graphics.FromImage(bmp))
            {
                g.Clear(Color.Transparent);
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;

                DrawWidgetSurface(g, new Size(w, h));
            }

            var dst = new NativeMethods.POINT(_currentBounds.X, _currentBounds.Y);
            var size = new NativeMethods.SIZE(w, h);
            var src = new NativeMethods.POINT(0, 0);
            var blend = new NativeMethods.BLENDFUNCTION
            {
                BlendOp = NativeMethods.AC_SRC_OVER,
                BlendFlags = 0,
                SourceConstantAlpha = 255,
                AlphaFormat = NativeMethods.AC_SRC_ALPHA,
            };

            NativeMethods.UpdateLayeredWindow(
                Handle,
                screenDc,
                ref dst,
                ref size,
                memDc,
                ref src,
                0,
                ref blend,
                NativeMethods.ULW_ALPHA);
        }
        catch { }
        finally
        {
            if (oldBitmap != IntPtr.Zero && memDc != IntPtr.Zero) NativeMethods.SelectObject(memDc, oldBitmap);
            if (hBitmap != IntPtr.Zero) NativeMethods.DeleteObject(hBitmap);
            if (memDc != IntPtr.Zero) NativeMethods.DeleteDC(memDc);
            NativeMethods.ReleaseDC(IntPtr.Zero, screenDc);
        }
    }

    private void DrawWidgetSurface(Graphics g, Size size)
    {
        var tokens = Palette.ResolveTokens(_prefs.Theme);
        var isTaskbar = _prefs.Mode == DisplayMode.TaskbarCompact;
        var dpi = _currentDpi >= 72 ? _currentDpi : 96;
        var pillRect = _pillRectInWindow.Width > 0
            ? _pillRectInWindow
            : new Rectangle(0, 0, size.Width, size.Height);

        var isUrgentOrActive = _counts.WaitingInput > 0 || _counts.CompletedUnread > 0;
        var opacityScale = 1.0;
        if (!isTaskbar && !_hovered && !_isDragging && !_flyoutVisible && !isUrgentOrActive)
        {
            opacityScale = MathUtil.Clamp(_prefs.FloatIdleOpacity, 0.35, 1.0);
        }

        // Sliver collapsed rendering for FloatingCapsule auto-collapse
        if (!isTaskbar && _collapseProgress >= 0.85)
        {
            var sliverColor = _connState == HubConnectionState.Connected
                ? Palette.ColorForPriority(_counts.TopPriority)
                : Palette.Idle;
            var radius = Math.Max(3, pillRect.Width / 2);
            using var sliverPath = CreateRoundedRect(pillRect, radius);
            var baseA = ScaleAlpha(230, opacityScale, minAlpha: 140);
            using var fill = new SolidBrush(Color.FromArgb(baseA, sliverColor));
            g.FillPath(fill, sliverPath);
            using var pen = new Pen(Color.FromArgb(ScaleAlpha(70, opacityScale, minAlpha: 30), tokens.IsLight ? Color.Black : Color.White), 1f);
            g.DrawPath(pen, sliverPath);

            if (_counts.WaitingInput > 0 && _prefs.BreathPulseEnabled)
            {
                var pulse = 0.5 + 0.5 * Math.Sin(_pulsePhase);
                using var glow = new Pen(Color.FromArgb((int)(140 * pulse), Palette.Waiting), Math.Max(1.2f, ScaleF(1.6f, dpi)));
                g.DrawPath(glow, sliverPath);
            }
            return;
        }

        var cornerRadius = isTaskbar
            ? ScalePx(6, dpi)
            : Math.Max(ScalePx(10, dpi), pillRect.Height / 2);

        if (isTaskbar)
        {
            // Virtually invisible hit-fill (alpha=1) across entire slot so clicks between dots hit cleanly
            // without drawing a faint rectangular halo around the rounded hover pill.
            var fullHitRect = new Rectangle(0, 0, size.Width, size.Height);
            using (var hitBrush = new SolidBrush(Color.FromArgb(MinHitAlpha, 0, 0, 0)))
            {
                g.FillRectangle(hitBrush, fullHitRect);
            }

            if (_hovered || _flyoutVisible)
            {
                using var path = CreateRoundedRect(pillRect, cornerRadius);
                var hoverColor = tokens.IsLight
                    ? Color.FromArgb(16, 0, 0, 0)
                    : Color.FromArgb(30, 255, 255, 255);
                var borderColor = tokens.IsLight
                    ? Color.FromArgb(18, 0, 0, 0)
                    : Color.FromArgb(24, 255, 255, 255);
                using var brush = new SolidBrush(hoverColor);
                using var pen = new Pen(borderColor, 1f);
                g.FillPath(brush, path);
                g.DrawPath(pen, path);
            }
        }
        else
        {
            // Soft outer alpha shadow for floating capsule
            var shadowPad = ScalePx(ShadowPadLogical, dpi);
            for (int i = shadowPad; i >= 1; i--)
            {
                var sr = Rectangle.Inflate(pillRect, i, i);
                sr.Offset(0, Math.Max(1, i / 2));
                using var sp = CreateRoundedRect(sr, cornerRadius + i);
                var sa = ScaleAlpha(Math.Max(6, (shadowPad - i + 1) * 9), opacityScale, minAlpha: 4);
                using var sb = new SolidBrush(Color.FromArgb(sa, 0, 0, 0));
                g.FillPath(sb, sp);
            }

            using var path = CreateRoundedRect(pillRect, cornerRadius);
            var bgBase = (_hovered || _flyoutVisible) ? tokens.SurfaceHover : tokens.Surface;
            var bgAlpha = ScaleAlpha(bgBase.A, opacityScale, minAlpha: MinHitAlpha);
            using var bgBrush = new SolidBrush(Color.FromArgb(bgAlpha, bgBase.R, bgBase.G, bgBase.B));
            g.FillPath(bgBrush, path);

            var borderA = ScaleAlpha(tokens.SurfaceBorder.A, opacityScale, minAlpha: MinHitAlpha);
            using var borderPen = new Pen(Color.FromArgb(borderA, tokens.SurfaceBorder.R, tokens.SurfaceBorder.G, tokens.SurfaceBorder.B), 1f);
            g.DrawPath(borderPen, path);
        }

        // Content faded gently only during collapse transition
        var contentScale = opacityScale * (1.0 - MathUtil.Clamp(_collapseProgress * 1.4, 0.0, 1.0));
        if (contentScale <= 0.08) return;

        using var font = CreateUiFont(dpi, isTaskbar);
        using var sf = new StringFormat(StringFormat.GenericTypographic)
        {
            Alignment = StringAlignment.Center,
            LineAlignment = StringAlignment.Center,
            FormatFlags = StringFormatFlags.NoWrap,
        };

        var dotSize = ScaleF(isTaskbar ? 7.5f : 8f, dpi);
        var itemGap = ScaleF(4f, dpi);
        var groupGap = ScaleF(8f, dpi);
        var padX = ScaleF(isTaskbar ? 8f : 11f, dpi);
        var muteWidth = _muted ? ScaleF(14f, dpi) : 0f;
        var muteGap = _muted ? ScaleF(6f, dpi) : 0f;

        if (_connState != HubConnectionState.Connected)
        {
            DrawDisconnectedContent(g, pillRect, tokens, font, sf, dotSize, itemGap, muteWidth, muteGap, contentScale, dpi);
            return;
        }

        var items = BuildVisibleChips();
        if (items.Count == 0)
        {
            // Calm monochrome idle glyph (Balanced / Minimal when all 0)
            var contentW = dotSize + (muteWidth > 0 ? muteGap + muteWidth : 0f);
            var startX = pillRect.X + (pillRect.Width - contentW) / 2f;
            var cy = pillRect.Y + pillRect.Height / 2f;
            var ringA = ScaleAlpha(175, contentScale, minAlpha: 40);
            using (var pen = new Pen(Color.FromArgb(ringA, tokens.TextMuted), Math.Max(1.3f, ScaleF(1.5f, dpi))))
            {
                g.DrawEllipse(pen, startX, cy - dotSize / 2f, dotSize, dotSize);
            }
            var innerD = dotSize * 0.36f;
            using (var innerBrush = new SolidBrush(Color.FromArgb(ringA, tokens.TextMuted)))
            {
                g.FillEllipse(innerBrush, startX + (dotSize - innerD) / 2f, cy - innerD / 2f, innerD, innerD);
            }
            if (_muted)
            {
                DrawMuteGlyph(g, startX + dotSize + muteGap, cy, ScaleF(11f, dpi), tokens, contentScale, dpi);
            }
            return;
        }

        float totalW = 0f;
        var chipWidths = new float[items.Count];
        for (int i = 0; i < items.Count; i++)
        {
            var digitW = MeasureTabularCountWidth(g, font, items[i].Count);
            chipWidths[i] = dotSize + itemGap + digitW;
            totalW += chipWidths[i];
            if (i < items.Count - 1) totalW += groupGap;
        }
        if (_muted) totalW += muteGap + muteWidth;

        float x = pillRect.X + Math.Max(padX, (pillRect.Width - totalW) / 2f);
        if (pillRect.Width - totalW < padX * 2)
        {
            x = pillRect.X + (pillRect.Width - totalW) / 2f;
        }
        float centerY = pillRect.Y + pillRect.Height / 2f;

        for (int i = 0; i < items.Count; i++)
        {
            var chip = items[i];
            var active = chip.Count > 0;
            var dotAlpha = ScaleAlpha(active ? 255 : 185, contentScale, minAlpha: 48);
            var textAlpha = ScaleAlpha(active ? 255 : 205, contentScale, minAlpha: 56);

            // Breathing pulse halo for waiting_input > 0
            if (chip.Priority == 1 && active && _prefs.BreathPulseEnabled && !_suppressedByFullscreen)
            {
                var pulse = 0.5 + 0.5 * Math.Sin(_pulsePhase);
                var ringExpand = ScaleF((float)(2.0 + pulse * 3.8), dpi);
                var ringAlpha = ScaleAlpha((int)(45 + pulse * 135), contentScale, minAlpha: 12);
                var rx = x - ringExpand / 2f;
                var ry = centerY - dotSize / 2f - ringExpand / 2f;
                var rw = dotSize + ringExpand;
                using var ringBrush = new SolidBrush(Color.FromArgb((int)(ringAlpha * 0.42), Palette.Waiting));
                g.FillEllipse(ringBrush, rx, ry, rw, rw);
                using var ringPen = new Pen(Color.FromArgb(ringAlpha, Palette.Waiting), Math.Max(1f, ScaleF(1.1f, dpi)));
                g.DrawEllipse(ringPen, rx, ry, rw, rw);
            }

            using (var dotBrush = new SolidBrush(Color.FromArgb(dotAlpha, chip.Color)))
            {
                g.FillEllipse(dotBrush, x, centerY - dotSize / 2f, dotSize, dotSize);
            }

            var digitBoxW = MeasureTabularCountWidth(g, font, chip.Count);
            var textRect = new RectangleF(x + dotSize + itemGap, pillRect.Y, digitBoxW, pillRect.Height);
            var textColor = active ? tokens.TextPrimary : tokens.TextDim;
            using (var textBrush = new SolidBrush(Color.FromArgb(textAlpha, textColor)))
            {
                g.DrawString(chip.Count.ToString(), font, textBrush, textRect, sf);
            }

            x += chipWidths[i] + groupGap;
        }

        if (_muted)
        {
            DrawMuteGlyph(g, x - groupGap + muteGap, centerY, ScaleF(11f, dpi), tokens, contentScale, dpi);
        }
    }

    private void DrawDisconnectedContent(
        Graphics g,
        Rectangle pillRect,
        ThemeTokens tokens,
        Font font,
        StringFormat sf,
        float dotSize,
        float itemGap,
        float muteWidth,
        float muteGap,
        double contentScale,
        uint dpi)
    {
        var label = GetDisconnectedLabel(_effectiveDensity, _connState);
        var labelW = string.IsNullOrEmpty(label) ? 0f : Math.Max(ScaleF(20f, dpi), g.MeasureString(label, font, 200, sf).Width + ScaleF(2f, dpi));
        var contentW = dotSize + (labelW > 0 ? itemGap + labelW : 0f) + (muteWidth > 0 ? muteGap + muteWidth : 0f);
        var x = pillRect.X + (pillRect.Width - contentW) / 2f;
        var cy = pillRect.Y + pillRect.Height / 2f;

        var strokeColor = _connState == HubConnectionState.Unauthorized ? Palette.Error : Palette.Idle;
        var alpha = ScaleAlpha(220, contentScale, minAlpha: 45);
        using (var pen = new Pen(Color.FromArgb(alpha, strokeColor), Math.Max(1.3f, ScaleF(1.5f, dpi))))
        {
            g.DrawEllipse(pen, x, cy - dotSize / 2f, dotSize, dotSize);
        }
        x += dotSize;

        if (labelW > 0)
        {
            x += itemGap;
            using var tb = new SolidBrush(Color.FromArgb(alpha, _connState == HubConnectionState.Unauthorized ? Palette.Error : tokens.TextMuted));
            g.DrawString(label, font, tb, new RectangleF(x, pillRect.Y, labelW, pillRect.Height), sf);
            x += labelW;
        }

        if (_muted)
        {
            DrawMuteGlyph(g, x + muteGap, cy, ScaleF(11f, dpi), tokens, contentScale, dpi);
        }
    }

    private static void DrawMuteGlyph(
        Graphics g,
        float left,
        float centerY,
        float size,
        ThemeTokens tokens,
        double contentScale,
        uint dpi)
    {
        var alpha = ScaleAlpha(210, contentScale, minAlpha: 40);
        var penW = Math.Max(1.2f, ScaleF(1.4f, dpi));
        using var pen = new Pen(Color.FromArgb(alpha, tokens.TextMuted), penW)
        {
            StartCap = LineCap.Round,
            EndCap = LineCap.Round,
        };
        var r = new RectangleF(left + 1f, centerY - size / 2f + 1f, size - 2f, size - 2f);
        // Simple bell-off / slash badge without relying on emoji fonts
        g.DrawEllipse(pen, r);
        g.DrawLine(pen, r.Left + 1.5f, r.Bottom - 1.5f, r.Right - 1.5f, r.Top + 1.5f);
    }

    private readonly struct ChipItem
    {
        public int Priority { get; }
        public Color Color { get; }
        public int Count { get; }

        public ChipItem(int priority, Color color, int count)
        {
            Priority = priority;
            Color = color;
            Count = count;
        }
    }

    private List<ChipItem> BuildVisibleChips()
    {
        var all = new[]
        {
            new ChipItem(1, Palette.Waiting, _counts.WaitingInput),
            new ChipItem(2, Palette.Completed, _counts.CompletedUnread),
            new ChipItem(3, Palette.Error, _counts.ErrorUnread),
            new ChipItem(4, Palette.Running, _counts.Running),
        };

        var list = new List<ChipItem>(4);
        if (_effectiveDensity == DensityPreset.Full)
        {
            list.AddRange(all);
            return list;
        }

        if (_effectiveDensity == DensityPreset.Balanced)
        {
            foreach (var c in all)
            {
                if (c.Count > 0) list.Add(c);
            }
            return list;
        }

        // Minimal: highest priority non-zero chip, or empty (calm glyph)
        foreach (var c in all)
        {
            if (c.Count > 0)
            {
                list.Add(c);
                break;
            }
        }
        return list;
    }

    private int MeasureDensityPillWidth(DensityPreset density, uint dpi, bool taskbarMode)
    {
        using var bmp = new Bitmap(1, 1);
        using var g = Graphics.FromImage(bmp);
        g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
        using var font = CreateUiFont(dpi, taskbarMode);
        using var sf = new StringFormat(StringFormat.GenericTypographic)
        {
            FormatFlags = StringFormatFlags.NoWrap,
        };

        var dotSize = ScaleF(taskbarMode ? 7.5f : 8f, dpi);
        var itemGap = ScaleF(4f, dpi);
        var groupGap = ScaleF(8f, dpi);
        var padX = ScaleF(taskbarMode ? 8f : 11f, dpi);
        var muteExtra = _muted ? ScaleF(6f + 14f, dpi) : 0f;

        if (_connState != HubConnectionState.Connected)
        {
            var label = GetDisconnectedLabel(density, _connState);
            var labelW = string.IsNullOrEmpty(label) ? 0f : Math.Max(ScaleF(20f, dpi), g.MeasureString(label, font, 200, sf).Width + ScaleF(2f, dpi));
            var contentW = dotSize + (labelW > 0 ? itemGap + labelW : 0f) + muteExtra;
            return (int)Math.Ceiling(contentW + padX * 2);
        }

        int count;
        if (density == DensityPreset.Full)
        {
            var w = padX * 2 + muteExtra;
            var vals = new[] { _counts.WaitingInput, _counts.CompletedUnread, _counts.ErrorUnread, _counts.Running };
            for (int i = 0; i < vals.Length; i++)
            {
                w += dotSize + itemGap + MeasureTabularCountWidth(g, font, vals[i]);
                if (i < vals.Length - 1) w += groupGap;
            }
            return (int)Math.Ceiling(w);
        }

        if (density == DensityPreset.Balanced)
        {
            var vals = new[] { _counts.WaitingInput, _counts.CompletedUnread, _counts.ErrorUnread, _counts.Running };
            var w = 0f;
            count = 0;
            for (int i = 0; i < vals.Length; i++)
            {
                if (vals[i] <= 0) continue;
                if (count > 0) w += groupGap;
                w += dotSize + itemGap + MeasureTabularCountWidth(g, font, vals[i]);
                count++;
            }
            if (count == 0)
            {
                w = dotSize;
            }
            return (int)Math.Ceiling(Math.Max(ScaleF(taskbarMode ? 28f : 32f, dpi), w + muteExtra + padX * 2));
        }

        // Minimal
        int topVal = _counts.WaitingInput > 0 ? _counts.WaitingInput
            : _counts.CompletedUnread > 0 ? _counts.CompletedUnread
            : _counts.ErrorUnread > 0 ? _counts.ErrorUnread
            : _counts.Running > 0 ? _counts.Running : 0;
        var minContent = topVal > 0
            ? dotSize + itemGap + MeasureTabularCountWidth(g, font, topVal)
            : dotSize;
        return (int)Math.Ceiling(Math.Max(ScaleF(taskbarMode ? 28f : 32f, dpi), minContent + muteExtra + padX * 2));
    }

    private static float MeasureTabularCountWidth(Graphics g, Font font, int value)
    {
        using var sf = new StringFormat(StringFormat.GenericTypographic)
        {
            FormatFlags = StringFormatFlags.NoWrap,
        };
        var template = value >= 100 ? "888" : (value >= 10 ? "88" : "8");
        var measured = g.MeasureString(template, font, 100, sf).Width;
        var actual = g.MeasureString(value.ToString(), font, 100, sf).Width;
        return Math.Max(measured, actual) + 1.5f;
    }

    private static string GetDisconnectedLabel(DensityPreset density, HubConnectionState state)
    {
        if (density == DensityPreset.Minimal) return "";
        return state switch
        {
            HubConnectionState.Unauthorized => "鉴权",
            HubConnectionState.Connecting => "连接中",
            _ => "断线",
        };
    }

    private static Font CreateUiFont(uint dpi, bool taskbarMode)
    {
        var logicalPt = taskbarMode ? 9.5f : 9.5f;
        var pixelSize = Math.Max(10f, logicalPt * (96f / 72f) * (dpi / 96f));
        try
        {
            return new Font("Segoe UI", pixelSize, FontStyle.Bold, GraphicsUnit.Pixel);
        }
        catch
        {
            return new Font(SystemFonts.MessageBoxFont.FontFamily, pixelSize, FontStyle.Bold, GraphicsUnit.Pixel);
        }
    }

    private static GraphicsPath CreateRoundedRect(Rectangle r, int radius)
    {
        var path = new GraphicsPath();
        if (r.Width <= 0 || r.Height <= 0)
        {
            path.AddRectangle(r);
            return path;
        }
        var d = Math.Min(Math.Min(r.Width, r.Height), Math.Max(2, radius * 2));
        var arc = new Rectangle(r.X, r.Y, d, d);
        path.AddArc(arc, 180, 90);
        arc.X = r.Right - d;
        path.AddArc(arc, 270, 90);
        arc.Y = r.Bottom - d;
        path.AddArc(arc, 0, 90);
        arc.X = r.Left;
        path.AddArc(arc, 90, 90);
        path.CloseFigure();
        return path;
    }

    private void OnHoverTimerTick(object? sender, EventArgs e)
    {
        if (_disposing || IsDisposed || !Visible || _isDragging)
        {
            _hoverTimer.Stop();
            return;
        }
        if (_fsm.State != DragHoverState.HoverArmed)
        {
            _hoverTimer.Stop();
            return;
        }
        if (_fsm.ShouldFireHover(NowMs(), _prefs.HoverDelayMs, Control.MouseButtons != MouseButtons.None))
        {
            _hoverTimer.Stop();
            RequestShowFlyout?.Invoke(true);
        }
    }

    private void OnAnimTimerTick(object? sender, EventArgs e)
    {
        if (_disposing || IsDisposed || !Visible || _suppressedByFullscreen)
        {
            _animTimer.Stop();
            return;
        }

        bool changed = false;
        if (_counts.WaitingInput > 0 && _prefs.BreathPulseEnabled)
        {
            _pulsePhase += 0.34;
            if (_pulsePhase > Math.PI * 200) _pulsePhase = 0;
            changed = true;
        }

        if (_prefs.Mode == DisplayMode.FloatingCapsule)
        {
            var target = ShouldTargetCollapsed() ? 1.0 : 0.0;
            if (Math.Abs(_collapseProgress - target) > 0.01)
            {
                var step = target > _collapseProgress ? 0.16 : 0.28;
                _collapseProgress += (target - _collapseProgress) * Math.Min(1.0, step * 1.4);
                if (Math.Abs(_collapseProgress - target) <= 0.025)
                {
                    _collapseProgress = target;
                }
                RelayoutAndRender(allowShowHide: false);
                SyncAnimationTimer();
                return;
            }
        }

        if (changed)
        {
            RenderLayered();
        }
        else
        {
            SyncAnimationTimer();
        }
    }

    private void SyncAnimationTimer()
    {
        if (_disposing || IsDisposed || !Visible || _suppressedByFullscreen)
        {
            _animTimer.Stop();
            return;
        }
        var target = ShouldTargetCollapsed() ? 1.0 : 0.0;
        bool needPulse = _counts.WaitingInput > 0 && _prefs.BreathPulseEnabled;
        bool needCollapseAnim = _prefs.Mode == DisplayMode.FloatingCapsule && Math.Abs(_collapseProgress - target) > 0.01;
        if (needPulse || needCollapseAnim)
        {
            if (!_animTimer.Enabled) _animTimer.Start();
        }
        else
        {
            _animTimer.Stop();
        }
    }

    private bool ShouldTargetCollapsed()
    {
        return _prefs.Mode == DisplayMode.FloatingCapsule
            && _prefs.FloatAutoCollapse
            && _counts.IsIdle
            && !_hovered
            && !_isDragging
            && !_flyoutVisible;
    }

    protected override void OnMouseEnter(EventArgs e)
    {
        base.OnMouseEnter(e);
        if (_disposing) return;
        _hovered = true;
        _mouseLeavePendingAfterHover = false;
        _fsm.OnPointerEnter(NowMs(), _prefs.HoverEnabled, Control.MouseButtons != MouseButtons.None);
        if (_fsm.State == DragHoverState.HoverArmed && _prefs.HoverEnabled)
        {
            _hoverTimer.Start();
        }
        SyncAnimationTimer();
        if (_prefs.Mode == DisplayMode.FloatingCapsule && _prefs.FloatAutoCollapse && _collapseProgress > 0.01)
        {
            RelayoutAndRender(allowShowHide: false);
        }
        else
        {
            RenderLayered();
        }
    }

    protected override void OnMouseMove(MouseEventArgs e)
    {
        base.OnMouseMove(e);
        if (_disposing) return;
        var screenPt = PointToScreen(e.Location);
        var dragStarted = _fsm.OnPointerMove(screenPt, NowMs(), _prefs.HoverEnabled, Control.MouseButtons != MouseButtons.None);

        if (dragStarted && _prefs.Mode != DisplayMode.FloatingCapsule)
        {
            _hoverTimer.Stop();
            _fsm.OnCaptureLost(NowMs());
            return;
        }

        if (dragStarted && _prefs.Mode == DisplayMode.FloatingCapsule)
        {
            _hoverTimer.Stop();
            _isDragging = true;
            _collapseProgress = 0.0;
            _dragStartWindowPos = _currentBounds.Location;
            _dragStartCursorPos = _fsm.DragOrigin;
            Capture = true;
            RequestHideHoverFlyout?.Invoke();
            RenderLayered();
            return;
        }

        if (_isDragging && _prefs.Mode == DisplayMode.FloatingCapsule)
        {
            var nx = _dragStartWindowPos.X + (screenPt.X - _dragStartCursorPos.X);
            var ny = _dragStartWindowPos.Y + (screenPt.Y - _dragStartCursorPos.Y);
            var monArea = Screen.FromPoint(screenPt).WorkingArea;
            nx = MathUtil.Clamp(nx, monArea.Left - _currentBounds.Width / 3, monArea.Right - (_currentBounds.Width * 2) / 3);
            ny = MathUtil.Clamp(ny, monArea.Top - _currentBounds.Height / 3, monArea.Bottom - (_currentBounds.Height * 2) / 3);
            _currentBounds.Location = new Point(nx, ny);
            NativeMethods.SetWindowPos(
                Handle,
                NativeMethods.HWND_TOPMOST,
                nx, ny, 0, 0,
                NativeMethods.SWP_NOACTIVATE | NativeMethods.SWP_NOSIZE | NativeMethods.SWP_NOZORDER);
            return;
        }

        if (_fsm.State == DragHoverState.HoverArmed && _prefs.HoverEnabled && !_hoverTimer.Enabled)
        {
            _hoverTimer.Start();
        }
    }

    protected override void OnMouseDown(MouseEventArgs e)
    {
        base.OnMouseDown(e);
        if (_disposing) return;
        _hoverTimer.Stop();

        var screenPt = PointToScreen(e.Location);
        if (e.Button == MouseButtons.Left)
        {
            _fsm.OnPointerDown(screenPt, NowMs());
        }
        else if (e.Button == MouseButtons.Right)
        {
            _fsm.CancelPendingHover();
            RequestContextMenu?.Invoke(screenPt);
        }
    }

    protected override void OnMouseUp(MouseEventArgs e)
    {
        base.OnMouseUp(e);
        if (_disposing || e.Button != MouseButtons.Left) return;

        _hoverTimer.Stop();
        var outcome = _fsm.OnPointerUp(PointToScreen(e.Location), NowMs());
        if (outcome == PointerUpOutcome.DragEnded)
        {
            var wasDragging = _isDragging;
            _isDragging = false;
            if (Capture) Capture = false;
            if (wasDragging && _prefs.Mode == DisplayMode.FloatingCapsule)
            {
                CommitDraggedFloatingPosition();
            }
            SyncAnimationTimer();
            RenderLayered();
        }
        else if (outcome == PointerUpOutcome.ClickToggle)
        {
            if (_prefs.LeftClickAction == ClickAction.FocusUrgent)
            {
                RequestFocusUrgent?.Invoke();
            }
            else
            {
                RequestToggleFlyout?.Invoke();
            }
        }
    }

    protected override void OnMouseCaptureChanged(EventArgs e)
    {
        base.OnMouseCaptureChanged(e);
        if (_disposing) return;
        if (_isDragging)
        {
            _isDragging = false;
            _fsm.OnCaptureLost(NowMs());
            _hoverTimer.Stop();
            SyncAnimationTimer();
            RenderLayered();
        }
        else if (_fsm.State == DragHoverState.PressPending)
        {
            _fsm.OnCaptureLost(NowMs());
            _hoverTimer.Stop();
        }
    }

    protected override void OnMouseLeave(EventArgs e)
    {
        base.OnMouseLeave(e);
        if (_disposing) return;
        _hovered = false;
        _hoverTimer.Stop();
        if (!_isDragging && (_fsm.State == DragHoverState.PressPending || _fsm.State == DragHoverState.Dragging))
        {
            _fsm.OnCaptureLost(NowMs());
        }
        _fsm.OnPointerLeave();

        if (_flyoutVisible && !_isDragging)
        {
            _mouseLeavePendingAfterHover = true;
            RequestHideHoverFlyout?.Invoke();
        }
        else if (_mouseLeavePendingAfterHover)
        {
            _mouseLeavePendingAfterHover = false;
        }

        SyncAnimationTimer();
        if (Visible && IsHandleCreated)
        {
            RenderLayered();
        }
    }

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == NativeMethods.WM_MOUSEACTIVATE)
        {
            m.Result = (IntPtr)NativeMethods.MA_NOACTIVATE;
            return;
        }
        if (m.Msg == NativeMethods.WM_DISPLAYCHANGE)
        {
            base.WndProc(ref m);
            if (!_disposing && IsHandleCreated)
            {
                EnsureShownOrHidden();
            }
            return;
        }
        if (m.Msg == NativeMethods.WM_DPICHANGED)
        {
            base.WndProc(ref m);
            var dpi = (uint)(m.WParam.ToInt64() & 0xFFFF);
            if (dpi >= 72) _currentDpi = dpi;
            if (!_disposing && IsHandleCreated)
            {
                EnsureShownOrHidden();
            }
            return;
        }
        base.WndProc(ref m);
    }

    private void CommitDraggedFloatingPosition()
    {
        var pillCenter = new Point(
            _currentBounds.X + _pillRectInWindow.X + _pillRectInWindow.Width / 2,
            _currentBounds.Y + _pillRectInWindow.Y + _pillRectInWindow.Height / 2);
        var screen = Screen.FromPoint(pillCenter);
        var wa = screen.WorkingArea;
        var dpi = EstimateScreenDpi(screen);
        _currentDpi = dpi;

        var margin = ScalePx(EdgeMarginLogical, dpi);
        var snap = ScalePx(SnapThresholdLogical, dpi);
        var pillLeft = _currentBounds.X + _pillRectInWindow.X;
        var pillTop = _currentBounds.Y + _pillRectInWindow.Y;
        var pillW = _pillRectInWindow.Width;
        var pillH = _pillRectInWindow.Height;

        var minLeft = wa.Left + margin;
        var maxLeft = Math.Max(minLeft, wa.Right - margin - pillW);
        var minTop = wa.Top + margin;
        var maxTop = Math.Max(minTop, wa.Bottom - margin - pillH);

        pillLeft = MathUtil.Clamp(pillLeft, minLeft, maxLeft);
        pillTop = MathUtil.Clamp(pillTop, minTop, maxTop);

        if (_prefs.FloatEdgeSnap)
        {
            if (Math.Abs(pillLeft - minLeft) <= snap) pillLeft = minLeft;
            else if (Math.Abs(pillLeft - maxLeft) <= snap) pillLeft = maxLeft;

            if (Math.Abs(pillTop - minTop) <= snap) pillTop = minTop;
            else if (Math.Abs(pillTop - maxTop) <= snap) pillTop = maxTop;
        }

        _currentBounds.Location = new Point(pillLeft - _pillRectInWindow.X, pillTop - _pillRectInWindow.Y);
        var travelX = Math.Max(1, maxLeft - minLeft);
        var travelY = Math.Max(1, maxTop - minTop);
        var normX = maxLeft > minLeft ? MathUtil.Clamp((double)(pillLeft - minLeft) / travelX, 0.0, 1.0) : 0.0;
        var normY = maxTop > minTop ? MathUtil.Clamp((double)(pillTop - minTop) / travelY, 0.0, 1.0) : 0.0;

        _prefs.FloatNormX = normX;
        _prefs.FloatNormY = normY;
        _prefs.FloatMonitorDevice = screen.DeviceName ?? "";
        FloatingPositionCommitted?.Invoke(normX, normY, _prefs.FloatMonitorDevice);
    }

    private Point ComputeFloatingWindowOrigin(Size expandedWinSize, Rectangle wa, int shadowPad, uint dpi)
    {
        var margin = ScalePx(EdgeMarginLogical, dpi);
        var pillW = Math.Max(16, expandedWinSize.Width - shadowPad * 2);
        var pillH = Math.Max(16, expandedWinSize.Height - shadowPad * 2);
        var minLeft = wa.Left + margin;
        var maxLeft = Math.Max(minLeft, wa.Right - margin - pillW);
        var minTop = wa.Top + margin;
        var maxTop = Math.Max(minTop, wa.Bottom - margin - pillH);

        var pillLeft = minLeft + (int)Math.Round(MathUtil.Clamp(_prefs.FloatNormX, 0.0, 1.0) * (maxLeft - minLeft));
        var pillTop = minTop + (int)Math.Round(MathUtil.Clamp(_prefs.FloatNormY, 0.0, 1.0) * (maxTop - minTop));
        return new Point(pillLeft - shadowPad, pillTop - shadowPad);
    }

    private static bool IsAnchoredRight(int centerX, Rectangle wa) => centerX >= wa.Left + wa.Width / 2;

    private static string ValidateTaskbarSnapshot(TaskbarSnapshot snap)
    {
        if (snap is null || !snap.Valid) return "taskbar-unavailable";
        if (snap.IsVertical) return "vertical-taskbar";
        if (snap.IsHiddenOrSliver) return "taskbar-hidden";
        if (string.Equals(snap.ProbeSource, "boot-race", StringComparison.Ordinal)) return "boot-race";
        if (snap.TaskbarRect.Width <= 0 || snap.TaskbarRect.Height <= 0) return "taskbar-unavailable";
        if (snap.TrayNotifyRect.Width <= 0 || snap.TrayNotifyRect.Height <= 0) return "boot-race";
        return "";
    }

    private void UpdateFallbackReason(string reason)
    {
        var next = reason ?? "";
        if (string.Equals(_fallbackReason, next, StringComparison.Ordinal)) return;
        _fallbackReason = next;
        FallbackStatusChanged?.Invoke(_fallbackReason);
    }

    private Rectangle GetRelevantMonitorBounds()
    {
        if (_prefs.Mode == DisplayMode.TaskbarCompact && _lastSnapshot.TrayHwnd != IntPtr.Zero)
        {
            var mon = NativeMethods.MonitorFromWindow(_lastSnapshot.TrayHwnd, NativeMethods.MONITOR_DEFAULTTONEAREST);
            if (mon != IntPtr.Zero)
            {
                var mi = new NativeMethods.MONITORINFO { cbSize = Marshal.SizeOf(typeof(NativeMethods.MONITORINFO)) };
                if (NativeMethods.GetMonitorInfo(mon, ref mi))
                {
                    return mi.rcMonitor.ToRectangle();
                }
            }
        }
        return ResolveTargetScreen(_prefs.FloatMonitorDevice).Bounds;
    }

    private static Screen ResolveTargetScreen(string deviceName)
    {
        var screens = Screen.AllScreens;
        if (!string.IsNullOrWhiteSpace(deviceName))
        {
            foreach (var s in screens)
            {
                if (string.Equals(s.DeviceName, deviceName, StringComparison.OrdinalIgnoreCase))
                {
                    return s;
                }
            }
        }
        return Screen.PrimaryScreen ?? screens[0];
    }

    private uint EstimateScreenDpi(Screen screen)
    {
        if (IsHandleCreated && Screen.FromHandle(Handle).DeviceName == screen.DeviceName)
        {
            return NativeMethods.SafeGetDpiForWindow(Handle);
        }
        return _currentDpi >= 72 ? _currentDpi : 96;
    }

    private static int ScalePx(int logical, uint dpi) => Math.Max(1, (int)Math.Round(logical * (dpi / 96.0)));
    private static float ScaleF(float logical, uint dpi) => logical * (dpi / 96f);

    private static int ScaleAlpha(int baseAlpha, double scale, int minAlpha)
    {
        var scaled = (int)Math.Round(baseAlpha * scale);
        return MathUtil.Clamp(scaled, minAlpha, 255);
    }

    private static long NowMs() => Stopwatch.GetTimestamp() * 1000L / Stopwatch.Frequency;

    private static UiPrefs ClonePrefs(UiPrefs src) => new()
    {
        Mode = src.Mode,
        Density = src.Density,
        TaskbarAnchor = src.TaskbarAnchor,
        Theme = src.Theme,
        HoverEnabled = src.HoverEnabled,
        HoverDelayMs = src.HoverDelayMs,
        FullscreenAutoHide = src.FullscreenAutoHide,
        BreathPulseEnabled = src.BreathPulseEnabled,
        LeftClickAction = src.LeftClickAction,
        FloatMonitorDevice = src.FloatMonitorDevice ?? "",
        FloatNormX = src.FloatNormX,
        FloatNormY = src.FloatNormY,
        FloatIdleOpacity = src.FloatIdleOpacity,
        FloatEdgeSnap = src.FloatEdgeSnap,
        FloatAutoCollapse = src.FloatAutoCollapse,
        FloatClickThrough = src.FloatClickThrough,
        FlyoutPinned = src.FlyoutPinned,
        FirstRunNoticeShown = src.FirstRunNoticeShown,
        TaskbarOffsetRatio = src.TaskbarOffsetRatio,
        LastFallbackReason = src.LastFallbackReason ?? "",
    };

    private static IntPtr GetWindowExStyle(IntPtr hwnd)
    {
        return IntPtr.Size == 8
            ? GetWindowLongPtr64(hwnd, GwlExStyle)
            : new IntPtr(NativeMethods.GetWindowLong(hwnd, GwlExStyle));
    }

    private static void SetWindowExStyle(IntPtr hwnd, IntPtr value)
    {
        if (IntPtr.Size == 8)
        {
            SetWindowLongPtr64(hwnd, GwlExStyle, value);
        }
        else
        {
            NativeMethods.SetWindowLong(hwnd, GwlExStyle, value.ToInt32());
        }
    }

    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW", SetLastError = true)]
    private static extern IntPtr GetWindowLongPtr64(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW", SetLastError = true)]
    private static extern IntPtr SetWindowLongPtr64(IntPtr hWnd, int nIndex, IntPtr dwNewLong);

    protected override void Dispose(bool disposing)
    {
        if (disposing && !_disposing)
        {
            _disposing = true;
            _hoverTimer.Stop();
            _hoverTimer.Dispose();
            _animTimer.Stop();
            _animTimer.Dispose();
            _zOrderTimer.Stop();
            _zOrderTimer.Dispose();
        }
        base.Dispose(disposing);
    }
}

internal sealed class TrayIconController : IDisposable
{
    private const uint TrayIconId = 1;
    private const uint CallbackMessage = 0x0400 + 201; // WM_USER + 201
    private const int WmLButtonUp = 0x0202;
    private const int WmRButtonUp = 0x0205;
    private const int WmContextMenu = 0x007B;
    private const int NinSelect = 0x0400;
    private const int NinKeySelect = 0x0401;
    private const int NinBalloonUserClick = 0x0405;
    private const uint NifShowTip = NativeMethods.NIF_SHOWTIP;
    private const uint NiifNone = 0;
    private const uint NiifInfo = 1;
    private const uint NiifWarning = 2;
    private const uint NiifError = 3;
    private static readonly IntPtr HwndMessage = new(-3);

    private readonly TrayMessageWindow _sink;
    private IntPtr _currentIconHandle = IntPtr.Zero;
    private bool _iconAdded;
    private bool _usingV4;
    private bool _disposed;
    private CountsState _lastCounts = new();
    private HubConnectionState _lastConnState = HubConnectionState.Connecting;
    private bool _lastMuted;
    private string _lastTooltip = "TellMe";
    private uint _lastDpi = 96;

    public event Action? LeftClicked;
    public event Action<Point>? RightClicked;
    public event Action? BalloonClicked;

    public TrayIconController()
    {
        _sink = new TrayMessageWindow(this);
        var initDpi = GetTrayDpi();
        _lastDpi = initDpi;
        _currentIconHandle = RenderTrayIcon(_lastCounts, _lastConnState, _lastMuted, initDpi);
        AddOrModifyIcon(forceAdd: true);
    }

    public void UpdateState(CountsState counts, HubConnectionState connState, bool muted, string? topSessionTitle, uint dpi)
    {
        if (_disposed) return;
        _lastCounts = counts?.Clone() ?? new CountsState();
        _lastConnState = connState;
        _lastMuted = muted;
        _lastDpi = dpi >= 72 ? dpi : GetTrayDpi();
        _lastTooltip = BuildTooltip(_lastCounts, _lastConnState, _lastMuted, topSessionTitle);

        var oldIcon = _currentIconHandle;
        var newIcon = RenderTrayIcon(_lastCounts, _lastConnState, _lastMuted, _lastDpi);
        _currentIconHandle = newIcon;

        AddOrModifyIcon(forceAdd: !_iconAdded);

        if (oldIcon != IntPtr.Zero && oldIcon != newIcon)
        {
            NativeMethods.DestroyIcon(oldIcon);
        }
    }

    public void ShowBalloon(string title, string text, ToolTipIcon icon)
    {
        if (_disposed || !_iconAdded) return;
        var nid = CreateBaseNid();
        nid.uFlags = NativeMethods.NIF_INFO;
        nid.szInfoTitle = Truncate(title ?? "TellMe", 63);
        nid.szInfo = Truncate(text ?? "", 255);
        nid.dwInfoFlags = icon switch
        {
            ToolTipIcon.Warning => NiifWarning,
            ToolTipIcon.Error => NiifError,
            ToolTipIcon.Info => NiifInfo,
            _ => NiifNone,
        };
        NativeMethods.Shell_NotifyIconW(NativeMethods.NIM_MODIFY, ref nid);
    }

    public Rectangle GetAnchorRect()
    {
        if (!_disposed && _sink.Handle != IntPtr.Zero)
        {
            var id = new NativeMethods.NOTIFYICONIDENTIFIER
            {
                cbSize = (uint)Marshal.SizeOf(typeof(NativeMethods.NOTIFYICONIDENTIFIER)),
                hWnd = _sink.Handle,
                uID = TrayIconId,
                guidItem = Guid.Empty,
            };
            if (NativeMethods.Shell_NotifyIconGetRect(ref id, out var rc) == 0 && rc.Right > rc.Left && rc.Bottom > rc.Top)
            {
                return rc.ToRectangle();
            }
        }

        // Fallback to taskbar tray region or cursor
        var trayHwnd = NativeMethods.FindWindow("Shell_TrayWnd", null);
        if (trayHwnd != IntPtr.Zero)
        {
            var notifyHwnd = NativeMethods.FindWindowEx(trayHwnd, IntPtr.Zero, "TrayNotifyWnd", null);
            if (notifyHwnd != IntPtr.Zero && NativeMethods.GetWindowRect(notifyHwnd, out var nrc) && nrc.Right > nrc.Left)
            {
                return nrc.ToRectangle();
            }
            if (NativeMethods.GetWindowRect(trayHwnd, out var trc) && trc.Right > trc.Left)
            {
                return new Rectangle(Math.Max(trc.Left, trc.Right - 48), trc.Top, Math.Min(48, trc.Right - trc.Left), trc.Bottom - trc.Top);
            }
        }

        var pt = Cursor.Position;
        return new Rectangle(pt.X - 12, pt.Y - 12, 24, 24);
    }

    public void OnTaskbarCreated()
    {
        if (_disposed) return;
        _iconAdded = false;
        _lastDpi = GetTrayDpi();
        var oldIcon = _currentIconHandle;
        _currentIconHandle = RenderTrayIcon(_lastCounts, _lastConnState, _lastMuted, _lastDpi);
        AddOrModifyIcon(forceAdd: true);
        if (oldIcon != IntPtr.Zero && oldIcon != _currentIconHandle)
        {
            NativeMethods.DestroyIcon(oldIcon);
        }
    }

    private void AddOrModifyIcon(bool forceAdd)
    {
        if (_sink.Handle == IntPtr.Zero) return;
        var nid = CreateBaseNid();
        nid.uFlags = NativeMethods.NIF_MESSAGE | NativeMethods.NIF_ICON | NativeMethods.NIF_TIP | NifShowTip;
        nid.uCallbackMessage = CallbackMessage;
        nid.hIcon = _currentIconHandle;
        nid.szTip = Truncate(_lastTooltip, 127);

        if (forceAdd || !_iconAdded)
        {
            var added = NativeMethods.Shell_NotifyIconW(NativeMethods.NIM_ADD, ref nid);
            if (added)
            {
                _iconAdded = true;
                var ver = CreateBaseNid();
                ver.uVersion = NativeMethods.NOTIFYICON_VERSION_4;
                _usingV4 = NativeMethods.Shell_NotifyIconW(NativeMethods.NIM_SETVERSION, ref ver);
            }
        }
        else
        {
            if (!NativeMethods.Shell_NotifyIconW(NativeMethods.NIM_MODIFY, ref nid))
            {
                if (NativeMethods.Shell_NotifyIconW(NativeMethods.NIM_ADD, ref nid))
                {
                    _iconAdded = true;
                    var ver = CreateBaseNid();
                    ver.uVersion = NativeMethods.NOTIFYICON_VERSION_4;
                    _usingV4 = NativeMethods.Shell_NotifyIconW(NativeMethods.NIM_SETVERSION, ref ver);
                }
            }
        }
    }

    private void HandleTrayCallback(IntPtr wParam, IntPtr lParam)
    {
        if (_disposed) return;
        var msgId = _usingV4
            ? (int)(lParam.ToInt64() & 0xFFFF)
            : lParam.ToInt32();

        switch (msgId)
        {
            case NinSelect:
            case NinKeySelect:
                LeftClicked?.Invoke();
                break;

            case WmLButtonUp:
                if (!_usingV4) LeftClicked?.Invoke();
                break;

            case WmContextMenu:
                RightClicked?.Invoke(ExtractCallbackScreenPoint(wParam));
                break;

            case WmRButtonUp:
                if (!_usingV4) RightClicked?.Invoke(Cursor.Position);
                break;

            case NinBalloonUserClick:
                BalloonClicked?.Invoke();
                break;
        }
    }

    private Point ExtractCallbackScreenPoint(IntPtr wParam)
    {
        if (_usingV4)
        {
            var wp = wParam.ToInt64();
            int x = unchecked((short)(wp & 0xFFFF));
            int y = unchecked((short)((wp >> 16) & 0xFFFF));
            if (x != 0 || y != 0)
            {
                return new Point(x, y);
            }
        }
        return Cursor.Position;
    }

    private NativeMethods.NOTIFYICONDATA CreateBaseNid() => new()
    {
        cbSize = (uint)Marshal.SizeOf(typeof(NativeMethods.NOTIFYICONDATA)),
        hWnd = _sink.Handle,
        uID = TrayIconId,
        szTip = "",
        szInfo = "",
        szInfoTitle = "",
        guidItem = Guid.Empty,
    };

    private static uint GetTrayDpi()
    {
        var trayHwnd = NativeMethods.FindWindow("Shell_TrayWnd", null);
        return trayHwnd != IntPtr.Zero ? NativeMethods.SafeGetDpiForWindow(trayHwnd) : 96;
    }

    private static IntPtr RenderTrayIcon(CountsState counts, HubConnectionState connState, bool muted, uint dpi)
    {
        var size = NativeMethods.SafeGetSmallIconSize(dpi);
        size = MathUtil.Clamp(size, 16, 64);

        using var bmp = new Bitmap(size, size, PixelFormat.Format32bppArgb);
        using (var g = Graphics.FromImage(bmp))
        {
            g.Clear(Color.Transparent);
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;

            var pad = Math.Max(1f, size * 0.06f);
            var circleRect = new RectangleF(pad, pad, size - pad * 2f, size - pad * 2f);

            if (connState != HubConnectionState.Connected)
            {
                var ringColor = connState == HubConnectionState.Unauthorized ? Palette.Error : Palette.Idle;
                var penW = Math.Max(1.6f, size * 0.12f);
                var inset = penW / 2f;
                var rr = RectangleF.Inflate(circleRect, -inset, -inset);
                using var fill = new SolidBrush(Color.FromArgb(40, ringColor));
                using var pen = new Pen(ringColor, penW);
                g.FillEllipse(fill, rr);
                g.DrawEllipse(pen, rr);
            }
            else
            {
                var badgeColor = Palette.ColorForPriority(counts.TopPriority);
                using (var fill = new SolidBrush(badgeColor))
                {
                    g.FillEllipse(fill, circleRect);
                }

                // Subtle white rim for crisp contrast on any taskbar color
                using (var rim = new Pen(Color.FromArgb(72, 255, 255, 255), Math.Max(0.8f, size * 0.04f)))
                {
                    g.DrawEllipse(rim, RectangleF.Inflate(circleRect, -0.5f, -0.5f));
                }

                int badgeCount = counts.WaitingInput > 0 ? counts.WaitingInput
                    : counts.CompletedUnread > 0 ? counts.CompletedUnread
                    : counts.ErrorUnread > 0 ? counts.ErrorUnread
                    : counts.Running > 0 ? counts.Running
                    : 0;

                if (badgeCount > 0)
                {
                    var label = badgeCount > 9 ? "9+" : badgeCount.ToString();
                    var fontPx = badgeCount > 9 ? size * 0.44f : size * 0.56f;
                    using var font = new Font("Segoe UI", Math.Max(7f, fontPx), FontStyle.Bold, GraphicsUnit.Pixel);
                    using var sf = new StringFormat(StringFormat.GenericTypographic)
                    {
                        Alignment = StringAlignment.Center,
                        LineAlignment = StringAlignment.Center,
                        FormatFlags = StringFormatFlags.NoWrap,
                    };
                    using var textBrush = new SolidBrush(Color.White);
                    g.DrawString(label, font, textBrush, circleRect, sf);
                }
                else
                {
                    // Calm center dot when idle
                    var d = size * 0.28f;
                    using var dot = new SolidBrush(Color.FromArgb(220, 255, 255, 255));
                    g.FillEllipse(dot, (size - d) / 2f, (size - d) / 2f, d, d);
                }
            }

            if (muted)
            {
                var w = Math.Max(1.4f, size * 0.10f);
                using var underPen = new Pen(Color.FromArgb(190, 0, 0, 0), w + 1.1f)
                {
                    StartCap = LineCap.Round,
                    EndCap = LineCap.Round,
                };
                using var slashPen = new Pen(Color.White, w)
                {
                    StartCap = LineCap.Round,
                    EndCap = LineCap.Round,
                };
                var p1 = new PointF(size * 0.18f, size * 0.82f);
                var p2 = new PointF(size * 0.82f, size * 0.18f);
                g.DrawLine(underPen, p1, p2);
                g.DrawLine(slashPen, p1, p2);
            }
        }

        return bmp.GetHicon();
    }

    private static string BuildTooltip(CountsState counts, HubConnectionState connState, bool muted, string? topTitle)
    {
        var prefix = connState switch
        {
            HubConnectionState.Unauthorized => "TellMe（鉴权失败）",
            HubConnectionState.Disconnected => "TellMe（已断开）",
            HubConnectionState.Connecting => "TellMe（连接中）",
            _ => "TellMe",
        };
        if (muted) prefix += " · 静音";

        if (connState != HubConnectionState.Connected)
        {
            return Truncate(prefix, 127);
        }

        var line2 = $"待确认 {counts.WaitingInput} · 完成 {counts.CompletedUnread} · 异常 {counts.ErrorUnread} · 运行 {counts.Running}";
        var full = $"{prefix}\n{line2}";
        if (!string.IsNullOrWhiteSpace(topTitle))
        {
            var clean = topTitle!.Replace("\r", " ").Replace("\n", " ").Trim();
            var remaining = 127 - full.Length - 1;
            if (remaining >= 6)
            {
                full += "\n" + Truncate(clean, remaining);
            }
        }
        return Truncate(full, 127);
    }

    private static string Truncate(string value, int maxLen)
    {
        if (string.IsNullOrEmpty(value)) return "";
        if (value.Length <= maxLen) return value;
        return maxLen > 1 ? value.Substring(0, maxLen - 1) + "…" : value.Substring(0, maxLen);
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;

        if (_iconAdded && _sink.Handle != IntPtr.Zero)
        {
            var nid = CreateBaseNid();
            NativeMethods.Shell_NotifyIconW(NativeMethods.NIM_DELETE, ref nid);
            _iconAdded = false;
        }
        if (_currentIconHandle != IntPtr.Zero)
        {
            NativeMethods.DestroyIcon(_currentIconHandle);
            _currentIconHandle = IntPtr.Zero;
        }
        _sink.Dispose();
    }

    private sealed class TrayMessageWindow : NativeWindow, IDisposable
    {
        private readonly TrayIconController _owner;

        public TrayMessageWindow(TrayIconController owner)
        {
            _owner = owner;
            var cp = new CreateParams
            {
                Caption = "TellMe.TraySink",
                Parent = HwndMessage,
            };
            CreateHandle(cp);
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == (int)CallbackMessage)
            {
                _owner.HandleTrayCallback(m.WParam, m.LParam);
                return;
            }
            base.WndProc(ref m);
        }

        public void Dispose()
        {
            if (Handle != IntPtr.Zero)
            {
                DestroyHandle();
            }
        }
    }
}
