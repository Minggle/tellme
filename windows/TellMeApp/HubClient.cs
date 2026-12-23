using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace TellMeApp;

internal sealed class HubStateSnapshot
{
    public List<SessionItem> Sessions { get; set; } = new();
    public CountsState Counts { get; set; } = new();
    public bool Muted { get; set; }
    public HubConnectionState ConnectionState { get; set; } = HubConnectionState.Connecting;
}

internal sealed class HubClient : IDisposable
{
    private readonly object _sync = new();
    private readonly HttpClient _apiClient;
    private readonly HttpClient _sseClient;
    private TellMeConfig _config;
    private Control? _marshalTarget;
    private CancellationTokenSource? _cts;
    private System.Threading.Timer? _refreshDebounceTimer;
    private System.Threading.Timer? _pollFallbackTimer;
    private HubConnectionState _connectionState = HubConnectionState.Connecting;
    private List<SessionItem> _sessions = new();
    private CountsState _counts = new();
    private bool _muted;
    private bool _started;
    private bool _disposed;

    public event Action<HubStateSnapshot>? StateUpdated;
    public event Action<SessionItem, bool>? SessionUpserted;
    public event Action<HubConnectionState>? ConnectionChanged;
    public event Action<bool>? MuteChanged;

    public HubConnectionState ConnectionState
    {
        get { lock (_sync) return _connectionState; }
    }

    public bool Muted
    {
        get { lock (_sync) return _muted; }
    }

    public HubClient(TellMeConfig config)
    {
        _config = config.Clone();
        _apiClient = new HttpClient { Timeout = TimeSpan.FromSeconds(4) };
        _sseClient = new HttpClient { Timeout = Timeout.InfiniteTimeSpan };
    }

    public void Start(Control? marshalTarget = null)
    {
        lock (_sync)
        {
            if (_disposed) return;
            _marshalTarget = marshalTarget;
            if (_started) return;
            _started = true;
            _pollFallbackTimer = new System.Threading.Timer(OnPollFallbackTick, null, TimeSpan.FromSeconds(10), TimeSpan.FromSeconds(10));
            StartWorkerLocked();
        }
    }

    public void Reconfigure(TellMeConfig config)
    {
        CancellationTokenSource? oldCts = null;
        lock (_sync)
        {
            if (_disposed) return;
            _config = config.Clone();
            if (!_started) return;
            oldCts = _cts;
            _cts = null;
            SetConnectionStateLocked(HubConnectionState.Connecting);
            StartWorkerLocked();
        }
        SafeCancelAndDispose(oldCts);
    }

    public HubStateSnapshot GetSnapshot()
    {
        lock (_sync)
        {
            return new HubStateSnapshot
            {
                Sessions = new List<SessionItem>(_sessions),
                Counts = _counts.Clone(),
                Muted = _muted,
                ConnectionState = _connectionState,
            };
        }
    }

    public async Task RefreshSessionsAsync()
    {
        var cfg = SnapshotConfig();
        try
        {
            using var req = BuildRequest(cfg, HttpMethod.Get, "/api/sessions?view=flat", includeQueryToken: false);
            using var resp = await _apiClient.SendAsync(req).ConfigureAwait(false);
            if (resp.StatusCode == HttpStatusCode.Unauthorized || resp.StatusCode == HttpStatusCode.Forbidden)
            {
                UpdateConnection(HubConnectionState.Unauthorized);
                return;
            }
            if (!resp.IsSuccessStatusCode) return;

            var json = await resp.Content.ReadAsStringAsync().ConfigureAwait(false);
            ProcessPayload("snapshot", json);
        }
        catch { }
    }

    public async Task<bool> FocusSessionAsync(string sessionId)
    {
        if (string.IsNullOrWhiteSpace(sessionId)) return false;
        var ok = await PostJsonAsync($"/api/sessions/{Uri.EscapeDataString(sessionId)}/focus", "{}").ConfigureAwait(false);
        if (ok) RequestDebouncedRefresh(60);
        return ok;
    }

    public async Task<bool> MarkReadAsync(string sessionId)
    {
        if (string.IsNullOrWhiteSpace(sessionId)) return false;
        var ok = await PostJsonAsync($"/api/sessions/{Uri.EscapeDataString(sessionId)}/read", "{}").ConfigureAwait(false);
        if (ok) RequestDebouncedRefresh(60);
        return ok;
    }

