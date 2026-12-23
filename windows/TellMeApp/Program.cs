using System.Drawing;
using System.IO;
using System.Net;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace TellMeApp;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Length > 0 && args[0].StartsWith("tellme://", StringComparison.OrdinalIgnoreCase))
        {
            TellMeLifecycle.HandleProtocolLaunch(args[0]);
            return 0;
        }

        if (Array.Exists(args, a => string.Equals(a, "--uninstall-cleanup", StringComparison.OrdinalIgnoreCase)))
        {
            TellMeLifecycle.RunUninstallCleanup();
            return 0;
        }

        foreach (var arg in args)
        {
            if (string.Equals(arg, "--self-test", StringComparison.OrdinalIgnoreCase))
            {
                return SelfTestRunner.Run(null);
            }
            if (arg.StartsWith("--self-test=", StringComparison.OrdinalIgnoreCase))
            {
                var outPath = arg.Substring("--self-test=".Length).Trim('"');
                return SelfTestRunner.Run(string.IsNullOrWhiteSpace(outPath) ? null : outPath);
            }
        }

        bool forceRestartHub = Array.Exists(args, a => string.Equals(a, "--restart-hub", StringComparison.OrdinalIgnoreCase));

        using var mutex = new Mutex(true, TellMeLifecycle.SingleInstanceMutexName, out bool isNew);
        if (!isNew)
        {
            return 0;
        }

        try
        {
            ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12;
            try { ServicePointManager.SecurityProtocol |= (SecurityProtocolType)12288; } catch { }
        }
        catch { }

        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);

        using var ctx = new TellMeApplicationContext(forceRestartHub);
        Application.Run(ctx);
        return 0;
    }
}

internal sealed class MessageSinkWindow : NativeWindow, IDisposable
{
    private readonly uint _taskbarCreatedMsg;
    private readonly Action _onTaskbarCreated;
    private readonly Action _onDisplayChanged;
    private bool _disposed;

    public MessageSinkWindow(Action onTaskbarCreated, Action onDisplayChanged)
    {
        _onTaskbarCreated = onTaskbarCreated;
        _onDisplayChanged = onDisplayChanged;
        _taskbarCreatedMsg = NativeMethods.RegisterWindowMessage("TaskbarCreated");

        // Top-level invisible window (Parent = IntPtr.Zero, NOT HWND_MESSAGE!) so broadcast messages arrive.
        var cp = new CreateParams
        {
            Caption = "TellMeMessageSink",
            X = -32000,
            Y = -32000,
            Width = 0,
            Height = 0,
            Parent = IntPtr.Zero,
            Style = 0,
            ExStyle = NativeMethods.WS_EX_TOOLWINDOW | NativeMethods.WS_EX_NOACTIVATE,
        };
        CreateHandle(cp);
    }

    protected override void WndProc(ref Message m)
    {
        if (_taskbarCreatedMsg != 0 && (uint)m.Msg == _taskbarCreatedMsg)
        {
            _onTaskbarCreated();
        }
        else if (m.Msg == NativeMethods.WM_DISPLAYCHANGE || m.Msg == NativeMethods.WM_DPICHANGED)
        {
            _onDisplayChanged();
        }
        base.WndProc(ref m);
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        if (Handle != IntPtr.Zero)
        {
            try { DestroyHandle(); } catch { }
        }
    }
}

internal sealed class TellMeApplicationContext : ApplicationContext
{
    private readonly TellMeConfig _config;
    private readonly UiPrefs _prefs;
    private readonly Form _uiMarshal;
    private readonly MessageSinkWindow _msgSink;
    private readonly HubClient _hubClient;
    private readonly TaskbarProbeService _taskbarProbe;
    private readonly TrayIconController _tray;
    private readonly AmbientWidgetForm _widget;
    private readonly FlyoutForm _flyout;
    private readonly NotificationService _notifications;
    private readonly ContextMenuHost _contextMenuHost;
    private readonly System.Windows.Forms.Timer _hoverLeaveTimer;
    private readonly EventWaitHandle? _shutdownEvent;
    private readonly ManualResetEventSlim _stopWaitEvent = new(false);
    private readonly Thread? _shutdownWaitThread;

    private HubStateSnapshot _state = new();
    private TaskbarSnapshot _latestSnapshot = new();
    private int _hoverOutsideTicks;
    private bool _settingsOpen;
    private volatile bool _exiting;
    private int _exitStarted;
    private bool _disposed;

