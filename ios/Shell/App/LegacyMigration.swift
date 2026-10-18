import CryptoKit
import Foundation
import os

/// One-time hand-over of the previous native app's user data (same bundle id,
/// same container) to the web app. Idempotent and non-destructive:
///
/// 1. Copy (first launch with protected data available): the protected drafts
///    file → storage `legacy/old-app/drafts-v1` (raw JSON, decoded by
///    web/src/state/legacy-import.ts); the theme / completion-notification
///    defaults → `legacy/old-app/settings`; each preserved voice recording →
///    a recording in `audio.list` (+ `legacy/old-app/recordings` with the chat
///    it belonged to). The old chat cache is deleted (display-only).
/// 2. The web app imports, persists, verifies, then removes `legacy/old-app/*`.
/// 3. Cleanup (any later run): once every copied item's key is gone, the
///    originals are deleted. Until then they stay where the old app left them.
///
/// Progress is recorded in `Application Support/legacy-migration.json`, so a
/// crash between steps repeats at most the step in flight (copies are keyed
/// deterministically and the web import is idempotent).
enum LegacyMigration {
    static let draftsKey = "legacy/old-app/drafts-v1"
    static let settingsKey = "legacy/old-app/settings"
    static let recordingsKey = "legacy/old-app/recordings"
    static let prefix = "legacy/old-app/"

    private static let log = Logger(subsystem: "dev.yeyito.exocortex-phone", category: "migration")

    struct Marker: Codable {
        var draftsCopied = false
        var settingsCopied = false
        var recordingsCopied = false
        /// Old recording file names whose copies exist.
        var recordings: [String] = []
        var done = false
    }

    struct Paths {
        let appSupport: URL
        let caches: URL
        var marker: URL { appSupport.appendingPathComponent("legacy-migration.json") }
        var oldDrafts: URL { appSupport.appendingPathComponent("ProtectedDrafts/drafts-v1.json") }
        var oldRecordings: URL { appSupport.appendingPathComponent("Recordings", isDirectory: true) }
        var oldCache: URL { caches.appendingPathComponent("ExocortexSnapshots", isDirectory: true) }
        var newRecordings: URL { AudioRecorder.directory(appSupport: appSupport) }

