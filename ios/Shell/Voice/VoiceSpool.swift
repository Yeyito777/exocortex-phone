import Foundation
import Synchronization

/// A delivery's state as the phone knows it. Whale owns the work once it holds
/// the audio; the phone keeps its copy until whale says a transcript went out.
enum VoiceDeliveryState: String, Codable, Sendable {
    case pending         // not on whale yet (or whale should take it again)
    case uploaded        // on whale, outcome not known yet
    case noSpeech = "no_speech"
    case tooShort = "too_short"
    case failed

    /// Ended without a transcript: waits for the owner to retry or discard it.
    var isStopped: Bool { self == .noSpeech || self == .tooShort || self == .failed }
}

/// What whale's answer means for the phone's copy.
enum VoiceServerAnswer: Equatable, Sendable {
    case delete
    case state(VoiceDeliveryState, error: String?)

    /// `status` is the HTTP status of a PUT or GET on /v1/voice/<id>, `state`
    /// its JSON `state`. Anything not understood changes nothing but a retry.
    static func parse(status: Int, state: String?, error: String?) -> VoiceServerAnswer {
        if status == 404 { return .state(.pending, error: nil) }
        guard (200..<300).contains(status), let state else { return .state(.pending, error: error) }
        switch state {
        case "delivered": return .delete
        case "pending": return .state(.uploaded, error: error)
        case "no_speech": return .state(.noSpeech, error: nil)
        case "too_short": return .state(.tooShort, error: nil)
        case "failed": return .state(.failed, error: error)
        default: return .state(.uploaded, error: error)
        }
    }
}

/// A local problem shown in Settings. Nothing in this state can auto-send.
enum VoiceLocalFailure: String, Codable, Sendable {
    case metadata
    case discard
    case cleanup
}

struct VoiceSpoolEntry: Codable, Equatable, Sendable {
    var id: String
    var createdAt: Int
    var durationMs: Int
    var state: VoiceDeliveryState
    var error: String?
    /// Whale should take it again even though it knows this id.
    var retry: Bool?
    /// The owner has been told about this recording's current trouble.
    var notified: Bool?
    var localFailure: VoiceLocalFailure?
}

/// The recordings the Action Button made, on disk until a transcript went out.
/// `<id>.wav` is written by AudioRecorder; `<id>.delivery.json` is ours. A WAV
/// with no delivery file is a recording cut off by a crash, recovered on list.
final class VoiceSpool: Sendable {
    let dir: URL
    /// The SSH writer also checks this while files are temporarily read-only.
    private let failedRemovals = Mutex<[String: VoiceLocalFailure]>([:])

    init(dir: URL) { self.dir = dir }

    private func deliveryURL(_ id: String) -> URL { dir.appendingPathComponent("\(id).delivery.json") }
    func audioURL(_ id: String) -> URL { dir.appendingPathComponent("\(id).wav") }

    private func saved(_ id: String) throws -> VoiceSpoolEntry? {
        let data = try Data(contentsOf: deliveryURL(id))
        guard let entry = try? JSONDecoder().decode(VoiceSpoolEntry.self, from: data),
              entry.id == id else { return nil }
        return entry
    }

    private func stopped(_ id: String, _ reason: VoiceLocalFailure) -> VoiceSpoolEntry {
        let attributes = try? FileManager.default.attributesOfItem(atPath: audioURL(id).path)
        let date = attributes?[.modificationDate] as? Date ?? Date()
        let size = attributes?[.size] as? Int ?? 0
        return VoiceSpoolEntry(id: id, createdAt: Int(date.timeIntervalSince1970 * 1000),
                               durationMs: size * 1000 / 32_000, state: .failed, localFailure: reason)
    }

    /// An upload or poll may predate a discard or retry. A concurrent Saved
    /// notification is bookkeeping for this same attempt. Preserve its flag.
    /// Check without recovering files or writing new metadata.
    func current(_ entry: VoiceSpoolEntry) -> VoiceSpoolEntry? {
        guard FileManager.default.isReadableFile(atPath: audioURL(entry.id).path),
              let latest = try? saved(entry.id), removalFailure(entry.id) == nil else { return nil }
        var expected = entry
        expected.notified = latest.notified
        return latest == expected ? latest : nil
    }

    func checkUpload(_ entry: VoiceSpoolEntry) throws {
        guard entry.state == .pending, current(entry) != nil else { throw CancellationError() }
    }