    public TellMeApplicationContext(bool forceRestartHub)
    {
        TellMeLifecycle.EnsureProtocolRegistered();

        _config = TellMeConfig.Load();
        _prefs = UiPrefsStore.Load();

        // Hidden UI-thread marshal anchor so BeginInvoke works even when widget/flyout are hidden.
        _uiMarshal = new HiddenMarshalForm();
        _ = _uiMarshal.Handle;

        _msgSink = new MessageSinkWindow(OnTaskbarCreated, OnDisplayOrDpiChanged);
        _hubClient = new HubClient(_config);
        _taskbarProbe = new TaskbarProbeService();
        _tray = new TrayIconController();
        _widget = new AmbientWidgetForm();
        _flyout = new FlyoutForm(_config, _prefs);
        _notifications = new NotificationService((title, text, icon) => _tray.ShowBalloon(title, text, icon));

        _contextMenuHost = new ContextMenuHost(new ContextMenuCallbacks
        {
            HideUnpinnedFlyout = () => _flyout.HideIfHoverOwned(),
            SelectMode = SetDisplayMode,
            SelectDensity = SetDensity,
            SelectTaskbarAnchor = SetTaskbarAnchor,
            SetPinned = SetFlyoutPinned,
            SetClickThrough = SetFloatClickThrough,
            ResetFloatingPosition = ResetFloatingPosition,
            MarkAllRead = () => _ = _hubClient.MarkAllReadAsync(),
            SetMuted = muted => _ = _hubClient.SetMuteAsync(muted),
            OpenDashboard = () => SessionFormatters.OpenSafeHttpUrl(_config.BuildUrl("/")),
            OpenPairTab = OpenPairTab,
            OpenSettings = OpenSettingsDialog,
            OpenAbout = OpenAboutDialog,
            ExitApp = () => _ = ExitAsync(),
            MenuOpenChanged = open =>
            {
                if (open) _hoverOutsideTicks = 0;
            },
        });

        _hoverLeaveTimer = new System.Windows.Forms.Timer { Interval = 100 };
        _hoverLeaveTimer.Tick += OnHoverLeaveTick;

        WireEvents();

        // Initial visual state before hub connects.
        _widget.ApplyPrefs(_prefs);
        _widget.ApplyState(_state.Counts, _state.ConnectionState, _state.Muted);
        _widget.EnsureShownOrHidden();
        _flyout.ApplyState(_state.Counts, _state.ConnectionState);
        UpdateTrayVisual();

        SystemEvents.DisplaySettingsChanged += OnSystemDisplaySettingsChanged;
        SystemEvents.UserPreferenceChanged += OnSystemUserPreferenceChanged;

        // Shutdown event listener for installer/uninstaller coordination.
        try
        {
            _shutdownEvent = new EventWaitHandle(false, EventResetMode.ManualReset, TellMeLifecycle.ShutdownEventName);
            _shutdownWaitThread = new Thread(WaitForShutdownEventLoop)
            {
                IsBackground = true,
                Name = "TellMe.ShutdownWatcher",
            };
            _shutdownWaitThread.Start();
        }
        catch { }

        _taskbarProbe.Start(_uiMarshal);
        _hubClient.Start(_uiMarshal);

        // Kick off local Hub ensure/restart asynchronously without blocking startup.
        _ = TellMeLifecycle.EnsureLocalHubRunningAsync(_config, forceRestartHub, () => _exiting);

        // One-time upgrade notice introducing Taskbar Compact mode.
        if (!_prefs.FirstRunNoticeShown)
        {
            _prefs.FirstRunNoticeShown = true;
            UiPrefsStore.Save(_prefs);
            _notifications.ShowInfoToast(
                "TellMe 任务栏紧凑模式已就绪",
                "默认停靠在任务栏空白区域，悬停可快速展开面板。",
                "右键可随时切换「桌面悬浮胶囊」或「仅系统托盘」。");
        }
    }

    private void WireEvents()
    {
        // HubClient -> UI
        _hubClient.StateUpdated += snapshot =>
        {
            if (_exiting) return;
            _state = snapshot;
            _widget.ApplyState(snapshot.Counts, snapshot.ConnectionState, snapshot.Muted);
            _flyout.ApplyState(snapshot.Counts, snapshot.ConnectionState);
            UpdateTrayVisual();
        };
        _hubClient.SessionUpserted += (session, shouldNotify) =>
        {
            if (_exiting || !shouldNotify) return;
            _notifications.ShowSessionToast(session, _state.Muted);
        };
        _hubClient.ConnectionChanged += conn =>
        {
            if (_exiting) return;
            _state.ConnectionState = conn;
            _widget.ApplyState(_state.Counts, conn, _state.Muted);
            _flyout.ApplyState(_state.Counts, conn);
            UpdateTrayVisual();
        };
        _hubClient.MuteChanged += muted =>
        {
            if (_exiting) return;
            _state.Muted = muted;
            _widget.ApplyState(_state.Counts, _state.ConnectionState, muted);
            UpdateTrayVisual();
        };

        // Toast activation -> Focus session via Hub API
        _notifications.SessionActivated += sessionId =>
        {
            if (_exiting) return;
            _ = _hubClient.FocusSessionAsync(sessionId);
        };

        // TaskbarProbe -> Widget & Tray
        _taskbarProbe.SnapshotUpdated += snapshot =>
        {
            if (_exiting) return;
            _latestSnapshot = snapshot;
            _widget.ApplyTaskbarSnapshot(snapshot);
            UpdateTrayVisual();
        };
        _taskbarProbe.ForegroundChanged += fgHwnd =>
        {
            if (_exiting) return;
            _widget.NotifyShellForeground(fgHwnd);
        };
        _taskbarProbe.ZOrderDirty += () =>
        {
            if (_exiting) return;
            _widget.ReassertZOrderIfAllowed();
        };

        // AmbientWidgetForm events
        _widget.RequestShowFlyout += openedByHover =>
        {
            if (_exiting || _contextMenuHost.IsOpen) return;
            ShowFlyoutFromAnchor(GetWidgetOrTrayAnchor(), openedByHover);
        };
        _widget.RequestHideHoverFlyout += () =>
        {
            if (_exiting || _flyout.Pinned || !_flyout.OpenedByHover || !_flyout.Visible) return;
            if (!IsCursorInWidgetFlyoutUnion())
            {
                _hoverLeaveTimer.Start();
            }
        };
        _widget.RequestToggleFlyout += () =>
        {
            if (_exiting) return;
            if (_flyout.Visible && !_flyout.OpenedByHover)
            {
                _flyout.HideFlyout();
            }
            else if (_flyout.Visible && _flyout.OpenedByHover)
            {
                // Promote hover-owned flyout to click-owned without closing.
                ShowFlyoutFromAnchor(GetWidgetOrTrayAnchor(), openedByHover: false);
            }
            else
            {
                ShowFlyoutFromAnchor(GetWidgetOrTrayAnchor(), openedByHover: false);
            }
        };
        _widget.RequestFocusUrgent += () =>
        {
            if (_exiting) return;
            FocusUrgentOrToggleFlyout();
        };
        _widget.RequestContextMenu += screenAnchor =>
        {
            if (_exiting) return;
            ShowContextMenu(screenAnchor, _widget.GetAnchorScreenBounds(), fromTray: false);
        };
        _widget.FloatingPositionCommitted += (normX, normY, deviceName) =>
        {
            if (_exiting) return;
            _prefs.FloatNormX = normX;
            _prefs.FloatNormY = normY;
            _prefs.FloatMonitorDevice = deviceName ?? "";
            UiPrefsStore.Save(_prefs);
        };
        _widget.FallbackStatusChanged += reason =>
        {
            if (_exiting) return;
            if (!string.Equals(_prefs.LastFallbackReason, reason ?? "", StringComparison.Ordinal))
            {
                _prefs.LastFallbackReason = reason ?? "";
                UiPrefsStore.Save(_prefs);
            }
            UpdateTrayVisual();
        };

        // TrayIconController events
        _tray.LeftClicked += () =>
        {
            if (_exiting) return;
            if (_prefs.LeftClickAction == ClickAction.FocusUrgent)
            {
                FocusUrgentOrToggleFlyout();
            }
            else
            {
                if (_flyout.Visible) _flyout.HideFlyout();
                else ShowFlyoutFromAnchor(GetTrayOrFallbackAnchor(), openedByHover: false);
            }
        };
        _tray.RightClicked += screenAnchor =>
        {
            if (_exiting) return;
            ShowContextMenu(screenAnchor, _tray.GetAnchorRect(), fromTray: true);
        };
        _tray.BalloonClicked += () =>
        {
            if (_exiting) return;
            FocusUrgentOrToggleFlyout();
        };

        // FlyoutForm events
        _flyout.RequestOpenSettings += OpenSettingsDialog;
        _flyout.RequestOpenDashboard += () => SessionFormatters.OpenSafeHttpUrl(_config.BuildUrl("/"));
        _flyout.PinnedChanged += pinned =>
        {
            if (_exiting) return;
            if (_prefs.FlyoutPinned != pinned)
            {
                _prefs.FlyoutPinned = pinned;
                UiPrefsStore.Save(_prefs);
            }
            if (pinned) _hoverLeaveTimer.Stop();
        };
        _flyout.VisibilityChanged += (isVisible, flyoutBounds) =>
        {
            if (_exiting) return;
            _widget.NotifyFlyoutVisibilityChanged(isVisible, flyoutBounds);
            if (!isVisible)
            {
                _hoverLeaveTimer.Stop();
                _hoverOutsideTicks = 0;
            }
        };
    }

