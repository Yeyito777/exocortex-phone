import AVFAudio
import Foundation
import os

/// Voice recordings for transcription. Format matches what the previous app
/// proved with the daemon's `transcribe_audio`: 16 kHz mono 16-bit PCM WAV
/// (`audio/wav`; the daemon uploads it to the transcription backend as
/// `audio.wav`). Recordings persist on disk until the web app deletes them.
@MainActor
final class AudioRecorder: NSObject, AVAudioPlayerDelegate {
    nonisolated static let mimeType = "audio/wav"
    static let maxDuration: TimeInterval = 30 * 60

    private struct Current {
        let id: String
        let url: URL
        let recorder: AVAudioRecorder
        let createdAt: Date
    }

    private let log = Logger(subsystem: "dev.yeyito.exocortex-phone", category: "audio")
    private let events: EventHub?
    private let dir: URL
    private let maxDuration: TimeInterval
    private var current: Current?
    private var meter = VoiceLevelMeter()
    private var meterTask: Task<Void, Never>?
    private var player: AVAudioPlayer?
    private var playingId: String?

    /// Keeps the screen awake while recording.
    var setRecordingAwake: (Bool) -> Void = { _ in }
    /// Something else holds the microphone: a new recording is refused.
    var isMicrophoneTaken: () -> Bool = { false }
    /// The system or the limit ended a recording; it is preserved in `lastStopped`.
    var onSystemStop: ((String) -> Void)?
    /// The `Recording` of the last recording `interruptRecording` ended.
    private(set) var lastStopped: JSONValue?

    var currentId: String? { current?.id }
    /// May fall back to a session that mixes with other audio: the Action Button
    /// starts from the background, where a session that interrupts is refused.
    var mayMixWithOthers = false
    /// How the last session became active, for reports.
    private(set) var sessionNote = ""

    /// The message, and the code iOS gave (a four-character code such as `!int`).
    private static func describeSessionError(_ error: Error) -> String {
        let code = (error as NSError).code
        let bytes = (0..<4).map { UInt8(truncatingIfNeeded: code >> (8 * (3 - $0))) }
        let chars = bytes.allSatisfy { (32..<127).contains($0) } ? " '\(String(decoding: bytes, as: UTF8.self))'" : ""
        return "\(error.localizedDescription) [\(code)\(chars)]"
    }

    /// Not "recordings": the old app's `Recordings/` must stay a distinct
    /// directory on case-insensitive file systems (simulator) for migration.
    nonisolated static func directory(appSupport: URL) -> URL {
        appSupport.appendingPathComponent("VoiceRecordings", isDirectory: true)
    }

    convenience init(events: EventHub, appSupport: URL) {
        self.init(events: events, directory: Self.directory(appSupport: appSupport), maxDuration: Self.maxDuration)
    }

