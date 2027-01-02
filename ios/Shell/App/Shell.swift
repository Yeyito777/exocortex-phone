import Network
import os
import UIKit

/// Persisted look of the shell chrome, so a cold launch starts in the web
/// app's theme colour before the page paints.
struct Appearance: Codable {
    var backgroundHex = "#000000"
    var statusBar = "light"

    var backgroundColor: UIColor { UIColor(hex: backgroundHex) ?? .black }
    var statusBarStyle: UIStatusBarStyle { statusBar == "dark" ? .darkContent : .lightContent }
    /// The keyboard and menus match the theme, whatever iOS itself is set to.
    var interfaceStyle: UIUserInterfaceStyle { statusBar == "dark" ? .light : .dark }

    static let defaultsKey = "exo.appearance"

    static func load() -> Appearance {
        guard let data = UserDefaults.standard.data(forKey: defaultsKey),
              let appearance = try? JSONDecoder().decode(Appearance.self, from: data) else { return Appearance() }
        return appearance
    }

    func save() {
        if let data = try? JSONEncoder().encode(self) { UserDefaults.standard.set(data, forKey: Self.defaultsKey) }
    }
}

/// Composition root: owns every subsystem and the app-level state the
/// bridge exposes. One per process.
@MainActor
final class Shell {
    static let shared = Shell()

    private let log = Logger(subsystem: "dev.yeyito.exocortex-phone", category: "shell")
    let events = EventHub()
    let ssh: SSHConnection
    let updater: Updater
    let storage: Storage
    let notifications: Notifications
    let audio: AudioRecorder
    let voice: ActionVoice
    let replies: NotificationReplies
    let media = MediaPicker()
    let haptics = Haptics()
    private(set) var bridge: Bridge!
    weak var viewController: ShellViewController?

    private(set) var appearance = Appearance.load()
    private(set) var appState = "inactive"
    private var network: JSONValue = ["status": "requiresConnection", "expensive": false, "constrained": false]
    private var lastPathSignature: String?
    private let pathMonitor = NWPathMonitor()

    private var helloSeen = false
    private var launchTap: JSONValue?
    private var launchURL: String?

    private var webIdleTimerDisabled = false
    private var recordingAwake = false
    private var backgroundWorkActive = false
    private var backgroundWorkReason = "Exocortex background work"
    private var backgroundTask: UIBackgroundTaskIdentifier = .invalid
    /// iOS allows about 30 seconds for a push.
    private static let pushWindow: TimeInterval = 15

    private init() {
        let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        try? FileManager.default.createDirectory(at: appSupport, withIntermediateDirectories: true)
        ssh = SSHConnection(events: events)
        updater = Updater(ssh: ssh, events: events, appSupport: appSupport)
        storage = Storage(root: appSupport.appendingPathComponent("storage", isDirectory: true))
        notifications = Notifications(events: events)
        audio = AudioRecorder(events: events, appSupport: appSupport)
        voice = ActionVoice(ssh: ssh, reporter: updater.reporter, notifications: notifications, events: events, appSupport: appSupport)
        replies = NotificationReplies(ssh: ssh, notifications: notifications, reporter: updater.reporter, appSupport: appSupport)
        bridge = Bridge(shell: self)
        migrateLegacyData()

        updater.reloadPage = { [weak self] in self?.reloadPage() }
        notifications.onTap = { [weak self] tap in self?.notificationTapped(tap) }
        notifications.onReply = { [weak self] text, convId in await self?.replies.send(text, to: convId) }
        audio.setRecordingAwake = { [weak self] awake in
            self?.recordingAwake = awake
            self?.applyIdleTimer()
        }
        audio.isMicrophoneTaken = { [weak self] in self?.voice.isRecording ?? false }
        voice.willStartRecording = { [weak self] in
            self?.audio.interruptRecording(reason: "interruption")
            self?.audio.stopPlayback()
        }
        media.presenter = { [weak self] in self?.viewController }
        startEnvironmentMonitors()
        ssh.connect()
    }

    /// Old-app data hand-over (LegacyMigration) before the page loads. The old
    /// files are complete-protected, so a launch while locked waits for unlock;
    /// the web app also checks for imports when it becomes active.
    private func migrateLegacyData() {
        if UIApplication.shared.isProtectedDataAvailable {
            LegacyMigration.run(storage: storage)
            return
        }
        var token: NSObjectProtocol?
        token = NotificationCenter.default.addObserver(
            forName: UIApplication.protectedDataDidBecomeAvailableNotification, object: nil, queue: .main
        ) { [weak self] _ in
            if let token { NotificationCenter.default.removeObserver(token) }
            MainActor.assumeIsolated {
                guard let self else { return }
                LegacyMigration.run(storage: self.storage)
            }
        }
    }

