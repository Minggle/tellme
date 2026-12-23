using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;
using System.Windows.Forms;
using Microsoft.Win32;

namespace TellMeApp
{
    public enum TaskbarEdge
    {
        Bottom = 3,
        Top = 1,
        Left = 0,
        Right = 2
    }

    public sealed class TaskbarSnapshot
    {
        public bool Valid { get; set; }
        public IntPtr TrayHwnd { get; set; }
        public uint ExplorerPid { get; set; }
        public uint Dpi { get; set; } = 96;
        public TaskbarEdge Edge { get; set; } = TaskbarEdge.Bottom;
        public bool IsVertical => Edge == TaskbarEdge.Left || Edge == TaskbarEdge.Right;
        public bool IsAutoHide { get; set; }
        public bool IsHiddenOrSliver { get; set; }
        public Rectangle TaskbarRect { get; set; }
        public Rectangle TrayNotifyRect { get; set; }
        public Rectangle? LeftGap { get; set; }
        public Rectangle? RightGap { get; set; }
        public string DiagnosticSummary { get; set; } = string.Empty;
        public string ProbeSource { get; set; } = "unavailable";

        public bool GeometricallyEquals(TaskbarSnapshot? other)
        {
            if (other == null) return false;
            return Valid == other.Valid
                && TrayHwnd == other.TrayHwnd
                && ExplorerPid == other.ExplorerPid
                && Dpi == other.Dpi
                && Edge == other.Edge
                && IsAutoHide == other.IsAutoHide
                && IsHiddenOrSliver == other.IsHiddenOrSliver
                && TaskbarRect == other.TaskbarRect
                && TrayNotifyRect == other.TrayNotifyRect
                && LeftGap == other.LeftGap
                && RightGap == other.RightGap
                && string.Equals(ProbeSource, other.ProbeSource, StringComparison.Ordinal);
        }
    }

    public sealed class TaskbarProbeService : IDisposable
    {
        private const int DefaultIdlePollMs = 3000;
        private const int BootRaceRetryMs = 500;
        private const int MaxBfsNodes = 48;
        private const int MaxBfsDepth = 4;

        private readonly object _stateLock = new object();
        private readonly AutoResetEvent _wakeEvent = new AutoResetEvent(false);

        private Control? _marshalTarget;
        private Thread? _workerThread;
        private volatile bool _started;
        private volatile bool _stopRequested;
        private volatile bool _disposed;

        private TaskbarSnapshot _latest = new TaskbarSnapshot
        {
            Valid = false,
            Dpi = 96,
            Edge = TaskbarEdge.Bottom,
            ProbeSource = "unavailable",
            DiagnosticSummary = "not started"
        };

        // Monotonic refresh scheduling (guarded by _stateLock)
        private bool _refreshPending;
        private long _refreshDueTicks;
        private bool _bootRaceRetryNeeded;

        // Cached handles for low-overhead WinEvent filtering
        private long _cachedTrayHwndVal;
        private uint _hookedExplorerPid;
        private int _hookThreadId;
        private IntPtr _fgHook;
        private IntPtr _menuCapHook;
        private IntPtr _showHideHook;
        private IntPtr _locHook;
        private IntPtr _reorderHook;

        // Strong references prevent GC collection while unmanaged user32 holds callbacks
        private Native.WinEventDelegate? _fgProc;
        private Native.WinEventDelegate? _menuCapProc;
        private Native.WinEventDelegate? _explorerProc;

        public event Action<TaskbarSnapshot>? SnapshotUpdated;
        public event Action<IntPtr>? ForegroundChanged;
        public event Action? ZOrderDirty;

        public TaskbarSnapshot Latest
        {
            get
            {
                lock (_stateLock)
                {
                    return _latest;
                }
            }
        }

        public void Start(Control marshalTarget)
        {
            if (_disposed) throw new ObjectDisposedException(nameof(TaskbarProbeService));
            if (marshalTarget == null) throw new ArgumentNullException(nameof(marshalTarget));

            lock (_stateLock)
            {
                if (_started) return;
                _started = true;
                _stopRequested = false;
                _marshalTarget = marshalTarget;
            }

            // Capture initial tray HWND & Explorer PID so scoped WinEventHooks attach immediately
            IntPtr tray = Native.FindWindowW("Shell_TrayWnd", null);
            uint explorerPid = 0;
            if (tray != IntPtr.Zero)
            {
                Native.GetWindowThreadProcessId(tray, out explorerPid);
                Interlocked.Exchange(ref _cachedTrayHwndVal, tray.ToInt64());
            }

            InstallHooksOnUiThread(explorerPid);

            _workerThread = new Thread(WorkerLoop)
            {
                Name = "TellMe.TaskbarProbe.MTA",
                IsBackground = true
            };
            _workerThread.SetApartmentState(ApartmentState.MTA);
            _workerThread.Start();

            RequestRefresh(0);
        }

        public void RequestRefresh(int debounceMs = 180)
        {
            if (_disposed || _stopRequested) return;
            int clamped = Clamp(debounceMs, 0, 5000);
            long due = Stopwatch.GetTimestamp() + (long)(clamped * (Stopwatch.Frequency / 1000.0));

            lock (_stateLock)
            {
                if (!_refreshPending || due < _refreshDueTicks)
                {
                    _refreshPending = true;
                    _refreshDueTicks = due;
                }
            }

            try
            {
                _wakeEvent.Set();
            }
            catch (ObjectDisposedException)
            {
            }
        }

        public void OnTaskbarCreated()
        {
            if (_disposed || _stopRequested) return;
            Interlocked.Exchange(ref _cachedTrayHwndVal, 0);

            IntPtr tray = Native.FindWindowW("Shell_TrayWnd", null);
            uint explorerPid = 0;
            if (tray != IntPtr.Zero)
            {
                Native.GetWindowThreadProcessId(tray, out explorerPid);
                Interlocked.Exchange(ref _cachedTrayHwndVal, tray.ToInt64());
            }

            DispatchToUiThread(() => InstallHooks(explorerPid));
            RequestRefresh(150);
        }

        public void OnDisplayChanged()
        {
            if (_disposed || _stopRequested) return;
            RequestRefresh(200);
        }

