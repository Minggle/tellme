package com.minggle.tellme

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.text.InputType
import android.text.TextUtils
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.JavascriptInterface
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
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import java.net.HttpURLConnection
import java.net.URL

class MainActivity : AppCompatActivity() {
    private lateinit var prefs: TellMePrefs
    private lateinit var rootView: LinearLayout
    private lateinit var topBarView: LinearLayout
    private lateinit var topBarDivider: View
    private lateinit var webView: WebView
    private lateinit var statusLabel: TextView
    private lateinit var lanDiscovery: LanDiscoveryHelper
    private var hasWebError: Boolean = false
    private var webUiReady: Boolean = false

    private val notificationPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            if (granted && prefs.isConfigured() && prefs.backgroundServiceEnabled) {
                TellMeMonitorService.start(this)
            }
        }

    private val cameraPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            if (granted) {
                startQrScanActivity()
            } else {
                Toast.makeText(this, "需要相机权限才能扫描二维码", Toast.LENGTH_SHORT).show()
            }
        }

    private val qrScanLauncher =
        registerForActivityResult(ScanContract()) { result ->
            val contents = result.contents?.trim().orEmpty()
            if (contents.isNotEmpty()) {
                handleScannedQrText(contents)
            }
        }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = TellMePrefs(this)
        lanDiscovery = LanDiscoveryHelper(this)
        NotificationHelper.ensureChannels(this)

        rootView = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#F5F5F7"))
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        }
        val root = rootView

        // Light status bar & navigation bar icons for crisp light theme
        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.statusBarColor = Color.TRANSPARENT
        window.navigationBarColor = Color.parseColor("#FFFFFF")
        WindowInsetsControllerCompat(window, window.decorView).apply {
            isAppearanceLightStatusBars = true
            isAppearanceLightNavigationBars = true
        }

        topBarView = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(Color.parseColor("#FFFFFF"))
            setPadding(dp(14), dp(10), dp(14), dp(10))
        }
        val topBar = topBarView

        statusLabel = TextView(this).apply {
            text = "TellMe"
            setTextColor(Color.parseColor("#1D1D1F"))
            textSize = 14f
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply {
                marginEnd = dp(8)
            }
        }

        fun makeTopPill(label: String, bgHex: String, fgHex: String, marginStartDp: Int = 0): Button {
            return Button(this).apply {
                text = label
                textSize = 12f
                isAllCaps = false
                minWidth = 0
                minimumWidth = 0
                minHeight = 0
                minimumHeight = 0
                stateListAnimator = null
                setTextColor(Color.parseColor(fgHex))
                background = GradientDrawable().apply {
                    setColor(Color.parseColor(bgHex))
                    cornerRadius = dp(9).toFloat()
                }
                setPadding(dp(12), dp(6), dp(12), dp(6))
                layoutParams = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT
                ).apply {
                    marginStart = dp(marginStartDp)
                }
            }
        }

        val btnQr = makeTopPill("扫码", "#007AFF", "#FFFFFF", 0).apply {
            setOnClickListener { launchQrScanner() }
        }
        val btnRefresh = makeTopPill("刷新", "#F2F2F7", "#1D1D1F", 6).apply {
            setOnClickListener { loadDashboard() }
        }
        val btnSettings = makeTopPill("设置", "#E6F7EC", "#1F8B4C", 6).apply {
            setOnClickListener { showSettingsDialog() }
        }

        topBar.addView(statusLabel)
        topBar.addView(btnQr)
        topBar.addView(btnRefresh)
        topBar.addView(btnSettings)

        topBarDivider = View(this).apply {
            setBackgroundColor(Color.parseColor("#E5E5EA"))
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(1))
        }

        webView = WebView(this).apply {
            setBackgroundColor(Color.parseColor("#F5F5F7"))
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                0,
                1f
            )
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.cacheMode = WebSettings.LOAD_DEFAULT
            settings.mediaPlaybackRequiresUserGesture = false
            addJavascriptInterface(TellMeJsBridge(), "TellMeAndroid")
            webChromeClient = WebChromeClient()
            webViewClient = object : WebViewClient() {
                override fun onPageFinished(view: WebView?, url: String?) {
                    statusLabel.text = "TellMe · ${getHubHostDisplay()}"
                    if (!webUiReady || hasWebError || !prefs.isConfigured()) {
                        setFallbackTopBarVisible(true)
                    } else {
                        syncWebNativeState()
                    }
                }

                override fun onReceivedError(
                    view: WebView?,
                    request: WebResourceRequest?,
                    error: WebResourceError?
                ) {
                    if (request?.isForMainFrame == true) {
                        hasWebError = true
                        webUiReady = false
                        statusLabel.text = "连接失败，请点击右上角设置"
                        setFallbackTopBarVisible(true)
                    }
                }
            }
        }

        root.addView(topBar)
        root.addView(topBarDivider)
        root.addView(webView)
        setContentView(root)

        ViewCompat.setOnApplyWindowInsetsListener(root) { v, windowInsets ->
            val bars = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            )
            val isLandscape = resources.configuration.orientation == Configuration.ORIENTATION_LANDSCAPE
            val topBarShown = topBarView.visibility == View.VISIBLE
            if (topBarShown) {
                val vPad = if (isLandscape) dp(5) else dp(10)
                topBar.setPadding(dp(14), bars.top + vPad, dp(14), vPad)
                v.setPadding(bars.left, 0, bars.right, bars.bottom)
            } else {
                val topPad = if (isLandscape) 0 else bars.top
                v.setPadding(bars.left, topPad, bars.right, bars.bottom)
            }
            windowInsets
        }

        applySystemBarPolicy()
        applyKeepScreenOn()
        requestNotificationPermissionIfNeeded()

        if (!handlePairingIntent(intent)) {
            setFallbackTopBarVisible(true)
            if (prefs.isConfigured()) {
                loadDashboard()
                syncBackgroundService()
            } else {
                showSettingsDialog()
            }
        }
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        applySystemBarPolicy()
        if (this::rootView.isInitialized) {
            ViewCompat.requestApplyInsets(rootView)
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) {
            applySystemBarPolicy()
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (!handlePairingIntent(intent) && prefs.isConfigured()) {
            webView.reload()
        }
    }

    private fun launchQrScanner() {
        val granted = ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.CAMERA
        ) == PackageManager.PERMISSION_GRANTED
        if (granted) {
            startQrScanActivity()
        } else {
            cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
        }
    }

    private fun startQrScanActivity() {
        val options = ScanOptions().apply {
            setDesiredBarcodeFormats(ScanOptions.QR_CODE)
            setPrompt("请扫描 TellMe 看板配对二维码")
            setBeepEnabled(true)
            setOrientationLocked(false)
        }
        qrScanLauncher.launch(options)
    }

    private fun handleScannedQrText(raw: String) {
        val uri = try {
            Uri.parse(raw)
        } catch (_: Exception) {
            null
        }
        if (uri == null) {
            Toast.makeText(this, "无法识别的二维码内容", Toast.LENGTH_SHORT).show()
            return
        }

        var targetUrl = ""
        var targetToken = ""
        var isExplicitPairScheme = false
        if (uri.scheme == "tellme" && uri.host == "pair") {
            isExplicitPairScheme = true
            targetUrl = uri.getQueryParameter("url")?.trim().orEmpty()
            targetToken = uri.getQueryParameter("token")?.trim().orEmpty()
        } else if (uri.scheme == "http" || uri.scheme == "https") {
            val hostLower = uri.host.orEmpty().lowercase()
            val pathLower = uri.path.orEmpty().lowercase()
            if (
                hostLower == "github.com" ||
                hostLower.endsWith(".github.com") ||
                hostLower.endsWith(".githubusercontent.com") ||
                pathLower.endsWith(".apk") ||
                pathLower.contains("/releases/")
            ) {
                Toast.makeText(
                    this,
                    "这是 APK 下载码，请扫描上方的「TellMe 配对二维码」",
                    Toast.LENGTH_LONG
                ).show()
                return
            }
            targetToken = uri.getQueryParameter("token")?.trim().orEmpty()
            val portPart = if (uri.port > 0) ":${uri.port}" else ""
            val relayPrefixMatch = Regex("^(/c/[A-Za-z0-9_-]{16,128})(?:/.*)?$").matchEntire(uri.path.orEmpty())
            val pathPrefix = relayPrefixMatch?.groupValues?.get(1).orEmpty()
            targetUrl = "${uri.scheme}://${uri.host.orEmpty()}$portPart$pathPrefix"
        }

        val normalizedUrl = TellMePrefs.normalizeUrl(targetUrl)
        if (normalizedUrl.isEmpty()) {
            Toast.makeText(this, "二维码不包含有效的 TellMe Hub 地址", Toast.LENGTH_LONG).show()
            return
        }

        if (isExplicitPairScheme) {
            applyScannedPairing(normalizedUrl, targetToken)
            return
        }

        // For generic http(s) QR codes, verify /api/health before overwriting Hub URL
        Toast.makeText(this, "正在校验 TellMe Hub…", Toast.LENGTH_SHORT).show()
        Thread {
            val isTellMeHub = try {
                val conn = (URL("$normalizedUrl/api/health").openConnection() as HttpURLConnection).apply {
                    connectTimeout = 3000
                    readTimeout = 3000
                }
                val code = conn.responseCode
                val body = if (code in 200..299) {
                    conn.inputStream.bufferedReader().use { it.readText() }
                } else {
                    ""
                }
                conn.disconnect()
                code in 200..299 && (body.contains("\"ok\"") || body.contains("\"service\""))
            } catch (_: Exception) {
                false
            }
            runOnUiThread {
                if (isTellMeHub) {
                    applyScannedPairing(normalizedUrl, targetToken)
                } else {
                    Toast.makeText(
                        this@MainActivity,
                        "该二维码不是有效的 TellMe Hub 地址，未修改当前配置",
                        Toast.LENGTH_LONG
                    ).show()
                }
            }
        }.start()
    }

    private fun applyScannedPairing(targetUrl: String, targetToken: String) {
        prefs.hubUrl = targetUrl
        prefs.token = targetToken
        prefs.backgroundServiceEnabled = true
        syncBackgroundService()
        loadDashboard()
        Toast.makeText(this, "已扫码配对：${prefs.hubUrl}", Toast.LENGTH_LONG).show()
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
            webUiReady = false
            setFallbackTopBarVisible(true)
            showSettingsDialog()
            return
        }
        hasWebError = false
        webUiReady = false
        setFallbackTopBarVisible(true)
        statusLabel.text = "正在连接…"
        webView.loadUrl(url)
    }

    private fun getHubHostDisplay(): String {
        return prefs.hubUrl.removePrefix("http://").removePrefix("https://")
    }

    private fun setFallbackTopBarVisible(visible: Boolean) {
        val vis = if (visible) View.VISIBLE else View.GONE
        if (this::topBarView.isInitialized) {
            topBarView.visibility = vis
        }
        if (this::topBarDivider.isInitialized) {
            topBarDivider.visibility = vis
        }
        if (this::rootView.isInitialized) {
            ViewCompat.requestApplyInsets(rootView)
        }
    }

    private fun applySystemBarPolicy() {
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        val isLandscape = resources.configuration.orientation == Configuration.ORIENTATION_LANDSCAPE
        if (isLandscape) {
            controller.systemBarsBehavior =
                WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            controller.hide(WindowInsetsCompat.Type.statusBars())
        } else {
            controller.show(WindowInsetsCompat.Type.statusBars())
        }
    }

    private fun syncWebNativeState() {
        if (!this::webView.isInitialized) return
        webView.post {
            webView.evaluateJavascript("window.__tellmeSyncNative && window.__tellmeSyncNative()", null)
        }
    }

    private inner class TellMeJsBridge {
        @JavascriptInterface
        fun notifyReady() {
            runOnUiThread {
                if (!hasWebError && prefs.isConfigured()) {
                    webUiReady = true
                    setFallbackTopBarVisible(false)
                    syncWebNativeState()
                }
            }
        }

        @JavascriptInterface
        fun openSettings() {
            runOnUiThread { showSettingsDialog() }
        }

        @JavascriptInterface
        fun scanQr() {
            runOnUiThread { launchQrScanner() }
        }

        @JavascriptInterface
        fun reload() {
            runOnUiThread { loadDashboard() }
        }

        @JavascriptInterface
        fun isKeepScreenOn(): Boolean = prefs.keepScreenOn

        @JavascriptInterface
        fun toggleKeepScreenOn(): Boolean {
            val next = !prefs.keepScreenOn
            prefs.keepScreenOn = next
            runOnUiThread {
                applyKeepScreenOn()
                syncWebNativeState()
            }
            return next
        }

        @JavascriptInterface
        fun getHubHost(): String = getHubHostDisplay()
    }

    private fun showSettingsDialog() {
        val scroll = ScrollView(this)
        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(16), dp(20), dp(8))
        }
        scroll.addView(container)

        val relayParts = TellMePrefs.parseRelayParts(prefs.hubUrl)

        val urlInput = EditText(this).apply {
            hint = "直连 Hub 地址（局域网 / Tailscale / 或完整中继链接）"
            inputType = InputType.TYPE_TEXT_VARIATION_URI
            setText(prefs.hubUrl)
        }

        val relaySectionTitle = TextView(this).apply {
            text = "☁️ 或使用 Alma Relay 远程中继（填写后自动组合地址）"
            textSize = 12f
            setTextColor(Color.parseColor("#6E6E73"))
            setPadding(0, dp(10), 0, dp(2))
        }

        val relayUrlInput = EditText(this).apply {
            hint = "中继地址（例如 https://alma-relay.example.com）"
            inputType = InputType.TYPE_TEXT_VARIATION_URI
            setText(relayParts?.first.orEmpty())
        }

        val relayCodeInput = EditText(this).apply {
            hint = "中继连接码（从桌面端「☁️ 远程中继」复制或扫码自动填入）"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            setText(relayParts?.second.orEmpty())
        }

        val tokenInput = EditText(this).apply {
            hint = "TELLME_TOKEN（未设置鉴权可留空）"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            setText(prefs.token)
        }

        fun resolveEffectiveUrl(): String {
            val rHost = relayUrlInput.text.toString().trim()
            val rCode = relayCodeInput.text.toString().trim()
            if (rHost.isNotEmpty() && rCode.isNotEmpty()) {
                return TellMePrefs.composeRelayUrl(rHost, rCode)
            }
            return TellMePrefs.normalizeUrl(urlInput.text.toString())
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
                val testUrl = resolveEffectiveUrl()
                if (testUrl.isEmpty()) {
                    Toast.makeText(this@MainActivity, "请先填写 Hub 地址或中继地址+连接码", Toast.LENGTH_SHORT).show()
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

        val btnScanQr = Button(this).apply {
            text = "📷 扫码配对"
            textSize = 12f
            setTextColor(Color.WHITE)
            setBackgroundColor(Color.parseColor("#2563EB"))
            setPadding(dp(12), dp(6), dp(12), dp(6))
        }

        container.addView(btnScanQr)
        container.addView(urlInput)
        container.addView(relaySectionTitle)
        container.addView(relayUrlInput)
        container.addView(relayCodeInput)
        container.addView(tokenInput)
        container.addView(actionRow)
        container.addView(bgCheck)
        container.addView(screenOnCheck)
        container.addView(bootCheck)

        val dialog = AlertDialog.Builder(this)
            .setTitle("TellMe 连接设置")
            .setView(scroll)
            .setPositiveButton("保存并连接") { _, _ ->
                prefs.hubUrl = resolveEffectiveUrl()
                prefs.token = tokenInput.text.toString()
                prefs.backgroundServiceEnabled = bgCheck.isChecked
                prefs.keepScreenOn = screenOnCheck.isChecked
                prefs.autoStartOnBoot = bootCheck.isChecked
                applyKeepScreenOn()
                syncBackgroundService()
                loadDashboard()
            }
            .setNegativeButton("取消", null)
            .create()

        btnScanQr.setOnClickListener {
            dialog.dismiss()
            launchQrScanner()
        }
        dialog.show()
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()
}