    private void ShowFlyoutFromAnchor(Rectangle anchorRect, bool openedByHover)
    {
        var workArea = GetWorkAreaForAnchor(anchorRect);
        _flyout.ShowAnchored(anchorRect, workArea, openedByHover, _prefs.FlyoutPinned);
        _hoverOutsideTicks = 0;
        if (openedByHover && !_prefs.FlyoutPinned)
        {
            _hoverLeaveTimer.Start();
        }
        else
        {
            _hoverLeaveTimer.Stop();
        }
    }

    private void OpenPairTab()
    {
        var anchorRect = GetWidgetOrTrayAnchor();
        var workArea = GetWorkAreaForAnchor(anchorRect);
        _flyout.OpenPairTab(anchorRect, workArea);
    }

    private void ShowContextMenu(Point screenAnchor, Rectangle anchorRect, bool fromTray)
    {
        var state = new ContextMenuState
        {
            Mode = _prefs.Mode,
            EffectiveMode = _widget.EffectiveMode,
            Density = _prefs.Density,
            TaskbarAnchor = _prefs.TaskbarAnchor,
            Theme = _prefs.Theme,
            FlyoutPinned = _prefs.FlyoutPinned,
            FloatClickThrough = _prefs.FloatClickThrough,
            Muted = _state.Muted,
            UnreadCount = _state.Counts.UnreadTotal,
            Dpi = _latestSnapshot.Dpi >= 72 ? _latestSnapshot.Dpi : 96u,
            FallbackReason = _widget.CurrentFallbackReason,
        };
        _contextMenuHost.ShowContextMenu(_uiMarshal, screenAnchor, anchorRect, fromTray, state);
    }

    private void OnHoverLeaveTick(object? sender, EventArgs e)
    {
        if (_exiting || !_flyout.Visible || _flyout.Pinned || !_flyout.OpenedByHover || _contextMenuHost.IsOpen)
        {
            _hoverLeaveTimer.Stop();
            _hoverOutsideTicks = 0;
            return;
        }

        if ((Control.MouseButtons & MouseButtons.Left) != 0)
        {
            _hoverOutsideTicks = 0;
            return;
        }

        if (IsCursorInWidgetFlyoutUnion())
        {
            _hoverOutsideTicks = 0;
            return;
        }

        _hoverOutsideTicks++;
        if (_hoverOutsideTicks >= 2)
        {
            _hoverLeaveTimer.Stop();
            _hoverOutsideTicks = 0;
            _flyout.HideIfHoverOwned();
        }
    }

    private bool IsCursorInWidgetFlyoutUnion()
    {
        var cursor = Cursor.Position;
        var widgetBounds = _widget.Visible ? _widget.GetAnchorScreenBounds() : Rectangle.Empty;
        var flyoutBounds = _flyout.Visible ? _flyout.Bounds : Rectangle.Empty;

        Rectangle union;
        if (!widgetBounds.IsEmpty && !flyoutBounds.IsEmpty)
        {
            union = Rectangle.Union(widgetBounds, flyoutBounds);
        }
        else if (!flyoutBounds.IsEmpty)
        {
            union = flyoutBounds;
        }
        else if (!widgetBounds.IsEmpty)
        {
            union = widgetBounds;
        }
        else
        {
            return false;
        }

        union.Inflate(14, 14);
        return union.Contains(cursor);
    }

