import Foundation
import Network

/// Minimal HTTP/1.1 client for the update server on whale, one request per
/// SSH direct-tcpip channel to 127.0.0.1:46283. The server always sends
/// `Content-Length` and `Connection: close`, so a response is simply
/// everything until the channel closes.
@MainActor
struct UpdateHTTPClient {
    nonisolated static let port = 46_283

    struct Response: Sendable {
        let status: Int
        let headers: [String: String]
        let body: Data
    }

    struct HTTPError: Error, LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }

    let ssh: SSHConnection

    func get(_ path: String, timeout: Double, maxBytes: Int = 64 * 1024 * 1024) async throws -> Response {
        try await request("GET", path, body: nil, timeout: timeout, maxBytes: maxBytes)
    }

    func post(_ path: String, json: Data, timeout: Double = 20) async throws -> Response {
        try await request("POST", path, body: json, timeout: timeout, maxBytes: 1024 * 1024)
    }

    func request(_ method: String, _ path: String, body: Data?, timeout: Double, maxBytes: Int) async throws -> Response {
        let collector = HTTPResponseCollector(maxBytes: maxBytes)
        #if targetEnvironment(simulator)
        if let port = Self.simulatorDirectPort {
            return try await directRequest(method, path, body: body, port: port, collector: collector, timeout: timeout)
        }
        #endif
        let channelId = try await ssh.openChannel(port: Self.port, owner: .shell) { _ in collector }
        let request = Self.requestBytes(method, path, body: body)
        do {
            try await ssh.write(channelId: channelId) { request }
        } catch {
            ssh.closeChannel(channelId)
            throw error
        }
        let ssh = self.ssh
        let raw: Data
        do {
            raw = try await withTaskCancellationHandler {
                try await withDeadline(timeout, "\(method) \(path)") { try await collector.response() }
            } onCancel: {
                collector.cancel()
            }
        } catch {
            ssh.closeChannel(channelId)
            throw error
        }
        ssh.closeChannel(channelId)
        return try Self.parse(raw)
    }

    /// A large body in chunks, so a slow link shows progress between them and
    /// a cancelled task stops at the next one.
    /// Check again inside the SSH payload callback, which can run on a queued
    /// writer long after the file read or channel open.
    func upload(_ method: String, _ path: String, body: Data, contentType: String, chunkBytes: Int,
                responseTimeout: Double = 20, beforeWrite: @escaping @Sendable () throws -> Void) async throws -> Response {
        try Task.checkCancellation()
        try beforeWrite()
        let collector = HTTPResponseCollector(maxBytes: 64 * 1024)
        let channelId = try await ssh.openChannel(port: Self.port, owner: .shell) { _ in collector }
        let ssh = self.ssh
        do {
            let head = Self.head(method, path, contentType: contentType, contentLength: body.count)
            try Task.checkCancellation()
            try await ssh.write(channelId: channelId, provesLink: true) {
                try beforeWrite()
                return head
            }
            var offset = 0
            while offset < body.count {
                try Task.checkCancellation()
                let chunk = body.subdata(in: offset..<min(offset + chunkBytes, body.count))
                try await ssh.write(channelId: channelId, provesLink: true) {
                    try beforeWrite()
                    return chunk
                }
                offset += chunk.count
            }
            let raw = try await withTaskCancellationHandler {
                try await withDeadline(responseTimeout, "\(method) \(path)") { try await collector.response() }
            } onCancel: {
                collector.cancel()
            }
            ssh.closeChannel(channelId)
            return try Self.parse(raw)
        } catch {
            ssh.closeChannel(channelId)
            throw error
        }
    }

    nonisolated static func head(_ method: String, _ path: String, contentType: String?, contentLength: Int?) -> Data {
        var head = "\(method) \(path) HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\nConnection: close\r\nUser-Agent: exocortex-shell\r\n"
        if let contentLength {
            head += "Content-Type: \(contentType ?? "application/json")\r\nContent-Length: \(contentLength)\r\n"
        }
        head += "\r\n"
        return Data(head.utf8)
    }

    nonisolated static func requestBytes(_ method: String, _ path: String, body: Data?) -> Data {
        var payload = head(method, path, contentType: nil, contentLength: body?.count)
        if let body { payload.append(body) }
        return payload
    }

    #if targetEnvironment(simulator)
    /// Simulator-only test hook: `EXO_UPDATES_DIRECT_PORT=<port>` sends update
    /// requests over plain TCP to 127.0.0.1:<port> on the Mac (a local copy
    /// of server/ with a scratch state dir) instead of whale. Never compiled
    /// into device builds.
    static let simulatorDirectPort: UInt16? = ProcessInfo.processInfo.environment["EXO_UPDATES_DIRECT_PORT"].flatMap { UInt16($0) }

    private func directRequest(_ method: String, _ path: String, body: Data?, port: UInt16,
                               collector: HTTPResponseCollector, timeout: Double) async throws -> Response {
        let connection = NWConnection(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: port)!, using: .tcp)
        @Sendable func receive() {
            connection.receive(minimumIncompleteLength: 1, maximumLength: 1 << 20) { data, _, complete, error in
                if let data, !data.isEmpty { collector.received(data) { _ in } }
                if complete || error != nil { collector.closed(error: error.map { "\($0)" }) } else { receive() }
            }
        }
        connection.start(queue: .global())
        connection.send(content: Self.requestBytes(method, path, body: body), completion: .contentProcessed { _ in })
        receive()
        defer { connection.cancel() }
        let raw = try await withDeadline(timeout, "\(method) \(path)") { try await collector.response() }
        return try Self.parse(raw)
    }
    #endif

    nonisolated static func parse(_ raw: Data) throws -> Response {
        guard let separator = raw.range(of: Data("\r\n\r\n".utf8)) else {
            throw HTTPError(message: raw.isEmpty ? "Empty response (is the update server running?)" : "Malformed HTTP response")
        }
        let headText = String(decoding: raw[raw.startIndex..<separator.lowerBound], as: UTF8.self)
        var lines = headText.components(separatedBy: "\r\n")
        let statusLine = lines.removeFirst()
        let statusParts = statusLine.split(separator: " ", maxSplits: 2)
        guard statusParts.count >= 2, statusParts[0].hasPrefix("HTTP/1."), let status = Int(statusParts[1]) else {
            throw HTTPError(message: "Malformed status line: \(statusLine.prefix(80))")
        }
        var headers: [String: String] = [:]
        for line in lines {
            guard let colon = line.firstIndex(of: ":") else { continue }
            let name = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
            headers[name] = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
        }
        var body = Data(raw[separator.upperBound...])
        if let lengthText = headers["content-length"], let length = Int(lengthText) {
            guard body.count >= length else {
                throw HTTPError(message: "Truncated response: \(body.count) of \(length) bytes")
            }
            body = body.prefix(length)
        }
        return Response(status: status, headers: headers, body: body)
    }
}

