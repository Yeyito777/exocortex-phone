import Foundation
import os
import UIKit

/// A reply typed into a notification. It is written to disk first and leaves
/// it only when whale has taken it (`PUT /v1/reply/<id>`, one id is one message
/// however often it is sent), so a reply from the lock screen with no network
/// goes out later instead of being lost.
@MainActor
final class NotificationReplies {
    struct Reply: Codable, Equatable {
        let id: String
        let convId: String
        let text: String
        let createdAt: Int
        var notified: Bool?
    }

    private static let connectWait: TimeInterval = 15
    private let log = Logger(subsystem: "dev.yeyito.exocortex-phone", category: "replies")
    private let dir: URL
    private let ssh: SSHConnection
    private let notifications: Notifications
    private let reporter: Reporter
    private var running: Task<Void, Never>?
    private var again = false

    init(ssh: SSHConnection, notifications: Notifications, reporter: Reporter, appSupport: URL) {
        self.ssh = ssh
        self.notifications = notifications
        self.reporter = reporter
        dir = appSupport.appendingPathComponent("NotificationReplies", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [
            .protectionKey: FileProtectionType.completeUntilFirstUserAuthentication,
        ])
    }

    /// Returns when the reply is on whale, or waiting on disk with a note saying so.
    func send(_ text: String, to convId: String) async {
        let reply = Reply(id: UUID().uuidString.lowercased(), convId: convId, text: text,
                          createdAt: Int(Date().timeIntervalSince1970 * 1000), notified: nil)
        guard save(reply) else {
            await notifications.postLocal(id: "reply-\(reply.id)", title: "Not sent", body: text, threadId: convId)
            return
        }
        await drain()
    }

    /// Send what waits: after a reply, when the link comes up, when the app opens.
    func drain() async {
        if let running {
            again = true
            await running.value
            return
        }
        guard !waiting().isEmpty else { return }
        let task = Task { [weak self] in
            guard let self else { return }
            let work = UIApplication.shared.beginBackgroundTask(withName: "Notification reply")
            repeat {
                self.again = false
                await self.deliverAll()
            } while self.again && !self.waiting().isEmpty
            self.running = nil
            if work != .invalid { UIApplication.shared.endBackgroundTask(work) }
        }
        running = task
        await task.value
    }

    private func deliverAll() async {
        if await connected() {
            let http = UpdateHTTPClient(ssh: ssh)
            for reply in waiting() {
                for attempt in 0..<3 {
                    if attempt > 0 { try? await Task.sleep(for: .seconds(2)) }
                    if await deliver(reply, http: http) { break }
                }
            }
        }
        for var reply in waiting() where reply.notified != true {
            reply.notified = true
            save(reply)
            await notifications.postLocal(id: "reply-\(reply.id)", title: "Not sent yet", body: reply.text, threadId: reply.convId)
        }
    }

    /// True when there is nothing more to do for this reply.
    private func deliver(_ reply: Reply, http: UpdateHTTPClient) async -> Bool {
        do {
            let response = try await http.request("PUT", "/v1/reply/\(reply.id)?conv=\(reply.convId)",
                                                  body: Data(reply.text.utf8), timeout: 15, maxBytes: 64 * 1024)
            guard response.status == 200 else {
                log.error("reply refused: \(response.status)")
                reporter.report("reply_failed", message: "HTTP \(response.status)", data: nil)
                return false
            }
            try? FileManager.default.removeItem(at: url(reply.id))
            if reply.notified == true { await notifications.remove(ids: ["reply-\(reply.id)"], threadId: nil) }
            await notifications.answered(threadId: reply.convId)
            reporter.report("reply_sent", message: nil, data: ["ms": .int(Int(Date().timeIntervalSince1970 * 1000) - reply.createdAt)])
            return true
        } catch {
            log.error("reply failed: \(String(describing: error), privacy: .public)")
            return false
        }
    }

    private func connected() async -> Bool {
        await ssh.wake()
        let deadline = Date().addingTimeInterval(Self.connectWait)
        while !ssh.isConnected, Date() < deadline { try? await Task.sleep(for: .milliseconds(100)) }
        return ssh.isConnected
    }

    // MARK: Disk

    private func url(_ id: String) -> URL { dir.appendingPathComponent("\(id).json") }

    @discardableResult
    private func save(_ reply: Reply) -> Bool {
        guard let data = try? JSONEncoder().encode(reply) else { return false }
        return (try? data.write(to: url(reply.id), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])) != nil
    }

    private func waiting() -> [Reply] {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? []
        return names.filter { $0.hasSuffix(".json") }
            .compactMap { try? JSONDecoder().decode(Reply.self, from: Data(contentsOf: dir.appendingPathComponent($0))) }
            .sorted { $0.createdAt < $1.createdAt }
    }
}