        public void Dispose()
        {
            bool needCleanup;
            lock (_stateLock)
            {
                if (_disposed) return;
                _disposed = true;
                _stopRequested = true;
                needCleanup = _started;
            }

            try
            {
                _wakeEvent.Set();
            }
            catch (ObjectDisposedException)
            {
            }

            if (needCleanup)
            {
                if (_hookThreadId != 0 && Native.GetCurrentThreadId() == _hookThreadId)
                {
                    UnhookAll();
                }
                else
                {
                    DispatchToUiThread(UnhookAll);
                }

                Thread? worker = _workerThread;
                if (worker != null && worker.IsAlive)
                {
                    try
                    {
                        worker.Join(350);
                    }
                    catch
                    {
                        // Background thread exits with process even if COM UIA call is mid-flight
                    }
                }
            }

            _wakeEvent.Dispose();
        }

        private void InstallHooksOnUiThread(uint explorerPid)
        {
            Control? target = _marshalTarget;
            if (target != null && !target.IsDisposed && target.IsHandleCreated && target.InvokeRequired)
            {
                try
                {
                    target.BeginInvoke((Action)(() => InstallHooks(explorerPid)));
                }
                catch
                {
                }
                return;
            }

            InstallHooks(explorerPid);
        }

        private void InstallHooks(uint explorerPid)
        {
            if (_disposed || _stopRequested) return;

            _hookThreadId = Native.GetCurrentThreadId();
            _fgProc ??= OnForegroundWinEvent;
            _menuCapProc ??= OnMenuOrCaptureWinEvent;
            _explorerProc ??= OnExplorerWinEvent;

            // Install foreground hook once
            if (_fgHook == IntPtr.Zero)
            {
                _fgHook = Native.SetWinEventHook(
                    Native.EVENT_SYSTEM_FOREGROUND,
                    Native.EVENT_SYSTEM_FOREGROUND,
                    IntPtr.Zero,
                    _fgProc,
                    0,
                    0,
                    Native.WINEVENT_OUTOFCONTEXT | Native.WINEVENT_SKIPOWNPROCESS);
            }

            if (_menuCapHook == IntPtr.Zero)
            {
                _menuCapHook = Native.SetWinEventHook(
                    Native.EVENT_SYSTEM_MENUPOPUPEND,
                    Native.EVENT_SYSTEM_CAPTUREEND,
                    IntPtr.Zero,
                    _menuCapProc,
                    0,
                    0,
                    Native.WINEVENT_OUTOFCONTEXT | Native.WINEVENT_SKIPOWNPROCESS);
            }

            // Re-scope Explorer hooks only when Explorer PID changes or hooks are missing
            if (explorerPid != 0 && (explorerPid != _hookedExplorerPid || _showHideHook == IntPtr.Zero || _locHook == IntPtr.Zero || _reorderHook == IntPtr.Zero))
            {
                UnhookExplorerHooks();
                _hookedExplorerPid = explorerPid;

                _showHideHook = Native.SetWinEventHook(
                    Native.EVENT_OBJECT_SHOW,
                    Native.EVENT_OBJECT_HIDE,
                    IntPtr.Zero,
                    _explorerProc,
                    explorerPid,
                    0,
                    Native.WINEVENT_OUTOFCONTEXT | Native.WINEVENT_SKIPOWNPROCESS);

                _locHook = Native.SetWinEventHook(
                    Native.EVENT_OBJECT_LOCATIONCHANGE,
                    Native.EVENT_OBJECT_LOCATIONCHANGE,
                    IntPtr.Zero,
                    _explorerProc,
                    explorerPid,
                    0,
                    Native.WINEVENT_OUTOFCONTEXT | Native.WINEVENT_SKIPOWNPROCESS);

                _reorderHook = Native.SetWinEventHook(
                    Native.EVENT_OBJECT_REORDER,
                    Native.EVENT_OBJECT_REORDER,
                    IntPtr.Zero,
                    _explorerProc,
                    explorerPid,
                    0,
                    Native.WINEVENT_OUTOFCONTEXT | Native.WINEVENT_SKIPOWNPROCESS);
            }
        }

        private void UnhookExplorerHooks()
        {
            if (_showHideHook != IntPtr.Zero)
            {
                Native.UnhookWinEvent(_showHideHook);
                _showHideHook = IntPtr.Zero;
            }
            if (_locHook != IntPtr.Zero)
            {
                Native.UnhookWinEvent(_locHook);
                _locHook = IntPtr.Zero;
            }
            if (_reorderHook != IntPtr.Zero)
            {
                Native.UnhookWinEvent(_reorderHook);
                _reorderHook = IntPtr.Zero;
            }
            _hookedExplorerPid = 0;
        }

        private void UnhookAll()
        {
            if (_fgHook != IntPtr.Zero)
            {
                Native.UnhookWinEvent(_fgHook);
                _fgHook = IntPtr.Zero;
            }
            if (_menuCapHook != IntPtr.Zero)
            {
                Native.UnhookWinEvent(_menuCapHook);
                _menuCapHook = IntPtr.Zero;
            }
            UnhookExplorerHooks();
        }

        private void OnForegroundWinEvent(
            IntPtr hWinEventHook,
            uint eventType,
            IntPtr hwnd,
            int idObject,
            int idChild,
            uint dwEventThread,
            uint dwmsEventTime)
        {
            if (_disposed || _stopRequested || hwnd == IntPtr.Zero) return;
            try
            {
                ForegroundChanged?.Invoke(hwnd);
            }
            catch
            {
            }
        }

        private void OnMenuOrCaptureWinEvent(
            IntPtr hWinEventHook,
            uint eventType,
            IntPtr hwnd,
            int idObject,
            int idChild,
            uint dwEventThread,
            uint dwmsEventTime)
        {
            if (_disposed || _stopRequested) return;
            try
            {
                ZOrderDirty?.Invoke();
            }
            catch
            {
            }
        }