    public async Task<bool> MarkAllReadAsync()
    {
        var ok = await PostJsonAsync("/api/sessions/read-all", "{}").ConfigureAwait(false);
        if (ok) RequestDebouncedRefresh(60);
        return ok;
    }

    public async Task<bool> DismissSessionAsync(string sessionId)
    {
        if (string.IsNullOrWhiteSpace(sessionId)) return false;
        var cfg = SnapshotConfig();
        try
        {
            using var req = BuildRequest(cfg, HttpMethod.Delete, $"/api/sessions/{Uri.EscapeDataString(sessionId)}", includeQueryToken: false);
            using var resp = await _apiClient.SendAsync(req).ConfigureAwait(false);
            if (resp.StatusCode == HttpStatusCode.Unauthorized || resp.StatusCode == HttpStatusCode.Forbidden)
            {
                UpdateConnection(HubConnectionState.Unauthorized);
                return false;
            }
            if (resp.IsSuccessStatusCode)
            {
                RequestDebouncedRefresh(60);
                return true;
            }
        }
        catch { }
        return false;
    }

    public async Task<bool?> SetMuteAsync(bool muted)
    {
        var cfg = SnapshotConfig();
        try
        {
            using var req = BuildRequest(cfg, HttpMethod.Post, "/api/mute", includeQueryToken: false);
            req.Content = new StringContent(JsonSerializer.Serialize(new { muted }), Encoding.UTF8, "application/json");
            using var resp = await _apiClient.SendAsync(req).ConfigureAwait(false);
            if (resp.StatusCode == HttpStatusCode.Unauthorized || resp.StatusCode == HttpStatusCode.Forbidden)
            {
                UpdateConnection(HubConnectionState.Unauthorized);
                return null;
            }
            if (!resp.IsSuccessStatusCode) return null;

            var body = await resp.Content.ReadAsStringAsync().ConfigureAwait(false);
            var obj = JsonNode.Parse(body)?.AsObject();
            if (obj?["muted"] is JsonValue mv && mv.TryGetValue<bool>(out var serverMuted))
            {
                ApplyMute(serverMuted);
                return serverMuted;
            }
        }
        catch { }
        return null;
    }

    private async Task<bool> PostJsonAsync(string path, string jsonBody)
    {
        var cfg = SnapshotConfig();
        try
        {
            using var req = BuildRequest(cfg, HttpMethod.Post, path, includeQueryToken: false);
            req.Content = new StringContent(jsonBody, Encoding.UTF8, "application/json");
            using var resp = await _apiClient.SendAsync(req).ConfigureAwait(false);
            if (resp.StatusCode == HttpStatusCode.Unauthorized || resp.StatusCode == HttpStatusCode.Forbidden)
            {
                UpdateConnection(HubConnectionState.Unauthorized);
                return false;
            }
            return resp.IsSuccessStatusCode;
        }
        catch
        {
            return false;
        }
    }

    private void StartWorkerLocked()
    {
        var cts = new CancellationTokenSource();
        _cts = cts;
        var token = cts.Token;
        _ = Task.Run(() => RunSseLoopAsync(token), token);
    }

