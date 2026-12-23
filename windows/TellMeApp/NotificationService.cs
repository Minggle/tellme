using System.Security.Cryptography;
using System.Text;
using Microsoft.Toolkit.Uwp.Notifications;

namespace TellMeApp;

internal sealed class NotificationService : IDisposable
{
    private readonly Action<string, string, ToolTipIcon>? _balloonFallback;
    private bool _disposed;
    private bool _activatedSubscribed;

    public event Action<string>? SessionActivated;

    public NotificationService(Action<string, string, ToolTipIcon>? balloonFallback = null)
    {
        _balloonFallback = balloonFallback;
        try
        {
            ToastNotificationManagerCompat.OnActivated += HandleToastActivated;
            _activatedSubscribed = true;
        }
        catch { }
    }

    public void ShowSessionToast(SessionItem session, bool muted)
    {
        if (muted || _disposed) return;

        var toolLabel = SessionFormatters.GetToolLabel(session.Tool);
        var statusText = session.Status switch
        {
            "waiting_input" => "等待确认",
            "error" => "执行异常",
            _ => "任务完成",
        };
        var isRemote = !string.IsNullOrWhiteSpace(session.Host) &&
            !string.Equals(session.Host, Environment.MachineName, StringComparison.OrdinalIgnoreCase);
        var header = isRemote ? $"{toolLabel} · {statusText} [{session.Host}]" : $"{toolLabel} · {statusText}";
        var subtitle = SessionFormatters.FormatProjectSessionTitle(session.Title, session.Cwd, toolLabel);
        var body = string.IsNullOrWhiteSpace(session.Summary) ? "" : session.Summary;

        var tipIcon = session.Status switch
        {
            "waiting_input" => ToolTipIcon.Warning,
            "error" => ToolTipIcon.Error,
            _ => ToolTipIcon.Info,
        };

        ShowToastInternal(session.Id, header, subtitle, body, tipIcon);
    }

    public void ShowInfoToast(string title, string line1, string line2 = "")
    {
        if (_disposed) return;
        ShowToastInternal("", title, line1, line2, ToolTipIcon.Info);
    }

    public void ShowTestToast()
    {
        ShowSessionToast(new SessionItem
        {
            Id = $"test-{Guid.NewGuid():N}",
            Tool = "antigravity",
            Status = "completed",
            Cwd = @"C:\workspace\tellme",
            Title = "测试系统通知",
            Summary = "原生 Action Center 通知已就绪（点击可唤醒 TellMe）",
            Host = Environment.MachineName,
        }, muted: false);
    }

    private void ShowToastInternal(string sessionId, string title, string line1, string line2, ToolTipIcon fallbackIcon)
    {
        try
        {
            var builder = new ToastContentBuilder()
                .AddText(title)
                .AddText(line1);

            if (!string.IsNullOrWhiteSpace(line2))
            {
                builder.AddText(line2);
            }
            if (!string.IsNullOrWhiteSpace(sessionId))
            {
                builder.AddArgument("action", "focus");
                builder.AddArgument("sessionId", sessionId);
            }

            var tag = ComputeSafeTag(sessionId);
            builder.Show(toast =>
            {
                if (!string.IsNullOrEmpty(tag))
                {
                    toast.Tag = tag;
                    toast.Group = "tellme";
                }
            });
            return;
        }
        catch { }

        try
        {
            var fallbackBody = string.IsNullOrWhiteSpace(line2) ? line1 : $"{line1}\r\n{line2}";
            _balloonFallback?.Invoke(title, fallbackBody, fallbackIcon);
        }
        catch { }
    }

    private void HandleToastActivated(ToastNotificationActivatedEventArgsCompat e)
    {
        try
        {
            var args = ToastArguments.Parse(e.Argument);
            if (args.TryGetValue("sessionId", out var sessionId) && !string.IsNullOrWhiteSpace(sessionId))
            {
                SessionActivated?.Invoke(sessionId);
            }
        }
        catch { }
    }

    private static string ComputeSafeTag(string sessionId)
    {
        if (string.IsNullOrWhiteSpace(sessionId)) return "";
        using var sha = SHA256.Create();
        var hash = sha.ComputeHash(Encoding.UTF8.GetBytes(sessionId));
        var sb = new StringBuilder(16);
        for (int i = 0; i < 8; i++)
        {
            sb.Append(hash[i].ToString("x2"));
        }
        return sb.ToString();
    }

    public static void UninstallCompat()
    {
        try
        {
            ToastNotificationManagerCompat.Uninstall();
        }
        catch { }
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        if (_activatedSubscribed)
        {
            try
            {
                ToastNotificationManagerCompat.OnActivated -= HandleToastActivated;
            }
            catch { }
            _activatedSubscribed = false;
        }
    }
}
