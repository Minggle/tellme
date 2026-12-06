import AppKit
import Foundation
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
        var parts: [String] = []
        if waitingInput > 0 { parts.append("🟡\(waitingInput)") }
        if completedUnread > 0 { parts.append("🟢\(completedUnread)") }
        if errorUnread > 0 { parts.append("🔴\(errorUnread)") }
        if running > 0 { parts.append("🔵\(running)") }
        return parts.isEmpty ? "⚪" : parts.joined(separator: " ")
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

    override func loadView() {
        let container = NSView(frame: NSRect(x: 0, y: 0, width: 380, height: 500))
        container.wantsLayer = true
        container.layer?.backgroundColor = NSColor(red: 0.043, green: 0.059, blue: 0.090, alpha: 1.0).cgColor

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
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
        if let currentURL {
            load(url: currentURL)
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
            webView.load(URLRequest(url: url))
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

    private var isPinned = false
    private var isMuted = false
    private var counts = StatusCounts()
    private var sseConnected = false
    private var sseTask: Task<Void, Never>?

    private var notificationsAuthorized = false

    static func main() {
        let app = NSApplication.shared
        let delegate = AppDelegate()
        app.delegate = delegate
        app.run()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)

        setupNotifications()
        setupPopover()
        setupStatusItem()
        startSSE()
    }

    func applicationWillTerminate(_ notification: Notification) {
        sseTask?.cancel()
        openHoverTimer?.invalidate()
        closeHoverTimer?.invalidate()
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
        if let url = config.url(path: "/", queryItems: [URLQueryItem(name: "mode", value: "menubar")]) {
            controller.load(url: url)
        }
        self.popoverController = controller

        let pop = NSPopover()
        pop.contentSize = NSSize(width: 380, height: 500)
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
        button.title = isMuted ? "\(baseTitle) 🔇" : baseTitle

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
        }
    }

    private func closePopover() {
        cancelCloseTimer()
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

        let refreshItem = NSMenuItem(
            title: "刷新看板与连接",
            action: #selector(menuRefresh),
            keyEquivalent: "r"
        )
        refreshItem.target = self
        menu.addItem(refreshItem)

        let openWebItem = NSMenuItem(
            title: "在浏览器打开完整看板",
            action: #selector(menuOpenInBrowser),
            keyEquivalent: "o"
        )
        openWebItem.target = self
        menu.addItem(openWebItem)

        let muteItem = NSMenuItem(
            title: isMuted ? "取消静音通知" : "全局静音通知",
            action: #selector(menuToggleMute),
            keyEquivalent: "m"
        )
        muteItem.target = self
        menu.addItem(muteItem)

        menu.addItem(.separator())

        let quitItem = NSMenuItem(
            title: "退出 TellMeBar",
            action: #selector(menuQuit),
            keyEquivalent: "q"
        )
        quitItem.target = self
        menu.addItem(quitItem)

        statusItem.menu = menu
        statusItem.button?.performClick(nil)
        statusItem.menu = nil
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

        case "session_upsert":
            if let countsDict = json["counts"] as? [String: Any] {
                counts = StatusCounts.from(dict: countsDict)
            }
            if let muted = json["muted"] as? Bool {
                isMuted = muted
            }
            updateStatusDisplay()

            let shouldNotify = (json["shouldNotify"] as? Bool) ?? false
            if shouldNotify && !isMuted, let session = json["session"] as? [String: Any] {
                dispatchNotification(for: session)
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

    private func dispatchNotification(for session: [String: Any]) {
        let tool = (session["tool"] as? String) ?? "AI"
        let status = (session["status"] as? String) ?? ""
        let sessionTitle = (session["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let summary = (session["summary"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let host = (session["host"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

        let statusLabel: String
        switch status {
        case "waiting_input":
            statusLabel = "需要确认"
        case "error":
            statusLabel = "执行异常"
        default:
            statusLabel = "任务完成"
        }

        let toolLabel = Self.displayToolName(tool)
        let title = "TellMe · \(toolLabel)\(statusLabel)"
        let subtitle = host.isEmpty ? sessionTitle : (sessionTitle.isEmpty ? host : "\(sessionTitle) (\(host))")
        let body = summary.isEmpty ? (sessionTitle.isEmpty ? "\(toolLabel) 状态更新：\(statusLabel)" : sessionTitle) : summary

        if notificationsAuthorized, Bundle.main.bundleIdentifier != nil {
            let content = UNMutableNotificationContent()
            content.title = title
            if !subtitle.isEmpty {
                content.subtitle = subtitle
            }
            content.body = body
            content.sound = .default

            let request = UNNotificationRequest(
                identifier: "tellme-\(UUID().uuidString)",
                content: content,
                trigger: nil
            )
            UNUserNotificationCenter.current().add(request) { error in
                if error != nil {
                    Task { @MainActor in
                        Self.sendOsascriptNotification(title: title, subtitle: subtitle, body: body)
                    }
                }
            }
        } else {
            Self.sendOsascriptNotification(title: title, subtitle: subtitle, body: body)
        }
    }

    private static func displayToolName(_ tool: String) -> String {
        switch tool {
        case "claude": return "Claude Code"
        case "antigravity": return "Antigravity"
        case "agy": return "agy CLI"
        case "codex": return "Codex"
        case "deepseek_harness": return "DeepSeek Harness"
        case "chatgpt": return "ChatGPT"
        default: return tool
        }
    }

    private static func sendOsascriptNotification(title: String, subtitle: String, body: String) {
        let script = """
        on run argv
          set notifBody to item 1 of argv
          set notifTitle to item 2 of argv
          set notifSub to item 3 of argv
          if notifSub is "" then
            display notification notifBody with title notifTitle sound name "Glass"
          else
            display notification notifBody with title notifTitle subtitle notifSub sound name "Glass"
          end if
        end run
        """
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
        process.arguments = ["-e", script, body, title, subtitle]
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        try? process.run()
    }
}