    private void FocusUrgentOrToggleFlyout()
    {
        var top = GetTopSession(activeOnly: true);
        if (top is not null && !string.IsNullOrWhiteSpace(top.Id))
        {
            _ = _hubClient.FocusSessionAsync(top.Id);
            return;
        }

        if (_flyout.Visible) _flyout.HideFlyout();
        else ShowFlyoutFromAnchor(GetWidgetOrTrayAnchor(), openedByHover: false);
    }

    private SessionItem? GetTopSession(bool activeOnly)
    {
        SessionItem? best = null;
        foreach (var s in _state.Sessions)
        {
            if (activeOnly && s.Priority > 4) continue;
            if (best is null || s.Priority < best.Priority ||
                (s.Priority == best.Priority && s.UpdatedAt > best.UpdatedAt))
            {
                best = s;
            }
        }
        return best;
    }

    private void UpdateTrayVisual()
    {
        var top = GetTopSession(activeOnly: true);
        string? topTitle = top is not null
            ? SessionFormatters.FormatProjectSessionTitle(top.Title, top.Cwd, SessionFormatters.GetToolLabel(top.Tool))
            : null;
        var dpi = _latestSnapshot.Dpi >= 72 ? _latestSnapshot.Dpi : 96u;
        _tray.UpdateState(_state.Counts, _state.ConnectionState, _state.Muted, topTitle, dpi);
    }

    private Rectangle GetWidgetOrTrayAnchor()
    {
        if (_widget.Visible)
        {
            var r = _widget.GetAnchorScreenBounds();
            if (r.Width > 0 && r.Height > 0)
            {
                if (_prefs.Mode == DisplayMode.TaskbarCompact &&
                    _latestSnapshot.Valid &&
                    !_latestSnapshot.IsVertical &&
                    _latestSnapshot.TaskbarRect.Height > 0 &&
                    _latestSnapshot.Edge == TaskbarEdge.Bottom)
                {
                    var top = Math.Min(r.Top, _latestSnapshot.TaskbarRect.Top);
                    return new Rectangle(r.Left, top, r.Width, Math.Max(r.Bottom - top, _latestSnapshot.TaskbarRect.Height));
                }
                return r;
            }
        }
        return GetTrayOrFallbackAnchor();
    }

    private Rectangle GetTrayOrFallbackAnchor()
    {
        var r = _tray.GetAnchorRect();
        if (r.Width > 0 && r.Height > 0) return r;
        var wa = Screen.PrimaryScreen?.WorkingArea ?? new Rectangle(0, 0, 1920, 1040);
        return new Rectangle(wa.Right - 48, wa.Bottom, 24, 24);
    }

    private static Rectangle GetWorkAreaForAnchor(Rectangle anchorRect)
    {
        if (anchorRect.Width > 0 && anchorRect.Height > 0)
        {
            return Screen.FromRectangle(anchorRect).WorkingArea;
        }
        return (Screen.PrimaryScreen ?? Screen.AllScreens[0]).WorkingArea;
    }

    private void SetDisplayMode(DisplayMode mode)
    {
        _prefs.Mode = mode;
        UiPrefsStore.Save(_prefs);
        _widget.ApplyPrefs(_prefs);
        _widget.EnsureShownOrHidden();
        _taskbarProbe.RequestRefresh(60);
        UpdateTrayVisual();
    }

    private void SetDensity(DensityPreset density)
    {
        _prefs.Density = density;
        UiPrefsStore.Save(_prefs);
        _widget.ApplyPrefs(_prefs);
    }

    private void SetTaskbarAnchor(TaskbarAnchor anchor)
    {
        _prefs.TaskbarAnchor = anchor;
        UiPrefsStore.Save(_prefs);
        _widget.ApplyPrefs(_prefs);
    }

    private void SetFlyoutPinned(bool pinned)
    {
        _prefs.FlyoutPinned = pinned;
        UiPrefsStore.Save(_prefs);
        _flyout.SetPinned(pinned);
        if (pinned) _hoverLeaveTimer.Stop();
    }

    private void SetFloatClickThrough(bool enabled)
    {
        _prefs.FloatClickThrough = enabled;
        UiPrefsStore.Save(_prefs);
        _widget.ApplyPrefs(_prefs);
    }

    private void ResetFloatingPosition()
    {
        _prefs.FloatNormX = 0.98;
        _prefs.FloatNormY = 0.96;
        _prefs.FloatMonitorDevice = "";
        UiPrefsStore.Save(_prefs);
        _widget.ResetFloatingPosition();
    }

