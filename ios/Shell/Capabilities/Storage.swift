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

    private func readSync(_ key: String) throws -> String? {
        do {
            return try String(contentsOf: fileURL(key), encoding: .utf8)
        } catch CocoaError.fileReadNoSuchFile {
            return nil
        }
    }

    private func removeSync(_ key: String) throws {
        do {
            try FileManager.default.removeItem(at: fileURL(key))
        } catch CocoaError.fileNoSuchFile {
            // Retrying a successful removal is harmless.
        }
    }

    private func writeSync(_ key: String, _ value: String) throws {
        let url = fileURL(key)
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data(value.utf8).write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    private func keysSync(prefix: String) throws -> [String] {
        // A silent partial enumeration could authorize deletion of legacy
        // originals or make protected drafts look empty on a locked device.
        let fm = FileManager.default
        let base = prefix.lastIndex(of: "/").map { String(prefix[...$0]) } ?? ""
        var folders = [base]
        var keys: [String] = []
        while let folder = folders.popLast() {
            let dir = folder.isEmpty ? root : root.appendingPathComponent(folder, isDirectory: true)
            let names: [String]
            do {
                names = try fm.contentsOfDirectory(atPath: dir.path)
            } catch CocoaError.fileReadNoSuchFile where folder == base {
                return []
            }
            for name in names {
                let relative = folder + name
                guard relative.hasPrefix(prefix) else { continue }
                if name.hasSuffix(Self.suffix) {
                    keys.append(String(relative.dropLast(Self.suffix.count)))
                } else if try fm.attributesOfItem(atPath: dir.appendingPathComponent(name).path)[.type] as? FileAttributeType == .typeDirectory {
                    folders.append(relative + "/")
                }
            }
        }
        return keys.sorted()
    }

    // MARK: Synchronous API (launch-time native work, e.g. LegacyMigration)

    func getNow(_ key: String) throws -> String? { try queue.sync { try readSync(key) } }
    func setNow(_ key: String, _ value: String) throws { try queue.sync { try writeSync(key, value) } }
    func keysNow(prefix: String) throws -> [String] { try queue.sync { try keysSync(prefix: prefix) } }

    // MARK: Bridge API

    func get(_ key: String) async throws -> String? {
        try Self.validate(key: key)
        return try await run { try self.readSync(key) }
    }

    func getMany(_ keys: [String]) async throws -> [String: String?] {
        try keys.forEach { try Self.validate(key: $0) }
        return try await run {
            var result: [String: String?] = [:]
            for key in keys { result[key] = .some(try self.readSync(key)) }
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
        try await run { try self.removeSync(key) }
    }

    func list(prefix: String) async throws -> [String] {
        try Self.validate(prefix: prefix)
        return try await run { try self.keysSync(prefix: prefix) }
    }

    func removePrefix(_ prefix: String) async throws {
        try Self.validate(prefix: prefix)
        try await run {
            for key in try self.keysSync(prefix: prefix) {
                try self.removeSync(key)
            }
        }
    }
}