        private void OnExplorerWinEvent(
            IntPtr hWinEventHook,
            uint eventType,
            IntPtr hwnd,
            int idObject,
            int idChild,
            uint dwEventThread,
            uint dwmsEventTime)
        {
            if (_disposed || _stopRequested || hwnd == IntPtr.Zero) return;

            IntPtr trayHwnd = new IntPtr(Interlocked.Read(ref _cachedTrayHwndVal));
            if (trayHwnd == IntPtr.Zero)
            {
                RequestRefresh(220);
                return;
            }

            if (eventType == Native.EVENT_OBJECT_REORDER)
            {
                if (hwnd == trayHwnd || Native.IsChild(trayHwnd, hwnd))
                {
                    try { ZOrderDirty?.Invoke(); } catch { }
                    RequestRefresh(180);
                }
                return;
            }

            if (hwnd == trayHwnd || Native.IsChild(trayHwnd, hwnd))
            {
                try { ZOrderDirty?.Invoke(); } catch { }
                RequestRefresh(180);
            }
        }

        private void WorkerLoop()
        {
            while (!_stopRequested)
            {
                int waitMs = ComputeNextWaitMs();
                if (waitMs > 0)
                {
                    try
                    {
                        _wakeEvent.WaitOne(waitMs);
                    }
                    catch (ObjectDisposedException)
                    {
                        break;
                    }
                }

                if (_stopRequested) break;

                // If a debounced request is still in the future, loop back and wait remaining time
                lock (_stateLock)
                {
                    if (_refreshPending && Stopwatch.GetTimestamp() < _refreshDueTicks)
                    {
                        continue;
                    }
                    _refreshPending = false;
                }

                TaskbarSnapshot snap = ProbeOnce();

                // Update cached tray HWND and ensure Explorer hooks follow restarted PID
                long oldTray = Interlocked.Exchange(ref _cachedTrayHwndVal, snap.TrayHwnd.ToInt64());
                if (snap.ExplorerPid != 0 && (snap.ExplorerPid != _hookedExplorerPid || snap.TrayHwnd.ToInt64() != oldTray))
                {
                    uint pidToHook = snap.ExplorerPid;
                    DispatchToUiThread(() => InstallHooks(pidToHook));
                }

                bool changed;
                lock (_stateLock)
                {
                    _bootRaceRetryNeeded = string.Equals(snap.ProbeSource, "boot-race", StringComparison.Ordinal);
                    changed = !snap.GeometricallyEquals(_latest);
                    _latest = snap;
                }

                if (changed && !_stopRequested)
                {
                    PublishSnapshot(snap);
                }
            }
        }

        private int ComputeNextWaitMs()
        {
            lock (_stateLock)
            {
                if (_refreshPending)
                {
                    long remainingTicks = _refreshDueTicks - Stopwatch.GetTimestamp();
                    if (remainingTicks <= 0) return 0;
                    double ms = remainingTicks * 1000.0 / Stopwatch.Frequency;
                    return Clamp((int)Math.Ceiling(ms), 1, DefaultIdlePollMs);
                }

                return _bootRaceRetryNeeded ? BootRaceRetryMs : DefaultIdlePollMs;
            }
        }

        private void PublishSnapshot(TaskbarSnapshot snap)
        {
            Action<TaskbarSnapshot>? handler = SnapshotUpdated;
            if (handler == null) return;

            Control? target = _marshalTarget;
            if (target == null)
            {
                try
                {
                    handler(snap);
                }
                catch
                {
                }
                return;
            }

            if (target.IsDisposed || !target.IsHandleCreated) return;

            try
            {
                // Strictly asynchronous BeginInvoke — never synchronous Invoke across explorer UIA worker
                target.BeginInvoke((Action)(() =>
                {
                    if (_disposed || _stopRequested) return;
                    try
                    {
                        SnapshotUpdated?.Invoke(snap);
                    }
                    catch
                    {
                    }
                }));
            }
            catch (ObjectDisposedException)
            {
            }
            catch (InvalidOperationException)
            {
            }
        }

        private void DispatchToUiThread(Action action)
        {
            Control? target = _marshalTarget;
            if (target == null || target.IsDisposed || !target.IsHandleCreated) return;

            try
            {
                target.BeginInvoke(action);
            }
            catch (ObjectDisposedException)
            {
            }
            catch (InvalidOperationException)
            {
            }
        }