    // MARK: Page

    func pageWillLoad() {
        helloSeen = false
        events.setDeliveryEnabled(false)
        events.dropChannelEvents()
        ssh.pageDidReload()
        audio.stopPlayback()
        updater.pageWillLoad()
    }

    func reloadPage() {
        viewController?.loadBundle()
    }

    func hello() -> JSONValue {
        var launch: [String: JSONValue] = [:]
        if !helloSeen {
            if let launchTap { launch["notificationTap"] = launchTap }
            if let launchURL { launch["url"] = .string(launchURL) }
            launchTap = nil
            launchURL = nil
        }
        if let rolledBack = updater.takeRolledBackFrom() { launch["rolledBackFrom"] = .string(rolledBack) }
        helloSeen = true
        events.setDeliveryEnabled(true)
        let boot = updater.boot
        return [
            "bridgeVersion": 1,
            "shell": ["version": .string(DeviceInfo.shellVersion), "build": .int(DeviceInfo.shellBuild)],
            "bundle": ["version": .string(boot.version), "source": .string(boot.source.rawValue), "firstBoot": .bool(boot.firstBoot)],
            "methods": .array(bridge.methodNames.map { .string($0) }),
            "device": DeviceInfo.json,
            "appState": .string(appState),
            "launch": .object(launch),
        ]
    }

    var stateJSON: JSONValue {
        var state: [String: JSONValue] = [
            "appState": .string(appState),
            "network": network,
            "keyboard": viewController?.keyboard ?? ["visible": false, "height": 0],
        ]
        if let safeArea = viewController?.safeAreaJSON { state["safeArea"] = safeArea }
        return .object(state)
    }

    func webLog(level: String, message: String, data: JSONValue?) {
        let web = Logger(subsystem: "dev.yeyito.exocortex-phone", category: "web")
        let detail = data.flatMap { try? $0.jsonData() }.map { String(decoding: $0, as: UTF8.self) } ?? ""
        switch level {
        case "debug": web.debug("\(message, privacy: .public) \(detail, privacy: .public)")
        case "warn":
            web.warning("\(message, privacy: .public) \(detail, privacy: .public)")
            updater.reporter.log(level: level, message: message, data: data)
        case "error":
            web.error("\(message, privacy: .public) \(detail, privacy: .public)")
            updater.reporter.log(level: level, message: message, data: data)
        default: web.info("\(message, privacy: .public) \(detail, privacy: .public)")
        }
    }

    // MARK: Launch routing

    func notificationTapped(_ tap: JSONValue) {
        if helloSeen {
            events.emit("notifications.tapped", ["tap": tap])
        } else {
            launchTap = tap
        }
    }

    func openedURL(_ url: URL) {
        if helloSeen {
            events.emit("url.open", ["url": .string(url.absoluteString)])
        } else {
            launchURL = url.absoluteString
        }
    }

    // MARK: Appearance / idle timer

    func setAppearance(_ params: BridgeParams) throws {
        var next = appearance
        if let hex = try params.optionalString("backgroundColor") {
            guard UIColor(hex: hex) != nil else { throw BridgeError.badParams("backgroundColor must be #rrggbb") }
            next.backgroundHex = hex
        }
        if let style = try params.optionalString("statusBarStyle") {
            guard style == "light" || style == "dark" else { throw BridgeError.badParams("statusBarStyle must be light or dark") }
            next.statusBar = style
        }
        appearance = next
        next.save()
        viewController?.applyAppearance(next)
    }

    func setWebIdleTimerDisabled(_ disabled: Bool) {
        webIdleTimerDisabled = disabled
        applyIdleTimer()
    }

    private func applyIdleTimer() {
        UIApplication.shared.isIdleTimerDisabled = webIdleTimerDisabled || recordingAwake
    }

    // MARK: Background work

    func setBackgroundWork(active: Bool, reason: String?) {
        backgroundWorkActive = active
        backgroundWorkReason = reason ?? "Exocortex background work"
        if active, appState == "background" {
            beginBackgroundTask(name: backgroundWorkReason)
        } else if !active {
            endBackgroundTask()
        }
    }

