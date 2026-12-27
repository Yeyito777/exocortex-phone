import Foundation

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
}

/// The recordings the Action Button made, on disk until a transcript went out.
/// `<id>.wav` is written by AudioRecorder; `<id>.delivery.json` is ours. A WAV
/// with no delivery file is a recording cut off by a crash, recovered on list.
struct VoiceSpool: Sendable {
    let dir: URL

    private func deliveryURL(_ id: String) -> URL { dir.appendingPathComponent("\(id).delivery.json") }
    func audioURL(_ id: String) -> URL { dir.appendingPathComponent("\(id).wav") }

    private func saved(_ id: String) -> VoiceSpoolEntry? {
        guard let data = try? Data(contentsOf: deliveryURL(id)) else { return nil }
        return try? JSONDecoder().decode(VoiceSpoolEntry.self, from: data)
    }

    /// An upload or poll may predate a discard or retry. A concurrent Saved
    /// notification is bookkeeping for this same attempt. Preserve its flag.
    /// Check without recovering files or writing new metadata.
    func current(_ entry: VoiceSpoolEntry) -> VoiceSpoolEntry? {
        guard FileManager.default.fileExists(atPath: audioURL(entry.id).path),
              let latest = saved(entry.id) else { return nil }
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

    func save(_ entry: VoiceSpoolEntry) {
        guard let data = try? JSONEncoder().encode(entry) else { return }
        try? data.write(to: deliveryURL(entry.id), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    func remove(_ id: String) {
        for url in [audioURL(id), deliveryURL(id), dir.appendingPathComponent("\(id).json")] {
            try? FileManager.default.removeItem(at: url)
        }
    }

    /// Oldest first, leaving out the recording in progress. A cut-off recording
    /// is repaired and joins the list; one with no audio in it at all is removed.
    func entries(activeId: String?) -> [VoiceSpoolEntry] {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? []
        var result: [VoiceSpoolEntry] = []
        for name in names where name.hasSuffix(".wav") {
            let id = String(name.dropLast(4))
            guard id != activeId else { continue }
            if let entry = saved(id) {
                result.append(entry)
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
        let start = (try? handle.read(upToCount: 12)) ?? nil
        try? handle.close()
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