        private static TaskbarSnapshot ProbeOnce()
        {
            var snap = new TaskbarSnapshot();

            try
            {
                IntPtr trayHwnd = Native.FindWindowW("Shell_TrayWnd", null);
                if (trayHwnd == IntPtr.Zero || !Native.IsWindow(trayHwnd))
                {
                    snap.Valid = false;
                    snap.ProbeSource = "unavailable";
                    snap.DiagnosticSummary = "source=unavailable reason=Shell_TrayWnd_not_found";
                    return snap;
                }

                snap.TrayHwnd = trayHwnd;
                Native.GetWindowThreadProcessId(trayHwnd, out uint explorerPid);
                snap.ExplorerPid = explorerPid;
                snap.Dpi = Native.GetDpiForWindowSafe(trayHwnd);

                // Monitor bounds for edge inference and auto-hide sliver detection
                Rectangle monitorBounds = GetMonitorBounds(trayHwnd);

                // Edge & TaskbarRect via ABM_GETTASKBARPOS (fallback GetWindowRect)
                var abd = new Native.APPBARDATA
                {
                    cbSize = (uint)Marshal.SizeOf(typeof(Native.APPBARDATA))
                };
                UIntPtr posOk = Native.SHAppBarMessage(Native.ABM_GETTASKBARPOS, ref abd);
                if (posOk != UIntPtr.Zero && abd.rc.Width > 0 && abd.rc.Height > 0)
                {
                    snap.Edge = MapEdge(abd.uEdge);
                    snap.TaskbarRect = abd.rc.ToRectangle();
                }
                else if (Native.GetWindowRect(trayHwnd, out Native.RECT tbRc) && tbRc.Width > 0 && tbRc.Height > 0)
                {
                    snap.TaskbarRect = tbRc.ToRectangle();
                    snap.Edge = InferEdge(snap.TaskbarRect, monitorBounds);
                }
                else
                {
                    snap.Valid = false;
                    snap.ProbeSource = "unavailable";
                    snap.DiagnosticSummary = $"source=unavailable reason=empty_taskbar_rect hwnd=0x{trayHwnd.ToInt64():X}";
                    return snap;
                }

                // Auto-hide: DO NOT rely on ABM_GETSTATE alone on Win11 (AlwaysOnTop bit is inaccurate on 26H2)
                bool stuckAutoHide = ReadStuckRectsAutoHide();
                bool appBarAutoHide = false;
                try
                {
                    var stateData = new Native.APPBARDATA
                    {
                        cbSize = (uint)Marshal.SizeOf(typeof(Native.APPBARDATA))
                    };
                    ulong st = Native.SHAppBarMessage(Native.ABM_GETSTATE, ref stateData).ToUInt64();
                    appBarAutoHide = (st & Native.ABS_AUTOHIDE) != 0;
                }
                catch
                {
                }
                snap.IsAutoHide = stuckAutoHide || appBarAutoHide;

                // Sliver / off-screen detection using live GetWindowRect (reflects actual slide position)
                Rectangle liveTrayRect = snap.TaskbarRect;
                if (Native.GetWindowRect(trayHwnd, out Native.RECT liveRc) && liveRc.Width > 0 && liveRc.Height > 0)
                {
                    liveTrayRect = liveRc.ToRectangle();
                }
                int sliverThreshold = Math.Max(4, (int)Math.Round(snap.Dpi / 24.0));
                bool isVisible = Native.IsWindowVisible(trayHwnd);
                if (!monitorBounds.IsEmpty)
                {
                    Rectangle visiblePart = Rectangle.Intersect(liveTrayRect, monitorBounds);
                    snap.IsHiddenOrSliver = !isVisible
                        || visiblePart.IsEmpty
                        || (!snap.IsVertical && visiblePart.Height <= sliverThreshold)
                        || (snap.IsVertical && visiblePart.Width <= sliverThreshold);
                }
                else
                {
                    snap.IsHiddenOrSliver = !isVisible;
                }

                // Boot-race guard (TrafficMonitor #2463): reject empty TrayNotifyWnd
                IntPtr trayNotifyHwnd = Native.FindWindowExW(trayHwnd, IntPtr.Zero, "TrayNotifyWnd", null);
                if (trayNotifyHwnd == IntPtr.Zero
                    || !Native.GetWindowRect(trayNotifyHwnd, out Native.RECT tnRc)
                    || tnRc.Width <= 0
                    || tnRc.Height <= 0)
                {
                    snap.Valid = false;
                    snap.ProbeSource = "boot-race";
                    snap.TrayNotifyRect = Rectangle.Empty;
                    snap.DiagnosticSummary =
                        $"source=boot-race valid=False edge={snap.Edge} dpi={snap.Dpi} tb={Fmt(snap.TaskbarRect)} reason=TrayNotifyWnd_empty";
                    return snap;
                }
                snap.TrayNotifyRect = tnRc.ToRectangle();

                bool isWin11Xaml = Native.FindWindowExW(
                    trayHwnd,
                    IntPtr.Zero,
                    "Windows.UI.Composition.DesktopWindowContentBridge",
                    null) != IntPtr.Zero;

                if (snap.IsVertical)
                {
                    snap.Valid = true;
                    snap.ProbeSource = "tray-fallback";
                    snap.LeftGap = null;
                    snap.RightGap = null;
                    snap.DiagnosticSummary =
                        $"source=tray-fallback valid=True edge={snap.Edge}(vertical) dpi={snap.Dpi} autoHide={snap.IsAutoHide} sliver={snap.IsHiddenOrSliver} tb={Fmt(snap.TaskbarRect)} tray={Fmt(snap.TrayNotifyRect)} win11Xaml={isWin11Xaml}";
                    return snap;
                }

                if (snap.IsHiddenOrSliver)
                {
                    snap.Valid = true;
                    snap.ProbeSource = "tray-fallback";
                    snap.LeftGap = null;
                    snap.RightGap = null;
                    snap.DiagnosticSummary =
                        $"source=tray-fallback valid=True edge={snap.Edge} dpi={snap.Dpi} autoHide={snap.IsAutoHide} sliver=True tb={Fmt(snap.TaskbarRect)} live={Fmt(liveTrayRect)} tray={Fmt(snap.TrayNotifyRect)} win11Xaml={isWin11Xaml}";
                    return snap;
                }

                // Prefer live horizontal bounds while horizontal taskbar is shown
                Rectangle effectiveTaskbar = liveTrayRect.Height >= snap.TaskbarRect.Height / 2
                    ? liveTrayRect
                    : snap.TaskbarRect;
                snap.TaskbarRect = effectiveTaskbar;

                if (isWin11Xaml)
                {
                    ProbeWin11XamlGaps(snap, out string diagNote);
                    snap.DiagnosticSummary = BuildSummary(snap, true, diagNote);
                }
                else
                {
                    ProbeWin10ClassicGaps(snap, out string diagNote);
                    snap.DiagnosticSummary = BuildSummary(snap, false, diagNote);
                }

                return snap;
            }
            catch (Exception ex)
            {
                snap.Valid = false;
                snap.ProbeSource = "unavailable";
                snap.DiagnosticSummary = $"source=unavailable error={ex.GetType().Name}:{ex.Message}";
                return snap;
            }
        }