        static var standard: Paths {
            let fm = FileManager.default
            return Paths(appSupport: fm.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0],
                         caches: fm.urls(for: .cachesDirectory, in: .userDomainMask)[0])
        }
    }

    private static let themeDefault = "exocortex.theme"
    private static let notificationsDefault = "notifications.completion"

    /// Runs synchronously (before the web view loads). Requires protected data
    /// (the old files are `.complete`-protected); callers defer otherwise.
    static func run(storage: Storage, paths: Paths = .standard, defaults: UserDefaults = .standard) {
        var marker = loadMarker(paths)
        if marker.done { return }
        let fm = FileManager.default
        let hasOldData = fm.fileExists(atPath: paths.oldDrafts.path)
            || !oldRecordingNames(paths).isEmpty
            || defaults.object(forKey: themeDefault) != nil
            || defaults.object(forKey: notificationsDefault) != nil
            || fm.fileExists(atPath: paths.oldCache.path)
        if !hasOldData && !marker.draftsCopied && !marker.settingsCopied && !marker.recordingsCopied {
            // Fresh install: nothing to migrate, ever.
            marker = Marker(draftsCopied: true, settingsCopied: true, recordingsCopied: true, done: true)
            saveMarker(marker, paths)
            return
        }
        do {
            try copy(&marker, storage: storage, paths: paths, defaults: defaults)
        } catch {
            log.error("copy step failed (will retry next launch): \(error.localizedDescription, privacy: .public)")
            return
        }
        cleanUp(&marker, storage: storage, paths: paths, defaults: defaults)
    }

    // MARK: Copy

    private static func copy(_ marker: inout Marker, storage: Storage, paths: Paths, defaults: UserDefaults) throws {
        let fm = FileManager.default
        var draftsJSON: Data?
        var draftsValid = true
        if fm.fileExists(atPath: paths.oldDrafts.path) {
            // Throws while the device is locked (`.complete` protection): retried later.
            let data = try Data(contentsOf: paths.oldDrafts)
            if (try? JSONSerialization.jsonObject(with: data)) is [Any] {
                draftsJSON = data
            } else {
                // Corrupt: leave the file (and so every original) untouched.
                draftsValid = false
                log.error("drafts-v1.json is not a JSON array; leaving it in place")
            }
        }
        if !marker.draftsCopied && draftsValid {
            if let draftsJSON {
                try storage.setNow(draftsKey, String(decoding: draftsJSON, as: UTF8.self))
                log.info("copied \(draftsJSON.count) bytes of drafts")
            }
            marker.draftsCopied = true
            try saveMarkerOrThrow(marker, paths)
        }

        if !marker.settingsCopied {
            var settings: [String: Any] = [:]
            if let theme = defaults.string(forKey: themeDefault) { settings["theme"] = theme }
            if defaults.object(forKey: notificationsDefault) != nil {
                settings["notificationsCompletion"] = defaults.bool(forKey: notificationsDefault)
            }
            if !settings.isEmpty {
                let data = try JSONSerialization.data(withJSONObject: settings, options: [.sortedKeys])
                try storage.setNow(settingsKey, String(decoding: data, as: UTF8.self))
                log.info("copied settings \(String(decoding: data, as: UTF8.self), privacy: .public)")
            }
            marker.settingsCopied = true
            try saveMarkerOrThrow(marker, paths)
        }

        if !marker.recordingsCopied {
            let names = oldRecordingNames(paths).filter { !marker.recordings.contains($0) }
            if !names.isEmpty {
                let contexts = contextIds(draftsJSON: draftsJSON, paths: paths)
                var entries = (storage.getNow(recordingsKey).flatMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) } as? [[String: Any]]) ?? []
                try fm.createDirectory(at: paths.newRecordings, withIntermediateDirectories: true)
                for name in names {
                    let entry = try copyRecording(name, paths: paths, contexts: contexts)
                    entries.removeAll { $0["recordingId"] as? String == entry["recordingId"] as? String }
                    entries.append(entry)
                    let data = try JSONSerialization.data(withJSONObject: entries, options: [.sortedKeys])
                    try storage.setNow(recordingsKey, String(decoding: data, as: UTF8.self))
                    marker.recordings.append(name)
                    try saveMarkerOrThrow(marker, paths)
                }
            }
            marker.recordingsCopied = true
            try saveMarkerOrThrow(marker, paths)
            // Display-only snapshots, read above for recording → chat mapping.
            try? fm.removeItem(at: paths.oldCache)
        }
    }

    /// Copies `Recordings/<name>` to the shell's recordings with metadata.
    /// The id is derived from the name, so a repeated copy is a no-op.
    private static func copyRecording(_ name: String, paths: Paths, contexts: [String: String]) throws -> [String: Any] {
        let fm = FileManager.default
        let source = paths.oldRecordings.appendingPathComponent(name)
        let stem = String(name.dropLast(4)).lowercased()
        let hex = stem.filter { $0.isHexDigit }
        let id = "legacy-" + String((hex.isEmpty ? Insecure.MD5.hash(data: Data(stem.utf8)).map { String(format: "%02x", $0) }.joined() : hex).prefix(32))
        let destination = paths.newRecordings.appendingPathComponent("\(id).wav")
        if !fm.fileExists(atPath: destination.path) {
            let staging = paths.newRecordings.appendingPathComponent(".\(id).wav.tmp")
            try? fm.removeItem(at: staging)
            try fm.copyItem(at: source, to: staging)
            _ = repairWav(staging)
            try fm.moveItem(at: staging, to: destination)
            try? fm.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication], ofItemAtPath: destination.path)
        }
        let attributes = try fm.attributesOfItem(atPath: destination.path)
        let size = attributes[.size] as? Int ?? 0
        let created = (try? fm.attributesOfItem(atPath: source.path)[.modificationDate] as? Date) ?? Date()
        let dataBytes = repairWav(destination) ?? max(0, size - 44)
        let recording: [String: Any] = [
            "recordingId": id,
            "mimeType": "audio/wav",
            "durationMs": dataBytes * 1000 / 32_000, // 16 kHz mono 16-bit, as recorded by the old app
            "sizeBytes": size,
            "createdAt": Int(created.timeIntervalSince1970 * 1000),
        ]
        let metadata = try JSONSerialization.data(withJSONObject: recording, options: [.sortedKeys])
        try metadata.write(to: paths.newRecordings.appendingPathComponent("\(id).json"),
                           options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        var entry: [String: Any] = ["recordingId": id, "legacyFile": name]
        if let context = contexts[stem] { entry["contextId"] = context }
        log.info("copied recording \(name, privacy: .public) → \(id, privacy: .public) (chat \(contexts[stem] ?? "unknown", privacy: .public))")
        return entry
    }

    /// PCM byte count of a WAV copy. AVAudioRecorder writes a JUNK chunk first
    /// and fills in the RIFF/data sizes only when stopped, so a recording cut
    /// off by a crash has placeholder sizes: those are repaired in the copy
    /// (the original stays byte-for-byte untouched until cleanup).
    private static func repairWav(_ url: URL) -> Int? {
        guard let handle = try? FileHandle(forUpdating: url) else { return nil }
        defer { try? handle.close() }
        guard let fileSize = try? Int(handle.seekToEnd()), (try? handle.seek(toOffset: 0)) != nil,
              let head = try? handle.read(upToCount: 16_384), head.count >= 12,
              head.prefix(4) == Data("RIFF".utf8), head[8..<12] == Data("WAVE".utf8) else { return nil }
        func u32(_ o: Int) -> Int { (0..<4).reduce(0) { $0 | Int(head[o + $1]) << (8 * $1) } }
        func le32(_ v: Int) -> Data { Data((0..<4).map { UInt8((v >> (8 * $0)) & 0xFF) }) }
        var offset = 12
        while offset + 8 <= head.count {
            let size = u32(offset + 4)
            let body = offset + 8
            if head[offset..<offset + 4] == Data("data".utf8) {
                let actual = size == 0 || body + size > fileSize ? fileSize - body : size
                if actual != size || u32(4) != fileSize - 8 {
                    try? handle.seek(toOffset: 4); try? handle.write(contentsOf: le32(fileSize - 8))
                    try? handle.seek(toOffset: UInt64(offset + 4)); try? handle.write(contentsOf: le32(actual))
                    log.info("repaired WAV header of \(url.lastPathComponent, privacy: .public)")
                }
                return actual
            }
            offset = body + size + (size & 1)
        }
        return nil
    }

    /// The old app named a chat's recording sha256(contextID) in hex. Candidate
    /// ids come from its drafts and its chat cache (sidebar + open chats).
    private static func contextIds(draftsJSON: Data?, paths: Paths) -> [String: String] {
        var ids = Set<String>()
        if let draftsJSON, let drafts = try? JSONSerialization.jsonObject(with: draftsJSON) as? [[String: Any]] {
            drafts.compactMap { $0["id"] as? String }.forEach { ids.insert($0) }
        }
        let cache = paths.oldCache.appendingPathComponent("chat-cache-v1.json")
        if let data = try? Data(contentsOf: cache), let snapshot = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            for list in ["conversations", "histories"] {
                (snapshot[list] as? [[String: Any]])?.compactMap { $0["id"] as? String }.forEach { ids.insert($0) }
            }
            if let selected = snapshot["selectedConversationID"] as? String { ids.insert(selected) }
        }
        ["root"].forEach { ids.insert("draft:\($0)") }
        var map: [String: String] = [:]
        for id in ids {
            let hash = SHA256.hash(data: Data(id.utf8)).map { String(format: "%02x", $0) }.joined()
            map[String(hash.prefix(180))] = id
        }
        return map
    }

    private static func oldRecordingNames(_ paths: Paths) -> [String] {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: paths.oldRecordings.path)) ?? []
        return names.filter { $0.lowercased().hasSuffix(".wav") && !$0.hasPrefix(".") }.sorted()
    }

    // MARK: Cleanup

    /// Deletes originals whose storage key the web app has removed.
    private static func cleanUp(_ marker: inout Marker, storage: Storage, paths: Paths, defaults: UserDefaults) {
        guard marker.draftsCopied, marker.settingsCopied, marker.recordingsCopied else { return }
        let pending = Set(storage.keysNow(prefix: prefix))
        let fm = FileManager.default
        if !pending.contains(draftsKey), fm.fileExists(atPath: paths.oldDrafts.path) {
            do {
                try fm.removeItem(at: paths.oldDrafts)
                let dir = paths.oldDrafts.deletingLastPathComponent()
                if (try? fm.contentsOfDirectory(atPath: dir.path))?.isEmpty == true { try? fm.removeItem(at: dir) }
                log.info("removed the old drafts file")
            } catch {
                log.error("could not remove old drafts: \(error.localizedDescription, privacy: .public)")
            }
        }
        if !pending.contains(settingsKey) {
            defaults.removeObject(forKey: themeDefault)
            defaults.removeObject(forKey: notificationsDefault)
        }
        if !pending.contains(recordingsKey) {
            for name in marker.recordings {
                try? fm.removeItem(at: paths.oldRecordings.appendingPathComponent(name))
            }
            if (try? fm.contentsOfDirectory(atPath: paths.oldRecordings.path))?.isEmpty == true {
                try? fm.removeItem(at: paths.oldRecordings)
            }
        }
        if pending.isEmpty {
            marker.done = true
            saveMarker(marker, paths)
            log.info("legacy migration complete")
        }
    }

    // MARK: Marker

    private static func loadMarker(_ paths: Paths) -> Marker {
        guard let data = try? Data(contentsOf: paths.marker),
              let marker = try? JSONDecoder().decode(Marker.self, from: data) else { return Marker() }
        return marker
    }

    private static func saveMarkerOrThrow(_ marker: Marker, _ paths: Paths) throws {
        try JSONEncoder().encode(marker).write(to: paths.marker, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    private static func saveMarker(_ marker: Marker, _ paths: Paths) {
        try? saveMarkerOrThrow(marker, paths)
    }

}