    private async Task RunSseLoopAsync(CancellationToken token)
    {
        int backoffSec = 2;
        while (!token.IsCancellationRequested)
        {
            var cfg = SnapshotConfig();
            try
            {
                using var req = BuildRequest(cfg, HttpMethod.Get, "/api/stream?client=tray", includeQueryToken: true);
                req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("text/event-stream"));

                using var resp = await _sseClient.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, token).ConfigureAwait(false);
                if (resp.StatusCode == HttpStatusCode.Unauthorized || resp.StatusCode == HttpStatusCode.Forbidden)
                {
                    UpdateConnection(HubConnectionState.Unauthorized);
                    await Task.Delay(TimeSpan.FromSeconds(15), token).ConfigureAwait(false);
                    continue;
                }
                resp.EnsureSuccessStatusCode();

                backoffSec = 2;
                UpdateConnection(HubConnectionState.Connected);

                using var stream = await resp.Content.ReadAsStreamAsync().ConfigureAwait(false);
                using var closeReg = token.Register(() =>
                {
                    try { stream.Close(); } catch { }
                });
                using var reader = new StreamReader(stream, Encoding.UTF8);

                string eventName = "message";
                var data = new StringBuilder();
                while (!token.IsCancellationRequested)
                {
                    var line = await reader.ReadLineAsync().ConfigureAwait(false);
                    if (line is null) break;
                    if (line.StartsWith(":", StringComparison.Ordinal)) continue;
                    if (line.StartsWith("event:", StringComparison.Ordinal))
                    {
                        eventName = line.Substring(6).Trim();
                    }
                    else if (line.StartsWith("data:", StringComparison.Ordinal))
                    {
                        if (data.Length > 0) data.Append('\n');
                        data.Append(line.Substring(5).TrimStart());
                    }
                    else if (line.Length == 0 && data.Length > 0)
                    {
                        ProcessPayload(eventName, data.ToString());
                        data.Clear();
                        eventName = "message";
                    }
                }
            }
            catch (OperationCanceledException) when (token.IsCancellationRequested)
            {
                break;
            }
            catch (ObjectDisposedException) when (token.IsCancellationRequested)
            {
                break;
            }
            catch (IOException) when (token.IsCancellationRequested)
            {
                break;
            }
            catch
            {
                if (ConnectionState != HubConnectionState.Unauthorized)
                {
                    UpdateConnection(HubConnectionState.Disconnected);
                }
                try
                {
                    await Task.Delay(TimeSpan.FromSeconds(backoffSec), token).ConfigureAwait(false);
                }
                catch
                {
                    break;
                }
                backoffSec = Math.Min(backoffSec * 2, 30);
            }
        }
    }

    private void OnPollFallbackTick(object? state)
    {
        bool shouldPoll;
        lock (_sync)
        {
            shouldPoll = !_disposed && _started && _connectionState != HubConnectionState.Connected;
        }
        if (shouldPoll)
        {
            _ = RefreshSessionsAsync();
        }
    }

    private void RequestDebouncedRefresh(int delayMs = 150)
    {
        lock (_sync)
        {
            if (_disposed) return;
            if (_refreshDebounceTimer is null)
            {
                _refreshDebounceTimer = new System.Threading.Timer(_ => _ = RefreshSessionsAsync(), null, delayMs, Timeout.Infinite);
            }
            else
            {
                _refreshDebounceTimer.Change(delayMs, Timeout.Infinite);
            }
        }
    }

    private void ProcessPayload(string eventName, string rawJson)
    {
        try
        {
            var node = JsonNode.Parse(rawJson)?.AsObject();
            if (node is null) return;

            bool stateChanged = false;
            bool muteChanged = false;
            bool newMuted = false;
            SessionItem? upserted = null;
            bool shouldNotify = false;
            HubStateSnapshot? snapshot = null;

            lock (_sync)
            {
                if (node["counts"] is JsonObject cObj)
                {
                    _counts = ParseCounts(cObj);
                    stateChanged = true;
                }
                if (node["muted"] is JsonValue mVal && mVal.TryGetValue<bool>(out var muted))
                {
                    if (_muted != muted)
                    {
                        _muted = muted;
                        muteChanged = true;
                        newMuted = muted;
                    }
                    stateChanged = true;
                }
                if (node["sessions"] is JsonArray arr)
                {
                    _sessions = ParseSessions(arr);
                    stateChanged = true;
                }
                if (eventName == "session_upsert" && node["session"] is JsonObject sObj)
                {
                    upserted = ParseSession(sObj);
                    shouldNotify = node["shouldNotify"]?.GetValue<bool>() ?? false;
                    stateChanged = true;
                }

                if (stateChanged)
                {
                    snapshot = new HubStateSnapshot
                    {
                        Sessions = new List<SessionItem>(_sessions),
                        Counts = _counts.Clone(),
                        Muted = _muted,
                        ConnectionState = _connectionState,
                    };
                }
            }

            if (muteChanged)
            {
                var m = newMuted;
                Dispatch(() => MuteChanged?.Invoke(m));
            }
            if (upserted is not null)
            {
                var s = upserted;
                var n = shouldNotify;
                Dispatch(() => SessionUpserted?.Invoke(s, n));
                RequestDebouncedRefresh(150);
            }
            if (snapshot is not null)
            {
                var snap = snapshot;
                Dispatch(() => StateUpdated?.Invoke(snap));
            }
        }
        catch { }
    }

    private void ApplyMute(bool muted)
    {
        HubStateSnapshot? snapshot = null;
        bool changed;
        lock (_sync)
        {
            changed = _muted != muted;
            _muted = muted;
            if (changed)
            {
                snapshot = new HubStateSnapshot
                {
                    Sessions = new List<SessionItem>(_sessions),
                    Counts = _counts.Clone(),
                    Muted = _muted,
                    ConnectionState = _connectionState,
                };
            }
        }
        if (changed)
        {
            Dispatch(() => MuteChanged?.Invoke(muted));
            if (snapshot is not null) Dispatch(() => StateUpdated?.Invoke(snapshot));
        }
    }

    private void UpdateConnection(HubConnectionState next)
    {
        HubStateSnapshot? snapshot = null;
        bool changed;
        lock (_sync)
        {
            changed = SetConnectionStateLocked(next);
            if (changed)
            {
                snapshot = new HubStateSnapshot
                {
                    Sessions = new List<SessionItem>(_sessions),
                    Counts = _counts.Clone(),
                    Muted = _muted,
                    ConnectionState = _connectionState,
                };
            }
        }
        if (changed)
        {
            Dispatch(() => ConnectionChanged?.Invoke(next));
            if (snapshot is not null) Dispatch(() => StateUpdated?.Invoke(snapshot));
        }
    }

    private bool SetConnectionStateLocked(HubConnectionState next)
    {
        if (_connectionState == next) return false;
        _connectionState = next;
        return true;
    }

    private void Dispatch(Action action)
    {
        Control? target;
        lock (_sync)
        {
            if (_disposed) return;
            target = _marshalTarget;
        }

        if (target is not null && !target.IsDisposed && target.IsHandleCreated)
        {
            try
            {
                target.BeginInvoke(action);
                return;
            }
            catch { }
        }
        action();
    }

    private TellMeConfig SnapshotConfig()
    {
        lock (_sync) return _config.Clone();
    }

    private static HttpRequestMessage BuildRequest(TellMeConfig cfg, HttpMethod method, string pathAndQuery, bool includeQueryToken)
    {
        var url = cfg.HubUrl + pathAndQuery;
        if (includeQueryToken && !string.IsNullOrWhiteSpace(cfg.Token))
        {
            var sep = pathAndQuery.IndexOf('?') >= 0 ? "&" : "?";
            url += $"{sep}token={Uri.EscapeDataString(cfg.Token)}";
        }
        var req = new HttpRequestMessage(method, url);
        if (!string.IsNullOrWhiteSpace(cfg.Token))
        {
            req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", cfg.Token);
            req.Headers.Add("X-TellMe-Token", cfg.Token);
        }
        return req;
    }

    private static CountsState ParseCounts(JsonObject cObj) => new()
    {
        WaitingInput = cObj["waiting_input"]?.GetValue<int>() ?? 0,
        CompletedUnread = cObj["completed_unread"]?.GetValue<int>() ?? 0,
        ErrorUnread = cObj["error_unread"]?.GetValue<int>() ?? 0,
        Running = cObj["running"]?.GetValue<int>() ?? 0,
        ReadIdle = cObj["read_idle"]?.GetValue<int>() ?? 0,
        UnreadTotal = cObj["unreadTotal"]?.GetValue<int>() ?? 0,
        Total = cObj["total"]?.GetValue<int>() ?? 0,
    };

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
            UpdatedAt = SessionFormatters.ParseTimestampMs(obj["updatedAt"] ?? obj["updated_at"]),
        };
    }

    private static void SafeCancelAndDispose(CancellationTokenSource? cts)
    {
        if (cts is null) return;
        try { cts.Cancel(); } catch { }
        try { cts.Dispose(); } catch { }
    }

    public void Dispose()
    {
        CancellationTokenSource? cts;
        System.Threading.Timer? debounce;
        System.Threading.Timer? poll;
        lock (_sync)
        {
            if (_disposed) return;
            _disposed = true;
            cts = _cts;
            _cts = null;
            debounce = _refreshDebounceTimer;
            _refreshDebounceTimer = null;
            poll = _pollFallbackTimer;
            _pollFallbackTimer = null;
        }
        debounce?.Dispose();
        poll?.Dispose();
        SafeCancelAndDispose(cts);
        try { _sseClient.Dispose(); } catch { }
        try { _apiClient.Dispose(); } catch { }
    }
}