        private static void ProbeWin11XamlGaps(TaskbarSnapshot snap, out string diagNote)
        {
            // Never trust ReBarWindow32 / MSTaskSwWClass on Win11 (off by 500+ px on Build 26300!)
            // Never read InputSite.WindowClass BoundingRectangle (mixed logical/physical units!)
            try
            {
                AutomationElement? root = AutomationElement.FromHandle(snap.TrayHwnd);
                if (root == null)
                {
                    SetTrayFallback(snap, out diagNote, "uia_root_null");
                    return;
                }

                var frameCache = CreateElementCache(TreeScope.Element | TreeScope.Children);
                AutomationElement? taskbarFrame = FindTaskbarFramePeer(root, frameCache);
                if (taskbarFrame == null)
                {
                    SetTrayFallback(snap, out diagNote, "TaskbarFrame_not_found");
                    return;
                }

                if (!TryToIntRect(taskbarFrame.Cached.BoundingRectangle, out Rectangle frameRect))
                {
                    SetTrayFallback(snap, out diagNote, "TaskbarFrame_rect_invalid");
                    return;
                }

                // Sanity check: guard against unexpected logical/physical unit mismatch
                int widthDelta = Math.Abs(frameRect.Width - snap.TaskbarRect.Width);
                if (widthDelta > Math.Max(24, snap.TaskbarRect.Width / 20))
                {
                    SetTrayFallback(snap, out diagNote, $"TaskbarFrame_width_mismatch({frameRect.Width}_vs_{snap.TaskbarRect.Width})");
                    return;
                }

                var obstacles = new List<Interval>();
                int clusterLeft = int.MaxValue;
                int clusterRight = int.MinValue;
                int taskItemCount = 0;

                // TrayNotifyWnd is always a hard right-side obstacle
                obstacles.Add(new Interval(snap.TrayNotifyRect.Left, snap.TrayNotifyRect.Right));

                AutomationElementCollection children;
                using (frameCache.Activate())
                {
                    children = taskbarFrame.FindAll(TreeScope.Children, Condition.TrueCondition);
                }

                int tbLeft = snap.TaskbarRect.Left;
                int tbRight = snap.TaskbarRect.Right;
                int tbTop = snap.TaskbarRect.Top;
                int tbBottom = snap.TaskbarRect.Bottom;

                for (int i = 0; i < children.Count; i++)
                {
                    AutomationElement child;
                    try
                    {
                        child = children[i];
                    }
                    catch
                    {
                        continue;
                    }

                    string aid;
                    string cls;
                    System.Windows.Rect rawBounds;
                    try
                    {
                        aid = child.Cached.AutomationId ?? string.Empty;
                        cls = child.Cached.ClassName ?? string.Empty;
                        rawBounds = child.Cached.BoundingRectangle;
                    }
                    catch
                    {
                        continue;
                    }

                    if (!TryToIntRect(rawBounds, out Rectangle r)) continue;
                    if (r.Width <= 0 || r.Height <= 0) continue;
                    if (r.Bottom <= tbTop || r.Top >= tbBottom) continue;

                    int left = Clamp(r.Left, tbLeft, tbRight);
                    int right = Clamp(r.Right, tbLeft, tbRight);
                    if (right <= left) continue;

                    // Every visible element on the TaskbarFrame strip is an obstacle
                    obstacles.Add(new Interval(left, right));

                    if (IsWin11MainTaskClusterItem(aid, cls))
                    {
                        if (left < clusterLeft) clusterLeft = left;
                        if (right > clusterRight) clusterRight = right;
                        taskItemCount++;
                    }
                }

                if (taskItemCount == 0 || clusterRight <= clusterLeft)
                {
                    SetTrayFallback(snap, out diagNote, "no_recognized_task_cluster_items");
                    return;
                }

                AssignGapsFromObstacles(snap, obstacles, clusterLeft, clusterRight);
                snap.Valid = true;
                snap.ProbeSource = "uia";
                diagNote = $"items={taskItemCount} cluster=[{clusterLeft},{clusterRight}]";
            }
            catch (ElementNotAvailableException ex)
            {
                SetTrayFallback(snap, out diagNote, $"ElementNotAvailable:{ex.Message}");
            }
            catch (COMException ex)
            {
                SetTrayFallback(snap, out diagNote, $"COM_0x{ex.ErrorCode:X8}");
            }
            catch (TimeoutException)
            {
                SetTrayFallback(snap, out diagNote, "uia_timeout");
            }
            catch (InvalidOperationException ex)
            {
                SetTrayFallback(snap, out diagNote, $"InvalidOp:{ex.Message}");
            }
            catch (Exception ex)
            {
                SetTrayFallback(snap, out diagNote, $"{ex.GetType().Name}:{ex.Message}");
            }
        }

