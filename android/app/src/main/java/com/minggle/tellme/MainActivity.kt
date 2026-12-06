package com.minggle.tellme

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.text.InputType
import android.view.Gravity
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import java.net.HttpURLConnection
import java.net.URL

class MainActivity : AppCompatActivity() {
    private lateinit var prefs: TellMePrefs
    private lateinit var webView: WebView
    private lateinit var statusLabel: TextView
    private lateinit var lanDiscovery: LanDiscoveryHelper

    private val notificationPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            if (granted && prefs.isConfigured() && prefs.backgroundServiceEnabled) {
                TellMeMonitorService.start(this)
            }
        }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = TellMePrefs(this)
        lanDiscovery = LanDiscoveryHelper(this)
        NotificationHelper.ensureChannels(this)

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#0B1020"))
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        }

        val topBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(Color.parseColor("#111827"))
            setPadding(dp(12), dp(8), dp(12), dp(8))
        }

        statusLabel = TextView(this).apply {
            text = "TellMe"
            setTextColor(Color.parseColor("#E2E8F0"))
            textSize = 14f
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }

        val btnRefresh = Button(this).apply {
            text = "刷新"
            textSize = 12f
            setTextColor(Color.WHITE)
            setBackgroundColor(Color.parseColor("#1E293B"))
            setPadding(dp(10), dp(4), dp(10), dp(4))
            setOnClickListener { loadDashboard() }
        }

        val btnSettings = Button(this).apply {
            text = "设置"
            textSize = 12f
            setTextColor(Color.WHITE)
            setBackgroundColor(Color.parseColor("#10B981"))
            setPadding(dp(10), dp(4), dp(10), dp(4))
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply {
                marginStart = dp(8)
            }
            setOnClickListener { showSettingsDialog() }
        }

        topBar.addView(statusLabel)
        topBar.addView(btnRefresh)
        topBar.addView(btnSettings)

        webView = WebView(this).apply {
            setBackgroundColor(Color.parseColor("#0B1020"))
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                0,
                1f
            )
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.cacheMode = WebSettings.LOAD_DEFAULT
            settings.mediaPlaybackRequiresUserGesture = false
            webChromeClient = WebChromeClient()
            webViewClient = object : WebViewClient() {
                override fun onPageFinished(view: WebView?, url: String?) {
                    statusLabel.text = "TellMe · ${prefs.hubUrl.removePrefix("http://").removePrefix("https://")}"
                }

                override fun onReceivedError(
                    view: WebView?,
                    request: WebResourceRequest?,
                    error: WebResourceError?
                ) {
                    if (request?.isForMainFrame == true) {
                        statusLabel.text = "连接失败，请点击右上角设置"
                    }
                }
            }
        }

        root.addView(topBar)
        root.addView(webView)
        setContentView(root)

        applyKeepScreenOn()
        requestNotificationPermissionIfNeeded()

        if (!handlePairingIntent(intent)) {
            if (prefs.isConfigured()) {
                loadDashboard()
                syncBackgroundService()
            } else {
                showSettingsDialog()
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (!handlePairingIntent(intent) && prefs.isConfigured()) {
            webView.reload()
        }
    }

    private fun handlePairingIntent(intent: Intent?): Boolean {
        val data = intent?.data ?: return false
        if (data.scheme != "tellme" || data.host != "pair") return false
        val rawUrl = data.getQueryParameter("url")?.trim().orEmpty()
        if (rawUrl.isEmpty()) return false
        val rawToken = data.getQueryParameter("token")?.trim().orEmpty()

        prefs.hubUrl = rawUrl
        prefs.token = rawToken
        prefs.backgroundServiceEnabled = true
        syncBackgroundService()
        loadDashboard()
        Toast.makeText(this, "已扫码配对：${prefs.hubUrl}", Toast.LENGTH_LONG).show()
        return true
    }

    override fun onDestroy() {
        lanDiscovery.stop()
        super.onDestroy()
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (this::webView.isInitialized && webView.canGoBack()) {
            webView.goBack()
        } else {
            @Suppress("DEPRECATION")
            super.onBackPressed()
        }
    }

    private fun applyKeepScreenOn() {
        if (prefs.keepScreenOn) {
            window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        } else {
            window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.POST_NOTIFICATIONS
            ) == PackageManager.PERMISSION_GRANTED
            if (!granted) {
                notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        }
    }

    private fun syncBackgroundService() {
        if (prefs.isConfigured() && prefs.backgroundServiceEnabled) {
            TellMeMonitorService.start(this)
        } else {
            TellMeMonitorService.stop(this)
        }
    }

    private fun loadDashboard() {
        val url = prefs.buildWebUrl()
        if (url.isEmpty()) {
            showSettingsDialog()
            return
        }
        statusLabel.text = "正在连接…"
        webView.loadUrl(url)
    }

    private fun showSettingsDialog() {
        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(16), dp(20), dp(8))
        }

        val urlInput = EditText(this).apply {
            hint = "Hub 地址（例如 http://100.114.173.27:3789）"
            inputType = InputType.TYPE_TEXT_VARIATION_URI
            setText(prefs.hubUrl)
        }

        val tokenInput = EditText(this).apply {
            hint = "TELLME_TOKEN（未设置鉴权可留空）"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            setText(prefs.token)
        }

        val actionRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(0, dp(8), 0, dp(8))
        }

        val btnScan = Button(this).apply {
            text = "扫描局域网"
            textSize = 12f
            setOnClickListener {
                text = "扫描中…"
                isEnabled = false
                lanDiscovery.discoverOnce(
                    onFound = { url, name ->
                        urlInput.setText(url)
                        Toast.makeText(this@MainActivity, "发现 $name: $url", Toast.LENGTH_SHORT).show()
                    },
                    onFinished = { count ->
                        text = "扫描局域网"
                        isEnabled = true
                        if (count == 0) {
                            Toast.makeText(
                                this@MainActivity,
                                "未发现局域网广播，可直接填写 Tailscale IP",
                                Toast.LENGTH_SHORT
                            ).show()
                        }
                    }
                )
            }
        }

        val btnTest = Button(this).apply {
            text = "测试连接"
            textSize = 12f
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply {
                marginStart = dp(8)
            }
            setOnClickListener {
                val testUrl = TellMePrefs.normalizeUrl(urlInput.text.toString())
                if (testUrl.isEmpty()) {
                    Toast.makeText(this@MainActivity, "请先填写 Hub 地址", Toast.LENGTH_SHORT).show()
                    return@setOnClickListener
                }
                text = "测试中…"
                isEnabled = false
                Thread {
                    val resultMsg = try {
                        val conn = (URL("$testUrl/api/health").openConnection() as HttpURLConnection).apply {
                            connectTimeout = 3000
                            readTimeout = 3000
                        }
                        val code = conn.responseCode
                        conn.disconnect()
                        if (code in 200..299) "连接成功 (HTTP $code)" else "服务返回 HTTP $code"
                    } catch (e: Exception) {
                        "连接失败：${e.message ?: e.javaClass.simpleName}"
                    }
                    runOnUiThread {
                        text = "测试连接"
                        isEnabled = true
                        Toast.makeText(this@MainActivity, resultMsg, Toast.LENGTH_SHORT).show()
                    }
                }.start()
            }
        }

        actionRow.addView(btnScan)
        actionRow.addView(btnTest)

        val bgCheck = CheckBox(this).apply {
            text = "开启后台保活服务（锁屏/切后台实时弹通知）"
            isChecked = prefs.backgroundServiceEnabled
        }

        val screenOnCheck = CheckBox(this).apply {
            text = "打开时保持屏幕常亮（适合支架当副屏）"
            isChecked = prefs.keepScreenOn
        }

        val bootCheck = CheckBox(this).apply {
            text = "手机重启后自动恢复后台监控"
            isChecked = prefs.autoStartOnBoot
        }

        container.addView(urlInput)
        container.addView(tokenInput)
        container.addView(actionRow)
        container.addView(bgCheck)
        container.addView(screenOnCheck)
        container.addView(bootCheck)

        AlertDialog.Builder(this)
            .setTitle("TellMe 连接设置")
            .setView(container)
            .setPositiveButton("保存并连接") { _, _ ->
                prefs.hubUrl = urlInput.text.toString()
                prefs.token = tokenInput.text.toString()
                prefs.backgroundServiceEnabled = bgCheck.isChecked
                prefs.keepScreenOn = screenOnCheck.isChecked
                prefs.autoStartOnBoot = bootCheck.isChecked
                applyKeepScreenOn()
                syncBackgroundService()
                loadDashboard()
            }
            .setNegativeButton("取消", null)
            .show()
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()
}