    private void OpenSettingsDialog()
    {
        if (_settingsOpen || _exiting) return;
        _settingsOpen = true;
        try
        {
            var diagnostics = new SettingsDiagnostics
            {
                EffectiveMode = _widget.EffectiveMode,
                EffectiveDensity = _widget.EffectiveDensity,
                FallbackReason = _widget.CurrentFallbackReason,
                Snapshot = _latestSnapshot,
                Dpi = _latestSnapshot.Dpi >= 72 ? _latestSnapshot.Dpi : 96u,
            };
            var actions = new SettingsDialogActions
            {
                SendTestToast = () => _notifications.ShowTestToast(),
                RequestExitForUpdate = () => PostToUi(() => _ = ExitAsync()),
            };

            using var dlg = new SettingsDialog(
                _prefs,
                _config,
                UpdateSettings.Load(),
                TellMeLifecycle.IsAutoStartEnabled(),
                _state.Muted,
                diagnostics,
                actions);

            if (dlg.ShowDialog() == DialogResult.OK)
            {
                var prevHubUrl = _config.HubUrl;
                var prevToken = _config.Token;
                var prevTheme = _prefs.Theme;

                CopyPrefsInto(dlg.UpdatedPrefs, _prefs);
                _config.HubUrl = dlg.UpdatedConfig.HubUrl;
                _config.Token = dlg.UpdatedConfig.Token;

                if (dlg.ResetFloatingRequested)
                {
                    _prefs.FloatNormX = 0.98;
                    _prefs.FloatNormY = 0.96;
                    _prefs.FloatMonitorDevice = "";
                    UiPrefsStore.Save(_prefs);
                    _widget.ResetFloatingPosition();
                }

                _widget.ApplyPrefs(_prefs);
                _widget.EnsureShownOrHidden();

                if (prevTheme != _prefs.Theme)
                {
                    _flyout.ApplyTheme(_prefs.Theme);
                }

                if (!string.Equals(prevHubUrl, _config.HubUrl, StringComparison.Ordinal) ||
                    !string.Equals(prevToken, _config.Token, StringComparison.Ordinal))
                {
                    _hubClient.Reconfigure(_config);
                    _flyout.ReconfigureHub(_config);
                }

                if (dlg.UpdatedMuted != _state.Muted)
                {
                    _ = _hubClient.SetMuteAsync(dlg.UpdatedMuted);
                }

                _taskbarProbe.RequestRefresh(60);
                UpdateTrayVisual();
            }
        }
        finally
        {
            _settingsOpen = false;
        }
    }

    private void OpenAboutDialog()
    {
        if (_exiting) return;
        using var dlg = new AboutDialog(UpdateSettings.Load(), _prefs.Theme, () => PostToUi(() => _ = ExitAsync()));
        dlg.ShowDialog();
    }

    private void OnTaskbarCreated()
    {
        if (_exiting) return;
        _tray.OnTaskbarCreated();
        _taskbarProbe.OnTaskbarCreated();
        _widget.EnsureShownOrHidden();
        _widget.ReassertZOrderIfAllowed();
        UpdateTrayVisual();
    }

    private void OnDisplayOrDpiChanged()
    {
        if (_exiting) return;
        _taskbarProbe.OnDisplayChanged();
        _widget.ReassertZOrderIfAllowed();
        UpdateTrayVisual();
    }

    private void OnSystemDisplaySettingsChanged(object? sender, EventArgs e)
    {
        PostToUi(OnDisplayOrDpiChanged);
    }

    private void OnSystemUserPreferenceChanged(object sender, UserPreferenceChangedEventArgs e)
    {
        if (e.Category != UserPreferenceCategory.General &&
            e.Category != UserPreferenceCategory.Color &&
            e.Category != UserPreferenceCategory.VisualStyle)
        {
            return;
        }
        PostToUi(() =>
        {
            if (_exiting || _prefs.Theme != ThemePreference.System) return;
            _widget.ApplyPrefs(_prefs);
            _flyout.ApplyTheme(_prefs.Theme);
        });
    }

    private void WaitForShutdownEventLoop()
    {
        if (_shutdownEvent is null) return;
        var handles = new WaitHandle[] { _shutdownEvent, _stopWaitEvent.WaitHandle };
        try
        {
            int idx = WaitHandle.WaitAny(handles);
            if (idx == 0 && !_exiting)
            {
                PostToUi(() => _ = ExitAsync());
            }
        }
        catch { }
    }

    private void PostToUi(Action action)
    {
        if (_exiting || _disposed || _uiMarshal.IsDisposed) return;
        try
        {
            if (_uiMarshal.IsHandleCreated)
            {
                _uiMarshal.BeginInvoke(action);
                return;
            }
        }
        catch { }
    }