        private static void ProbeWin10ClassicGaps(TaskbarSnapshot snap, out string diagNote)
        {
            try
            {
                var obstacles = new List<Interval>
                {
                    new Interval(snap.TrayNotifyRect.Left, snap.TrayNotifyRect.Right)
                };

                int tbLeft = snap.TaskbarRect.Left;
                int tbRight = snap.TaskbarRect.Right;
                int clusterLeft = int.MaxValue;
                int clusterRight = int.MinValue;
                int itemCount = 0;

                // Collect classic non-rebar direct child obstacles (Start, Search, TrayButton, etc.)
                IntPtr child = Native.FindWindowExW(snap.TrayHwnd, IntPtr.Zero, null, null);
                int guard = 0;
                while (child != IntPtr.Zero && guard < 64)
                {
                    guard++;
                    string cls = Native.GetClassNameSafe(child);
                    if (!string.Equals(cls, "ReBarWindow32", StringComparison.OrdinalIgnoreCase)
                        && !string.Equals(cls, "TrayNotifyWnd", StringComparison.OrdinalIgnoreCase)
                        && Native.IsWindowVisible(child)
                        && Native.GetWindowRect(child, out Native.RECT rc)
                        && rc.Width > 0
                        && rc.Height > 0)
                    {
                        int l = Clamp(rc.Left, tbLeft, tbRight);
                        int r = Clamp(rc.Right, tbLeft, tbRight);
                        if (r > l)
                        {
                            obstacles.Add(new Interval(l, r));
                            if (string.Equals(cls, "Start", StringComparison.OrdinalIgnoreCase))
                            {
                                if (l < clusterLeft) clusterLeft = l;
                                if (r > clusterRight) clusterRight = r;
                            }
                        }
                    }
                    child = Native.FindWindowExW(snap.TrayHwnd, child, null, null);
                }

                // On Win10, ReBarWindow32/MSTaskSwWClass stretches to TrayNotifyWnd even when mostly empty,
                // so read actual task buttons inside MSTaskListWClass via UIA.
                IntPtr rebar = Native.FindWindowExW(snap.TrayHwnd, IntPtr.Zero, "ReBarWindow32", null);
                IntPtr taskSw = rebar != IntPtr.Zero ? Native.FindWindowExW(rebar, IntPtr.Zero, "MSTaskSwWClass", null) : IntPtr.Zero;
                IntPtr taskList = taskSw != IntPtr.Zero ? Native.FindWindowExW(taskSw, IntPtr.Zero, "MSTaskListWClass", null) : IntPtr.Zero;

                if (taskList == IntPtr.Zero)
                {
                    SetTrayFallback(snap, out diagNote, "win10_MSTaskListWClass_not_found");
                    return;
                }

                AutomationElement? listEl = AutomationElement.FromHandle(taskList);
                if (listEl == null)
                {
                    SetTrayFallback(snap, out diagNote, "win10_uia_list_null");
                    return;
                }

                var cache = CreateElementCache(TreeScope.Element | TreeScope.Children);
                AutomationElementCollection buttons;
                using (cache.Activate())
                {
                    buttons = listEl.FindAll(TreeScope.Children, Condition.TrueCondition);
                }

                for (int i = 0; i < buttons.Count; i++)
                {
                    System.Windows.Rect rawBounds;
                    try
                    {
                        rawBounds = buttons[i].Cached.BoundingRectangle;
                    }
                    catch
                    {
                        continue;
                    }

                    if (!TryToIntRect(rawBounds, out Rectangle r)) continue;
                    if (r.Width <= 0 || r.Height <= 0) continue;

                    int l = Clamp(r.Left, tbLeft, tbRight);
                    int rr = Clamp(r.Right, tbLeft, tbRight);
                    if (rr <= l) continue;

                    obstacles.Add(new Interval(l, rr));
                    if (l < clusterLeft) clusterLeft = l;
                    if (rr > clusterRight) clusterRight = rr;
                    itemCount++;
                }

                if (itemCount == 0 && clusterRight <= clusterLeft)
                {
                    SetTrayFallback(snap, out diagNote, "win10_no_task_buttons_found");
                    return;
                }

                AssignGapsFromObstacles(snap, obstacles, clusterLeft, clusterRight);
                snap.Valid = true;
                snap.ProbeSource = "uia";
                diagNote = $"win10_btns={itemCount} cluster=[{clusterLeft},{clusterRight}]";
            }
            catch (Exception ex)
            {
                SetTrayFallback(snap, out diagNote, $"win10_{ex.GetType().Name}:{ex.Message}");
            }
        }

        private static AutomationElement? FindTaskbarFramePeer(AutomationElement root, CacheRequest cache)
        {
            var queue = new Queue<KeyValuePair<AutomationElement, int>>();
            queue.Enqueue(new KeyValuePair<AutomationElement, int>(root, 0));
            int visited = 0;

            while (queue.Count > 0 && visited < MaxBfsNodes)
            {
                var current = queue.Dequeue();
                AutomationElement el = current.Key;
                int depth = current.Value;
                visited++;

                if (depth > MaxBfsDepth) continue;

                AutomationElementCollection children;
                try
                {
                    using (cache.Activate())
                    {
                        children = el.FindAll(TreeScope.Children, Condition.TrueCondition);
                    }
                }
                catch
                {
                    continue;
                }

                for (int i = 0; i < children.Count; i++)
                {
                    AutomationElement child;
                    string aid;
                    string cls;
                    try
                    {
                        child = children[i];
                        aid = child.Cached.AutomationId ?? string.Empty;
                        cls = child.Cached.ClassName ?? string.Empty;
                    }
                    catch
                    {
                        continue;
                    }

                    // Skip legacy Win32 panes that never host the Win11 XAML TaskbarFrame
                    if (string.Equals(cls, "TrayNotifyWnd", StringComparison.OrdinalIgnoreCase)
                        || string.Equals(cls, "ReBarWindow32", StringComparison.OrdinalIgnoreCase)
                        || string.Equals(cls, "MSTaskSwWClass", StringComparison.OrdinalIgnoreCase)
                        || string.Equals(cls, "TrayDummySearchControl", StringComparison.OrdinalIgnoreCase))
                    {
                        continue;
                    }

                    if (string.Equals(aid, "TaskbarFrame", StringComparison.OrdinalIgnoreCase)
                        || ContainsIgnoreCase(cls, "TaskbarFrameAutomationPeer"))
                    {
                        return child;
                    }

                    if (depth + 1 <= MaxBfsDepth)
                    {
                        queue.Enqueue(new KeyValuePair<AutomationElement, int>(child, depth + 1));
                    }
                }
            }

            return null;
        }

        private static bool IsWin11MainTaskClusterItem(string aid, string cls)
        {
            if (string.Equals(aid, "StartButton", StringComparison.OrdinalIgnoreCase)) return true;
            if (string.Equals(aid, "TaskViewButton", StringComparison.OrdinalIgnoreCase)) return true;
            if (aid.StartsWith("Appid:", StringComparison.OrdinalIgnoreCase)) return true;
            if (aid.StartsWith("Search", StringComparison.OrdinalIgnoreCase)) return true;
            if (ContainsIgnoreCase(cls, "TaskListButtonAutomationPeer")) return true;
            return false;
        }

