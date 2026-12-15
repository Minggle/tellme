package com.minggle.tellme

import android.Manifest
import android.annotation.SuppressLint
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.Bundle
import android.os.Message
import android.provider.Settings
import android.text.InputType
import android.text.TextUtils
import android.util.TypedValue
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
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.core.widget.TextViewCompat
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import okhttp3.Credentials
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.net.Authenticator
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.PasswordAuthentication
import java.net.Proxy
import java.net.URI
import java.net.URL
import java.net.URLDecoder
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.concurrent.TimeUnit

class MainActivity : AppCompatActivity() {
    private lateinit var prefs: TellMePrefs
    private lateinit var rootFrame: FrameLayout
    private lateinit var rootView: LinearLayout
    private lateinit var landscapeStatusRail: LinearLayout
    private lateinit var railTimeLabel: TextView
    private lateinit var railNetLabel: TextView
    private lateinit var railBatteryLabel: TextView
    private lateinit var topBarView: LinearLayout
    private lateinit var topBarDivider: View
    private lateinit var webView: WebView
    private lateinit var statusLabel: TextView
    private lateinit var lanDiscovery: LanDiscoveryHelper
    private var hasWebError: Boolean = false
    private var webUiReady: Boolean = false
    private var pendingInstallApkFile: File? = null
    private var statusReceiversRegistered: Boolean = false
    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    private val timeFormat = SimpleDateFormat("HH:mm", Locale.getDefault())

