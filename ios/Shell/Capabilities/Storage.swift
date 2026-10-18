import Foundation

/// Durable key/value storage owned by the shell (survives bundle swaps and
/// WebKit data eviction). One file per key under Application Support/storage,
/// written atomically with complete-until-first-auth protection. All file
/// I/O runs on one serial queue, so calls apply in the order they were made.
final class Storage: @unchecked Sendable {
    private let root: URL
    private let queue = DispatchQueue(label: "dev.yeyito.exocortex.storage", qos: .userInitiated)
    /// Value files carry a suffix outside the key alphabet so the key `a`
    /// (file `a~`) never collides with the directory of key `a/b`.
    private static let suffix = "~"

    init(root: URL) {
        self.root = root
        try? FileManager.default.createDirectory(at: root, withIntermediateDirectories: true, attributes: [
            .protectionKey: FileProtectionType.completeUntilFirstUserAuthentication,
        ])
    }

    static func validate(key: String) throws {
        let segments = key.split(separator: "/", omittingEmptySubsequences: false)
        guard !key.isEmpty, key.utf8.count <= 1024, !segments.isEmpty else {
            throw BridgeError.badParams("invalid storage key")
        }
        for segment in segments {
            guard !segment.isEmpty, segment != ".", segment != "..",
                  segment.utf8.allSatisfy({ byte in
                      (byte >= 0x30 && byte <= 0x39) || (byte >= 0x41 && byte <= 0x5A) || (byte >= 0x61 && byte <= 0x7A)
                          || byte == 0x2E || byte == 0x5F || byte == 0x2D
                  }) else {
                throw BridgeError.badParams("invalid storage key \"\(key)\": segments are [A-Za-z0-9._-]")
            }
        }
    }

    static func validate(prefix: String) throws {
        guard prefix.utf8.allSatisfy({ byte in
            (byte >= 0x30 && byte <= 0x39) || (byte >= 0x41 && byte <= 0x5A) || (byte >= 0x61 && byte <= 0x7A)
                || byte == 0x2E || byte == 0x5F || byte == 0x2D || byte == 0x2F
        }), !prefix.contains("..") else {
            throw BridgeError.badParams("invalid storage prefix")
        }
    }

    private func fileURL(_ key: String) -> URL {
        root.appendingPathComponent(key + Self.suffix, isDirectory: false)
    }

    private func run<T: Sendable>(_ work: @escaping @Sendable () throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { continuation in
            queue.async { continuation.resume(with: Result { try work() }) }
        }
    }

    // MARK: Synchronous core (storage queue)

    private func readSync(_ key: String) -> String? {
        guard let data = try? Data(contentsOf: fileURL(key)) else { return nil }
        return String(decoding: data, as: UTF8.self)
    }

    private func writeSync(_ key: String, _ value: String) throws {
        let url = fileURL(key)
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data(value.utf8).write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    private func keysSync(prefix: String) -> [String] {
        // Walk only the directory the prefix pins down.
        let dirPart = prefix.contains("/") ? String(prefix[..<prefix.lastIndex(of: "/")!]) : ""
        let start = dirPart.isEmpty ? root : root.appendingPathComponent(dirPart, isDirectory: true)
        guard let enumerator = FileManager.default.enumerator(atPath: start.path) else { return [] }
        let base = dirPart.isEmpty ? "" : dirPart + "/"
        var keys: [String] = []
        for case let relative as String in enumerator where relative.hasSuffix(Self.suffix) {
            let key = base + String(relative.dropLast(Self.suffix.count))
            if key.hasPrefix(prefix) { keys.append(key) }
        }
        return keys.sorted()
    }

    // MARK: Synchronous API (launch-time native work, e.g. LegacyMigration)

    func getNow(_ key: String) -> String? { queue.sync { readSync(key) } }
    func setNow(_ key: String, _ value: String) throws { try queue.sync { try writeSync(key, value) } }
    func keysNow(prefix: String) -> [String] { queue.sync { keysSync(prefix: prefix) } }

    // MARK: Bridge API

    func get(_ key: String) async throws -> String? {
        try Self.validate(key: key)
        return try await run { self.readSync(key) }
    }

    func getMany(_ keys: [String]) async throws -> [String: String?] {
        try keys.forEach { try Self.validate(key: $0) }
        return try await run {
            var result: [String: String?] = [:]
            for key in keys { result[key] = .some(self.readSync(key)) }
            return result
        }
    }

    func set(_ key: String, _ value: String) async throws {
        try Self.validate(key: key)
        try await run { try self.writeSync(key, value) }
    }

    func setMany(_ entries: [String: String]) async throws {
        try entries.keys.forEach { try Self.validate(key: $0) }
        try await run { for (key, value) in entries { try self.writeSync(key, value) } }
    }

    func remove(_ key: String) async throws {
        try Self.validate(key: key)
        try await run { try? FileManager.default.removeItem(at: self.fileURL(key)) }
    }

    func list(prefix: String) async throws -> [String] {
        try Self.validate(prefix: prefix)
        return try await run { self.keysSync(prefix: prefix) }
    }

    func removePrefix(_ prefix: String) async throws {
        try Self.validate(prefix: prefix)
        try await run {
            for key in self.keysSync(prefix: prefix) {
                try? FileManager.default.removeItem(at: self.fileURL(key))
            }
        }
    }
}
