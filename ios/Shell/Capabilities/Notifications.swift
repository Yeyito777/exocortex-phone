import Foundation
import UIKit
import UserNotifications

/// Local notifications, badge, APNs registration, and tap routing. Installed
/// as the notification-center delegate at launch so cold-launch taps are seen.
@MainActor
final class Notifications: NSObject, UNUserNotificationCenterDelegate {
    private let events: EventHub
    private let center = UNUserNotificationCenter.current()
    /// Delivers taps: before the first `shell.hello` they become
    /// `hello.launch.notificationTap`, afterwards `notifications.tapped` events.
    var onTap: (JSONValue) -> Void = { _ in }
    /// A reply typed into a notification: its text and its conversation.
    var onReply: (String, String) async -> Void = { _, _ in }

    nonisolated private static let dataKey = "exoData"
    /// A message to the owner; it can be answered from the notification.
    nonisolated static let messageCategory = "message"
    nonisolated private static let replyAction = "reply"

    init(events: EventHub) {
        self.events = events
        super.init()
        center.delegate = self
        let reply = UNTextInputNotificationAction(identifier: Self.replyAction, title: "Reply", options: [],
                                                  textInputButtonTitle: "Send", textInputPlaceholder: "Message")
        center.setNotificationCategories([
            UNNotificationCategory(identifier: Self.messageCategory, actions: [reply], intentIdentifiers: []),
        ])
    }

    func status() async -> JSONValue {
        let settings = await center.notificationSettings()
        return ["authorization": .string(Self.name(settings.authorizationStatus))]
    }

    func request() async throws -> JSONValue {
        _ = try? await center.requestAuthorization(options: [.alert, .sound, .badge])
        return await status()
    }

    func post(_ params: BridgeParams) async throws {
        let id = try params.string("id")
        let content = UNMutableNotificationContent()
        content.title = try params.string("title")
        content.body = try params.string("body")
        if let subtitle = try params.optionalString("subtitle") { content.subtitle = subtitle }
        if let threadId = try params.optionalString("threadId") { content.threadIdentifier = threadId }
        if let category = try params.optionalString("category") { content.categoryIdentifier = category }
        if try params.optionalBool("sound") ?? true { content.sound = .default }
        if let data = params["data"] {
            content.userInfo = [Self.dataKey: String(decoding: try data.jsonData(), as: UTF8.self)]
        }
        try await center.add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
    }

    /// A notification the shell itself raises, with the app possibly in the background.
    func postLocal(id: String, title: String, body: String, threadId: String) async {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.threadIdentifier = threadId
        content.sound = .default
        try? await center.add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
    }

    func remove(ids: [String]?, threadId: String?) async {
        var targets = Set(ids ?? [])
        if let threadId {
            for notification in await center.deliveredNotifications()
            where notification.request.content.threadIdentifier == threadId {
                targets.insert(notification.request.identifier)
            }
            for request in await center.pendingNotificationRequests() where request.content.threadIdentifier == threadId {
                targets.insert(request.identifier)
            }
        }
        if ids == nil && threadId == nil {
            center.removeAllDeliveredNotifications()
            center.removeAllPendingNotificationRequests()
            return
        }
        let list = Array(targets)
        center.removeDeliveredNotifications(withIdentifiers: list)
        center.removePendingNotificationRequests(withIdentifiers: list)
    }

    func setBadge(_ count: Int) async throws {
        try await center.setBadgeCount(max(0, count))
    }

    /// For what happens while the page, which knows the real count, is suspended.
    func changeBadge(by delta: Int) async {
        try? await setBadge(UIApplication.shared.applicationIconBadgeNumber + delta)
    }

    /// He answered a chat from its notification: the rest of it is read too.
    func answered(threadId: String) async {
        let rest = await center.deliveredNotifications().filter { $0.request.content.threadIdentifier == threadId }.count
        await remove(ids: nil, threadId: threadId)
        await changeBadge(by: -1 - rest)
    }

    // MARK: Push