    public async Task ExitAsync()
    {
        if (Interlocked.CompareExchange(ref _exitStarted, 1, 0) != 0) return;
        _exiting = true;

        try { _stopWaitEvent.Set(); } catch { }
        try { SystemEvents.DisplaySettingsChanged -= OnSystemDisplaySettingsChanged; } catch { }
        try { SystemEvents.UserPreferenceChanged -= OnSystemUserPreferenceChanged; } catch { }

        try { _hoverLeaveTimer.Stop(); } catch { }
        try { _hoverLeaveTimer.Dispose(); } catch { }
        try { _contextMenuHost.Dispose(); } catch { }
        try { _taskbarProbe.Dispose(); } catch { }
        try { _notifications.Dispose(); } catch { }
        try { _flyout.HideFlyout(); } catch { }
        try { _flyout.Dispose(); } catch { }
        try { _widget.Hide(); } catch { }
        try { _widget.Dispose(); } catch { }
        try { _tray.Dispose(); } catch { }
        try { _hubClient.Dispose(); } catch { }

        try
        {
            // Async graceful companion stop without UI-thread blocking deadlock.
            var stopTask = TellMeLifecycle.StopLocalCompanionProcessesAsync(_config);
            await Task.WhenAny(stopTask, Task.Delay(5000)).ConfigureAwait(true);
        }
        catch { }

        try { _msgSink.Dispose(); } catch { }
        try { _uiMarshal.Dispose(); } catch { }
        try { _shutdownEvent?.Dispose(); } catch { }
        try { _stopWaitEvent.Dispose(); } catch { }

        ExitThread();
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing && !_disposed)
        {
            _disposed = true;
            try { _stopWaitEvent.Set(); } catch { }
            try { SystemEvents.DisplaySettingsChanged -= OnSystemDisplaySettingsChanged; } catch { }
            try { SystemEvents.UserPreferenceChanged -= OnSystemUserPreferenceChanged; } catch { }
            try { _hoverLeaveTimer.Dispose(); } catch { }
            try { _contextMenuHost.Dispose(); } catch { }
            try { _taskbarProbe.Dispose(); } catch { }
            try { _notifications.Dispose(); } catch { }
            try { _flyout.Dispose(); } catch { }
            try { _widget.Dispose(); } catch { }
            try { _tray.Dispose(); } catch { }
            try { _hubClient.Dispose(); } catch { }
            try { _msgSink.Dispose(); } catch { }
            try { _uiMarshal.Dispose(); } catch { }
            try { _shutdownEvent?.Dispose(); } catch { }
            try { _stopWaitEvent.Dispose(); } catch { }
        }
        base.Dispose(disposing);
    }

    private static void CopyPrefsInto(UiPrefs src, UiPrefs dst)
    {
        dst.Mode = src.Mode;
        dst.Density = src.Density;
        dst.TaskbarAnchor = src.TaskbarAnchor;
        dst.Theme = src.Theme;
        dst.HoverEnabled = src.HoverEnabled;
        dst.HoverDelayMs = src.HoverDelayMs;
        dst.FullscreenAutoHide = src.FullscreenAutoHide;
        dst.BreathPulseEnabled = src.BreathPulseEnabled;
        dst.LeftClickAction = src.LeftClickAction;
        dst.FloatMonitorDevice = src.FloatMonitorDevice;
        dst.FloatNormX = src.FloatNormX;
        dst.FloatNormY = src.FloatNormY;
        dst.FloatIdleOpacity = src.FloatIdleOpacity;
        dst.FloatEdgeSnap = src.FloatEdgeSnap;
        dst.FloatAutoCollapse = src.FloatAutoCollapse;
        dst.FloatClickThrough = src.FloatClickThrough;
        dst.FlyoutPinned = src.FlyoutPinned;
        dst.FirstRunNoticeShown = src.FirstRunNoticeShown;
        dst.TaskbarOffsetRatio = src.TaskbarOffsetRatio;
        dst.LastFallbackReason = src.LastFallbackReason;
    }

    private sealed class HiddenMarshalForm : Form
    {
        protected override CreateParams CreateParams
        {
            get
            {
                var cp = base.CreateParams;
                cp.ExStyle |= NativeMethods.WS_EX_TOOLWINDOW | NativeMethods.WS_EX_NOACTIVATE;
                return cp;
            }
        }

        public HiddenMarshalForm()
        {
            ShowInTaskbar = false;
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            Location = new Point(-32000, -32000);
            Size = new Size(0, 0);
            Opacity = 0;
        }
    }
}