    /// A push arrived. Away, iOS woke the shell for it, but WebKit keeps the page
    /// suspended: have a live link ready for the tap, and count it on the icon.
    func pushReceived(_ userInfo: [AnyHashable: Any]) async -> UIBackgroundFetchResult {
        notifications.didReceiveRemote(userInfo)
        guard UIApplication.shared.applicationState == .background else { return .noData }
        // Just after he left the page still runs, and counts for itself.
        if backgroundTask == .invalid { await notifications.changeBadge(by: 1) }
        await ssh.wake()
        await replies.drain()
        let deadline = Date().addingTimeInterval(Self.pushWindow)
        while !ssh.isConnected, Date() < deadline { try? await Task.sleep(for: .milliseconds(100)) }
        return .newData
    }

    private func beginBackgroundTask(name: String) {
        guard backgroundTask == .invalid else { return }
        backgroundTask = UIApplication.shared.beginBackgroundTask(withName: name) { [weak self] in
            MainActor.assumeIsolated { self?.endBackgroundTask() }
        }
        log.info("background task began: \(name, privacy: .public)")
    }

    private func endBackgroundTask() {
        guard backgroundTask != .invalid else { return }
        UIApplication.shared.endBackgroundTask(backgroundTask)
        backgroundTask = .invalid
        log.info("background task ended")
    }

    // MARK: App lifecycle

    func appStateChanged(_ state: String) {
        guard state != appState else { return }
        // The link starts with the way back in, not once the app is there.
        if appState == "background" || state == "active" { Task { await ssh.wake() } }
        appState = state
        log.info("app state \(state, privacy: .public)")
        events.emit("app.state", ["state": .string(state)])
        switch state {
        case "active":
            endBackgroundTask()
            haptics.prepareAll()
            updater.appDidBecomeActive()
            voice.appDidBecomeActive()
            Task { await replies.drain() }
        case "background":
            audio.interruptRecording(reason: "background")
            // The `audio` background mode is for the Action Button's recording only.
            audio.stopPlayback()
            updater.appDidEnterBackground()
            // Always a short grace so the page can persist state; longer
            // while the page holds background work (streams finishing).
            beginBackgroundTask(name: backgroundWorkActive ? backgroundWorkReason : "Exocortex persist")
            if !backgroundWorkActive {
                Task { [weak self] in
                    try? await Task.sleep(for: .seconds(5))
                    guard let self, !self.backgroundWorkActive, self.appState == "background" else { return }
                    self.endBackgroundTask()
                }
            }
        default:
            break
        }
    }

    private func startEnvironmentMonitors() {
        pathMonitor.pathUpdateHandler = { [weak self] path in
            let status: String = switch path.status {
            case .satisfied: "satisfied"
            case .unsatisfied: "unsatisfied"
            default: "requiresConnection"
            }
            var event: [String: JSONValue] = [
                "status": .string(status),
                "expensive": .bool(path.isExpensive),
                "constrained": .bool(path.isConstrained),
            ]
            let interface: String? = if path.usesInterfaceType(.wifi) { "wifi" }
                else if path.usesInterfaceType(.cellular) { "cellular" }
                else if path.usesInterfaceType(.wiredEthernet) { "wired" }
                else if path.status == .satisfied { "other" } else { nil }
            if let interface { event["interface"] = .string(interface) }
            let satisfied = path.status == .satisfied
            let signature = "\(status)|\(interface ?? "")|\(path.isExpensive)|\(path.isConstrained)"
            Task { @MainActor in self?.networkChanged(event, satisfied: satisfied, signature: signature) }
        }
        pathMonitor.start(queue: DispatchQueue(label: "dev.yeyito.exocortex.path"))

        NotificationCenter.default.addObserver(
            forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.events.emit("memory.warning") }
        }
    }

    private func networkChanged(_ event: [String: JSONValue], satisfied: Bool, signature: String) {
        guard signature != lastPathSignature else { return }
        let isFirst = lastPathSignature == nil
        lastPathSignature = signature
        network = .object(event)
        events.emit("network", event)
        if !isFirst { ssh.networkPathChanged(satisfied: satisfied) }
    }
}

extension UIColor {
    convenience init?(hex: String) {
        var text = hex.trimmingCharacters(in: .whitespaces)
        guard text.hasPrefix("#") else { return nil }
        text.removeFirst()
        guard text.count == 6, let value = UInt32(text, radix: 16) else { return nil }
        self.init(red: CGFloat((value >> 16) & 0xFF) / 255, green: CGFloat((value >> 8) & 0xFF) / 255,
                  blue: CGFloat(value & 0xFF) / 255, alpha: 1)
    }
}
