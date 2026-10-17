import CryptoKit
import Foundation

/// On-disk bundle storage (docs/UPDATES.md "Shell behaviour"):
///
///     Application Support/objects/<sha256>          verified, content-addressed
///     Application Support/bundles/<version>/        materialised bundles
///     Application Support/bundles/.staging-<v>/     in-progress staging
///     Application Support/state.json                UpdateState
///
/// An actor so hashing and file I/O stay off the main thread.
actor BundleStore {
    nonisolated let objectsDir: URL
    nonisolated let bundlesDir: URL
    nonisolated let stateURL: URL
    nonisolated let embeddedRoot: URL
    nonisolated static let releaseFileName = ".exo-release.json"

    init(appSupport: URL) {
        objectsDir = appSupport.appendingPathComponent("objects", isDirectory: true)
        bundlesDir = appSupport.appendingPathComponent("bundles", isDirectory: true)
        stateURL = appSupport.appendingPathComponent("state.json")
        embeddedRoot = Bundle.main.resourceURL!.appendingPathComponent("WebBundle", isDirectory: true)
        for dir in [objectsDir, bundlesDir] {
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [
                .protectionKey: FileProtectionType.completeUntilFirstUserAuthentication,
            ])
        }
    }

    // MARK: Synchronous reads used once at launch (tiny files)

    nonisolated func loadStateSync() -> UpdateState {
        guard let data = try? Data(contentsOf: stateURL),
              let state = try? JSONDecoder().decode(UpdateState.self, from: data) else { return UpdateState() }
        return state
    }

    nonisolated func embeddedIdentity() -> BundleIdentity {
        let url = embeddedRoot.appendingPathComponent("bundle.json")
        if let data = try? Data(contentsOf: url), let identity = try? JSONDecoder().decode(BundleIdentity.self, from: data) {
            return identity
        }
        return BundleIdentity(version: "00000000.000000-embedded", createdAt: nil, minShellBuild: nil)
    }

    nonisolated func bundleRoot(_ version: String) -> URL {
        bundlesDir.appendingPathComponent(version, isDirectory: true)
    }

    nonisolated func manifestSync(_ version: String) -> ReleaseManifest? {
        let url = bundleRoot(version).appendingPathComponent(Self.releaseFileName)
        guard let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(ReleaseManifest.self, from: data)
    }

    /// A bundle is usable when its release file and entry exist.
    nonisolated func isComplete(_ version: String) -> Bool {
        guard let manifest = manifestSync(version) else { return false }
        return FileManager.default.fileExists(atPath: bundleRoot(version).appendingPathComponent(manifest.entryPath).path)
    }

    nonisolated func saveStateSync(_ state: UpdateState) {
        guard let data = try? JSONEncoder().encode(state) else { return }
        try? data.write(to: stateURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    // MARK: Async

    func saveState(_ state: UpdateState) {
        saveStateSync(state)
    }

    func hasObject(_ file: ReleaseManifest.File) -> Bool {
        let url = objectsDir.appendingPathComponent(file.sha256)
        let size = (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? Int) ?? -1
        return size == file.size
    }

    /// Verifies and stores a downloaded object.
    func putObject(_ file: ReleaseManifest.File, data: Data) throws {
        guard data.count == file.size else {
            throw StoreError("\(file.path): size \(data.count) ≠ \(file.size)")
        }
        guard Self.sha256(data) == file.sha256.lowercased() else {
            throw StoreError("\(file.path): SHA-256 mismatch")
        }
        try data.write(to: objectsDir.appendingPathComponent(file.sha256.lowercased()),
                       options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    /// Materialises `manifest` from verified objects into `.staging-<v>`,
    /// re-verifies every file, then renames into place.
    func materialise(_ manifest: ReleaseManifest) throws {
        let fm = FileManager.default
        guard BundlePath.isSafe(manifest.version), !manifest.version.contains("/") else {
            throw StoreError("unsafe version \(manifest.version)")
        }
        let staging = bundlesDir.appendingPathComponent(".staging-\(manifest.version)", isDirectory: true)
        try? fm.removeItem(at: staging)
        try fm.createDirectory(at: staging, withIntermediateDirectories: true)
        do {
            var seen = Set<String>()
            for file in manifest.files {
                guard BundlePath.isSafe(file.path), seen.insert(file.path).inserted else {
                    throw StoreError("unsafe or duplicate path \(file.path)")
                }
                let destination = staging.appendingPathComponent(file.path)
                try fm.createDirectory(at: destination.deletingLastPathComponent(), withIntermediateDirectories: true)
                // copyItem clones on APFS: no extra space, independent file.
                try fm.copyItem(at: objectsDir.appendingPathComponent(file.sha256.lowercased()), to: destination)
            }
            for file in manifest.files {
                let data = try Data(contentsOf: staging.appendingPathComponent(file.path))
                guard data.count == file.size, Self.sha256(data) == file.sha256.lowercased() else {
                    throw StoreError("\(file.path): verification failed after staging")
                }
            }
            guard seen.contains(manifest.entryPath) else { throw StoreError("entry \(manifest.entryPath) missing") }
            let release = try JSONEncoder().encode(manifest)
            try release.write(to: staging.appendingPathComponent(Self.releaseFileName), options: .atomic)
            let final = bundleRoot(manifest.version)
            try? fm.removeItem(at: final)
            try fm.moveItem(at: staging, to: final)
        } catch {
            try? fm.removeItem(at: staging)
            throw error
        }
    }

    func downloadedVersions() -> [String] {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: bundlesDir.path)) ?? []
        return names.filter { !$0.hasPrefix(".") }.sorted()
    }

    /// Deletes bundles not in `keep`, stale staging dirs, and objects no kept
    /// bundle references.
    func collectGarbage(keep: Set<String>) {
        let fm = FileManager.default
        var referenced = Set<String>()
        for name in (try? fm.contentsOfDirectory(atPath: bundlesDir.path)) ?? [] {
            if keep.contains(name), let manifest = manifestSync(name) {
                manifest.files.forEach { referenced.insert($0.sha256.lowercased()) }
            } else {
                try? fm.removeItem(at: bundlesDir.appendingPathComponent(name))
            }
        }
        for name in (try? fm.contentsOfDirectory(atPath: objectsDir.path)) ?? [] where !referenced.contains(name) {
            try? fm.removeItem(at: objectsDir.appendingPathComponent(name))
        }
    }

    static func sha256(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    struct StoreError: Error, LocalizedError {
        let message: String
        init(_ message: String) { self.message = message }
        var errorDescription: String? { message }
    }
}