        private static void AssignGapsFromObstacles(
            TaskbarSnapshot snap,
            List<Interval> obstacles,
            int clusterLeft,
            int clusterRight)
        {
            int tbLeft = snap.TaskbarRect.Left;
            int tbRight = snap.TaskbarRect.Right;
            int tbTop = snap.TaskbarRect.Top;
            int tbHeight = snap.TaskbarRect.Height;

            // Bridge hairline 1-10 DIP spacing between adjacent tray/taskbar controls without merging true gaps
            int mergeTolerance = Math.Max(4, (int)Math.Round(10.0 * snap.Dpi / 96.0));
            int minGapPx = Math.Max(8, (int)Math.Round(8.0 * snap.Dpi / 96.0));

            List<Interval> merged = MergeIntervals(obstacles, mergeTolerance);

            var freeIntervals = new List<Interval>();
            int cursor = tbLeft;
            foreach (Interval iv in merged)
            {
                if (iv.Start > cursor)
                {
                    freeIntervals.Add(new Interval(cursor, iv.Start));
                }
                if (iv.End > cursor)
                {
                    cursor = iv.End;
                }
            }
            if (cursor < tbRight)
            {
                freeIntervals.Add(new Interval(cursor, tbRight));
            }

            Interval? bestLeft = null;
            Interval? bestRight = null;

            foreach (Interval free in freeIntervals)
            {
                // Portion strictly left of main task cluster (e.g., Widgets <-> Start)
                int lEnd = Math.Min(free.End, clusterLeft);
                if (lEnd - free.Start >= minGapPx)
                {
                    if (!bestLeft.HasValue || (lEnd - free.Start) > bestLeft.Value.Length)
                    {
                        bestLeft = new Interval(free.Start, lEnd);
                    }
                }

                // Portion strictly right of main task cluster (e.g., Last TaskListButton <-> SystemTray)
                int rStart = Math.Max(free.Start, clusterRight);
                if (free.End - rStart >= minGapPx)
                {
                    if (!bestRight.HasValue || (free.End - rStart) > bestRight.Value.Length)
                    {
                        bestRight = new Interval(rStart, free.End);
                    }
                }
            }

            snap.LeftGap = bestLeft.HasValue
                ? new Rectangle(bestLeft.Value.Start, tbTop, bestLeft.Value.Length, tbHeight)
                : (Rectangle?)null;
            snap.RightGap = bestRight.HasValue
                ? new Rectangle(bestRight.Value.Start, tbTop, bestRight.Value.Length, tbHeight)
                : (Rectangle?)null;
        }

        private static List<Interval> MergeIntervals(List<Interval> input, int mergeTolerance)
        {
            var result = new List<Interval>();
            if (input.Count == 0) return result;

            input.Sort((a, b) =>
            {
                int cmp = a.Start.CompareTo(b.Start);
                return cmp != 0 ? cmp : a.End.CompareTo(b.End);
            });

            Interval current = input[0];
            for (int i = 1; i < input.Count; i++)
            {
                Interval next = input[i];
                if (next.Start <= current.End + mergeTolerance)
                {
                    if (next.End > current.End) current = new Interval(current.Start, next.End);
                }
                else
                {
                    result.Add(current);
                    current = next;
                }
            }
            result.Add(current);
            return result;
        }

        private static void SetTrayFallback(TaskbarSnapshot snap, out string diagNote, string reason)
        {
            snap.Valid = true;
            snap.ProbeSource = "tray-fallback";
            snap.LeftGap = null;
            snap.RightGap = null;
            diagNote = reason;
        }

        private static CacheRequest CreateElementCache(TreeScope scope)
        {
            var cache = new CacheRequest
            {
                TreeScope = scope,
                AutomationElementMode = AutomationElementMode.Full
            };
            cache.Add(AutomationElement.NameProperty);
            cache.Add(AutomationElement.ClassNameProperty);
            cache.Add(AutomationElement.ControlTypeProperty);
            cache.Add(AutomationElement.BoundingRectangleProperty);
            cache.Add(AutomationElement.AutomationIdProperty);
            return cache;
        }

        private static bool TryToIntRect(System.Windows.Rect r, out Rectangle rect)
        {
            if (r.IsEmpty
                || double.IsNaN(r.Left) || double.IsInfinity(r.Left)
                || double.IsNaN(r.Top) || double.IsInfinity(r.Top)
                || double.IsNaN(r.Width) || double.IsInfinity(r.Width)
                || double.IsNaN(r.Height) || double.IsInfinity(r.Height)
                || r.Width <= 0 || r.Height <= 0)
            {
                rect = Rectangle.Empty;
                return false;
            }

            int left = (int)Math.Round(r.Left);
            int top = (int)Math.Round(r.Top);
            int right = (int)Math.Round(r.Right);
            int bottom = (int)Math.Round(r.Bottom);
            rect = Rectangle.FromLTRB(left, top, right, bottom);
            return rect.Width > 0 && rect.Height > 0;
        }

        private static bool ReadStuckRectsAutoHide()
        {
            try
            {
                using RegistryKey? key = Registry.CurrentUser.OpenSubKey(
                    @"Software\Microsoft\Windows\CurrentVersion\Explorer\StuckRects3",
                    writable: false);
                if (key?.GetValue("Settings") is byte[] bytes && bytes.Length >= 9)
                {
                    return (bytes[8] & 1) != 0;
                }
            }
            catch
            {
            }
            return false;
        }

        private static Rectangle GetMonitorBounds(IntPtr hwnd)
        {
            IntPtr hMon = Native.MonitorFromWindow(hwnd, Native.MONITOR_DEFAULTTONEAREST);
            if (hMon == IntPtr.Zero) return Rectangle.Empty;

            var mi = new Native.MONITORINFO
            {
                cbSize = (uint)Marshal.SizeOf(typeof(Native.MONITORINFO))
            };
            if (Native.GetMonitorInfoW(hMon, ref mi))
            {
                return mi.rcMonitor.ToRectangle();
            }
            return Rectangle.Empty;
        }

        private static TaskbarEdge MapEdge(uint uEdge)
        {
            return uEdge switch
            {
                0 => TaskbarEdge.Left,
                1 => TaskbarEdge.Top,
                2 => TaskbarEdge.Right,
                _ => TaskbarEdge.Bottom
            };
        }

        private static TaskbarEdge InferEdge(Rectangle tb, Rectangle monitor)
        {
            if (tb.Height > tb.Width)
            {
                if (!monitor.IsEmpty)
                {
                    return (tb.Left - monitor.Left) <= (monitor.Right - tb.Right)
                        ? TaskbarEdge.Left
                        : TaskbarEdge.Right;
                }
                return tb.Left <= 0 ? TaskbarEdge.Left : TaskbarEdge.Right;
            }

            if (!monitor.IsEmpty)
            {
                return (tb.Top - monitor.Top) <= (monitor.Bottom - tb.Bottom)
                    ? TaskbarEdge.Top
                    : TaskbarEdge.Bottom;
            }
            return tb.Top <= 0 ? TaskbarEdge.Top : TaskbarEdge.Bottom;
        }