    /// `aps-environment` from the embedded provisioning profile; nil when
    /// the build has no push entitlement.
    static let apsEnvironment: String? = {
        // Simulator builds carry no profile; they report unavailable too.
        guard let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"),
              let data = try? Data(contentsOf: url) else { return nil }
        let text = String(decoding: data, as: UTF8.self)
        guard let start = text.range(of: "<?xml"), let end = text.range(of: "</plist>") else { return nil }
        let plistData = Data(text[start.lowerBound..<end.upperBound].utf8)
        guard let plist = try? PropertyListSerialization.propertyList(from: plistData, format: nil) as? [String: Any],
              let entitlements = plist["Entitlements"] as? [String: Any] else { return nil }
        return entitlements["aps-environment"] as? String
    }()

    func register() throws {
        guard Self.apsEnvironment != nil else {
            throw BridgeError.unavailable("This build has no push entitlement")
        }
        UIApplication.shared.registerForRemoteNotifications()
    }

    func didRegister(token: Data) {
        let hex = token.map { String(format: "%02x", $0) }.joined()
        events.emit("push.token", ["token": .string(hex), "environment": .string(Self.apsEnvironment ?? "development")])
    }

    func didFailToRegister(_ error: Error) {
        events.emit("push.error", ["error": .string(error.localizedDescription)])
    }

    func didReceiveRemote(_ userInfo: [AnyHashable: Any]) {
        events.emit("push.received", ["data": Self.json(userInfo)])
    }

    // MARK: UNUserNotificationCenterDelegate

    // Completion-handler forms, not `async`: Swift's async thunk calls the
    // handler from a concurrency-pool thread, and for a tap that brings the
    // app back from the background UIKit's handler updates the app snapshot,
    // which asserts the main thread ("Call must be made on main thread",
    // NSInternalInconsistencyException → SIGABRT). Every tap on a banner while
    // the app was in the background, or not running, crashed it.

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        // The page decides: a remote push reaches it as `push.received` and
        // it posts its own notice, or none when he is reading that chat.
        let remote = notification.request.trigger is UNPushNotificationTrigger
        completionHandler(remote ? [] : [.banner, .sound, .list])
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let value = Self.tapValue(response)
        let done = UncheckedSendable(completionHandler)
        if response.actionIdentifier == Self.replyAction {
            let text = (response as? UNTextInputNotificationResponse)?.userText.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let convId = value.objectValue?["data"]?.objectValue?["convId"]?.stringValue ?? response.notification.request.content.threadIdentifier
            // iOS lets the app run until the handler is called, on the main thread.
            Task { @MainActor [weak self] in
                if !text.isEmpty, !convId.isEmpty { await self?.onReply(text, convId) }
                done.value()
            }
            return
        }
        // UIKit delivers this on the main thread; hop there if it ever doesn't.
        let deliver: @MainActor @Sendable () -> Void = { [weak self] in
            self?.onTap(value)
            done.value()
        }
        if Thread.isMainThread {
            MainActor.assumeIsolated { deliver() }
        } else {
            DispatchQueue.main.async { MainActor.assumeIsolated { deliver() } }
        }
    }

    nonisolated static func tapValue(_ response: UNNotificationResponse) -> JSONValue {
        let request = response.notification.request
        var tap: [String: JSONValue] = ["id": .string(request.identifier)]
        if !request.content.threadIdentifier.isEmpty { tap["threadId"] = .string(request.content.threadIdentifier) }
        let userInfo = request.content.userInfo
        if let encoded = userInfo[dataKey] as? String, let value = try? JSONValue.parse(Data(encoded.utf8)) {
            tap["data"] = value
        } else if request.trigger is UNPushNotificationTrigger {
            tap["data"] = JSONValue(foundation: plistSafe(userInfo))
        }
        return .object(tap)
    }

    // MARK: Helpers

    nonisolated private static func plistSafe(_ userInfo: [AnyHashable: Any]) -> [String: Any] {
        var result: [String: Any] = [:]
        for (key, value) in userInfo { result[String(describing: key)] = value }
        return result
    }

    nonisolated private static func json(_ userInfo: [AnyHashable: Any]) -> JSONValue {
        JSONValue(foundation: plistSafe(userInfo))
    }

    private static func name(_ status: UNAuthorizationStatus) -> String {
        switch status {
        case .notDetermined: "notDetermined"
        case .denied: "denied"
        case .authorized: "authorized"
        case .provisional: "provisional"
        case .ephemeral: "ephemeral"
        @unknown default: "notDetermined"
        }
    }
}