    private val systemStatusReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            when (intent?.action) {
                Intent.ACTION_TIME_TICK,
                Intent.ACTION_TIME_CHANGED,
                Intent.ACTION_TIMEZONE_CHANGED -> updateRailTime()
                Intent.ACTION_BATTERY_CHANGED -> updateRailBattery(intent)
            }
        }
    }

    private fun buildUpdateHttpClient(proxyRaw: String): OkHttpClient {
        val builder = OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(60, TimeUnit.SECONDS)
            .followRedirects(true)
            .followSslRedirects(true)

        val trimmed = proxyRaw.trim()
        if (trimmed.isEmpty()) {
            return builder.build()
        }

        val normalized = if (trimmed.contains("://")) trimmed else "http://$trimmed"
        val uri = try {
            URI(normalized)
        } catch (_: Exception) {
            throw IllegalArgumentException("代理地址格式无效，支持 http://、https://、socks5:// 等格式")
        }
        val scheme = (uri.scheme ?: "").lowercase(Locale.US)
        val host = uri.host?.trim().orEmpty()
        if (host.isEmpty()) {
            throw IllegalArgumentException("代理地址缺少主机名")
        }
        val proxyType = when (scheme) {
            "http", "https" -> Proxy.Type.HTTP
            "socks", "socks4", "socks4a", "socks5", "socks5h" -> Proxy.Type.SOCKS
            else -> throw IllegalArgumentException("不支持的代理协议：$scheme（仅支持 http / https / socks）")
        }
        val port = if (uri.port > 0) {
            uri.port
        } else {
            when (scheme) {
                "https" -> 443
                "http" -> 80
                else -> 1080
            }
        }

        builder.proxy(Proxy(proxyType, InetSocketAddress.createUnresolved(host, port)))

        val userInfo = uri.rawUserInfo
        if (!userInfo.isNullOrEmpty()) {
            val sep = userInfo.indexOf(':')
            val user = URLDecoder.decode(if (sep >= 0) userInfo.substring(0, sep) else userInfo, "UTF-8")
            val pass = if (sep >= 0) URLDecoder.decode(userInfo.substring(sep + 1), "UTF-8") else ""
            if (proxyType == Proxy.Type.HTTP) {
                val credential = Credentials.basic(user, pass)
                builder.proxyAuthenticator { _, response ->
                    if (response.request.header("Proxy-Authorization") != null) return@proxyAuthenticator null
                    response.request.newBuilder().header("Proxy-Authorization", credential).build()
                }
            } else {
                Authenticator.setDefault(object : Authenticator() {
                    override fun getPasswordAuthentication(): PasswordAuthentication? {
                        return if (requestingHost.equals(host, ignoreCase = true) && requestingPort == port) {
                            PasswordAuthentication(user, pass.toCharArray())
                        } else {
                            null
                        }
                    }
                })
            }
        }

        return builder.build()
    }

    private val unknownSourcesLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) {
            val apk = pendingInstallApkFile
            if (apk != null && apk.exists()) {
                if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || packageManager.canRequestPackageInstalls()) {
                    pendingInstallApkFile = null
                    launchApkInstaller(apk)
                } else {
                    Toast.makeText(this, "未授予安装未知应用权限，请在授权后重试安装", Toast.LENGTH_LONG).show()
                }
            }
        }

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

        // Allow drawing into display cutout area in landscape so we can place vertical status indicators there
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            window.attributes = window.attributes.apply {
                layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
            }
        }

        rootFrame = FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor("#F5F5F7"))
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        }

        rootView = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#F5F5F7"))
            layoutParams = FrameLayout.LayoutParams(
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
        val btnAbout = makeTopPill("关于", "#F2F2F7", "#1D1D1F", 6).apply {
            setOnClickListener { showAboutDialog() }
        }

        topBar.addView(statusLabel)
        topBar.addView(btnQr)
        topBar.addView(btnRefresh)
        topBar.addView(btnSettings)
        topBar.addView(btnAbout)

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
            settings.setSupportMultipleWindows(true)
            settings.javaScriptCanOpenWindowsAutomatically = true
            addJavascriptInterface(TellMeJsBridge(), "TellMeAndroid")
            setDownloadListener { downloadUrl, _, _, _, _ ->
                if (!downloadUrl.isNullOrBlank()) {
                    openExternalUrl(downloadUrl)
                }
            }
            webChromeClient = object : WebChromeClient() {
                override fun onCreateWindow(
                    view: WebView?,
                    isDialog: Boolean,
                    isUserGesture: Boolean,
                    resultMsg: Message?
                ): Boolean {
                    val href = view?.hitTestResult?.extra?.trim().orEmpty()
                    if (href.isNotEmpty()) {
                        handleExternalOrAboutUrl(href)
                        return false
                    }
                    val tempWebView = WebView(this@MainActivity).apply {
                        webViewClient = object : WebViewClient() {
                            override fun shouldOverrideUrlLoading(
                                v: WebView?,
                                request: WebResourceRequest?
                            ): Boolean {
                                val target = request?.url?.toString()?.trim().orEmpty()
                                if (target.isNotEmpty()) {
                                    handleExternalOrAboutUrl(target)
                                }
                                v?.destroy()
                                return true
                            }
                        }
                    }
                    val transport = resultMsg?.obj as? WebView.WebViewTransport
                    transport?.webView = tempWebView
                    resultMsg?.sendToTarget()
                    return true
                }
            }
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(
                    view: WebView?,
                    request: WebResourceRequest?
                ): Boolean {
                    val uri = request?.url ?: return false
                    val urlStr = uri.toString()
                    if (uri.scheme == "tellme" && uri.host == "pair") {
                        handleScannedQrText(urlStr)
                        return true
                    }
                    if (isExternalNavigationUrl(uri)) {
                        handleExternalOrAboutUrl(urlStr)
                        return true
                    }
                    return false
                }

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

        fun makeRailLabel(initial: String, bold: Boolean, maxSp: Int): TextView {
            return TextView(this).apply {
                text = initial
                gravity = Gravity.CENTER
                maxLines = 1
                includeFontPadding = false
                setTextColor(Color.parseColor("#3C3C43"))
                if (bold) {
                    setTypeface(typeface, Typeface.BOLD)
                }
                TextViewCompat.setAutoSizeTextTypeUniformWithConfiguration(
                    this,
                    7,
                    maxSp,
                    1,
                    TypedValue.COMPLEX_UNIT_SP
                )
                layoutParams = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    dp(16)
                )
            }
        }

        railTimeLabel = makeRailLabel("--:--", bold = true, maxSp = 10)
        railNetLabel = makeRailLabel("WiFi", bold = true, maxSp = 9).apply {
            (layoutParams as LinearLayout.LayoutParams).bottomMargin = dp(4)
        }
        railBatteryLabel = makeRailLabel("--%", bold = true, maxSp = 9)

        landscapeStatusRail = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setBackgroundColor(Color.parseColor("#F5F5F7"))
            setPadding(dp(2), dp(12), dp(2), dp(12))
            visibility = View.GONE
            layoutParams = FrameLayout.LayoutParams(
                dp(34),
                ViewGroup.LayoutParams.MATCH_PARENT,
                Gravity.START
            )
            addView(railTimeLabel)
            addView(View(this@MainActivity).apply {
                layoutParams = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    0,
                    1f
                )
            })
            addView(railNetLabel)
            addView(railBatteryLabel)
        }

        rootFrame.addView(root)
        rootFrame.addView(landscapeStatusRail)
        setContentView(rootFrame)

        ViewCompat.setOnApplyWindowInsetsListener(rootFrame) { _, windowInsets ->
            val bars = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            )
            val cutout = windowInsets.displayCutout
            val isLandscape = resources.configuration.orientation == Configuration.ORIENTATION_LANDSCAPE
            val topBarShown = topBarView.visibility == View.VISIBLE

            if (isLandscape) {
                val cutoutLeft = cutout?.safeInsetLeft ?: 0
                val cutoutRight = cutout?.safeInsetRight ?: 0
                val placeRight = when {
                    cutoutLeft > 0 -> false
                    cutoutRight > 0 -> true
                    bars.right > bars.left && bars.right >= dp(24) -> true
                    else -> false
                }
                val railW = if (placeRight) maxOf(bars.right, dp(34)) else maxOf(bars.left, dp(34))
                val railLp = (landscapeStatusRail.layoutParams as? FrameLayout.LayoutParams)
                    ?: FrameLayout.LayoutParams(railW, ViewGroup.LayoutParams.MATCH_PARENT)
                railLp.width = railW
                railLp.gravity = if (placeRight) Gravity.END else Gravity.START
                landscapeStatusRail.layoutParams = railLp
                landscapeStatusRail.setPadding(
                    dp(2),
                    bars.top + dp(10),
                    dp(2),
                    bars.bottom + dp(10)
                )
                landscapeStatusRail.visibility = View.VISIBLE

                val leftPad = if (placeRight) bars.left else railW
                val rightPad = if (placeRight) railW else bars.right
                if (topBarShown) {
                    val vPad = dp(5)
                    topBar.setPadding(dp(14), bars.top + vPad, dp(14), vPad)
                    root.setPadding(leftPad, 0, rightPad, bars.bottom)
                } else {
                    root.setPadding(leftPad, 0, rightPad, bars.bottom)
                }
            } else {
                landscapeStatusRail.visibility = View.GONE
                if (topBarShown) {
                    val vPad = dp(10)
                    topBar.setPadding(dp(14), bars.top + vPad, dp(14), vPad)
                    root.setPadding(bars.left, 0, bars.right, bars.bottom)
                } else {
                    root.setPadding(bars.left, bars.top, bars.right, bars.bottom)
                }
            }
            windowInsets
        }

        applySystemBarPolicy()
        applyKeepScreenOn()
        registerLandscapeStatusMonitors()
        refreshLandscapeStatusInfo()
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
        refreshLandscapeStatusInfo()
        if (this::rootFrame.isInitialized) {
            ViewCompat.requestApplyInsets(rootFrame)
        }
    }

    override fun onResume() {
        super.onResume()
        refreshLandscapeStatusInfo()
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
        unregisterLandscapeStatusMonitors()
        lanDiscovery.stop()
        super.onDestroy()
    }

    private fun registerLandscapeStatusMonitors() {
        if (!statusReceiversRegistered) {
            val filter = IntentFilter().apply {
                addAction(Intent.ACTION_TIME_TICK)
                addAction(Intent.ACTION_TIME_CHANGED)
                addAction(Intent.ACTION_TIMEZONE_CHANGED)
                addAction(Intent.ACTION_BATTERY_CHANGED)
            }
            registerReceiver(systemStatusReceiver, filter)
            statusReceiversRegistered = true
        }

        if (networkCallback == null) {
            val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            if (cm != null) {
                val cb = object : ConnectivityManager.NetworkCallback() {
                    override fun onAvailable(network: Network) {
                        runOnUiThread { updateRailNetwork() }
                    }

                    override fun onLost(network: Network) {
                        runOnUiThread { updateRailNetwork() }
                    }

                    override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
                        runOnUiThread { updateRailNetwork(networkCapabilities) }
                    }
                }
                try {
                    cm.registerDefaultNetworkCallback(cb)
                    networkCallback = cb
                } catch (_: Exception) {
                    // Ignore if network callback registration is restricted
                }
            }
        }
    }

    private fun unregisterLandscapeStatusMonitors() {
        if (statusReceiversRegistered) {
            try {
                unregisterReceiver(systemStatusReceiver)
            } catch (_: Exception) {
                // Ignore if already unregistered
            }
            statusReceiversRegistered = false
        }
        val cb = networkCallback
        if (cb != null) {
            try {
                val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
                cm?.unregisterNetworkCallback(cb)
            } catch (_: Exception) {
                // Ignore
            }
            networkCallback = null
        }
    }

    private fun refreshLandscapeStatusInfo() {
        updateRailTime()
        updateRailNetwork()
        val stickyBattery = try {
            registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        } catch (_: Exception) {
            null
        }
        updateRailBattery(stickyBattery)
    }

    private fun updateRailTime() {
        if (!this::railTimeLabel.isInitialized) return
        timeFormat.timeZone = TimeZone.getDefault()
        railTimeLabel.text = timeFormat.format(Date())
    }

    private fun updateRailNetwork(overrideCaps: NetworkCapabilities? = null) {
        if (!this::railNetLabel.isInitialized) return
        val caps = overrideCaps ?: try {
            val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            val active = cm?.activeNetwork
            if (active != null) cm.getNetworkCapabilities(active) else null
        } catch (_: Exception) {
            null
        }

        val (label, colorHex) = when {
            caps == null -> "无网" to "#D92D20"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "WiFi" to "#007AFF"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "流量" to "#1F8B4C"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "有线" to "#007AFF"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) -> "VPN" to "#6D28D9"
            else -> "在线" to "#3C3C43"
        }
        railNetLabel.text = label
        railNetLabel.setTextColor(Color.parseColor(colorHex))
    }

    private fun updateRailBattery(intent: Intent?) {
        if (!this::railBatteryLabel.isInitialized) return
        val level = intent?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
        val scale = intent?.getIntExtra(BatteryManager.EXTRA_SCALE, 100) ?: 100
        val status = intent?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
        if (level < 0 || scale <= 0) {
            railBatteryLabel.text = "--%"
            railBatteryLabel.setTextColor(Color.parseColor("#3C3C43"))
            return
        }
        val pct = (level * 100) / scale
        val charging = status == BatteryManager.BATTERY_STATUS_CHARGING ||
            status == BatteryManager.BATTERY_STATUS_FULL
        railBatteryLabel.text = if (charging) "⚡$pct%" else "$pct%"
        val colorHex = when {
            charging -> "#1F8B4C"
            pct <= 20 -> "#D92D20"
            else -> "#3C3C43"
        }
        railBatteryLabel.setTextColor(Color.parseColor(colorHex))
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
        if (this::rootFrame.isInitialized) {
            ViewCompat.requestApplyInsets(rootFrame)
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
        fun openAbout() {
            runOnUiThread { showAboutDialog() }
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
            text = "或使用 Alma Relay 远程中继（填写后自动组合地址）"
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
            hint = "中继连接码（从桌面端「远程中继」复制或扫码自动填入）"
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
            text = "扫码配对"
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
            .setNeutralButton("关于 / 更新") { _, _ ->
                showAboutDialog()
            }
            .setNegativeButton("取消", null)
            .create()

        btnScanQr.setOnClickListener {
            dialog.dismiss()
            launchQrScanner()
        }
        dialog.show()
    }

    private fun showAboutDialog() {
        val currentVersion = BuildConfig.VERSION_NAME
        val currentCode = BuildConfig.VERSION_CODE
        val buildDate = BuildConfig.BUILD_DATE
        val repoUrl = REPO_URL

        var latestTag = ""
        var apkDownloadUrl = ""
        var releaseHtmlUrl = "$REPO_URL/releases/latest"
        var isDestroyed = false

        val scroll = ScrollView(this)
        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(16), dp(20), dp(10))
        }
        scroll.addView(container)

        val headerRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }

        val titleView = TextView(this).apply {
            text = "TellMe"
            textSize = 20f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#1D1D1F"))
        }

        val versionPill = TextView(this).apply {
            text = "v$currentVersion"
            textSize = 11.5f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#0369A1"))
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#E0F2FE"))
                setStroke(dp(1), Color.parseColor("#BAE6FD"))
                cornerRadius = dp(99).toFloat()
            }
            setPadding(dp(8), dp(2), dp(8), dp(2))
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply {
                marginStart = dp(8)
            }
        }

        headerRow.addView(titleView)
        headerRow.addView(versionPill)

        val subView = TextView(this).apply {
            text = "跨平台多 AI 工具会话进度监控与通知聚合中心"
            textSize = 12.5f
            setTextColor(Color.parseColor("#6E6E73"))
            setPadding(0, dp(4), 0, dp(12))
        }

        val infoCard = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#F5F5F7"))
                setStroke(dp(1), Color.parseColor("#E5E5EA"))
                cornerRadius = dp(12).toFloat()
            }
            setPadding(dp(12), dp(10), dp(12), dp(10))
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply {
                bottomMargin = dp(12)
            }
        }

        fun makeInfoRow(label: String, value: String, isLink: Boolean = false, onClick: (() -> Unit)? = null): LinearLayout {
            return LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                setPadding(0, dp(3), 0, dp(3))
                val kView = TextView(this@MainActivity).apply {
                    text = label
                    textSize = 12.5f
                    setTextColor(Color.parseColor("#6E6E73"))
                    layoutParams = LinearLayout.LayoutParams(dp(72), ViewGroup.LayoutParams.WRAP_CONTENT)
                }
                val vView = TextView(this@MainActivity).apply {
                    text = value
                    textSize = 12.5f
                    setTextColor(Color.parseColor(if (isLink) "#007AFF" else "#1D1D1F"))
                    layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
                    if (onClick != null) {
                        setOnClickListener { onClick() }
                    }
                }
                addView(kView)
                addView(vView)
            }
        }

        infoCard.addView(makeInfoRow("当前版本", "v$currentVersion (Build $currentCode)"))
        infoCard.addView(makeInfoRow("构建时间", buildDate))
        infoCard.addView(makeInfoRow("GitHub", "github.com/Minggle/tellme", isLink = true) {
            openExternalUrl(repoUrl)
        })

        val configCard = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#FFFFFF"))
                setStroke(dp(1), Color.parseColor("#E5E5EA"))
                cornerRadius = dp(12).toFloat()
            }
            setPadding(dp(12), dp(10), dp(12), dp(10))
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply {
                bottomMargin = dp(10)
            }
        }

        val proxyLabel = TextView(this).apply {
            text = "代理地址（可选，支持 http / https / socks5）"
            textSize = 11.5f
            setTextColor(Color.parseColor("#6E6E73"))
        }
        val proxyInput = EditText(this).apply {
            setText(prefs.updateProxyUrl)
            hint = "http://127.0.0.1:7890 或 socks5://127.0.0.1:1080"
            textSize = 12.5f
            isSingleLine = true
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
        }
        val tokenLabel = TextView(this).apply {
            text = "GitHub Key（可选，提升 API 限额）"
            textSize = 11.5f
            setTextColor(Color.parseColor("#6E6E73"))
            setPadding(0, dp(6), 0, 0)
        }
        val tokenInput = EditText(this).apply {
            setText(prefs.updateGithubToken)
            hint = "ghp_... / github_pat_..."
            textSize = 12.5f
            isSingleLine = true
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
        }
        configCard.addView(proxyLabel)
        configCard.addView(proxyInput)
        configCard.addView(tokenLabel)
        configCard.addView(tokenInput)

        val updateCard = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#FFFFFF"))
                setStroke(dp(1), Color.parseColor("#E5E5EA"))
                cornerRadius = dp(12).toFloat()
            }
            setPadding(dp(12), dp(10), dp(12), dp(10))
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply {
                bottomMargin = dp(10)
            }
        }

        val statusView = TextView(this).apply {
            text = "正在自动检查 GitHub 最新版本…"
            textSize = 12.5f
            setTextColor(Color.parseColor("#6E6E73"))
        }

        val releaseNotesView = TextView(this).apply {
            text = ""
            textSize = 12f
            setTextColor(Color.parseColor("#48484A"))
            setPadding(0, dp(6), 0, 0)
            visibility = View.GONE
        }

        val progressBar = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 100
            progress = 0
            visibility = View.GONE
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply {
                topMargin = dp(8)
            }
        }

        updateCard.addView(statusView)
        updateCard.addView(releaseNotesView)
        updateCard.addView(progressBar)

        fun makeActionBtn(label: String, bgHex: String, fgHex: String): Button {
            return Button(this).apply {
                text = label
                textSize = 12.5f
                isAllCaps = false
                minHeight = 0
                minimumHeight = 0
                stateListAnimator = null
                setTextColor(Color.parseColor(fgHex))
                background = GradientDrawable().apply {
                    setColor(Color.parseColor(bgHex))
                    cornerRadius = dp(10).toFloat()
                }
                setPadding(dp(12), dp(8), dp(12), dp(8))
            }
        }

        val btnRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }

        val btnInstall = makeActionBtn("下载并安装", "#007AFF", "#FFFFFF").apply {
            isEnabled = false
            alpha = 0.5f
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }

        val btnCheck = makeActionBtn("重新检查", "#F2F2F7", "#1D1D1F").apply {
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply {
                marginStart = dp(8)
            }
        }

        val btnBrowser = makeActionBtn("浏览器打开", "#F2F2F7", "#007AFF").apply {
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply {
                marginStart = dp(8)
            }
        }

        btnRow.addView(btnInstall)
        btnRow.addView(btnCheck)
        btnRow.addView(btnBrowser)

        container.addView(headerRow)
        container.addView(subView)
        container.addView(infoCard)
        container.addView(configCard)
        container.addView(updateCard)
        container.addView(btnRow)

        fun setInstallBtnState(enabled: Boolean, label: String? = null) {
            if (label != null) btnInstall.text = label
            btnInstall.isEnabled = enabled
            btnInstall.alpha = if (enabled) 1f else 0.5f
        }

        fun runUpdateCheck() {
            val proxyUrl = proxyInput.text?.toString()?.trim().orEmpty()
            val githubToken = tokenInput.text?.toString()?.trim().orEmpty()
            prefs.updateProxyUrl = proxyUrl
            prefs.updateGithubToken = githubToken

            btnCheck.isEnabled = false
            setInstallBtnState(false)
            progressBar.visibility = View.GONE
            releaseNotesView.visibility = View.GONE
            statusView.setTextColor(Color.parseColor("#6E6E73"))
            statusView.text = if (proxyUrl.isEmpty()) {
                "正在连接 GitHub 检查最新版本…"
            } else {
                "正在通过代理连接 GitHub 检查最新版本…"
            }

            Thread {
                try {
                    val client = buildUpdateHttpClient(proxyUrl)
                    val reqBuilder = Request.Builder()
                        .url(LATEST_RELEASE_API)
                        .header("User-Agent", "TellMe-Android/$currentVersion")
                        .header("Accept", "application/vnd.github+json")
                    if (githubToken.isNotEmpty()) {
                        reqBuilder.header("Authorization", "Bearer $githubToken")
                    }
                    val bodyStr = client.newCall(reqBuilder.build()).execute().use { resp ->
                        if (!resp.isSuccessful) {
                            if (resp.code == 403 || resp.code == 429) {
                                throw IllegalStateException("GitHub API 限流 (HTTP ${resp.code})，建议填写 GitHub Key")
                            }
                            if (resp.code == 401) {
                                throw IllegalStateException("GitHub Key 无效或已过期 (HTTP 401)")
                            }
                            throw IllegalStateException("GitHub API 返回 HTTP ${resp.code}")
                        }
                        resp.body?.string().orEmpty()
                    }
                    val obj = JSONObject(bodyStr)
                    val tag = obj.optString("tag_name", "").trim()
                    val htmlUrl = obj.optString("html_url", "").trim().ifEmpty { "$REPO_URL/releases/latest" }
                    val publishedText = formatIsoDate(obj.optString("published_at", ""))
                    val rawNotes = obj.optString("body", "").trim()
                    val conciseNotes = rawNotes
                        .lines()
                        .map { it.trim() }
                        .filter { it.isNotEmpty() && !it.startsWith("## ") }
                        .take(5)
                        .joinToString("\n")

                    var foundApk = ""
                    var fallbackApk = ""
                    val assets = obj.optJSONArray("assets")
                    if (assets != null) {
                        for (i in 0 until assets.length()) {
                            val asset = assets.optJSONObject(i) ?: continue
                            val name = asset.optString("name", "").lowercase(Locale.US)
                            val dl = asset.optString("browser_download_url", "").trim()
                            if (dl.isEmpty() || !name.endsWith(".apk")) continue
                            if (name.startsWith("tellme-android")) {
                                foundApk = dl
                                break
                            }
                            if (fallbackApk.isEmpty()) {
                                fallbackApk = dl
                            }
                        }
                    }
                    val resolvedApk = foundApk.ifEmpty { fallbackApk }

                    runOnUiThread {
                        if (isDestroyed) return@runOnUiThread
                        latestTag = tag
                        releaseHtmlUrl = htmlUrl
                        apkDownloadUrl = resolvedApk
                        btnCheck.isEnabled = true

                        if (conciseNotes.isNotEmpty()) {
                            releaseNotesView.text = conciseNotes
                            releaseNotesView.visibility = View.VISIBLE
                        }

                        if (tag.isEmpty()) {
                            statusView.setTextColor(Color.parseColor("#D97706"))
                            statusView.text = "未获取到有效版本号，可点击「浏览器打开」查看。"
                            setInstallBtnState(true, "打开发布页")
                        } else if (compareSemVer(tag, currentVersion) > 0) {
                            statusView.setTextColor(Color.parseColor("#1F8B4C"))
                            statusView.text = if (resolvedApk.isNotEmpty()) {
                                "发现新版本 $tag（$publishedText）"
                            } else {
                                "发现新版本 $tag（$publishedText），APK 正在构建中，可稍后重试。"
                            }
                            setInstallBtnState(true, if (resolvedApk.isNotEmpty()) "下载并安装 $tag" else "打开发布页")
                        } else {
                            statusView.setTextColor(Color.parseColor("#007AFF"))
                            statusView.text = "当前已是最新版本（$tag · $publishedText）"
                            setInstallBtnState(true, if (resolvedApk.isNotEmpty()) "重新下载安装" else "打开发布页")
                        }
                    }
                } catch (e: Exception) {
                    runOnUiThread {
                        if (isDestroyed) return@runOnUiThread
                        btnCheck.isEnabled = true
                        statusView.setTextColor(Color.parseColor("#DC2626"))
                        statusView.text = "检查更新失败：${e.message ?: e.javaClass.simpleName}（可点击「浏览器打开」）"
                    }
                }
            }.start()
        }

        btnCheck.setOnClickListener { runUpdateCheck() }
        btnBrowser.setOnClickListener { openExternalUrl(releaseHtmlUrl) }

        btnInstall.setOnClickListener {
            val proxyUrl = proxyInput.text?.toString()?.trim().orEmpty()
            val githubToken = tokenInput.text?.toString()?.trim().orEmpty()
            prefs.updateProxyUrl = proxyUrl
            prefs.updateGithubToken = githubToken

            val dlUrl = apkDownloadUrl
            if (dlUrl.isEmpty()) {
                openExternalUrl(releaseHtmlUrl)
                return@setOnClickListener
            }

            btnCheck.isEnabled = false
            setInstallBtnState(false, "下载中…")
            progressBar.visibility = View.VISIBLE
            progressBar.isIndeterminate = true
            statusView.setTextColor(Color.parseColor("#007AFF"))
            statusView.text = if (proxyUrl.isEmpty()) {
                "正在下载 TellMe-Android${if (latestTag.isNotEmpty()) "-$latestTag" else ""}.apk…"
            } else {
                "正在通过代理下载 TellMe-Android${if (latestTag.isNotEmpty()) "-$latestTag" else ""}.apk…"
            }

            Thread {
                try {
                    val client = buildUpdateHttpClient(proxyUrl)
                    val req = Request.Builder()
                        .url(dlUrl)
                        .header("User-Agent", "TellMe-Android/$currentVersion")
                        .build()
                    val updatesDir = File(cacheDir, "updates").apply { mkdirs() }
                    val apkFile = File(updatesDir, "TellMe-Android-latest.apk")

                    client.newCall(req).execute().use { resp ->
                        if (!resp.isSuccessful) {
                            throw IllegalStateException("下载失败 (HTTP ${resp.code})")
                        }
                        val body = resp.body ?: throw IllegalStateException("响应内容为空")
                        val totalBytes = body.contentLength()
                        val input = body.byteStream()
                        FileOutputStream(apkFile).use { output ->
                            val buf = ByteArray(8192)
                            var downloaded = 0L
                            var lastPct = -1
                            while (true) {
                                val read = input.read(buf)
                                if (read == -1) break
                                output.write(buf, 0, read)
                                downloaded += read
                                if (totalBytes > 0) {
                                    val pct = ((downloaded * 100) / totalBytes).toInt().coerceIn(0, 100)
                                    if (pct != lastPct) {
                                        lastPct = pct
                                        val doneMb = String.format(Locale.US, "%.1f", downloaded / 1048576.0)
                                        val totalMb = String.format(Locale.US, "%.1f", totalBytes / 1048576.0)
                                        runOnUiThread {
                                            if (isDestroyed) return@runOnUiThread
                                            progressBar.isIndeterminate = false
                                            progressBar.progress = pct
                                            statusView.text = "正在下载更新包… $pct% ($doneMb / $totalMb MB)"
                                        }
                                    }
                                }
                            }
                            output.flush()
                        }
                    }

                    runOnUiThread {
                        if (isDestroyed) return@runOnUiThread
                        progressBar.isIndeterminate = false
                        progressBar.progress = 100
                        statusView.setTextColor(Color.parseColor("#1F8B4C"))
                        statusView.text = "下载完成，正在拉起系统安装界面…"
                        btnCheck.isEnabled = true
                        setInstallBtnState(true, "重新安装")
                        installDownloadedApk(apkFile)
                    }
                } catch (e: Exception) {
                    runOnUiThread {
                        if (isDestroyed) return@runOnUiThread
                        progressBar.visibility = View.GONE
                        btnCheck.isEnabled = true
                        setInstallBtnState(true, "重试下载")
                        statusView.setTextColor(Color.parseColor("#DC2626"))
                        statusView.text = "下载更新失败：${e.message ?: e.javaClass.simpleName}（可点「浏览器打开」手动下载）"
                    }
                }
            }.start()
        }

        val dialog = AlertDialog.Builder(this)
            .setTitle("关于 TellMe")
            .setView(scroll)
            .setNegativeButton("关闭", null)
            .create()
        dialog.setOnDismissListener { isDestroyed = true }
        dialog.show()

        // Automatically check for updates when the About dialog opens
        runUpdateCheck()
    }

    private fun installDownloadedApk(apkFile: File) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !packageManager.canRequestPackageInstalls()) {
            pendingInstallApkFile = apkFile
            Toast.makeText(this, "请先允许 TellMe 安装未知应用，授权后将自动继续安装", Toast.LENGTH_LONG).show()
            val intent = Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:$packageName")
            )
            unknownSourcesLauncher.launch(intent)
            return
        }
        launchApkInstaller(apkFile)
    }

    private fun launchApkInstaller(apkFile: File) {
        try {
            val contentUri = FileProvider.getUriForFile(
                this,
                "$packageName.fileprovider",
                apkFile
            )
            val installIntent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(contentUri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            startActivity(installIntent)
        } catch (e: Exception) {
            Toast.makeText(this, "无法启动安装器：${e.message ?: e.javaClass.simpleName}", Toast.LENGTH_LONG).show()
        }
    }

    private fun isExternalNavigationUrl(uri: Uri): Boolean {
        val scheme = uri.scheme?.lowercase(Locale.US).orEmpty()
        if (scheme != "http" && scheme != "https") return true
        val targetHost = uri.host?.lowercase(Locale.US).orEmpty()
        val pathLower = uri.path?.lowercase(Locale.US).orEmpty()
        if (
            targetHost == "github.com" ||
            targetHost.endsWith(".github.com") ||
            targetHost.endsWith(".githubusercontent.com") ||
            pathLower.endsWith(".apk")
        ) {
            return true
        }
        val configuredHost = try {
            Uri.parse(prefs.hubUrl).host?.lowercase(Locale.US).orEmpty()
        } catch (_: Exception) {
            ""
        }
        return configuredHost.isNotEmpty() && targetHost.isNotEmpty() && targetHost != configuredHost
    }

    private fun handleExternalOrAboutUrl(url: String) {
        val lower = url.lowercase(Locale.US)
        if (lower.startsWith("$REPO_URL/releases".lowercase(Locale.US)) && !lower.endsWith(".apk")) {
            showAboutDialog()
            return
        }
        openExternalUrl(url)
    }

    private fun openExternalUrl(url: String) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
        } catch (_: Exception) {
            Toast.makeText(this, "无法打开链接：$url", Toast.LENGTH_SHORT).show()
        }
    }

    private fun compareSemVer(a: String, b: String): Int {
        fun parse(raw: String): IntArray {
            var s = raw.trim()
            if (s.startsWith("v") || s.startsWith("V")) s = s.substring(1)
            val dash = s.indexOf('-')
            if (dash >= 0) s = s.substring(0, dash)
            val parts = s.split('.').map { it.toIntOrNull() ?: 0 }
            return intArrayOf(
                parts.getOrElse(0) { 0 },
                parts.getOrElse(1) { 0 },
                parts.getOrElse(2) { 0 }
            )
        }
        val pa = parse(a)
        val pb = parse(b)
        for (i in 0 until 3) {
            if (pa[i] != pb[i]) return if (pa[i] < pb[i]) -1 else 1
        }
        return 0
    }

    private fun formatIsoDate(raw: String): String {
        if (raw.isBlank()) return "未知时间"
        return try {
            val parser = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US).apply {
                timeZone = TimeZone.getTimeZone("UTC")
            }
            val date = parser.parse(raw.trim()) ?: return raw
            val out = SimpleDateFormat("yyyy-MM-dd HH:mm", Locale.getDefault())
            out.format(date)
        } catch (_: Exception) {
            raw
        }
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    companion object {
        private const val REPO_URL = "https://github.com/Minggle/tellme"
        private const val LATEST_RELEASE_API = "https://api.github.com/repos/Minggle/tellme/releases/latest"
    }
}