/// Collects a channel's bytes until the declared Content-Length is complete
/// or the channel closes, whichever is first.
final class HTTPResponseCollector: ForwardedChannelSink, @unchecked Sendable {
    private let lock = NSLock()
    private let maxBytes: Int
    private var buffer = Data()
    private var finished: Result<Data, Error>?
    private var waiter: CheckedContinuation<Data, Error>?
    private var expectedTotal: Int?

    init(maxBytes: Int) { self.maxBytes = maxBytes }

    func received(_ data: Data, credit: @escaping @Sendable (Int) -> Void) {
        lock.lock()
        if finished == nil {
            buffer.append(data)
            if buffer.count > maxBytes {
                finish(.failure(UpdateHTTPClient.HTTPError(message: "Response exceeds \(maxBytes) bytes")))
            } else {
                if expectedTotal == nil { expectedTotal = Self.expectedTotal(buffer) }
                if let expectedTotal, buffer.count >= expectedTotal { finish(.success(buffer)) }
            }
        }
        lock.unlock()
        credit(data.count)
    }

    func closed(error: String?) {
        lock.lock()
        if finished == nil { finish(.success(buffer)) }
        lock.unlock()
    }

    private static func expectedTotal(_ buffer: Data) -> Int? {
        guard let separator = buffer.range(of: Data("\r\n\r\n".utf8)) else { return nil }
        let head = String(decoding: buffer[buffer.startIndex..<separator.lowerBound], as: UTF8.self).lowercased()
        for line in head.components(separatedBy: "\r\n") where line.hasPrefix("content-length:") {
            if let length = Int(line.dropFirst("content-length:".count).trimmingCharacters(in: .whitespaces)) {
                return (separator.upperBound - buffer.startIndex) + length
            }
        }
        return nil
    }

    /// Locked by caller.
    private func finish(_ result: Result<Data, Error>) {
        finished = result
        if let waiter {
            self.waiter = nil
            waiter.resume(with: result)
        }
    }

    func cancel() {
        lock.lock()
        if finished == nil { finish(.failure(CancellationError())) }
        lock.unlock()
    }

    func response() async throws -> Data {
        try await withCheckedThrowingContinuation { continuation in
            lock.lock()
            if let finished {
                lock.unlock()
                continuation.resume(with: finished)
            } else {
                waiter = continuation
                lock.unlock()
            }
        }
    }
}