        private static string BuildSummary(TaskbarSnapshot snap, bool win11Xaml, string note)
        {
            int pct = (int)Math.Round(snap.Dpi * 100.0 / 96.0);
            string lg = snap.LeftGap.HasValue ? $"{snap.LeftGap.Value.Width}px@{snap.LeftGap.Value.Left}" : "none";
            string rg = snap.RightGap.HasValue ? $"{snap.RightGap.Value.Width}px@{snap.RightGap.Value.Left}" : "none";
            return $"source={snap.ProbeSource} valid={snap.Valid} edge={snap.Edge} dpi={snap.Dpi}({pct}%) "
                + $"autoHide={snap.IsAutoHide} sliver={snap.IsHiddenOrSliver} win11Xaml={win11Xaml} "
                + $"tb={Fmt(snap.TaskbarRect)} tray={Fmt(snap.TrayNotifyRect)} leftGap={lg} rightGap={rg} ({note})";
        }

        private static string Fmt(Rectangle r) => $"[{r.Left},{r.Top},{r.Width}x{r.Height}]";

        private static bool ContainsIgnoreCase(string source, string value)
        {
            return source.IndexOf(value, StringComparison.OrdinalIgnoreCase) >= 0;
        }

        private static int Clamp(int value, int min, int max)
        {
            if (value < min) return min;
            if (value > max) return max;
            return value;
        }

        private readonly struct Interval
        {
            public readonly int Start;
            public readonly int End;
            public int Length => End - Start;

            public Interval(int start, int end)
            {
                Start = start;
                End = end;
            }
        }

        private static class Native
        {
            public const uint ABM_GETSTATE = 0x00000004;
            public const uint ABM_GETTASKBARPOS = 0x00000005;
            public const ulong ABS_AUTOHIDE = 0x00000001;
            public const uint MONITOR_DEFAULTTONEAREST = 0x00000002;

            public const uint EVENT_SYSTEM_FOREGROUND = 0x0003;
            public const uint EVENT_SYSTEM_MENUPOPUPEND = 0x0007;
            public const uint EVENT_SYSTEM_CAPTUREEND = 0x0009;
            public const uint EVENT_OBJECT_SHOW = 0x8002;
            public const uint EVENT_OBJECT_HIDE = 0x8003;
            public const uint EVENT_OBJECT_REORDER = 0x8004;
            public const uint EVENT_OBJECT_LOCATIONCHANGE = 0x800B;
            public const uint WINEVENT_OUTOFCONTEXT = 0x0000;
            public const uint WINEVENT_SKIPOWNPROCESS = 0x0002;

            public delegate void WinEventDelegate(
                IntPtr hWinEventHook,
                uint eventType,
                IntPtr hwnd,
                int idObject,
                int idChild,
                uint dwEventThread,
                uint dwmsEventTime);

            [StructLayout(LayoutKind.Sequential)]
            public struct RECT
            {
                public int Left;
                public int Top;
                public int Right;
                public int Bottom;
                public int Width => Right - Left;
                public int Height => Bottom - Top;
                public Rectangle ToRectangle() => Rectangle.FromLTRB(Left, Top, Right, Bottom);
            }

            [StructLayout(LayoutKind.Sequential)]
            public struct APPBARDATA
            {
                public uint cbSize;
                public IntPtr hWnd;
                public uint uCallbackMessage;
                public uint uEdge;
                public RECT rc;
                public IntPtr lParam;
            }

            [StructLayout(LayoutKind.Sequential)]
            public struct MONITORINFO
            {
                public uint cbSize;
                public RECT rcMonitor;
                public RECT rcWork;
                public uint dwFlags;
            }

            [DllImport("user32.dll", CharSet = CharSet.Unicode)]
            public static extern IntPtr FindWindowW(string? lpClassName, string? lpWindowName);

            [DllImport("user32.dll", CharSet = CharSet.Unicode)]
            public static extern IntPtr FindWindowExW(IntPtr hWndParent, IntPtr hWndChildAfter, string? lpszClass, string? lpszWindow);

            [DllImport("user32.dll")]
            public static extern bool IsWindow(IntPtr hWnd);

            [DllImport("user32.dll")]
            public static extern bool IsWindowVisible(IntPtr hWnd);

            [DllImport("user32.dll")]
            public static extern bool IsChild(IntPtr hWndParent, IntPtr hWnd);

            [DllImport("user32.dll")]
            public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

            [DllImport("user32.dll")]
            public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

            [DllImport("user32.dll", CharSet = CharSet.Unicode)]
            private static extern int GetClassNameW(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

            [DllImport("user32.dll")]
            private static extern uint GetDpiForWindow(IntPtr hwnd);

            [DllImport("user32.dll")]
            public static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint dwFlags);

            [DllImport("user32.dll", CharSet = CharSet.Unicode)]
            public static extern bool GetMonitorInfoW(IntPtr hMonitor, ref MONITORINFO lpmi);

            [DllImport("user32.dll")]
            public static extern IntPtr SetWinEventHook(
                uint eventMin,
                uint eventMax,
                IntPtr hmodWinEventProc,
                WinEventDelegate lpfnWinEventProc,
                uint idProcess,
                uint idThread,
                uint dwFlags);

            [DllImport("user32.dll")]
            public static extern bool UnhookWinEvent(IntPtr hWinEventHook);

            [DllImport("shell32.dll")]
            public static extern UIntPtr SHAppBarMessage(uint dwMessage, ref APPBARDATA pData);

            [DllImport("kernel32.dll")]
            public static extern int GetCurrentThreadId();

            public static uint GetDpiForWindowSafe(IntPtr hwnd)
            {
                try
                {
                    uint dpi = GetDpiForWindow(hwnd);
                    return dpi > 0 ? dpi : 96u;
                }
                catch (EntryPointNotFoundException)
                {
                    return 96u;
                }
                catch
                {
                    return 96u;
                }
            }

            public static string GetClassNameSafe(IntPtr hwnd)
            {
                var sb = new StringBuilder(256);
                int len = GetClassNameW(hwnd, sb, sb.Capacity);
                return len > 0 ? sb.ToString(0, len) : string.Empty;
            }
        }
    }
}