    /// With no `events`, nothing is reported to the page.
    init(events: EventHub?, directory: URL, maxDuration: TimeInterval) {
        self.events = events
        dir = directory
        self.maxDuration = maxDuration
        super.init()
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [
            .protectionKey: FileProtectionType.completeUntilFirstUserAuthentication,
        ])
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        var mutableDir = dir
        try? mutableDir.setResourceValues(values)
        NotificationCenter.default.addObserver(
            self, selector: #selector(interruption(_:)),
            name: AVAudioSession.interruptionNotification, object: nil
        )
    }

    // MARK: Permission

    func permission(request: Bool) async -> JSONValue {
        var status = AVAudioApplication.shared.recordPermission
        if status == .undetermined && request {
            _ = await AVAudioApplication.requestRecordPermission()
            status = AVAudioApplication.shared.recordPermission
        }
        let name = switch status {
        case .granted: "granted"
        case .denied: "denied"
        default: "undetermined"
        }
        return ["status": .string(name)]
    }

    // MARK: Recording

    func start() async throws -> JSONValue {
        guard current == nil, !isMicrophoneTaken() else { throw BridgeError.failed("A recording is already in progress") }
        var status = AVAudioApplication.shared.recordPermission
        if status == .undetermined {
            _ = await AVAudioApplication.requestRecordPermission()
            status = AVAudioApplication.shared.recordPermission
        }
        guard status == .granted else { throw BridgeError(.denied, "Microphone access is denied") }
        guard current == nil else { throw BridgeError.failed("A recording is already in progress") }
        stopPlayback()
        let began = Date()

        let session = AVAudioSession.sharedInstance()
        // The page's taps (start, lock, discard) stay felt while the microphone is open.
        try? session.setAllowHapticsAndSystemSoundsDuringRecording(true)
        do {
            // `.spokenAudio` / `.duckOthers` are playback-only and make
            // `.record` setup fail with OSStatus -50 (learned in the old app).
            try session.setCategory(.record, mode: .default, options: [])
            try session.setPreferredSampleRate(16_000)
            do {
                try session.setActive(true, options: [])
                sessionNote = "record"
            } catch where mayMixWithOthers {
                // iOS refuses a session that would interrupt others from the
                // background (`.record` always would), so this one doesn't.
                let refused = Self.describeSessionError(error)
                try session.setCategory(.playAndRecord, mode: .default, options: [.mixWithOthers])
                try session.setPreferredSampleRate(16_000)
                try session.setActive(true, options: [])
                sessionNote = "playAndRecord+mix after record: \(refused)"
            }
        } catch {
            throw BridgeError.failed("Audio session: \(Self.describeSessionError(error))")
        }

        let id = UUID().uuidString.lowercased()
        let url = dir.appendingPathComponent("\(id).wav")
        let settings: [String: Any] = [
            AVFormatIDKey: Int(kAudioFormatLinearPCM),
            AVSampleRateKey: 16_000.0,
            AVNumberOfChannelsKey: 1,
            AVLinearPCMBitDepthKey: 16,
            AVLinearPCMIsBigEndianKey: false,
            AVLinearPCMIsFloatKey: false,
            AVLinearPCMIsNonInterleaved: false,
        ]
        do {
            let recorder = try AVAudioRecorder(url: url, settings: settings)
            recorder.isMeteringEnabled = true
            guard recorder.prepareToRecord(), recorder.record() else {
                throw BridgeError.failed("The microphone recording could not start")
            }
            try? FileManager.default.setAttributes(
                [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication], ofItemAtPath: url.path)
            current = Current(id: id, url: url, recorder: recorder, createdAt: Date())
        } catch {
            try? FileManager.default.removeItem(at: url)
            deactivateSession()
            throw BridgeError.wrap(error)
        }
        meter = VoiceLevelMeter()
        setRecordingAwake(true)
        startMetering()
        log.info("recording \(id, privacy: .public)")
        return ["recordingId": .string(id), "startMs": .int(Int(Date().timeIntervalSince(began) * 1000))]
    }

    func stop() throws -> JSONValue {
        guard let recording = finishCurrent() else { throw BridgeError.failed("No recording in progress") }
        return recording
    }

    func cancel() {
        guard let current else { return }
        current.recorder.stop()
        self.current = nil
        endRecordingState()
        try? FileManager.default.removeItem(at: current.url)
        try? FileManager.default.removeItem(at: metadataURL(current.id))
    }

    /// Stops, writes metadata, and returns the `Recording`.
    @discardableResult
    private func finishCurrent() -> JSONValue? {
        guard let current else { return nil }
        let duration = current.recorder.currentTime
        current.recorder.stop()
        self.current = nil
        endRecordingState()
        let size = (try? FileManager.default.attributesOfItem(atPath: current.url.path)[.size] as? Int) ?? 0
        let recording: JSONValue = [
            "recordingId": .string(current.id),
            "mimeType": .string(Self.mimeType),
            "durationMs": .int(Int(duration * 1000)),
            "sizeBytes": .int(size),
            "createdAt": .int(Int(current.createdAt.timeIntervalSince1970 * 1000)),
        ]
        if let data = try? recording.jsonData() {
            try? data.write(to: metadataURL(current.id), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        }
        return recording
    }

    private func endRecordingState() {
        meterTask?.cancel()
        meterTask = nil
        setRecordingAwake(false)
        deactivateSession()
    }

    /// The system stopped the recording (interruption, backgrounding, limit).
    /// It is preserved; the page learns via `audio.interrupted`.
    func interruptRecording(reason: String) {
        guard let id = current?.id else { return }
        log.info("recording interrupted: \(reason, privacy: .public)")
        lastStopped = finishCurrent()
        events?.emit("audio.interrupted", ["recordingId": .string(id), "reason": .string(reason)])
        onSystemStop?(reason)
    }

    @objc private nonisolated func interruption(_ notification: Notification) {
        guard let raw = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              AVAudioSession.InterruptionType(rawValue: raw) == .began else { return }
        Task { @MainActor in self.interruptRecording(reason: "interruption") }
    }

    private func startMetering() {
        meterTask?.cancel()
        meterTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(50))
                guard !Task.isCancelled, let self, let current = self.current else { return }
                guard current.recorder.isRecording else {
                    self.interruptRecording(reason: "stopped")
                    return
                }
                current.recorder.updateMeters()
                self.meter.append(average: current.recorder.averagePower(forChannel: 0),
                                  peak: current.recorder.peakPower(forChannel: 0))
                let elapsed = current.recorder.currentTime
                self.events?.emit("audio.level", [
                    "level": .double((Double(self.meter.level) * 1000).rounded() / 1000),
                    "recordingId": .string(current.id),
                    "elapsedMs": .int(Int(elapsed * 1000)),
                ])
                if elapsed >= self.maxDuration {
                    self.interruptRecording(reason: "limit")
                    return
                }
            }
        }
    }

    private func deactivateSession() {
        try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
    }

    // MARK: Stored recordings

    private func metadataURL(_ id: String) -> URL { dir.appendingPathComponent("\(id).json") }

    private func audioURL(_ id: String) throws -> URL {
        guard id.range(of: "^[a-z0-9-]{1,64}$", options: .regularExpression) != nil else {
            throw BridgeError.badParams("invalid recordingId")
        }
        let url = dir.appendingPathComponent("\(id).wav")
        guard FileManager.default.fileExists(atPath: url.path) else {
            throw BridgeError.failed("Recording \(id) not found")
        }
        return url
    }

    func list() async throws -> JSONValue {
        let dir = self.dir
        let activeId = current?.id
        let recordings = try await Task.detached(priority: .userInitiated) { () throws -> [JSONValue] in
            let fm = FileManager.default
            let names = try WavFile.directoryContents(dir)
            var result: [(Int, JSONValue)] = []
            for name in names where name.hasSuffix(".wav") {
                let id = String(name.dropLast(4))
                guard id != activeId else { continue }
                let url = dir.appendingPathComponent(name)
                let attributes = try fm.attributesOfItem(atPath: url.path)
                let size = attributes[.size] as? Int ?? 0
                let modified = (attributes[.modificationDate] as? Date) ?? Date()
                if let data = try? Data(contentsOf: dir.appendingPathComponent("\(id).json")),
                   var value = try? JSONValue.parse(data).objectValue,
                   value["recordingId"]?.stringValue == id {
                    value["sizeBytes"] = .int(size)
                    result.append((value["createdAt"]?.intValue ?? 0, .object(value)))
                } else {
                    // Metadata missing (e.g. the app died mid-recording): derive it.
                    let createdAt = Int(modified.timeIntervalSince1970 * 1000)
                    result.append((createdAt, [
                        "recordingId": .string(id),
                        "mimeType": .string(Self.mimeType),
                        "durationMs": .int(max(0, size - 44) * 1000 / 32_000),
                        "sizeBytes": .int(size),
                        "createdAt": .int(createdAt),
                    ]))
                }
            }
            return result.sorted { $0.0 < $1.0 }.map(\.1)
        }.value
        return ["recordings": .array(recordings)]
    }

    func read(_ id: String) async throws -> JSONValue {
        guard id != current?.id else { throw BridgeError.failed("Recording \(id) is still in progress") }
        let url = try audioURL(id)
        let base64 = try await Task.detached(priority: .userInitiated) {
            try Data(contentsOf: url).base64EncodedString()
        }.value
        return ["base64": .string(base64), "mimeType": .string(Self.mimeType)]
    }

    func delete(_ id: String) throws {
        if id == current?.id { cancel(); return }
        if playingId == id { stopPlayback() }
        let url = try audioURL(id)
        try? FileManager.default.removeItem(at: url)
        try? FileManager.default.removeItem(at: metadataURL(id))
    }

    // MARK: Playback

    func play(_ id: String) throws {
        guard current == nil else { throw BridgeError.failed("Cannot play while recording") }
        let url = try audioURL(id)
        stopPlayback()
        do {
            try AVAudioSession.sharedInstance().setCategory(.playback, mode: .default, options: [])
            try AVAudioSession.sharedInstance().setActive(true)
            let player = try AVAudioPlayer(contentsOf: url)
            player.delegate = self
            guard player.play() else { throw BridgeError.failed("Playback could not start") }
            self.player = player
            playingId = id
        } catch {
            throw BridgeError.wrap(error)
        }
    }

    func stopPlayback() {
        guard let player else { return }
        player.stop()
        let id = playingId
        self.player = nil
        playingId = nil
        deactivateSession()
        if let id { events?.emit("audio.playbackEnded", ["recordingId": .string(id)]) }
    }

    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        let finished = ObjectIdentifier(player)
        Task { @MainActor in
            guard let current = self.player, ObjectIdentifier(current) == finished else { return }
            self.stopPlayback()
        }
    }
}
