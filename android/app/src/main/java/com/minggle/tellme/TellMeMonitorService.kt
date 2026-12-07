package com.minggle.tellme

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.content.ContextCompat
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

class TellMeMonitorService : Service() {
    private val running = AtomicBoolean(false)
    @Volatile
    private var workerThread: Thread? = null
    @Volatile
    private var activeConnection: HttpURLConnection? = null
    @Volatile
    private var activeWebSocket: WebSocket? = null

    private val wsClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(0, TimeUnit.MILLISECONDS)
            // Protocol-level WebSocket ping every 45s: keeps mobile NAT alive
            // while Cloudflare Workers Hibernation auto-answers pings without waking the DO.
            .pingInterval(45, TimeUnit.SECONDS)
            .build()
    }

    override fun onCreate() {
        super.onCreate()
        NotificationHelper.ensureChannels(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopSelf()
            return START_NOT_STICKY
        }

        val prefs = TellMePrefs(this)
        if (!prefs.isConfigured() || !prefs.backgroundServiceEnabled) {
            stopSelf()
            return START_NOT_STICKY
        }

        val notification = NotificationHelper.buildForegroundNotification(
            this,
            "TellMe 后台监控运行中",
            "正在连接 ${prefs.hubUrl}"
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NotificationHelper.FOREGROUND_NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            )
        } else {
            startForeground(NotificationHelper.FOREGROUND_NOTIFICATION_ID, notification)
        }

        restartWorker()
        return START_STICKY
    }

    override fun onDestroy() {
        running.set(false)
        closeActiveTransports()
        workerThread?.interrupt()
        workerThread = null
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun closeActiveTransports() {
        try {
            activeConnection?.disconnect()
        } catch (_: Exception) {
        }
        activeConnection = null
        try {
            activeWebSocket?.close(1000, "service_restart")
        } catch (_: Exception) {
        }
        activeWebSocket = null
    }

    private fun restartWorker() {
        running.set(false)
        closeActiveTransports()
        workerThread?.interrupt()

        running.set(true)
        workerThread = Thread({
            val prefs = TellMePrefs(this)
            if (prefs.isRelayMode()) {
                runWebSocketLoop()
            } else {
                runSseLoop()
            }
        }, "TellMeMonitorWorker").apply {
            isDaemon = true
            start()
        }
    }

    private fun runWebSocketLoop() {
        var backoffMs = 2000L
        while (running.get()) {
            val prefs = TellMePrefs(this)
            val baseUrl = prefs.hubUrl
            val wsUrl = prefs.buildWsUrl()
            if (baseUrl.isEmpty() || wsUrl.isEmpty()) break

            val latch = CountDownLatch(1)
            val connectedOnce = AtomicBoolean(false)
            val request = Request.Builder()
                .url(wsUrl)
                .build()

            val socket = wsClient.newWebSocket(request, object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    connectedOnce.set(true)
                    NotificationHelper.updateForegroundNotification(
                        this@TellMeMonitorService,
                        "TellMe 已连接 (中继)",
                        "正在实时监控 $baseUrl"
                    )
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    try {
                        val wrapper = JSONObject(text)
                        val eventName = wrapper.optString("event", "")
                        val dataObj = wrapper.optJSONObject("data")
                        if (eventName.isNotEmpty() && dataObj != null) {
                            handleRealtimePayload(eventName, dataObj, baseUrl)
                        }
                    } catch (_: Exception) {
                        // Ignore malformed WS payload
                    }
                }

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    webSocket.close(1000, null)
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    if (running.get()) {
                        NotificationHelper.updateForegroundNotification(
                            this@TellMeMonitorService,
                            "TellMe 中继重连中…",
                            if (reason.isNotEmpty()) "$reason ($code)" else "连接已关闭 ($code)"
                        )
                    }
                    latch.countDown()
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    if (running.get()) {
                        val httpCode = response?.code
                        val detail = when {
                            httpCode == 401 -> "鉴权失败，请检查 TELLME_TOKEN"
                            httpCode == 502 -> "桌面端 Hub 暂未在线，等待重连…"
                            httpCode != null -> "中继返回 HTTP $httpCode"
                            else -> t.message ?: t.javaClass.simpleName
                        }
                        NotificationHelper.updateForegroundNotification(
                            this@TellMeMonitorService,
                            "TellMe 中继重连中…",
                            detail
                        )
                    }
                    latch.countDown()
                }
            })

            activeWebSocket = socket
            try {
                latch.await()
            } catch (_: InterruptedException) {
                socket.close(1000, "interrupted")
                break
            } finally {
                if (activeWebSocket === socket) {
                    activeWebSocket = null
                }
            }

            if (!running.get()) break
            if (connectedOnce.get()) {
                backoffMs = 2000L
            }
            sleepQuietly(backoffMs)
            backoffMs = (backoffMs * 2).coerceAtMost(30000L)
        }
    }

    private fun runSseLoop() {
        var backoffMs = 2000L
        while (running.get()) {
            val prefs = TellMePrefs(this)
            val baseUrl = prefs.hubUrl
            if (baseUrl.isEmpty()) break

            val streamUrl = "$baseUrl/api/stream?client=android"
            var conn: HttpURLConnection? = null
            try {
                conn = (URL(streamUrl).openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    connectTimeout = 8000
                    readTimeout = 65000
                    setRequestProperty("Accept", "text/event-stream")
                    setRequestProperty("Cache-Control", "no-cache")
                    if (prefs.token.isNotEmpty()) {
                        setRequestProperty("Authorization", "Bearer ${prefs.token}")
                    }
                }
                activeConnection = conn

                val code = conn.responseCode
                if (code !in 200..299) {
                    NotificationHelper.updateForegroundNotification(
                        this,
                        "TellMe 连接受阻 (HTTP $code)",
                        if (code == 401) "请检查 TELLME_TOKEN 是否正确" else "稍后自动重连 $baseUrl"
                    )
                    sleepQuietly(backoffMs)
                    backoffMs = (backoffMs * 2).coerceAtMost(30000L)
                    continue
                }

                backoffMs = 2000L
                NotificationHelper.updateForegroundNotification(
                    this,
                    "TellMe 已连接",
                    "正在实时监控 $baseUrl"
                )

                BufferedReader(InputStreamReader(conn.inputStream, Charsets.UTF_8)).use { reader ->
                    var currentEvent = "message"
                    val dataBuilder = StringBuilder()

                    while (running.get()) {
                        val line = reader.readLine() ?: break
                        when {
                            line.startsWith(":") -> {
                                // SSE heartbeat comment
                            }
                            line.startsWith("event:") -> {
                                currentEvent = line.substring(6).trim()
                            }
                            line.startsWith("data:") -> {
                                if (dataBuilder.isNotEmpty()) dataBuilder.append('\n')
                                dataBuilder.append(line.substring(5).trimStart())
                            }
                            line.isEmpty() -> {
                                if (dataBuilder.isNotEmpty()) {
                                    handleSseFrame(currentEvent, dataBuilder.toString(), baseUrl)
                                    dataBuilder.setLength(0)
                                }
                                currentEvent = "message"
                            }
                        }
                    }
                }
            } catch (_: InterruptedException) {
                break
            } catch (e: Exception) {
                if (!running.get()) break
                NotificationHelper.updateForegroundNotification(
                    this,
                    "TellMe 重连中…",
                    "无法连接 $baseUrl (${e.javaClass.simpleName})"
                )
                sleepQuietly(backoffMs)
                backoffMs = (backoffMs * 2).coerceAtMost(30000L)
            } finally {
                try {
                    conn?.disconnect()
                } catch (_: Exception) {
                }
                if (activeConnection === conn) {
                    activeConnection = null
                }
            }
        }
    }

    private fun handleSseFrame(eventName: String, rawJson: String, baseUrl: String) {
        try {
            handleRealtimePayload(eventName, JSONObject(rawJson), baseUrl)
        } catch (_: Exception) {
            // Ignore malformed SSE payload
        }
    }

    private fun handleRealtimePayload(eventName: String, json: JSONObject, baseUrl: String) {
        val counts = json.optJSONObject("counts")
        if (counts != null) {
            val waiting = counts.optInt("waiting_input", 0)
            val completed = counts.optInt("completed_unread", 0)
            val errors = counts.optInt("error_unread", 0)
            val runningCount = counts.optInt("running", 0)
            val summaryLine = buildSummaryLine(waiting, completed, errors, runningCount)
            NotificationHelper.updateForegroundNotification(
                this,
                summaryLine,
                "已连接 · $baseUrl"
            )
        }

        if (eventName == "session_upsert") {
            val shouldNotify = json.optBoolean("shouldNotify", false)
            val muted = json.optBoolean("muted", false)
            val session = json.optJSONObject("session")
            if (shouldNotify && !muted && session != null) {
                val status = session.optString("status", "")
                if (status == "waiting_input" || status == "completed" || status == "error") {
                    NotificationHelper.showSessionAlert(
                        context = this,
                        sessionId = session.optString("id", "session"),
                        tool = session.optString("tool", "other"),
                        host = session.optString("host", ""),
                        status = status,
                        title = session.optString("title", ""),
                        summary = session.optString("summary", "")
                    )
                }
            }
        }
    }

    private fun buildSummaryLine(waiting: Int, completed: Int, errors: Int, runningCount: Int): String {
        val parts = mutableListOf<String>()
        if (waiting > 0) parts.add("🟡 $waiting 待审批")
        if (completed > 0) parts.add("🟢 $completed 未读")
        if (errors > 0) parts.add("🔴 $errors 异常")
        if (runningCount > 0) parts.add("🔵 $runningCount 进行中")
        return if (parts.isEmpty()) "TellMe · 全部空闲" else parts.joinToString(" · ")
    }

    private fun sleepQuietly(ms: Long) {
        try {
            Thread.sleep(ms)
        } catch (_: InterruptedException) {
            running.set(false)
        }
    }

    companion object {
        private const val ACTION_STOP = "com.minggle.tellme.STOP"

        fun start(context: Context) {
            val intent = Intent(context, TellMeMonitorService::class.java)
            ContextCompat.startForegroundService(context, intent)
        }

        fun stop(context: Context) {
            val intent = Intent(context, TellMeMonitorService::class.java).apply {
                action = ACTION_STOP
            }
            context.startService(intent)
        }
    }
}
