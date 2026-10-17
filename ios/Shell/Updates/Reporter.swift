import Foundation
import os

/// Device reports to the update server's `POST /v1/report`, so a publisher
/// can see what the phone booted without touching it. Reports are queued
/// (persisted, bounded) and sent whenever SSH is connected.
@MainActor
final class Reporter {
    private let log = Logger(subsystem: "dev.yeyito.exocortex-phone", category: "report")
    private let ssh: SSHConnection
    private let queueURL: URL
    private var pending: [JSONValue] = []
    private var flushing = false
    private var logBuffer: [JSONValue] = []
    private var logFlushTask: Task<Void, Never>?
    private var jsErrorsThisBoot = 0

    /// Current bundle version, read at report time.
    var bundleVersion: () -> String = { "unknown" }

    static let maxPending = 200
    static let maxBatch = 100
    static let maxBatchBytes = 60 * 1024

    init(ssh: SSHConnection, appSupport: URL) {
        self.ssh = ssh
        queueURL = appSupport.appendingPathComponent("reports-pending.json")
        if let data = try? Data(contentsOf: queueURL), let value = try? JSONValue.parse(data), let array = value.arrayValue {
            pending = array
        }
    }

    func report(_ event: String, message: String? = nil, data: JSONValue? = nil) {
        var body: [String: JSONValue] = [
            "at": .string(ISO8601DateFormatter().string(from: Date())),
            "device": .string(DeviceInfo.summary),
            "deviceId": .string(DeviceInfo.vendorId),
            "shellBuild": .int(DeviceInfo.shellBuild),
            "bundleVersion": .string(bundleVersion()),
            "event": .string(event),
        ]
        if let message { body["message"] = .string(message) }
        if let data { body["data"] = data }
        log.info("report \(event, privacy: .public) \(message ?? "", privacy: .public)")
        pending.append(.object(body))
        if pending.count > Self.maxPending { pending.removeFirst(pending.count - Self.maxPending) }
        persist()
        flush()
    }

    /// `shell.log` warn/error lines, batched into one `log` report per 5 s.
    func log(level: String, message: String, data: JSONValue?) {
        guard logBuffer.count < 20 else { return }
        var entry: [String: JSONValue] = ["level": .string(level), "message": .string(String(message.prefix(1000)))]
        if let data, let encoded = try? data.jsonData(), encoded.count <= 1500 { entry["data"] = data }
        logBuffer.append(.object(entry))
        guard logFlushTask == nil else { return }
        logFlushTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(5))
            guard let self else { return }
            self.logFlushTask = nil
            let entries = self.logBuffer
            self.logBuffer = []
            guard !entries.isEmpty else { return }
            let first = entries.first?["message"]?.stringValue ?? ""
            self.report("log", message: entries.count == 1 ? first : "\(entries.count) log entries", data: ["entries": .array(entries)])
        }
    }

    func jsError(message: String, data: JSONValue?) {
        jsErrorsThisBoot += 1
        guard jsErrorsThisBoot <= 20 else { return }
        let small = data.flatMap { try? $0.jsonData() }.map { $0.count <= 8000 } ?? true
        report("js_error", message: String(message.prefix(2000)), data: small ? data : nil)
    }

    func pageDidReload() { jsErrorsThisBoot = 0 }

    private func persist() {
        let snapshot = JSONValue.array(pending)
        let url = queueURL
        Task.detached(priority: .utility) {
            guard let data = try? snapshot.jsonData() else { return }
            try? data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        }
    }

    /// Sends queued reports in order, batched (the server takes an array of
    /// ≤ 100, body ≤ 64 KiB); stops at the first failure (retried on the
    /// next report or reconnect).
    func flush() {
        guard !flushing, !pending.isEmpty, ssh.isConnected else { return }
        flushing = true
        Task { [weak self] in
            guard let self else { return }
            let http = UpdateHTTPClient(ssh: self.ssh)
            while !self.pending.isEmpty, self.ssh.isConnected {
                var batch: [JSONValue] = []
                var bytes = 2
                for report in self.pending.prefix(Self.maxBatch) {
                    let size = ((try? report.jsonData())?.count ?? 0) + 1
                    if !batch.isEmpty && bytes + size > Self.maxBatchBytes { break }
                    batch.append(report)
                    bytes += size
                }
                do {
                    let response = try await http.post("/v1/report", json: try JSONValue.array(batch).jsonData())
                    if (200..<300).contains(response.status) {
                        self.pending.removeFirst(batch.count)
                    } else {
                        self.log.error("reports rejected: HTTP \(response.status)")
                        // A malformed batch would wedge the queue: drop it.
                        if (400..<500).contains(response.status) { self.pending.removeFirst(batch.count) }
                        break
                    }
                } catch {
                    self.log.error("report failed: \(error.localizedDescription, privacy: .public)")
                    break
                }
            }
            self.persist()
            self.flushing = false
        }
    }
}
