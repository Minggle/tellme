import AppKit
import Foundation
import QuartzCore
import ServiceManagement
import UserNotifications
import WebKit

// MARK: - Models & Config

struct TellMeConfig: Sendable {
    let hubUrl: String
    let token: String

    static func load() -> TellMeConfig {
        let env = ProcessInfo.processInfo.environment
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let dataDir = (env["TELLME_DATA_DIR"]?.isEmpty == false)
            ? env["TELLME_DATA_DIR"]!
            : (home as NSString).appendingPathComponent(".tellme")
        let configPath = (env["TELLME_CONFIG_PATH"]?.isEmpty == false)
            ? env["TELLME_CONFIG_PATH"]!
            : (dataDir as NSString).appendingPathComponent("config.json")

        var hubUrl = "http://127.0.0.1:3789"
        var token = ""

        if let data = FileManager.default.contents(atPath: configPath),
           let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            if let fileUrl = json["hubUrl"] as? String, !fileUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                hubUrl = fileUrl.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            if let fileToken = json["token"] as? String {
                token = fileToken.trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }

        if let envUrl = env["TELLME_URL"] ?? env["TELLME_HUB_URL"],
           !envUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            hubUrl = envUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if let envToken = env["TELLME_TOKEN"] {
            token = envToken.trimmingCharacters(in: .whitespacesAndNewlines)
        }

        while hubUrl.hasSuffix("/") {
            hubUrl.removeLast()
        }

        return TellMeConfig(hubUrl: hubUrl, token: token)
    }

    func url(path: String, queryItems: [URLQueryItem] = []) -> URL? {
        guard var components = URLComponents(string: hubUrl + path) else {
            return nil
        }
        var items = components.queryItems ?? []
        items.append(contentsOf: queryItems)
        if !token.isEmpty {
            items.append(URLQueryItem(name: "token", value: token))
        }
        components.queryItems = items.isEmpty ? nil : items
        return components.url
    }

    func authorizedRequest(url: URL, method: String = "GET", jsonBody: [String: Any]? = nil) -> URLRequest {
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.timeoutInterval = 15
        if !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            request.setValue(token, forHTTPHeaderField: "X-TellMe-Token")
        }
        if let jsonBody, let data = try? JSONSerialization.data(withJSONObject: jsonBody) {
            request.httpBody = data
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        return request
    }
}

struct StatusCounts: Sendable {
    var waitingInput: Int = 0
    var completedUnread: Int = 0
    var errorUnread: Int = 0
    var running: Int = 0
    var readIdle: Int = 0

    static func from(dict: [String: Any]?) -> StatusCounts {
        guard let dict else { return StatusCounts() }
        return StatusCounts(
            waitingInput: Self.intValue(dict["waiting_input"] ?? dict["waitingInput"]),
            completedUnread: Self.intValue(dict["completed_unread"] ?? dict["completedUnread"]),
            errorUnread: Self.intValue(dict["error_unread"] ?? dict["errorUnread"]),
            running: Self.intValue(dict["running"]),
            readIdle: Self.intValue(dict["read_idle"] ?? dict["readIdle"])
        )
    }

    private static func intValue(_ raw: Any?) -> Int {
        if let n = raw as? Int { return max(0, n) }
        if let n = raw as? NSNumber { return max(0, n.intValue) }
        return 0
    }

    var menuBarTitle: String {
        "🟡\(waitingInput) 🟢\(completedUnread) 🔴\(errorUnread) 🔵\(running)"
    }
}

// MARK: - Tracking Helpers

@MainActor
final class HoverTarget: NSObject {
    var onEnter: (() -> Void)?
    var onExit: (() -> Void)?

    @objc func mouseEntered(with event: NSEvent) {
        onEnter?()
    }

    @objc func mouseExited(with event: NSEvent) {
        onExit?()
    }
}

@MainActor
final class PopoverViewController: NSViewController, WKNavigationDelegate {
    private var webView: WKWebView!
    private var trackingArea: NSTrackingArea?
    private var currentURL: URL?
    private var loadedURL: URL?

    var onMouseEnter: (() -> Void)?
    var onMouseExit: (() -> Void)?
    var onRequestClose: (() -> Void)?

    override func loadView() {
        let container = NSView(frame: NSRect(x: 0, y: 0, width: 420, height: 660))
        container.wantsLayer = true
        container.layer?.backgroundColor = NSColor(red: 0.961, green: 0.961, blue: 0.969, alpha: 1.0).cgColor

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        let userContent = WKUserContentController()
        userContent.add(BridgeMessageHandler { [weak self] message in
            if let dict = message.body as? [String: Any], (dict["action"] as? String) == "closePopover" {
                self?.onRequestClose?()
            } else if let str = message.body as? String, str == "closePopover" {
                self?.onRequestClose?()
            }
        }, name: "tellme")
        config.userContentController = userContent
        let web = WKWebView(frame: container.bounds, configuration: config)
        web.autoresizingMask = [.width, .height]
        web.navigationDelegate = self
        web.setValue(false, forKey: "drawsBackground")
        container.addSubview(web)

        self.webView = web
        self.view = container
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        installTrackingArea()
        let cacheTypes: Set<String> = [
            WKWebsiteDataTypeDiskCache,
            WKWebsiteDataTypeMemoryCache,
            WKWebsiteDataTypeServiceWorkerRegistrations
        ]
        WKWebsiteDataStore.default().removeData(ofTypes: cacheTypes, modifiedSince: .distantPast) { [weak self] in
            Task { @MainActor [weak self] in
                guard let self, let url = self.currentURL else { return }
                self.load(url: url, forceReload: true)
            }
        }
    }

    private func installTrackingArea() {
        if let existing = trackingArea {
            view.removeTrackingArea(existing)
        }
        let area = NSTrackingArea(
            rect: .zero,
            options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        view.addTrackingArea(area)
        trackingArea = area
    }

    @objc override func mouseEntered(with event: NSEvent) {
        onMouseEnter?()
    }

    @objc override func mouseExited(with event: NSEvent) {
        onMouseExit?()
    }

    func load(url: URL, forceReload: Bool = false) {
        currentURL = url
        guard isViewLoaded else { return }
        if forceReload || loadedURL == nil || loadedURL != url {
            loadedURL = url
            var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 15)
            req.cachePolicy = .reloadIgnoringLocalAndRemoteCacheData
            webView.load(req)
        }
    }
}

// MARK: - AppDelegate

