import Foundation

/// Release manifest served by the update server (docs/UPDATES.md).
struct ReleaseManifest: Codable, Sendable, Equatable {
    struct File: Codable, Sendable, Equatable {
        let path: String
        let sha256: String
        let size: Int
    }

    var schema: Int?
    let version: String
    let createdAt: String
    var minShellBuild: Int?
    var applyImmediately: Bool?
    var notes: String?
    var entry: String?
    let files: [File]

    var entryPath: String { entry ?? "index.html" }
}

/// `bundle.json` inside an embedded (or any) bundle.
struct BundleIdentity: Codable, Sendable {
    let version: String
    var createdAt: String?
    var minShellBuild: Int?
}

/// Persistent updater state (`Application Support/state.json`).
struct UpdateState: Codable, Sendable {
    struct Staged: Codable, Sendable, Equatable {
        let version: String
        let createdAt: String
        var notes: String?
        var applyImmediately: Bool?
    }

    struct Record: Codable, Sendable {
        var createdAt: String?
        /// Reached `shell.ready` at least once.
        var healthy = false
        var failedBoots = 0
        /// Failed (boot timeout / crash loop) or rolled back: never staged again.
        var rejected = false
    }

    /// Active downloaded bundle; nil means the embedded bundle.
    var active: String?
    var previousGood: String?
    var staged: Staged?
    var records: [String: Record] = [:]
    /// Newest server version already processed: the long-poll `have`.
    var lastSeen: String?
    /// Launches since the last `shell.ready` (escape hatch after 2).
    var launchesWithoutReady = 0
    var skippedMinShellReported: [String] = []

    func record(_ version: String) -> Record { records[version] ?? Record() }
}

/// The bundle the web view is currently serving.
struct BootBundle: Sendable {
    enum Source: String, Sendable { case embedded, downloaded }

    let version: String
    let source: Source
    let root: URL
    let entry: String
    let createdAt: String?
    /// Has not reached `shell.ready` yet (cleared once it does).
    var firstBoot: Bool
}

enum BundlePath {
    /// Accepts relative `/`-separated paths with no empty, `.`, `..` or
    /// hidden segments (hidden names are reserved for shell metadata).
    static func isSafe(_ path: String) -> Bool {
        guard !path.isEmpty, !path.hasPrefix("/"), !path.contains("\\"), !path.contains("\0") else { return false }
        return path.split(separator: "/", omittingEmptySubsequences: false).allSatisfy { segment in
            !segment.isEmpty && !segment.hasPrefix(".")
        }
    }
}