    func add(id: String, createdAt: Int, durationMs: Int) {
        save(VoiceSpoolEntry(id: id, createdAt: createdAt, durationMs: durationMs, state: .pending))
    }

    @discardableResult
    func save(_ entry: VoiceSpoolEntry) -> Bool {
        guard removalFailure(entry.id) == nil else { return false }
        do {
            let data = try JSONEncoder().encode(entry)
            try data.write(to: deliveryURL(entry.id), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            return true
        } catch {
            return false
        }
    }

    private func markerURL(_ id: String, _ reason: VoiceLocalFailure) -> URL {
        dir.appendingPathComponent("\(id).\(reason.rawValue)")
    }

    func removalFailure(_ id: String) -> VoiceLocalFailure? {
        if let held = failedRemovals.withLock({ $0[id] }) { return held }
        for reason in [VoiceLocalFailure.cleanup, .discard] {
            if FileManager.default.fileExists(atPath: markerURL(id, reason).path) { return reason }
        }
        return nil
    }

    private func markForRemoval(_ id: String, _ reason: VoiceLocalFailure) {
        let url = markerURL(id, reason)
        if !FileManager.default.fileExists(atPath: url.path) {
            try? Data().write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        }
    }

    /// If audio cannot be removed, keep its sidecar and never recover the WAV
    /// as a new message. An empty marker holds it across launch when writable.
    @discardableResult
    func remove(_ id: String, delivered: Bool = false) -> Bool {
        let reason: VoiceLocalFailure = delivered || removalFailure(id) == .cleanup ? .cleanup : .discard
        failedRemovals.withLock { $0[id] = reason }
        guard unlink(audioURL(id).path) == 0 || errno == ENOENT else {
            markForRemoval(id, reason)
            return false
        }
        for url in [deliveryURL(id), dir.appendingPathComponent("\(id).json"), markerURL(id, .discard), markerURL(id, .cleanup)] {
            _ = unlink(url.path)
        }
        failedRemovals.withLock { $0[id] = nil }
        return true
    }

    /// Oldest first, leaving out the recording in progress. A cut-off recording
    /// is repaired and joins the list; one with no audio in it at all is removed.
    func entries(activeId: String?) -> [VoiceSpoolEntry] {
        let names = Set((try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? [])
        var result: [VoiceSpoolEntry] = []
        for name in names where name.hasSuffix(".wav") {
            let id = String(name.dropLast(4))
            guard id != activeId else { continue }
            if let reason = removalFailure(id) {
                // A filesystem that rejected both removal and the marker may
                // be writable now. Leave the original sidecar untouched.
                markForRemoval(id, reason)
                var entry = (try? saved(id)) ?? stopped(id, reason)
                entry.state = .failed
                entry.localFailure = reason
                result.append(entry)
                continue
            }
            guard FileManager.default.isReadableFile(atPath: audioURL(id).path) else { continue }
            if names.contains(deliveryURL(id).lastPathComponent) {
                // Only a missing sidecar implies a crash. Never convert a stopped
                // or already uploaded recording into an automatic retry on read error.
                do {
                    result.append(try saved(id) ?? stopped(id, .metadata))
                } catch {
                    continue
                }
            } else if let entry = recover(id) {
                save(entry)
                result.append(entry)
            }
        }
        return result.sorted { ($0.createdAt, $0.id) < ($1.createdAt, $1.id) }
    }

    /// Nothing unreadable is ever removed: before the first unlock every file
    /// reads as an error, and that says nothing about the recording.
    private func recover(_ id: String) -> VoiceSpoolEntry? {
        let url = audioURL(id)
        guard let handle = try? FileHandle(forReadingFrom: url) else { return nil }
        let start: Data?
        do {
            defer { try? handle.close() }
            start = try handle.read(upToCount: 12)
        } catch {
            return nil
        }
        guard let start, start.count >= 12 else {
            remove(id)
            return nil
        }
        guard let pcmBytes = WavFile.repairHeader(url) else { return nil }
        guard pcmBytes > 0 else {
            remove(id)
            return nil
        }
        let modified = (try? FileManager.default.attributesOfItem(atPath: url.path)[.modificationDate] as? Date) ?? Date()
        return VoiceSpoolEntry(id: id, createdAt: Int(modified.timeIntervalSince1970 * 1000), durationMs: pcmBytes * 1000 / 32_000, state: .pending)
    }
}
