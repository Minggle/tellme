package com.minggle.tellme

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat

object NotificationHelper {
    const val CHANNEL_FOREGROUND = "tellme_foreground"
    const val CHANNEL_WAITING = "tellme_waiting_input"
    const val CHANNEL_COMPLETED = "tellme_completed"
    const val FOREGROUND_NOTIFICATION_ID = 1001

    private val TOOL_LABELS = mapOf(
        "antigravity" to "Antigravity",
        "agy" to "agy CLI",
        "claude" to "Claude Code",
        "codex" to "Codex",
        "deepseek_harness" to "DeepSeek Harness",
        "chatgpt" to "ChatGPT",
        "kimi_code" to "Kimi Code",
        "opencode" to "OpenCode",
        "other" to "AI 工具"
    )

    fun ensureChannels(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = context.getSystemService(NotificationManager::class.java) ?: return

        val fgChannel = NotificationChannel(
            CHANNEL_FOREGROUND,
            "TellMe 后台监控状态",
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = "保持与 TellMe Hub 的实时连接并展示汇总计数"
            setShowBadge(false)
        }

        val waitingChannel = NotificationChannel(
            CHANNEL_WAITING,
            "待审批 / 需确认提醒",
            NotificationManager.IMPORTANCE_HIGH
        ).apply {
            description = "当 AI 工具等待权限审批或用户输入时弹出高优提醒"
            enableVibration(true)
            vibrationPattern = longArrayOf(0, 250, 150, 250)
            enableLights(true)
            lightColor = Color.rgb(245, 158, 11)
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        }

        val completedChannel = NotificationChannel(
            CHANNEL_COMPLETED,
            "会话完成 / 异常通知",
            NotificationManager.IMPORTANCE_HIGH
        ).apply {
            description = "当 AI 会话完成或执行异常时弹出通知"
            enableVibration(true)
            vibrationPattern = longArrayOf(0, 180)
            enableLights(true)
            lightColor = Color.rgb(16, 185, 129)
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        }

        manager.createNotificationChannel(fgChannel)
        manager.createNotificationChannel(waitingChannel)
        manager.createNotificationChannel(completedChannel)
    }

    fun buildForegroundNotification(
        context: Context,
        statusLine: String,
        subText: String
    ): Notification {
        val openIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pendingIntent = PendingIntent.getActivity(
            context,
            0,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        return NotificationCompat.Builder(context, CHANNEL_FOREGROUND)
            .setSmallIcon(R.drawable.ic_tellme_notify)
            .setContentTitle(statusLine)
            .setContentText(subText)
            .setOngoing(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setContentIntent(pendingIntent)
            .build()
    }

    fun updateForegroundNotification(context: Context, statusLine: String, subText: String) {
        val notification = buildForegroundNotification(context, statusLine, subText)
        try {
            NotificationManagerCompat.from(context).notify(FOREGROUND_NOTIFICATION_ID, notification)
        } catch (_: SecurityException) {
            // POST_NOTIFICATIONS not granted yet
        }
    }

    fun showSessionAlert(
        context: Context,
        sessionId: String,
        tool: String,
        host: String,
        status: String,
        title: String,
        summary: String
    ) {
        val isWaiting = status == "waiting_input"
        val isError = status == "error"
        val channelId = if (isWaiting) CHANNEL_WAITING else CHANNEL_COMPLETED
        val prefix = when {
            isWaiting -> "🟡 等待确认"
            isError -> "🔴 执行异常"
            else -> "🟢 已完成"
        }
        val toolLabel = TOOL_LABELS[tool] ?: tool
        val notifTitle = "$prefix · $toolLabel"
        val body = buildString {
            if (title.isNotBlank()) append(title)
            if (summary.isNotBlank() && summary != title) {
                if (isNotEmpty()) append("\n")
                append(summary)
            }
            if (host.isNotBlank()) {
                if (isNotEmpty()) append(" · ")
                append("[$host]")
            }
            if (isEmpty()) append("点击查看会话详情")
        }

        val openIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra("sessionId", sessionId)
        }
        val notifId = (sessionId.hashCode() and 0x7fffffff).coerceAtLeast(2000)
        val pendingIntent = PendingIntent.getActivity(
            context,
            notifId,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val notification = NotificationCompat.Builder(context, channelId)
            .setSmallIcon(R.drawable.ic_tellme_notify)
            .setContentTitle(notifTitle)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setAutoCancel(true)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setContentIntent(pendingIntent)
            .build()

        try {
            NotificationManagerCompat.from(context).notify(notifId, notification)
        } catch (_: SecurityException) {
            // Permission not granted
        }
    }
}