@main
@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSPopoverDelegate, UNUserNotificationCenterDelegate {
    private var config = TellMeConfig.load()
    private var statusItem: NSStatusItem!
    private var popover: NSPopover!
    private var popoverController: PopoverViewController!

    private let buttonHoverTarget = HoverTarget()
    private var buttonTrackingArea: NSTrackingArea?

    private var openHoverTimer: Timer?
    private var closeHoverTimer: Timer?
    private var outsideClickMonitor: Any?

    private var isPinned = false
    private var isMuted = false
    private var counts = StatusCounts()
    private var sseConnected = false
    private var sseTask: Task<Void, Never>?

    private var notificationsAuthorized = false
    private var managedHubProcess: Process?

    static func main() {
        let app = NSApplication.shared
        let delegate = AppDelegate()
        app.delegate = delegate
        app.run()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)

        ensureBundledHubIfNeeded()
        ensureBundledAdaptersIfNeeded()
        setupNotifications()
        setupPopover()
        setupStatusItem()
        startSSE()
    }

    func applicationWillTerminate(_ notification: Notification) {
        sseTask?.cancel()
        openHoverTimer?.invalidate()
        closeHoverTimer?.invalidate()
        removeOutsideClickMonitor()
        if let proc = managedHubProcess, proc.isRunning {
            proc.terminate()
        }
        stopBundledHubProcesses(includeLegacy: false)
    }

    private func currentBundleVersion() -> String {
        return (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }

    private func fetchLocalHubHealthVersion(healthURL: URL) async -> (reachable: Bool, version: String) {
        var req = URLRequest(url: healthURL)
        req.timeoutInterval = 1.0
        guard let (data, resp) = try? await URLSession.shared.data(for: req),
              let http = resp as? HTTPURLResponse,
              (200...299).contains(http.statusCode) else {
            return (false, "")
        }
        if let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let ver = json["version"] as? String {
            return (true, ver.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        return (true, "")
    }

    private func stopBundledHubProcesses(includeLegacy: Bool) {
        if let proc = managedHubProcess, proc.isRunning {
            proc.terminate()
        }
        managedHubProcess = nil

        var patterns: [String] = []
        if let resourceDir = Bundle.main.resourcePath {
            let ownServer = (resourceDir as NSString).appendingPathComponent("hub/src/server.mjs")
            patterns.append(ownServer)
        }
        if includeLegacy {
            patterns.append("TellMe.app/Contents/Resources/hub/src/server.mjs")
        }

        for pattern in patterns {
            let pkill = Process()
            pkill.executableURL = URL(fileURLWithPath: "/usr/bin/pkill")
            pkill.arguments = ["-f", pattern]
            pkill.standardOutput = FileHandle.nullDevice
            pkill.standardError = FileHandle.nullDevice
            try? pkill.run()
            pkill.waitUntilExit()
        }
    }

    private func ensureBundledHubIfNeeded() {
        guard let hubUrlObj = URL(string: config.hubUrl),
              let host = hubUrlObj.host?.lowercased(),
              (host == "127.0.0.1" || host == "localhost"),
              let resourceDir = Bundle.main.resourcePath else {
            return
        }
        let bundledServer = (resourceDir as NSString).appendingPathComponent("hub/src/server.mjs")
        guard FileManager.default.fileExists(atPath: bundledServer) else {
            return
        }
        guard let healthURL = config.url(path: "/api/health") else { return }
        let expectedVersion = currentBundleVersion()

        Task { @MainActor [weak self] in
            guard let self else { return }
            let health = await self.fetchLocalHubHealthVersion(healthURL: healthURL)
            if health.reachable {
                if expectedVersion.isEmpty || health.version == expectedVersion {
                    return
                }
                // Running Hub version differs from this app bundle; replace old bundled Hub cleanly
                self.stopBundledHubProcesses(includeLegacy: true)
                for _ in 0..<12 {
                    try? await Task.sleep(nanoseconds: 200_000_000)
                    let check = await self.fetchLocalHubHealthVersion(healthURL: healthURL)
                    if !check.reachable {
                        break
                    }
                }
            }
            self.launchBundledHub(
                serverScript: bundledServer,
                workDir: (resourceDir as NSString).appendingPathComponent("hub")
            )
        }
    }

    private func launchBundledHub(serverScript: String, workDir: String) {
        guard let nodeBin = Self.findNodeBinary() else { return }
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: nodeBin)
        proc.arguments = [serverScript]
        proc.currentDirectoryURL = URL(fileURLWithPath: workDir)
        var env = ProcessInfo.processInfo.environment
        env["TELLME_PARENT_PID"] = "\(ProcessInfo.processInfo.processIdentifier)"
        env["TELLME_BUNDLE_PATH"] = Bundle.main.bundlePath
        proc.environment = env
        proc.standardOutput = FileHandle.nullDevice
        proc.standardError = FileHandle.nullDevice
        do {
            try proc.run()
            self.managedHubProcess = proc
        } catch {
            // Non-fatal; SSE loop retries automatically
        }
    }

    private func bundledInstallerScriptPath() -> String? {
        guard let resourceDir = Bundle.main.resourcePath else { return nil }
        let script = (resourceDir as NSString).appendingPathComponent("hub/adapters/install-adapters.mjs")
        return FileManager.default.fileExists(atPath: script) ? script : nil
    }

    private func isRunningFromEphemeralVolume() -> Bool {
        let bundlePath = Bundle.main.bundlePath
        return bundlePath.hasPrefix("/Volumes/") || bundlePath.contains("/AppTranslocation/")
    }

    private func adapterInstallMarkerPath() -> String {
        let env = ProcessInfo.processInfo.environment
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let dataDir = (env["TELLME_DATA_DIR"]?.isEmpty == false)
            ? env["TELLME_DATA_DIR"]!
            : (home as NSString).appendingPathComponent(".tellme")
        return (dataDir as NSString).appendingPathComponent("adapters-installed.json")
    }

    private func ensureBundledAdaptersIfNeeded() {
        guard let installerScript = bundledInstallerScriptPath() else { return }
        // Avoid writing hook paths pointing into a read-only mounted DMG or AppTranslocation temp dir.
        guard !isRunningFromEphemeralVolume() else { return }

        let currentVersion = (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "0.0.0"
        let currentBundlePath = Bundle.main.bundlePath
        let markerPath = adapterInstallMarkerPath()

        if let data = FileManager.default.contents(atPath: markerPath),
           let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           (json["version"] as? String) == currentVersion,
           (json["bundlePath"] as? String) == currentBundlePath {
            return
        }

        runBundledAdapterInstaller(
            installerScript: installerScript,
            markerPath: markerPath,
            version: currentVersion,
            bundlePath: currentBundlePath,
            notifyUser: false
        )
    }

    private func runBundledAdapterInstaller(
        installerScript: String,
        markerPath: String,
        version: String,
        bundlePath: String,
        notifyUser: Bool
    ) {
        guard let nodeBin = Self.findNodeBinary() else {
            if notifyUser {
                showLocalNotice(title: "TellMe", body: "未检测到 Node.js (>= 22)，无法安装 AI 工具适配器。")
            }
            return
        }
        let workDir = ((installerScript as NSString).deletingLastPathComponent as NSString).deletingLastPathComponent

        Task.detached(priority: .utility) {
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: nodeBin)
            proc.arguments = [installerScript]
            proc.currentDirectoryURL = URL(fileURLWithPath: workDir)
            proc.standardOutput = FileHandle.nullDevice
            proc.standardError = FileHandle.nullDevice

            var succeeded = false
            do {
                try proc.run()
                proc.waitUntilExit()
                succeeded = (proc.terminationStatus == 0)
            } catch {
                succeeded = false
            }

            if succeeded {
                let fm = FileManager.default
                let markerDir = (markerPath as NSString).deletingLastPathComponent
                try? fm.createDirectory(atPath: markerDir, withIntermediateDirectories: true)
                let payload: [String: Any] = [
                    "version": version,
                    "bundlePath": bundlePath,
                    "installedAt": ISO8601DateFormatter().string(from: Date())
                ]
                if let data = try? JSONSerialization.data(withJSONObject: payload, options: [.prettyPrinted]) {
                    try? data.write(to: URL(fileURLWithPath: markerPath), options: .atomic)
                }
            }

            if notifyUser {
                await MainActor.run { [weak self] in
                    self?.showLocalNotice(
                        title: "TellMe 适配器安装",
                        body: succeeded
                            ? "已自动配置 Claude / Antigravity / Codex / DSH 适配器。"
                            : "适配器安装失败，请检查 Node.js 环境或权限。"
                    )
                }
            }
        }
    }

    private func showLocalNotice(title: String, body: String) {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        let request = UNNotificationRequest(identifier: "tellme-notice-\(UUID().uuidString)", content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request)
    }

    private static func findNodeBinary() -> String? {
        let fm = FileManager.default
        let home = fm.homeDirectoryForCurrentUser.path
        var candidates: [String] = [
            "/opt/homebrew/bin/node",
            "/usr/local/bin/node"
        ]
        let nvmVersionsDir = (home as NSString).appendingPathComponent(".nvm/versions/node")
        if let versions = try? fm.contentsOfDirectory(atPath: nvmVersionsDir) {
            for v in versions.sorted().reversed() {
                candidates.insert((nvmVersionsDir as NSString).appendingPathComponent("\(v)/bin/node"), at: 0)
            }
        }
        if let envPath = ProcessInfo.processInfo.environment["PATH"] {
            for dir in envPath.split(separator: ":") {
                candidates.append((String(dir) as NSString).appendingPathComponent("node"))
            }
        }
        for path in candidates {
            if fm.isExecutableFile(atPath: path) {
                return path
            }
        }
        return nil
    }

    // MARK: - Setup

    private func setupNotifications() {
        guard Bundle.main.bundleIdentifier != nil else {
            notificationsAuthorized = false
            return
        }
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        Task { @MainActor [weak self] in
            guard let self else { return }
            let settings = await UNUserNotificationCenter.current().notificationSettings()
            let status = settings.authorizationStatus
            if status == .authorized || status == .provisional {
                self.notificationsAuthorized = true
            } else if status == .notDetermined {
                let granted = (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])) ?? false
                self.notificationsAuthorized = granted
            } else {
                self.notificationsAuthorized = false
            }
        }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .sound])
    }

    private func setupPopover() {
        let controller = PopoverViewController()
        controller.onMouseEnter = { [weak self] in
            self?.cancelCloseTimer()
        }
        controller.onMouseExit = { [weak self] in
            self?.scheduleCloseIfUnpinned()
        }
        controller.onRequestClose = { [weak self] in
            guard let self else { return }
            self.isPinned = false
            self.closePopover()
            self.updateStatusDisplay()
        }
        if let url = config.url(path: "/", queryItems: [URLQueryItem(name: "mode", value: "menubar")]) {
            controller.load(url: url)
        }
        self.popoverController = controller

        let pop = NSPopover()
        pop.contentSize = NSSize(width: 420, height: 660)
        pop.appearance = NSAppearance(named: .aqua)
        pop.behavior = .applicationDefined
        pop.animates = true
        pop.delegate = self
        pop.contentViewController = controller
        self.popover = pop
    }

    private func setupStatusItem() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        guard let button = statusItem.button else { return }

        button.title = "⚪"
        button.font = NSFont.monospacedDigitSystemFont(ofSize: 13, weight: .medium)
        button.target = self
        button.action = #selector(handleStatusBarClick(_:))
        button.sendAction(on: [.leftMouseUp, .rightMouseUp])

        buttonHoverTarget.onEnter = { [weak self] in
            self?.handleButtonMouseEnter()
        }
        buttonHoverTarget.onExit = { [weak self] in
            self?.handleButtonMouseExit()
        }

        let area = NSTrackingArea(
            rect: .zero,
            options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
            owner: buttonHoverTarget,
            userInfo: nil
        )
        button.addTrackingArea(area)
        buttonTrackingArea = area

        updateStatusDisplay()
    }

    // MARK: - Status UI

    private func updateStatusDisplay() {
        guard let button = statusItem.button else { return }
        let baseTitle = counts.menuBarTitle
        button.title = isMuted ? "\(baseTitle) (静音)" : baseTitle

        let pinText = isPinned ? "已钉住" : "悬停模式"
        let connText = sseConnected ? "已连接" : "重连中"
        button.toolTip = "TellMe (\(connText) · \(pinText)) — \(config.hubUrl)"
    }

    // MARK: - Hover & Click Interactions

    private func handleButtonMouseEnter() {
        cancelCloseTimer()
        guard !popover.isShown else { return }
        openHoverTimer?.invalidate()
        openHoverTimer = Timer.scheduledTimer(withTimeInterval: 0.20, repeats: false) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.showPopover()
            }
        }
    }

    private func handleButtonMouseExit() {
        openHoverTimer?.invalidate()
        openHoverTimer = nil
        scheduleCloseIfUnpinned()
    }

    private func cancelCloseTimer() {
        closeHoverTimer?.invalidate()
        closeHoverTimer = nil
    }

    private func scheduleCloseIfUnpinned() {
        guard !isPinned, popover.isShown else { return }
        closeHoverTimer?.invalidate()
        closeHoverTimer = Timer.scheduledTimer(withTimeInterval: 0.35, repeats: false) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, !self.isPinned else { return }
                self.closePopover()
            }
        }
    }

    private func installOutsideClickMonitor() {
        removeOutsideClickMonitor()
        outsideClickMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.popover.isShown else { return }
                self.isPinned = false
                self.closePopover()
                self.updateStatusDisplay()
            }
        }
    }

    private func removeOutsideClickMonitor() {
        if let monitor = outsideClickMonitor {
            NSEvent.removeMonitor(monitor)
            outsideClickMonitor = nil
        }
    }

    private func showPopover() {
        guard let button = statusItem.button else { return }
        openHoverTimer?.invalidate()
        openHoverTimer = nil
        cancelCloseTimer()

        if !popover.isShown {
            if let url = config.url(path: "/", queryItems: [URLQueryItem(name: "mode", value: "menubar")]) {
                popoverController.load(url: url)
            }
            popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
            installOutsideClickMonitor()
        }
    }

    private func closePopover() {
        cancelCloseTimer()
        removeOutsideClickMonitor()
        if popover.isShown {
            popover.performClose(nil)
        }
    }

    @objc private func handleStatusBarClick(_ sender: Any?) {
        guard let event = NSApp.currentEvent else {
            togglePin()
            return
        }
        if event.type == .rightMouseUp {
            showContextMenu()
        } else {
            togglePin()
        }
    }

    private func togglePin() {
        openHoverTimer?.invalidate()
        openHoverTimer = nil
        cancelCloseTimer()

        if !popover.isShown {
            isPinned = true
            showPopover()
        } else if !isPinned {
            isPinned = true
        } else {
            isPinned = false
            closePopover()
        }
        updateStatusDisplay()
    }

    private func showContextMenu() {
        let menu = NSMenu()

        let pinItem = NSMenuItem(
            title: isPinned ? "取消钉住弹窗" : "钉住弹窗",
            action: #selector(menuTogglePin),
            keyEquivalent: ""
        )
        pinItem.target = self
        menu.addItem(pinItem)

        let settingsItem = NSMenuItem(
            title: "设置…",
            action: #selector(menuOpenSettings),
            keyEquivalent: ","
        )
        settingsItem.target = self
        menu.addItem(settingsItem)

        let aboutItem = NSMenuItem(
            title: "关于 TellMe / 检查更新",
            action: #selector(menuOpenAbout),
            keyEquivalent: ""
        )
        aboutItem.target = self
        menu.addItem(aboutItem)

        menu.addItem(.separator())

        let quitItem = NSMenuItem(
            title: "退出 TellMe",
            action: #selector(menuQuit),
            keyEquivalent: "q"
        )
        quitItem.target = self
        menu.addItem(quitItem)

        statusItem.menu = menu
        statusItem.button?.performClick(nil)
        statusItem.menu = nil
    }

    private var aboutController: AboutWindowController?
    private var settingsController: SettingsWindowController?

    @objc private func menuOpenSettings() {
        if settingsController == nil {
            settingsController = SettingsWindowController(
                hasBundledInstaller: { [weak self] in self?.bundledInstallerScriptPath() != nil },
                isLaunchAtLogin: { [weak self] in self?.isLaunchAtLoginEnabled() ?? false },
                onToggleLaunchAtLogin: { [weak self] in self?.menuToggleLaunchAtLogin() },
                isMuted: { [weak self] in self?.isMuted ?? false },
                onToggleMute: { [weak self] in self?.menuToggleMute() },
                onRefresh: { [weak self] in self?.menuRefresh() },
                onOpenBrowser: { [weak self] in self?.menuOpenInBrowser() },
                onOpenPair: { [weak self] in self?.menuOpenPairTab() },
                onTestNotify: { [weak self] in self?.menuSendTestNotification() },
                onInstallAdapters: { [weak self] in self?.menuInstallAdapters() },
                onUninstall: { [weak self] in self?.menuUninstallTellMe() }
            )
        }
        settingsController?.show()
    }

    @objc private func menuOpenAbout() {
        if aboutController == nil {
            aboutController = AboutWindowController()
        }
        aboutController?.show()
    }

    @objc private func menuTogglePin() {
        togglePin()
    }

    @objc private func menuRefresh() {
        config = TellMeConfig.load()
        if let url = config.url(path: "/", queryItems: [URLQueryItem(name: "mode", value: "menubar")]) {
            popoverController.load(url: url, forceReload: true)
        }
        startSSE()
    }

    @objc private func menuOpenInBrowser() {
        if let url = config.url(path: "/") {
            NSWorkspace.shared.open(url)
        }
    }

    @objc private func menuToggleMute() {
        guard let url = config.url(path: "/api/mute") else { return }
        let targetMuted = !isMuted
        let req = config.authorizedRequest(url: url, method: "POST", jsonBody: ["muted": targetMuted])
        Task {
            do {
                let (data, _) = try await URLSession.shared.data(for: req)
                if let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                   let muted = json["muted"] as? Bool {
                    self.isMuted = muted
                    self.updateStatusDisplay()
                }
            } catch {
                // Silent resilience when Hub is unreachable
            }
        }
    }

    @objc private func menuQuit() {
        NSApp.terminate(nil)
    }

    @objc private func menuUninstallTellMe() {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = "确定要卸载 TellMe 吗？"
        alert.informativeText = "将同时停止 TellMe 菜单栏与内置 Hub 后台服务、移除开机启动项，并将应用程序移入废纸篓。\n（~/.tellme/ 中的配置与历史数据将被保留）"
        alert.addButton(withTitle: "取消")
        alert.addButton(withTitle: "卸载 TellMe")
        let response = alert.runModal()
        guard response == .alertSecondButtonReturn else { return }

        let bundlePath = Bundle.main.bundlePath
        let pid = ProcessInfo.processInfo.processIdentifier
        let uid = getuid()
        let script = """
        sleep 0.4
        kill -TERM "\(pid)" 2>/dev/null || true
        pkill -f "TellMe.app/Contents/Resources/hub/src/server.mjs" 2>/dev/null || true
        launchctl bootout "gui/\(uid)" "$HOME/Library/LaunchAgents/com.tellme.hub.plist" 2>/dev/null || true
        launchctl bootout "gui/\(uid)" "$HOME/Library/LaunchAgents/com.tellme.menubar.plist" 2>/dev/null || true
        rm -f "$HOME/Library/LaunchAgents/com.tellme.hub.plist" "$HOME/Library/LaunchAgents/com.tellme.menubar.plist" 2>/dev/null || true
        sleep 0.4
        if [ -d "$1" ]; then
          if command -v osascript >/dev/null 2>&1; then
            osascript -e 'on run argv' -e 'tell application "Finder" to delete POSIX file (item 1 of argv)' -e 'end run' "$1" >/dev/null 2>&1 || rm -rf "$1"
          else
            rm -rf "$1"
          fi
        fi
        """
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/bin/sh")
        task.arguments = ["-c", script, "tellme-uninstall", bundlePath]
        task.standardOutput = FileHandle.nullDevice
        task.standardError = FileHandle.nullDevice
        try? task.run()
        NSApp.terminate(nil)
    }

    @objc private func menuInstallAdapters() {
        guard let installerScript = bundledInstallerScriptPath() else { return }
        if isRunningFromEphemeralVolume() {
            showLocalNotice(title: "TellMe", body: "请先将 TellMe.app 拖入「应用程序」文件夹后再安装适配器。")
            return
        }
        let currentVersion = (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "0.0.0"
        runBundledAdapterInstaller(
            installerScript: installerScript,
            markerPath: adapterInstallMarkerPath(),
            version: currentVersion,
            bundlePath: Bundle.main.bundlePath,
            notifyUser: true
        )
    }

    private func fallbackLaunchAgentPlistPath() -> String {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        return (home as NSString).appendingPathComponent("Library/LaunchAgents/com.minggle.tellme.app.plist")
    }

    private func isLaunchAtLoginEnabled() -> Bool {
        if SMAppService.mainApp.status == .enabled {
            return true
        }
        return FileManager.default.fileExists(atPath: fallbackLaunchAgentPlistPath())
    }

    private func writeFallbackLaunchAgent() -> Bool {
        guard let execPath = Bundle.main.executablePath else { return false }
        let plistPath = fallbackLaunchAgentPlistPath()
        let dirPath = (plistPath as NSString).deletingLastPathComponent
        do {
            try FileManager.default.createDirectory(atPath: dirPath, withIntermediateDirectories: true)
            let plist: [String: Any] = [
                "Label": "com.minggle.tellme.app",
                "ProgramArguments": [execPath],
                "RunAtLoad": true,
                "KeepAlive": false
            ]
            let data = try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0)
            try data.write(to: URL(fileURLWithPath: plistPath), options: .atomic)
            return true
        } catch {
            return false
        }
    }

    private func removeFallbackLaunchAgent() {
        let plistPath = fallbackLaunchAgentPlistPath()
        if FileManager.default.fileExists(atPath: plistPath) {
            try? FileManager.default.removeItem(atPath: plistPath)
        }
    }

    @objc private func menuToggleLaunchAtLogin() {
        if isRunningFromEphemeralVolume() {
            showLocalNotice(title: "TellMe", body: "请先将 TellMe.app 拖入「应用程序」文件夹后再开启开机自启。")
            return
        }

        let currentlyEnabled = isLaunchAtLoginEnabled()
        if currentlyEnabled {
            try? SMAppService.mainApp.unregister()
            removeFallbackLaunchAgent()
            showLocalNotice(title: "TellMe", body: "已关闭开机自动启动。")
            return
        }

        do {
            try SMAppService.mainApp.register()
            removeFallbackLaunchAgent()
            let status = SMAppService.mainApp.status
            if status == .requiresApproval {
                SMAppService.openSystemSettingsLoginItems()
                showLocalNotice(title: "TellMe", body: "请在「系统设置 → 登录项」中允许 TellMe 开机自启。")
            } else {
                showLocalNotice(title: "TellMe", body: "已开启开机自动启动。")
            }
        } catch {
            if writeFallbackLaunchAgent() {
                showLocalNotice(title: "TellMe", body: "已开启开机自动启动（LaunchAgent）。")
            } else {
                showLocalNotice(title: "TellMe", body: "开启开机自启失败，请在「系统设置 → 通用 → 登录项」中手动添加。")
            }
        }
    }

    // MARK: - SSE Streaming & Backoff

    private func startSSE() {
        sseTask?.cancel()
        sseTask = Task { [weak self] in
            await self?.runSSELoop()
        }
    }

    private func runSSELoop() async {
        var backoffSeconds: Double = 1.0

        while !Task.isCancelled {
            config = TellMeConfig.load()
            guard let streamURL = config.url(
                path: "/api/stream",
                queryItems: [URLQueryItem(name: "client", value: "menubar")]
            ) else {
                try? await Task.sleep(nanoseconds: 5_000_000_000)
                continue
            }

            var request = config.authorizedRequest(url: streamURL)
            request.timeoutInterval = 60
            request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
            request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")

            do {
                let (bytes, response) = try await URLSession.shared.bytes(for: request)
                if let http = response as? HTTPURLResponse, http.statusCode >= 400 {
                    throw NSError(domain: "TellMeSSE", code: http.statusCode)
                }

                sseConnected = true
                backoffSeconds = 1.0
                updateStatusDisplay()

                var buffer = Data()
                var currentEvent = "message"
                var dataLines: [String] = []

                for try await byte in bytes {
                    if Task.isCancelled { break }
                    if byte == 0x0A { // '\n'
                        if buffer.last == 0x0D { // '\r'
                            buffer.removeLast()
                        }
                        let line = String(data: buffer, encoding: .utf8) ?? ""
                        buffer.removeAll(keepingCapacity: true)

                        if line.isEmpty {
                            if !dataLines.isEmpty {
                                let payload = dataLines.joined(separator: "\n")
                                handleSSEEvent(name: currentEvent, dataString: payload)
                            }
                            currentEvent = "message"
                            dataLines.removeAll(keepingCapacity: true)
                        } else if line.hasPrefix(":") {
                            // SSE comment / heartbeat
                        } else if line.hasPrefix("event:") {
                            currentEvent = line.dropFirst(6).trimmingCharacters(in: .whitespaces)
                        } else if line.hasPrefix("data:") {
                            var val = String(line.dropFirst(5))
                            if val.hasPrefix(" ") { val.removeFirst() }
                            dataLines.append(val)
                        }
                    } else {
                        buffer.append(byte)
                    }
                }
            } catch {
                // Fall through to backoff reconnect
            }

            if Task.isCancelled { break }
            sseConnected = false
            updateStatusDisplay()

            let ns = UInt64(backoffSeconds * 1_000_000_000)
            try? await Task.sleep(nanoseconds: ns)
            backoffSeconds = min(backoffSeconds * 2.0, 30.0)
        }
    }

    private func handleSSEEvent(name: String, dataString: String) {
        guard let data = dataString.data(using: .utf8),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return
        }

        switch name {
        case "snapshot", "state_change":
            if let countsDict = json["counts"] as? [String: Any] {
                counts = StatusCounts.from(dict: countsDict)
            }
            if let muted = json["muted"] as? Bool {
                isMuted = muted
            }
            updateStatusDisplay()
            reconcileActiveNotifications(from: json)

        case "session_upsert":
            if let countsDict = json["counts"] as? [String: Any] {
                counts = StatusCounts.from(dict: countsDict)
            }
            if let muted = json["muted"] as? Bool {
                isMuted = muted
            }
            updateStatusDisplay()

            if let session = json["session"] as? [String: Any] {
                let sessionId = (session["id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                let status = (session["status"] as? String) ?? ""
                let unread = (session["unread"] as? Bool) ?? false
                let shouldNotify = (json["shouldNotify"] as? Bool) ?? false

                if shouldNotify && !isMuted {
                    dispatchNotification(for: session)
                } else if !sessionId.isEmpty && shouldDismissNotification(status: status, unread: unread) {
                    dismissNotification(forSessionId: sessionId)
                }
            }

        case "mute_change":
            if let muted = json["muted"] as? Bool {
                isMuted = muted
                updateStatusDisplay()
            }

        default:
            break
        }
    }

    // MARK: - Native Notifications

    private func shouldDismissNotification(status: String, unread: Bool) -> Bool {
        if status == "running" || status == "idle" {
            return true
        }
        if (status == "completed" || status == "error") && !unread {
            return true
        }
        return false
    }

    private func dismissNotification(forSessionId sessionId: String) {
        FloatingToastManager.shared.dismiss(key: sessionId)
        if Bundle.main.bundleIdentifier != nil {
            let id = "tellme-session-\(sessionId)"
            UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [id])
            UNUserNotificationCenter.current().removePendingNotificationRequests(withIdentifiers: [id])
        }
    }

    private func reconcileActiveNotifications(from payload: [String: Any]) {
        let activeKeys = FloatingToastManager.shared.activeKeys().filter { !$0.hasPrefix("test-") }
        guard !activeKeys.isEmpty else { return }

        if counts.waitingInput == 0 && counts.completedUnread == 0 && counts.errorUnread == 0 {
            for key in activeKeys {
                dismissNotification(forSessionId: key)
            }
            return
        }

        if let sessions = payload["sessions"] as? [[String: Any]] {
            var sessionMap: [String: [String: Any]] = [:]
            for s in sessions {
                if let id = (s["id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !id.isEmpty {
                    sessionMap[id] = s
                }
            }
            for key in activeKeys {
                guard let session = sessionMap[key] else {
                    dismissNotification(forSessionId: key)
                    continue
                }
                let status = (session["status"] as? String) ?? ""
                let unread = (session["unread"] as? Bool) ?? false
                if shouldDismissNotification(status: status, unread: unread) {
                    dismissNotification(forSessionId: key)
                }
            }
        }
    }

    private func dispatchNotification(for session: [String: Any]) {
        let sessionId = (session["id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? UUID().uuidString
        let tool = (session["tool"] as? String) ?? "AI"
        let status = (session["status"] as? String) ?? ""
        let rawTitle = (session["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let cwd = (session["cwd"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let summary = (session["summary"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let host = (session["host"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

        let sessionTitle = Self.formatProjectSessionTitle(rawTitle: rawTitle, cwd: cwd)

        let statusLabel: String
        switch status {
        case "waiting_input":
            statusLabel = "等待确认"
        case "error":
            statusLabel = "执行异常"
        default:
            statusLabel = "任务完成"
        }

        let toolLabel = Self.displayToolName(tool)
        let localHost = ProcessInfo.processInfo.hostName
        let isRemoteHost = !host.isEmpty && host.lowercased() != localHost.lowercased()
        let title = isRemoteHost ? "\(toolLabel) · \(statusLabel) [\(host)]" : "\(toolLabel) · \(statusLabel)"
        let subtitle = sessionTitle.isEmpty ? (isRemoteHost ? host : toolLabel) : sessionTitle
        let body = summary.isEmpty ? "点击卡片打开面板或点 ✕ 关闭" : summary

        // Always show a stacked non-activating floating banner at top-right (never overwrites other sessions)
        FloatingToastManager.shared.show(
            key: sessionId,
            status: status,
            title: title,
            subtitle: subtitle,
            body: body
        ) { [weak self] in
            Task { @MainActor in
                self?.isPinned = true
                self?.showPopover()
            }
        }

        if notificationsAuthorized, Bundle.main.bundleIdentifier != nil {
            let content = UNMutableNotificationContent()
            content.title = title
            if !subtitle.isEmpty {
                content.subtitle = subtitle
            }
            content.body = body
            content.sound = .default

            let request = UNNotificationRequest(
                identifier: "tellme-session-\(sessionId)",
                content: content,
                trigger: nil
            )
            UNUserNotificationCenter.current().add(request, withCompletionHandler: nil)
        }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        Task { @MainActor [weak self] in
            self?.isPinned = true
            self?.showPopover()
        }
        completionHandler()
    }

    private static func formatProjectSessionTitle(rawTitle: String, cwd: String) -> String {
        let project = cwd.isEmpty ? "" : URL(fileURLWithPath: cwd).lastPathComponent
        if project.isEmpty { return rawTitle }
        if rawTitle.hasPrefix("【") { return rawTitle }
        if rawTitle.isEmpty || rawTitle.lowercased() == project.lowercased() {
            return "【\(project)】新会话"
        }
        return "【\(project)】\(rawTitle)"
    }

    private static func displayToolName(_ tool: String) -> String {
        switch tool {
        case "claude": return "Claude Code"
        case "antigravity": return "Antigravity"
        case "agy": return "agy CLI"
        case "codex": return "Codex"
        case "deepseek_harness": return "DeepSeek Harness"
        case "chatgpt": return "ChatGPT"
        case "kimi_code": return "Kimi Code"
        case "opencode": return "OpenCode"
        default: return tool
        }
    }

    @objc private func menuOpenPairTab() {
        isPinned = true
        if let pairUrl = config.url(path: "/", queryItems: [
            URLQueryItem(name: "mode", value: "menubar"),
            URLQueryItem(name: "tab", value: "pair")
        ]) {
            popoverController.load(url: pairUrl, forceReload: true)
        }
        showPopover()
    }

    @objc private func menuSendTestNotification() {
        dispatchNotification(for: [
            "id": "test-\(UUID().uuidString)",
            "tool": "antigravity",
            "status": "completed",
            "cwd": "/Volumes/Data-SSD/coding-space/tellme",
            "title": "测试多卡堆叠通知",
            "summary": "多条通知会从右上角依次堆叠，互不挤掉，点 ✕ 手工关闭"
        ])
    }
}

// MARK: - Stacked Non-Activating Top-Right Floating Notification Banners

@MainActor
final class FloatingToastManager {
    static let shared = FloatingToastManager()

    private struct ToastItem {
        let key: String
        let panel: NSPanel
    }

    private var items: [ToastItem] = []
    private let cardWidth: CGFloat = 356
    private let cardHeight: CGFloat = 92
    private let cardGap: CGFloat = 10
    private let maxVisibleCards = 6

    private init() {}

    func show(key: String, status: String, title: String, subtitle: String, body: String, onClick: @escaping () -> Void) {
        // Replace existing card for the same session key without disturbing other sessions
        if let existingIdx = items.firstIndex(where: { $0.key == key }) {
            let old = items.remove(at: existingIdx)
            old.panel.orderOut(nil)
        }

        // Keep stack bounded to maxVisibleCards (drop oldest at bottom if exceeded)
        while items.count >= maxVisibleCards {
            let dropped = items.removeLast()
            dropped.panel.orderOut(nil)
        }

        let accentColor: NSColor
        switch status {
        case "waiting_input":
            accentColor = NSColor(calibratedRed: 0.851, green: 0.467, blue: 0.024, alpha: 1.0) // #D97706
        case "error":
            accentColor = NSColor(calibratedRed: 0.851, green: 0.176, blue: 0.125, alpha: 1.0) // #D92D20
        case "running":
            accentColor = NSColor(calibratedRed: 0.000, green: 0.478, blue: 1.000, alpha: 1.0) // #007AFF
        default:
            accentColor = NSColor(calibratedRed: 0.122, green: 0.545, blue: 0.298, alpha: 1.0) // #1F8B4C
        }

        let panel = NSPanel(
            contentRect: NSRect(x: 0, y: 0, width: cardWidth, height: cardHeight),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.level = .floating
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.appearance = NSAppearance(named: .aqua)
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
        panel.hidesOnDeactivate = false

        let container = ToastClickView(frame: NSRect(x: 0, y: 0, width: cardWidth, height: cardHeight))
        container.onClick = { [weak self] in
            self?.dismiss(key: key)
            onClick()
        }
        container.wantsLayer = true
        container.layer?.backgroundColor = NSColor.white.withAlphaComponent(0.98).cgColor
        container.layer?.cornerRadius = 14
        container.layer?.masksToBounds = true
        container.layer?.borderWidth = 1
        container.layer?.borderColor = NSColor(calibratedRed: 0.898, green: 0.898, blue: 0.918, alpha: 1.0).cgColor

        // Top-row left-to-right gradient banner matching Windows & Web Apple cards
        let headerH: CGFloat = 32
        let headerView = NSView(frame: NSRect(x: 0, y: cardHeight - headerH, width: cardWidth, height: headerH))
        headerView.wantsLayer = true
        let grad = CAGradientLayer()
        grad.frame = headerView.bounds
        grad.startPoint = CGPoint(x: 0.0, y: 0.5)
        grad.endPoint = CGPoint(x: 1.0, y: 0.5)
        grad.colors = [
            accentColor.withAlphaComponent(0.32).cgColor,
            accentColor.withAlphaComponent(0.13).cgColor,
            accentColor.withAlphaComponent(0.0).cgColor
        ]
        grad.locations = [0.0, 0.55, 1.0]
        headerView.layer?.addSublayer(grad)
        container.addSubview(headerView)

        let sep = NSView(frame: NSRect(x: 0, y: cardHeight - headerH, width: cardWidth, height: 1))
        sep.wantsLayer = true
        sep.layer?.backgroundColor = accentColor.withAlphaComponent(0.16).cgColor
        container.addSubview(sep)

        let dot = NSView(frame: NSRect(x: 14, y: cardHeight - 20, width: 7, height: 7))
        dot.wantsLayer = true
        dot.layer?.backgroundColor = accentColor.cgColor
        dot.layer?.cornerRadius = 3.5
        container.addSubview(dot)

        let titleField = NSTextField(labelWithString: title)
        titleField.frame = NSRect(x: 27, y: cardHeight - 26, width: cardWidth - 58, height: 18)
        titleField.font = NSFont.boldSystemFont(ofSize: 12)
        titleField.textColor = accentColor
        titleField.lineBreakMode = .byTruncatingTail
        container.addSubview(titleField)

        let closeBtn = ToastCloseButton(frame: NSRect(x: cardWidth - 28, y: cardHeight - 26, width: 20, height: 20))
        closeBtn.onClose = { [weak self] in
            self?.dismiss(key: key)
        }
        container.addSubview(closeBtn)

        let subField = NSTextField(labelWithString: subtitle)
        subField.frame = NSRect(x: 14, y: cardHeight - 54, width: cardWidth - 28, height: 19)
        subField.font = NSFont.systemFont(ofSize: 12.5, weight: .semibold)
        subField.textColor = NSColor(calibratedRed: 0.114, green: 0.114, blue: 0.122, alpha: 1.0) // #1D1D1F
        subField.lineBreakMode = .byTruncatingTail
        container.addSubview(subField)

        let bodyField = NSTextField(labelWithString: body)
        bodyField.frame = NSRect(x: 14, y: 12, width: cardWidth - 28, height: 18)
        bodyField.font = NSFont.systemFont(ofSize: 11.5)
        bodyField.textColor = NSColor(calibratedRed: 0.431, green: 0.431, blue: 0.451, alpha: 1.0) // #6E6E73
        bodyField.lineBreakMode = .byTruncatingTail
        container.addSubview(bodyField)

        panel.contentView = container
        panel.alphaValue = 0

        // Insert newest at top of stack
        items.insert(ToastItem(key: key, panel: panel), at: 0)
        relayout(animated: true)
        panel.orderFrontRegardless()

        NSSound(named: NSSound.Name("Glass"))?.play()

        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = 0.18
            panel.animator().alphaValue = 1
        }
    }

    func activeKeys() -> [String] {
        items.map(\.key)
    }

    func dismiss(key: String) {
        guard let idx = items.firstIndex(where: { $0.key == key }) else { return }
        let removed = items.remove(at: idx)
        removed.panel.orderOut(nil)
        relayout(animated: true)
    }

    func dismissAll() {
        for item in items {
            item.panel.orderOut(nil)
        }
        items.removeAll()
    }

    private func relayout(animated: Bool) {
        let screen = NSScreen.main ?? NSScreen.screens.first
        let visible = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let x = visible.maxX - cardWidth - 16
        var topY = visible.maxY - 12

        for item in items {
            let target = NSRect(x: x, y: topY - cardHeight, width: cardWidth, height: cardHeight)
            if animated && item.panel.isVisible {
                NSAnimationContext.runAnimationGroup { ctx in
                    ctx.duration = 0.16
                    item.panel.animator().setFrame(target, display: true)
                }
            } else {
                item.panel.setFrame(target, display: true)
            }
            topY -= (cardHeight + cardGap)
        }
    }
}

private final class ToastClickView: NSView {
    var onClick: (() -> Void)?

    override func mouseDown(with event: NSEvent) {
        onClick?()
    }
}

private final class BridgeMessageHandler: NSObject, WKScriptMessageHandler {
    private let handler: @MainActor (WKScriptMessage) -> Void

    init(handler: @escaping @MainActor (WKScriptMessage) -> Void) {
        self.handler = handler
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        Task { @MainActor in
            self.handler(message)
        }
    }
}

private final class ToastCloseButton: NSView {
    var onClose: (() -> Void)?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        let label = NSTextField(labelWithString: "✕")
        label.frame = bounds
        label.alignment = .center
        label.font = NSFont.systemFont(ofSize: 12, weight: .bold)
        label.textColor = NSColor(calibratedRed: 0.682, green: 0.682, blue: 0.698, alpha: 1.0) // #AEAEB2
        addSubview(label)
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func mouseDown(with event: NSEvent) {
        onClose?()
    }
}

private enum UpdateConfigStore {
    static let proxyDefaultsKey = "tellme.update.proxyUrl"
    static let githubTokenDefaultsKey = "tellme.update.githubToken"

    static func loadProxyUrl() -> String {
        (UserDefaults.standard.string(forKey: proxyDefaultsKey) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func loadGithubToken() -> String {
        (UserDefaults.standard.string(forKey: githubTokenDefaultsKey) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func save(proxyUrl: String, githubToken: String) {
        UserDefaults.standard.set(proxyUrl.trimmingCharacters(in: .whitespacesAndNewlines), forKey: proxyDefaultsKey)
        UserDefaults.standard.set(githubToken.trimmingCharacters(in: .whitespacesAndNewlines), forKey: githubTokenDefaultsKey)
    }
}

@MainActor
private final class SettingsWindowController: NSObject {
    private let hasBundledInstaller: () -> Bool
    private let isLaunchAtLogin: () -> Bool
    private let onToggleLaunchAtLogin: () -> Void
    private let isMuted: () -> Bool
    private let onToggleMute: () -> Void
    private let onRefresh: () -> Void
    private let onOpenBrowser: () -> Void
    private let onOpenPair: () -> Void
    private let onTestNotify: () -> Void
    private let onInstallAdapters: () -> Void
    private let onUninstall: () -> Void

    private var window: NSWindow?
    private var proxyField: NSTextField?
    private var githubTokenField: NSSecureTextField?
    private var launchAtLoginCheck: NSButton?
    private var muteCheck: NSButton?
    private var savedHintLabel: NSTextField?

    init(
        hasBundledInstaller: @escaping () -> Bool,
        isLaunchAtLogin: @escaping () -> Bool,
        onToggleLaunchAtLogin: @escaping () -> Void,
        isMuted: @escaping () -> Bool,
        onToggleMute: @escaping () -> Void,
        onRefresh: @escaping () -> Void,
        onOpenBrowser: @escaping () -> Void,
        onOpenPair: @escaping () -> Void,
        onTestNotify: @escaping () -> Void,
        onInstallAdapters: @escaping () -> Void,
        onUninstall: @escaping () -> Void
    ) {
        self.hasBundledInstaller = hasBundledInstaller
        self.isLaunchAtLogin = isLaunchAtLogin
        self.onToggleLaunchAtLogin = onToggleLaunchAtLogin
        self.isMuted = isMuted
        self.onToggleMute = onToggleMute
        self.onRefresh = onRefresh
        self.onOpenBrowser = onOpenBrowser
        self.onOpenPair = onOpenPair
        self.onTestNotify = onTestNotify
        self.onInstallAdapters = onInstallAdapters
        self.onUninstall = onUninstall
        super.init()
    }

    func show() {
        if let existing = window {
            syncFields()
            NSApp.activate(ignoringOtherApps: true)
            existing.makeKeyAndOrderFront(nil)
            return
        }

        let bundled = hasBundledInstaller()
        let winHeight: CGFloat = bundled ? 414 : 380
        let win = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 472, height: winHeight),
            styleMask: [.titled, .closable],
            backing: .buffered,
            defer: false
        )
        win.title = "TellMe 设置"
        win.isReleasedWhenClosed = false
        win.center()
        win.level = .floating

        let content = NSView(frame: NSRect(x: 0, y: 0, width: 472, height: winHeight))
        win.contentView = content

        var y = winHeight - 36

        let netHeader = NSTextField(labelWithString: "更新与网络配置")
        netHeader.font = NSFont.systemFont(ofSize: 13, weight: .semibold)
        netHeader.frame = NSRect(x: 24, y: y, width: 424, height: 20)
        content.addSubview(netHeader)
        y -= 32

        let proxyLabel = NSTextField(labelWithString: "代理地址：")
        proxyLabel.font = NSFont.systemFont(ofSize: 12)
        proxyLabel.frame = NSRect(x: 24, y: y + 2, width: 88, height: 20)
        content.addSubview(proxyLabel)

        let proxyInput = NSTextField(string: UpdateConfigStore.loadProxyUrl())
        proxyInput.placeholderString = "可选，支持 http:// https:// socks5://127.0.0.1:1080"
        proxyInput.font = NSFont.systemFont(ofSize: 12)
        proxyInput.frame = NSRect(x: 114, y: y, width: 334, height: 24)
        content.addSubview(proxyInput)
        proxyField = proxyInput
        y -= 34

        let tokenLabel = NSTextField(labelWithString: "GitHub Key：")
        tokenLabel.font = NSFont.systemFont(ofSize: 12)
        tokenLabel.frame = NSRect(x: 24, y: y + 2, width: 88, height: 20)
        content.addSubview(tokenLabel)

        let tokenInput = NSSecureTextField(string: UpdateConfigStore.loadGithubToken())
        tokenInput.placeholderString = "可选，ghp_... / github_pat_...（提升 API 限额）"
        tokenInput.font = NSFont.systemFont(ofSize: 12)
        tokenInput.frame = NSRect(x: 114, y: y, width: 334, height: 24)
        content.addSubview(tokenInput)
        githubTokenField = tokenInput
        y -= 24

        let proxyHint = NSTextField(labelWithString: "用于「关于 TellMe / 检查更新」与下载安装包；留空则使用系统默认网络。")
        proxyHint.font = NSFont.systemFont(ofSize: 11)
        proxyHint.textColor = .secondaryLabelColor
        proxyHint.frame = NSRect(x: 24, y: y, width: 424, height: 16)
        content.addSubview(proxyHint)
        y -= 16

        let sep1 = NSBox(frame: NSRect(x: 24, y: y, width: 424, height: 1))
        sep1.boxType = .separator
        content.addSubview(sep1)
        y -= 28

        let prefHeader = NSTextField(labelWithString: "通用开关")
        prefHeader.font = NSFont.systemFont(ofSize: 13, weight: .semibold)
        prefHeader.frame = NSRect(x: 24, y: y, width: 424, height: 20)
        content.addSubview(prefHeader)
        y -= 28

        if bundled {
            let startupBtn = NSButton(checkboxWithTitle: "开机自动启动", target: self, action: #selector(handleToggleStartup))
            startupBtn.font = NSFont.systemFont(ofSize: 12.5)
            startupBtn.frame = NSRect(x: 24, y: y, width: 200, height: 20)
            content.addSubview(startupBtn)
            launchAtLoginCheck = startupBtn

            let muteBtn = NSButton(checkboxWithTitle: "全局静音通知", target: self, action: #selector(handleToggleMute))
            muteBtn.font = NSFont.systemFont(ofSize: 12.5)
            muteBtn.frame = NSRect(x: 236, y: y, width: 200, height: 20)
            content.addSubview(muteBtn)
            muteCheck = muteBtn
        } else {
            let muteBtn = NSButton(checkboxWithTitle: "全局静音通知", target: self, action: #selector(handleToggleMute))
            muteBtn.font = NSFont.systemFont(ofSize: 12.5)
            muteBtn.frame = NSRect(x: 24, y: y, width: 200, height: 20)
            content.addSubview(muteBtn)
            muteCheck = muteBtn
        }
        y -= 16

        let sep2 = NSBox(frame: NSRect(x: 24, y: y, width: 424, height: 1))
        sep2.boxType = .separator
        content.addSubview(sep2)
        y -= 28

        let actionsHeader = NSTextField(labelWithString: "工具与操作")
        actionsHeader.font = NSFont.systemFont(ofSize: 13, weight: .semibold)
        actionsHeader.frame = NSRect(x: 24, y: y, width: 424, height: 20)
        content.addSubview(actionsHeader)
        y -= 36

        func makeActionBtn(_ title: String, _ x: CGFloat, _ rowY: CGFloat, _ w: CGFloat, _ action: Selector) -> NSButton {
            let btn = NSButton(title: title, target: self, action: action)
            btn.bezelStyle = .rounded
            btn.font = NSFont.systemFont(ofSize: 12)
            btn.frame = NSRect(x: x, y: rowY, width: w, height: 28)
            content.addSubview(btn)
            return btn
        }

        _ = makeActionBtn("刷新看板与连接", 24, y, 206, #selector(handleRefresh))
        _ = makeActionBtn("在浏览器打开完整看板", 242, y, 206, #selector(handleOpenBrowser))
        y -= 36

        _ = makeActionBtn("手机扫码对接", 24, y, 206, #selector(handleOpenPair))
        _ = makeActionBtn("发送测试通知", 242, y, 206, #selector(handleTestNotify))
        y -= 36

        if bundled {
            _ = makeActionBtn("安装/修复 AI 工具适配器", 24, y, 206, #selector(handleInstallAdapters))
            let uninstallBtn = makeActionBtn("卸载 TellMe…", 242, y, 206, #selector(handleUninstall))
            uninstallBtn.contentTintColor = .systemRed
            y -= 34
        } else {
            let uninstallBtn = makeActionBtn("卸载 TellMe…", 24, y, 206, #selector(handleUninstall))
            uninstallBtn.contentTintColor = .systemRed
            y -= 34
        }

        let hint = NSTextField(labelWithString: "")
        hint.font = NSFont.systemFont(ofSize: 11.5)
        hint.textColor = .systemGreen
        hint.frame = NSRect(x: 24, y: 22, width: 240, height: 20)
        content.addSubview(hint)
        savedHintLabel = hint

        let btnSave = NSButton(title: "保存配置", target: self, action: #selector(handleSave))
        btnSave.bezelStyle = .rounded
        btnSave.keyEquivalent = "\r"
        btnSave.frame = NSRect(x: 274, y: 18, width: 92, height: 30)
        content.addSubview(btnSave)

        let btnClose = NSButton(title: "关闭", target: self, action: #selector(handleClose))
        btnClose.bezelStyle = .rounded
        btnClose.frame = NSRect(x: 372, y: 18, width: 76, height: 30)
        content.addSubview(btnClose)

        window = win
        syncFields()
        NSApp.activate(ignoringOtherApps: true)
        win.makeKeyAndOrderFront(nil)
    }

    private func syncFields() {
        proxyField?.stringValue = UpdateConfigStore.loadProxyUrl()
        githubTokenField?.stringValue = UpdateConfigStore.loadGithubToken()
        launchAtLoginCheck?.state = isLaunchAtLogin() ? .on : .off
        muteCheck?.state = isMuted() ? .on : .off
        savedHintLabel?.stringValue = ""
    }

    @objc private func handleSave() {
        UpdateConfigStore.save(
            proxyUrl: proxyField?.stringValue ?? "",
            githubToken: githubTokenField?.stringValue ?? ""
        )
        savedHintLabel?.stringValue = "配置已保存"
    }

    @objc private func handleClose() {
        UpdateConfigStore.save(
            proxyUrl: proxyField?.stringValue ?? "",
            githubToken: githubTokenField?.stringValue ?? ""
        )
        window?.close()
    }

    @objc private func handleToggleStartup() {
        onToggleLaunchAtLogin()
        launchAtLoginCheck?.state = isLaunchAtLogin() ? .on : .off
    }

    @objc private func handleToggleMute() {
        onToggleMute()
    }

    @objc private func handleRefresh() { onRefresh() }
    @objc private func handleOpenBrowser() { onOpenBrowser() }
    @objc private func handleOpenPair() { onOpenPair() }
    @objc private func handleTestNotify() { onTestNotify() }
    @objc private func handleInstallAdapters() { onInstallAdapters() }
    @objc private func handleUninstall() { onUninstall() }
}

@MainActor
private final class AboutWindowController: NSObject {
    private let repoUrlString = "https://github.com/Minggle/tellme"
    private let latestReleaseApi = "https://api.github.com/repos/Minggle/tellme/releases/latest"

    private var window: NSWindow?
    private var statusLabel: NSTextField?
    private var progressBar: NSProgressIndicator?
    private var checkButton: NSButton?
    private var installButton: NSButton?

    private var latestTag: String = ""
    private var dmgDownloadUrl: String = ""
    private var releaseHtmlUrl: String = "https://github.com/Minggle/tellme/releases/latest"

    private var currentVersion: String {
        if let v = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String, !v.isEmpty {
            return v
        }
        return "0.0.12"
    }

    private var buildTimeString: String {
        if let d = Bundle.main.infoDictionary?["TellMeBuildDate"] as? String, !d.isEmpty {
            return d
        }
        if let exe = Bundle.main.executablePath,
           let attrs = try? FileManager.default.attributesOfItem(atPath: exe),
           let mod = attrs[.modificationDate] as? Date {
            let fmt = DateFormatter()
            fmt.dateFormat = "yyyy-MM-dd HH:mm"
            return fmt.string(from: mod)
        }
        return "2026-12-08"
    }

    private func makeUpdateSession(proxyRaw: String, timeout: TimeInterval) throws -> (session: URLSession, shouldInvalidate: Bool) {
        let trimmed = proxyRaw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            return (URLSession.shared, false)
        }
        let normalized = trimmed.contains("://") ? trimmed : "http://\(trimmed)"
        guard let comps = URLComponents(string: normalized),
              let scheme = comps.scheme?.lowercased(),
              let host = comps.host, !host.isEmpty else {
            throw NSError(
                domain: "TellMeUpdate",
                code: -1,
                userInfo: [NSLocalizedDescriptionKey: "代理地址格式无效，请在「设置」中检查（支持 http://、https://、socks5://）"]
            )
        }

        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = timeout
        config.timeoutIntervalForResource = max(timeout, 180)
        var proxyDict: [AnyHashable: Any] = [:]

        switch scheme {
        case "http", "https":
            let port = comps.port ?? (scheme == "https" ? 443 : 80)
            proxyDict["HTTPEnable"] = 1
            proxyDict["HTTPProxy"] = host
            proxyDict["HTTPPort"] = port
            proxyDict["HTTPSEnable"] = 1
            proxyDict["HTTPSProxy"] = host
            proxyDict["HTTPSPort"] = port
            if let user = comps.user, !user.isEmpty {
                proxyDict["HTTPProxyUsername"] = user
                proxyDict["HTTPProxyPassword"] = comps.password ?? ""
            }
        case "socks", "socks4", "socks4a", "socks5", "socks5h":
            let port = comps.port ?? 1080
            proxyDict["SOCKSEnable"] = 1
            proxyDict["SOCKSProxy"] = host
            proxyDict["SOCKSPort"] = port
            if let user = comps.user, !user.isEmpty {
                proxyDict["SOCKSUser"] = user
                proxyDict["SOCKSPass"] = comps.password ?? ""
            }
        default:
            throw NSError(
                domain: "TellMeUpdate",
                code: -2,
                userInfo: [NSLocalizedDescriptionKey: "不支持的代理协议：\(scheme)（仅支持 http / https / socks）"]
            )
        }

        config.connectionProxyDictionary = proxyDict
        return (URLSession(configuration: config), true)
    }

    func show() {
        if let existing = window {
            NSApp.activate(ignoringOtherApps: true)
            existing.makeKeyAndOrderFront(nil)
            return
        }

        let win = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 440, height: 290),
            styleMask: [.titled, .closable],
            backing: .buffered,
            defer: false
        )
        win.title = "关于 TellMe"
        win.isReleasedWhenClosed = false
        win.center()
        win.level = .floating

        let content = NSView(frame: NSRect(x: 0, y: 0, width: 440, height: 290))
        win.contentView = content

        let titleLabel = NSTextField(labelWithString: "TellMe  v\(currentVersion)")
        titleLabel.font = NSFont.systemFont(ofSize: 18, weight: .bold)
        titleLabel.frame = NSRect(x: 24, y: 240, width: 392, height: 28)
        content.addSubview(titleLabel)

        let subLabel = NSTextField(labelWithString: "跨平台多 AI 工具会话进度监控与通知聚合中心")
        subLabel.font = NSFont.systemFont(ofSize: 12)
        subLabel.textColor = .secondaryLabelColor
        subLabel.frame = NSRect(x: 24, y: 216, width: 392, height: 18)
        content.addSubview(subLabel)

        let verLabel = NSTextField(labelWithString: "当前版本：v\(currentVersion)")
        verLabel.font = NSFont.systemFont(ofSize: 12.5)
        verLabel.frame = NSRect(x: 24, y: 184, width: 392, height: 20)
        content.addSubview(verLabel)

        let dateLabel = NSTextField(labelWithString: "更新时间：\(buildTimeString)")
        dateLabel.font = NSFont.systemFont(ofSize: 12.5)
        dateLabel.frame = NSRect(x: 24, y: 160, width: 392, height: 20)
        content.addSubview(dateLabel)

        let repoPrefix = NSTextField(labelWithString: "GitHub 地址：")
        repoPrefix.font = NSFont.systemFont(ofSize: 12.5)
        repoPrefix.frame = NSRect(x: 24, y: 136, width: 92, height: 20)
        content.addSubview(repoPrefix)

        let repoBtn = NSButton(title: repoUrlString, target: self, action: #selector(openRepo))
        repoBtn.isBordered = false
        repoBtn.alignment = .left
        repoBtn.font = NSFont.systemFont(ofSize: 12.5)
        repoBtn.contentTintColor = .systemBlue
        repoBtn.frame = NSRect(x: 112, y: 135, width: 304, height: 22)
        content.addSubview(repoBtn)

        let status = NSTextField(wrappingLabelWithString: "点击「检查更新」获取 GitHub 最新版本信息（可在「设置」中配置代理与 GitHub Key）。")
        status.font = NSFont.systemFont(ofSize: 12)
        status.textColor = .secondaryLabelColor
        status.frame = NSRect(x: 24, y: 80, width: 392, height: 42)
        content.addSubview(status)
        statusLabel = status

        let prog = NSProgressIndicator(frame: NSRect(x: 24, y: 60, width: 392, height: 12))
        prog.isIndeterminate = true
        prog.style = .bar
        prog.isHidden = true
        content.addSubview(prog)
        progressBar = prog

        let btnCheck = NSButton(title: "检查更新", target: self, action: #selector(checkForUpdates))
        btnCheck.bezelStyle = .rounded
        btnCheck.frame = NSRect(x: 24, y: 18, width: 100, height: 30)
        content.addSubview(btnCheck)
        checkButton = btnCheck

        let btnInstall = NSButton(title: "安装更新", target: self, action: #selector(installUpdate))
        btnInstall.bezelStyle = .rounded
        btnInstall.isEnabled = false
        btnInstall.frame = NSRect(x: 132, y: 18, width: 132, height: 30)
        content.addSubview(btnInstall)
        installButton = btnInstall

        let btnClose = NSButton(title: "关闭", target: self, action: #selector(closeWindow))
        btnClose.bezelStyle = .rounded
        btnClose.frame = NSRect(x: 340, y: 18, width: 76, height: 30)
        content.addSubview(btnClose)

        window = win
        NSApp.activate(ignoringOtherApps: true)
        win.makeKeyAndOrderFront(nil)
    }

    @objc private func openRepo() {
        if let url = URL(string: repoUrlString) {
            NSWorkspace.shared.open(url)
        }
    }

    @objc private func closeWindow() {
        window?.close()
    }

    private func compareSemVer(_ a: String, _ b: String) -> Int {
        func parse(_ raw: String) -> [Int] {
            var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if s.hasPrefix("v") || s.hasPrefix("V") { s.removeFirst() }
            if let dash = s.firstIndex(of: "-") { s = String(s[..<dash]) }
            let parts = s.split(separator: ".").map { Int($0) ?? 0 }
            return [
                parts.count > 0 ? parts[0] : 0,
                parts.count > 1 ? parts[1] : 0,
                parts.count > 2 ? parts[2] : 0,
            ]
        }
        let pa = parse(a)
        let pb = parse(b)
        for i in 0..<3 where pa[i] != pb[i] {
            return pa[i] < pb[i] ? -1 : 1
        }
        return 0
    }

    @objc private func checkForUpdates() {
        guard let url = URL(string: latestReleaseApi) else { return }
        let proxyUrl = UpdateConfigStore.loadProxyUrl()
        let githubToken = UpdateConfigStore.loadGithubToken()
        checkButton?.isEnabled = false
        installButton?.isEnabled = false
        statusLabel?.textColor = .secondaryLabelColor
        statusLabel?.stringValue = proxyUrl.isEmpty
            ? "正在连接 GitHub 检查最新版本…"
            : "正在通过代理连接 GitHub 检查最新版本…"

        let curVer = currentVersion
        Task {
            do {
                let (session, shouldInvalidate) = try self.makeUpdateSession(proxyRaw: proxyUrl, timeout: 15)
                defer { if shouldInvalidate { session.finishTasksAndInvalidate() } }

                var req = URLRequest(url: url, timeoutInterval: 15)
                req.setValue("TellMe-macOS/\(curVer)", forHTTPHeaderField: "User-Agent")
                req.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
                if !githubToken.isEmpty {
                    req.setValue("Bearer \(githubToken)", forHTTPHeaderField: "Authorization")
                }
                let (data, response) = try await session.data(for: req)
                guard let http = response as? HTTPURLResponse else {
                    throw URLError(.badServerResponse)
                }
                guard (200...299).contains(http.statusCode) else {
                    if http.statusCode == 403 || http.statusCode == 429 {
                        throw NSError(
                            domain: "TellMeUpdate",
                            code: http.statusCode,
                            userInfo: [NSLocalizedDescriptionKey: "GitHub API 限流 (HTTP \(http.statusCode))，可在「设置」中填写 GitHub Key"]
                        )
                    }
                    if http.statusCode == 401 {
                        throw NSError(
                            domain: "TellMeUpdate",
                            code: 401,
                            userInfo: [NSLocalizedDescriptionKey: "GitHub Key 无效或已过期 (HTTP 401)"]
                        )
                    }
                    throw NSError(
                        domain: "TellMeUpdate",
                        code: http.statusCode,
                        userInfo: [NSLocalizedDescriptionKey: "GitHub API 返回 HTTP \(http.statusCode)"]
                    )
                }
                guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                    throw URLError(.cannotParseResponse)
                }
                let tag = (obj["tag_name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                let htmlUrl = (obj["html_url"] as? String) ?? "\(self.repoUrlString)/releases/latest"
                let publishedRaw = (obj["published_at"] as? String) ?? ""
                var publishedText = publishedRaw
                let iso = ISO8601DateFormatter()
                if let date = iso.date(from: publishedRaw) {
                    let fmt = DateFormatter()
                    fmt.dateFormat = "yyyy-MM-dd HH:mm"
                    publishedText = fmt.string(from: date)
                }

                var dmgUrl = ""
                if let assets = obj["assets"] as? [[String: Any]] {
                    for asset in assets {
                        let name = (asset["name"] as? String) ?? ""
                        let dl = (asset["browser_download_url"] as? String) ?? ""
                        let lower = name.lowercased()
                        if lower.hasPrefix("tellme-macos") && lower.hasSuffix(".dmg") && !dl.isEmpty {
                            dmgUrl = dl
                            break
                        }
                    }
                }

                self.latestTag = tag
                self.releaseHtmlUrl = htmlUrl
                self.dmgDownloadUrl = dmgUrl

                if tag.isEmpty {
                    self.statusLabel?.textColor = .systemOrange
                    self.statusLabel?.stringValue = "未获取到有效版本号，可点击上方 GitHub 链接查看。"
                } else if self.compareSemVer(tag, curVer) > 0 {
                    self.statusLabel?.textColor = .systemGreen
                    self.statusLabel?.stringValue = "发现新版本 \(tag)（发布于 \(publishedText)），点击「安装更新」下载 DMG。"
                    self.installButton?.title = "安装更新 (\(tag))"
                    self.installButton?.isEnabled = !dmgUrl.isEmpty
                } else {
                    self.statusLabel?.textColor = .systemBlue
                    self.statusLabel?.stringValue = "当前已是最新版本（\(tag) · 发布于 \(publishedText)）。"
                    self.installButton?.title = "重新安装"
                    self.installButton?.isEnabled = !dmgUrl.isEmpty
                }
            } catch {
                self.statusLabel?.textColor = .systemRed
                self.statusLabel?.stringValue = "检查更新失败：\(error.localizedDescription)"
            }
            self.checkButton?.isEnabled = true
        }
    }

    @objc private func installUpdate() {
        let proxyUrl = UpdateConfigStore.loadProxyUrl()
        guard !dmgDownloadUrl.isEmpty, let url = URL(string: dmgDownloadUrl) else {
            if let fallback = URL(string: releaseHtmlUrl) {
                NSWorkspace.shared.open(fallback)
            }
            return
        }

        checkButton?.isEnabled = false
        installButton?.isEnabled = false
        progressBar?.isHidden = false
        progressBar?.startAnimation(nil)
        statusLabel?.textColor = .systemBlue
        statusLabel?.stringValue = proxyUrl.isEmpty
            ? "正在下载 TellMe-macOS.dmg…"
            : "正在通过代理下载 TellMe-macOS.dmg…"

        let curVer = currentVersion
        let safeTag = latestTag.isEmpty ? "latest" : latestTag.replacingOccurrences(of: "/", with: "_")
        Task {
            do {
                let (session, shouldInvalidate) = try self.makeUpdateSession(proxyRaw: proxyUrl, timeout: 180)
                defer { if shouldInvalidate { session.finishTasksAndInvalidate() } }

                var req = URLRequest(url: url, timeoutInterval: 180)
                req.setValue("TellMe-macOS/\(curVer)", forHTTPHeaderField: "User-Agent")
                let (tmpUrl, response) = try await session.download(for: req)
                guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
                    throw URLError(.badServerResponse)
                }
                let downloads = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
                    ?? FileManager.default.temporaryDirectory
                let dest = downloads.appendingPathComponent("TellMe-macOS-\(safeTag).dmg")
                try? FileManager.default.removeItem(at: dest)
                try FileManager.default.moveItem(at: tmpUrl, to: dest)

                self.statusLabel?.textColor = .systemBlue
                self.statusLabel?.stringValue = "下载完成，正在停止旧版服务并覆盖安装…"

                let targetApp = "/Applications/TellMe.app"
                let canAutoReplace = FileManager.default.isWritableFile(atPath: "/Applications") &&
                    (!FileManager.default.fileExists(atPath: targetApp) || FileManager.default.isWritableFile(atPath: targetApp))

                if canAutoReplace, self.launchInPlaceDmgUpgrade(dmgPath: dest.path, targetAppPath: targetApp) {
                    self.statusLabel?.textColor = .systemGreen
                    self.statusLabel?.stringValue = "正在完成覆盖升级并自动重启 TellMe…"
                    try? await Task.sleep(nanoseconds: 350_000_000)
                    NSApp.terminate(nil)
                    return
                }

                self.progressBar?.stopAnimation(nil)
                self.progressBar?.isHidden = true
                self.statusLabel?.textColor = .systemGreen
                self.statusLabel?.stringValue = "下载完成，已打开 DMG，请将 TellMe.app 拖入 Applications 覆盖升级。"
                NSWorkspace.shared.open(dest)
            } catch {
                self.progressBar?.stopAnimation(nil)
                self.progressBar?.isHidden = true
                self.statusLabel?.textColor = .systemRed
                self.statusLabel?.stringValue = "下载更新失败：\(error.localizedDescription)"
            }
            self.checkButton?.isEnabled = true
            self.installButton?.isEnabled = true
        }
    }

    private func launchInPlaceDmgUpgrade(dmgPath: String, targetAppPath: String) -> Bool {
        let mountPoint = (NSTemporaryDirectory() as NSString)
            .appendingPathComponent("tellme-update-\(UUID().uuidString)")
        let pid = "\(ProcessInfo.processInfo.processIdentifier)"
        let uid = "\(getuid())"
        let script = """
        set -e
        DMG_PATH="$1"
        TARGET_APP="$2"
        MOUNT_POINT="$3"
        OLD_PID="$4"
        UID_NUM="$5"
        STAGE_APP="${TARGET_APP}.new"

        cleanup() {
          hdiutil detach -force "$MOUNT_POINT" >/dev/null 2>&1 || true
          rmdir "$MOUNT_POINT" >/dev/null 2>&1 || true
          rm -rf "$STAGE_APP" >/dev/null 2>&1 || true
        }
        trap cleanup EXIT

        mkdir -p "$MOUNT_POINT"
        hdiutil attach -nobrowse -readonly -mountpoint "$MOUNT_POINT" "$DMG_PATH" >/dev/null 2>&1
        if [ ! -d "$MOUNT_POINT/TellMe.app" ]; then
          exit 1
        fi

        for _ in 1 2 3 4 5 6 7 8; do
          if ! kill -0 "$OLD_PID" 2>/dev/null; then
            break
          fi
          sleep 0.25
        done
        kill -TERM "$OLD_PID" 2>/dev/null || true
        pkill -f "TellMe.app/Contents/Resources/hub/src/server.mjs" 2>/dev/null || true
        launchctl bootout "gui/${UID_NUM}" "$HOME/Library/LaunchAgents/com.tellme.hub.plist" 2>/dev/null || true
        sleep 0.4

        rm -rf "$STAGE_APP"
        ditto "$MOUNT_POINT/TellMe.app" "$STAGE_APP"
        rm -rf "$TARGET_APP"
        mv "$STAGE_APP" "$TARGET_APP"
        xattr -dr com.apple.quarantine "$TARGET_APP" >/dev/null 2>&1 || true

        hdiutil detach -force "$MOUNT_POINT" >/dev/null 2>&1 || true
        rmdir "$MOUNT_POINT" >/dev/null 2>&1 || true
        trap - EXIT

        open -n "$TARGET_APP" >/dev/null 2>&1 || true
        """
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/bin/sh")
        task.arguments = ["-c", script, "tellme-upgrade", dmgPath, targetAppPath, mountPoint, pid, uid]
        task.standardOutput = FileHandle.nullDevice
        task.standardError = FileHandle.nullDevice
        do {
            try task.run()
            return true
        } catch {
            return false
        }
    }
}