internal static class SelfTestRunner
{
    public static int Run(string? outPath)
    {
        var lines = new List<string>();
        int passed = 0;
        int failed = 0;

        void Assert(string name, bool condition, string detail = "")
        {
            if (condition)
            {
                passed++;
                lines.Add($"PASS: {name}");
            }
            else
            {
                failed++;
                lines.Add(string.IsNullOrEmpty(detail) ? $"FAIL: {name}" : $"FAIL: {name} -- {detail}");
            }
        }

        // 1. FlyoutPlacementSolver.ComputeBounds
        var desired = new Size(380, 520);
        var flyoutCases = new[]
        {
            (Name: "1080p-middle-band", WorkArea: new Rectangle(0, 0, 1920, 1032), Widget: new Rectangle(860, 490, 180, 32)),
            (Name: "1440p-middle-band", WorkArea: new Rectangle(0, 0, 2560, 1392), Widget: new Rectangle(1180, 680, 180, 32)),
            (Name: "bottom-right-taskbar", WorkArea: new Rectangle(0, 0, 1920, 1032), Widget: new Rectangle(1640, 1036, 180, 32)),
            (Name: "top-left-corner", WorkArea: new Rectangle(0, 0, 1920, 1032), Widget: new Rectangle(12, 8, 180, 32)),
            (Name: "ultra-short-screen", WorkArea: new Rectangle(0, 0, 1920, 240), Widget: new Rectangle(860, 104, 180, 32)),
        };
        foreach (var c in flyoutCases)
        {
            var bounds = FlyoutPlacementSolver.ComputeBounds(c.Widget, c.WorkArea, desired, gapPx: 8, minHeightPx: 260);
            Assert($"Flyout.{c.Name}.NoOverlap", !bounds.IntersectsWith(c.Widget), $"flyout={bounds}, widget={c.Widget}");
            Assert($"Flyout.{c.Name}.InWorkArea", c.WorkArea.Contains(bounds), $"flyout={bounds}, workArea={c.WorkArea}");
        }

        // 2. FlyoutPlacementSolver.ComputeContextMenuAnchor
        var menuSize = new Size(220, 280);
        var menuCases = new[]
        {
            (Name: "bottom-right", WorkArea: new Rectangle(0, 0, 1920, 1032), Widget: new Rectangle(1640, 1036, 180, 32)),
            (Name: "middle-band", WorkArea: new Rectangle(0, 0, 1920, 1032), Widget: new Rectangle(860, 500, 180, 32)),
            (Name: "top-left", WorkArea: new Rectangle(0, 0, 1920, 1032), Widget: new Rectangle(12, 8, 180, 32)),
            (Name: "right-edge", WorkArea: new Rectangle(0, 0, 1280, 672), Widget: new Rectangle(1080, 676, 180, 32)),
        };
        foreach (var c in menuCases)
        {
            var mBounds = FlyoutPlacementSolver.ComputeContextMenuAnchor(c.Widget, c.WorkArea, menuSize, gapPx: 6);
            Assert($"Menu.{c.Name}.NoOverlap", !mBounds.IntersectsWith(c.Widget), $"menu={mBounds}, widget={c.Widget}");
            Assert($"Menu.{c.Name}.InWorkArea", c.WorkArea.Contains(mBounds), $"menu={mBounds}, workArea={c.WorkArea}");
        }

        // 3. DragHoverStateMachine
        var sm = new DragHoverStateMachine { HoverDelayMs = 380 };
        sm.OnPointerEnter(1000, hoverEnabled: true, buttonsDown: true);
        Assert("SM.HoverIgnoredWhenButtonsDown", !sm.ShouldFireHover(1500, 380, buttonsDown: true));
        sm.OnPointerLeave();
        sm.OnPointerEnter(2000, hoverEnabled: true, buttonsDown: false);
        Assert("SM.HoverNotBeforeDelay", !sm.ShouldFireHover(2300, 380, buttonsDown: false));
        Assert("SM.HoverFiresAfterDelay", sm.ShouldFireHover(2400, 380, buttonsDown: false));
        Assert("SM.HoverDoesNotDoubleFire", !sm.ShouldFireHover(2600, 380, buttonsDown: false));

        // Click (< 6px) -> ClickToggle
        sm.OnPointerDown(new Point(100, 100), 3000);
        Assert("SM.SmallMoveNotDrag", !sm.OnPointerMove(new Point(104, 103), 3020, true, true));
        Assert("SM.SmallMoveClickToggle", sm.OnPointerUp(new Point(104, 103), 3040) == PointerUpOutcome.ClickToggle);

        // Drag (>= 6px) -> suppresses hover, triggers 600ms cooldown + leave/reenter latch
        sm.OnPointerEnter(4000, hoverEnabled: true, buttonsDown: false);
        sm.OnPointerDown(new Point(200, 200), 4050);
        Assert("SM.DragTransitionAt6px", sm.OnPointerMove(new Point(206, 200), 4070, true, true));
        Assert("SM.StateIsDragging", sm.State == DragHoverState.Dragging);
        Assert("SM.NoHoverWhileDragging", !sm.ShouldFireHover(5000, 380, buttonsDown: true));
        Assert("SM.DropReturnsDragEnded", sm.OnPointerUp(new Point(320, 200), 4100) == PointerUpOutcome.DragEnded);
        Assert("SM.DropSetsCooldownAndLatch", sm.State == DragHoverState.DropCooldown && sm.NeedsReenter);
        Assert("SM.NoHoverDuringCooldown", !sm.ShouldFireHover(4500, 380, buttonsDown: false));
        Assert("SM.NoHoverAfterCooldownWithoutReenter", !sm.ShouldFireHover(5500, 380, buttonsDown: false));
        sm.OnPointerLeave();
        sm.OnPointerEnter(5600, hoverEnabled: true, buttonsDown: false);
        Assert("SM.HoverWorksAfterLeaveReenter", sm.ShouldFireHover(6000, 380, buttonsDown: false));

        // OnCaptureLost resets safely
        sm.OnPointerDown(new Point(50, 50), 7000);
        sm.OnCaptureLost(7010);
        Assert("SM.CaptureLostFromPressPendingResetsToIdle", sm.State == DragHoverState.Idle);
        sm.OnPointerDown(new Point(50, 50), 7100);
        sm.OnPointerMove(new Point(70, 50), 7110, true, true);
        sm.OnCaptureLost(7120);
        Assert("SM.CaptureLostFromDraggingSetsCooldown", sm.State == DragHoverState.DropCooldown && sm.NeedsReenter);

        // 4. TaskbarGapSolver
        var win11Taskbar = new Rectangle(0, 1392, 3440, 48);
        var win11Tray = Rectangle.FromLTRB(3425, 1392, 3440, 1440);
        var win11LeftGap = Rectangle.FromLTRB(237, 1392, 1358, 1440);
        var win11RightGap = Rectangle.FromLTRB(2482, 1392, 3425, 1440);
        var resRight = TaskbarGapSolver.Resolve(
            win11Taskbar, win11Tray, win11LeftGap, win11RightGap,
            TaskbarAnchor.RightNearTray, DensityPreset.Full,
            fullWidthPx: 220, balancedWidthPx: 140, minimalWidthPx: 68, widgetHeightPx: 32, marginPx: 6);
        Assert("Gap.Win11RightFull", !resRight.FallbackToTray && resRight.EffectiveDensity == DensityPreset.Full && win11RightGap.Contains(resRight.TargetRect),
            $"rect={resRight.TargetRect}, fallback={resRight.FallbackToTray}");

        var resLeft = TaskbarGapSolver.Resolve(
            win11Taskbar, win11Tray, win11LeftGap, win11RightGap,
            TaskbarAnchor.LeftOfCenter, DensityPreset.Full,
            fullWidthPx: 220, balancedWidthPx: 140, minimalWidthPx: 68, widgetHeightPx: 32, marginPx: 6);
        Assert("Gap.Win11LeftFull", !resLeft.FallbackToTray && resLeft.EffectiveDensity == DensityPreset.Full && win11LeftGap.Contains(resLeft.TargetRect),
            $"rect={resLeft.TargetRect}, fallback={resLeft.FallbackToTray}");

        var resBoot = TaskbarGapSolver.Resolve(
            win11Taskbar, Rectangle.Empty, win11LeftGap, win11RightGap,
            TaskbarAnchor.RightNearTray, DensityPreset.Full, 220, 140, 68, 32);
        Assert("Gap.BootRaceFallback", resBoot.FallbackToTray && resBoot.Reason == "boot-race", $"reason={resBoot.Reason}");

        var resVert = TaskbarGapSolver.Resolve(
            new Rectangle(0, 0, 48, 1080), new Rectangle(0, 980, 48, 100), null, null,
            TaskbarAnchor.RightNearTray, DensityPreset.Full, 220, 140, 68, 32);
        Assert("Gap.VerticalFallback", resVert.FallbackToTray && resVert.Reason == "vertical-taskbar", $"reason={resVert.Reason}");

        var resBalanced = TaskbarGapSolver.Resolve(
            win11Taskbar, win11Tray, null, new Rectangle(3000, 1392, 160, 48),
            TaskbarAnchor.RightNearTray, DensityPreset.Full, 220, 140, 68, 32, marginPx: 6);
        Assert("Gap.DegradeToBalanced", !resBalanced.FallbackToTray && resBalanced.EffectiveDensity == DensityPreset.Balanced,
            $"dens={resBalanced.EffectiveDensity}, fb={resBalanced.FallbackToTray}");

        var resMinimal = TaskbarGapSolver.Resolve(
            win11Taskbar, win11Tray, null, new Rectangle(3000, 1392, 90, 48),
            TaskbarAnchor.RightNearTray, DensityPreset.Full, 220, 140, 68, 32, marginPx: 6);
        Assert("Gap.DegradeToMinimal", !resMinimal.FallbackToTray && resMinimal.EffectiveDensity == DensityPreset.Minimal,
            $"dens={resMinimal.EffectiveDensity}, fb={resMinimal.FallbackToTray}");

        var resCrowd = TaskbarGapSolver.Resolve(
            win11Taskbar, win11Tray, null, new Rectangle(3000, 1392, 40, 48),
            TaskbarAnchor.RightNearTray, DensityPreset.Full, 220, 140, 68, 32, marginPx: 6);
        Assert("Gap.DegradeToFallbackToTray", resCrowd.FallbackToTray && resCrowd.Reason == "taskbar-crowded",
            $"reason={resCrowd.Reason}");

        // 5. UiPrefsStore & AtomicFileWriter round-trip in isolated temp dir
        var tempDir = Path.Combine(Path.GetTempPath(), "TellMeSelfTest_" + Guid.NewGuid().ToString("N"));
        var prevDataDir = Environment.GetEnvironmentVariable("TELLME_DATA_DIR");
        try
        {
            Directory.CreateDirectory(tempDir);
            Environment.SetEnvironmentVariable("TELLME_DATA_DIR", tempDir);

            var testPrefs = new UiPrefs
            {
                Mode = DisplayMode.FloatingCapsule,
                Density = DensityPreset.Balanced,
                TaskbarAnchor = TaskbarAnchor.LeftOfCenter,
                Theme = ThemePreference.Dark,
                HoverEnabled = false,
                HoverDelayMs = 640,
                FloatNormX = 0.25,
                FloatNormY = 0.75,
                FloatIdleOpacity = 0.80,
                FirstRunNoticeShown = true,
            };
            UiPrefsStore.Save(testPrefs);
            var loaded = UiPrefsStore.Load();
            Assert("Prefs.RoundTrip",
                loaded.Mode == DisplayMode.FloatingCapsule &&
                loaded.Density == DensityPreset.Balanced &&
                loaded.TaskbarAnchor == TaskbarAnchor.LeftOfCenter &&
                loaded.Theme == ThemePreference.Dark &&
                !loaded.HoverEnabled &&
                loaded.HoverDelayMs == 640 &&
                Math.Abs(loaded.FloatNormX - 0.25) < 0.001 &&
                loaded.FirstRunNoticeShown);

            var atomicFile = Path.Combine(tempDir, "atomic-test.txt");
            AtomicFileWriter.WriteAllText(atomicFile, "first");
            AtomicFileWriter.WriteAllText(atomicFile, "second-内容");
            var bytes = File.ReadAllBytes(atomicFile);
            bool noBom = !(bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF);
            var leftoverTmp = Directory.GetFiles(tempDir, "*.tmp.*").Length;
            Assert("Atomic.OverwriteUtf8NoBom", noBom && Encoding.UTF8.GetString(bytes) == "second-内容" && leftoverTmp == 0,
                $"noBom={noBom}, leftoverTmp={leftoverTmp}");
        }
        catch (Exception ex)
        {
            Assert("PrefsAndAtomic.Exception", false, ex.Message);
        }
        finally
        {
            Environment.SetEnvironmentVariable("TELLME_DATA_DIR", prevDataDir);
            try { if (Directory.Exists(tempDir)) Directory.Delete(tempDir, recursive: true); } catch { }
        }

        // 6. SessionFormatters.CompareSemVer & Palette.HexForPriority
        Assert("SemVer.Newer", SessionFormatters.CompareSemVer("v0.0.16", "0.0.15") > 0);
        Assert("SemVer.Equal", SessionFormatters.CompareSemVer("0.0.15", "v0.0.15-beta.1") == 0);
        Assert("SemVer.Older", SessionFormatters.CompareSemVer("0.0.14", "0.0.15") < 0);
        Assert("Palette.P1", Palette.HexForPriority(1) == "#F59E0B");
        Assert("Palette.P2", Palette.HexForPriority(2) == "#10B981");
        Assert("Palette.P3", Palette.HexForPriority(3) == "#EF4444");
        Assert("Palette.P4", Palette.HexForPriority(4) == "#3B82F6");
        Assert("Palette.P5", Palette.HexForPriority(5) == "#64748B");

        lines.Add($"SUMMARY: passed={passed} failed={failed}");

        var output = string.Join(Environment.NewLine, lines) + Environment.NewLine;
        try { Console.Write(output); } catch { }
        if (!string.IsNullOrWhiteSpace(outPath))
        {
            try
            {
                var dir = Path.GetDirectoryName(outPath);
                if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                File.WriteAllText(outPath, output, new UTF8Encoding(false));
            }
            catch { }
        }

        return failed == 0 ? 0 : 1;
    }
}
