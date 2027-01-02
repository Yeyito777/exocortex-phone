import ActivityKit
import AVFAudio
import BackgroundTasks
import Foundation
import os
import UIKit

/// The Action Button voice message (docs/ACTION_VOICE.md): the first press
/// records with the app closed or the phone locked, the second one stops, and
/// the recording goes to whale, which transcribes and delivers it. The recording
/// stays here until whale says a transcript went out.
@MainActor
final class ActionVoice {
    enum ToggleResult { case started, stopped, needsForeground }

    /// PAR-246.
    static let maxDuration: TimeInterval = 5 * 60
    /// A second press this soon after the first is a bounce, not a stop.
    static let minRecordingBeforeStop: TimeInterval = 0.7
    /// How long a delivery waits for SSH inside its background window.
    private static let connectWait: Double = 15
    private static let statusPollInterval: Double = 1.5
    private static let outcomeWait: TimeInterval = 120
    private static let chunkBytes = 256 * 1024
    nonisolated static let processingTaskId = "dev.yeyito.exocortex-phone.voice-delivery"
    nonisolated static let refreshTaskId = "dev.yeyito.exocortex-phone.voice-refresh"

    private let log = Logger(subsystem: "dev.yeyito.exocortex-phone", category: "voice")
    private let recorder: AudioRecorder
    private let spool: VoiceSpool
    private let ssh: SSHConnection
    private let reporter: Reporter
    private let notifications: Notifications
    private let events: EventHub

    private var activity: Activity<VoiceActivityAttributes>?
    private var startedAt: Date?
    private var drainTask: Task<Void, Never>?
    private var drainAgain = false
    private var backgroundTask: UIBackgroundTaskIdentifier = .invalid

    /// Before a recording starts: everything else using the microphone or speaker stops.
    var willStartRecording: () -> Void = {}

    var isRecording: Bool { startedAt != nil }

    init(ssh: SSHConnection, reporter: Reporter, notifications: Notifications, events: EventHub, appSupport: URL) {
        let dir = appSupport.appendingPathComponent("ActionVoice", isDirectory: true)
        self.ssh = ssh
        self.reporter = reporter
        self.notifications = notifications
        self.events = events
        spool = VoiceSpool(dir: dir)
        recorder = AudioRecorder(events: nil, directory: dir, maxDuration: Self.maxDuration)
        recorder.mayMixWithOthers = true
        recorder.onSystemStop = { [weak self] reason in
            guard let self else { return }
            self.beginBackgroundWindow()
            self.recordingEnded(self.recorder.lastStopped, reason: reason)
        }
        ssh.onPhaseChange.append { [weak self] phase in
            if phase == .connected { self?.drain() }
        }
    }

    // MARK: Recording

    func toggle() async -> ToggleResult {
        guard isRecording else { return await start() }
        if let startedAt, Date().timeIntervalSince(startedAt) < Self.minRecordingBeforeStop { return .started }
        stopIfRecording(reason: "press")
        return .stopped
    }

    func stopIfRecording(reason: String) {
        guard isRecording else { return }
        // Before the microphone goes: nothing else keeps a background process running.
        beginBackgroundWindow()
        recordingEnded(try? recorder.stop(), reason: reason)
    }

    private func start() async -> ToggleResult {
        guard AVAudioApplication.shared.recordPermission == .granted || UIApplication.shared.applicationState == .active else {
            reporter.report("voice_start_failed", message: "microphone permission not granted")
            return .needsForeground
        }
        let began = Date()
        willStartRecording()
        // A process iOS just woke may hold a link that died while it slept.
        Task { await ssh.wake() }
        let startedAt = Date()
        // Set before the first suspension: a delivery finishing meanwhile must not end the new activity.
        self.startedAt = startedAt
        let limitAt = startedAt.addingTimeInterval(Self.maxDuration)
        var activityError: String?
        do {
            activity = try Activity.request(
                attributes: VoiceActivityAttributes(),
                content: ActivityContent(state: .init(phase: .recording, startedAt: startedAt, limitAt: limitAt), staleDate: limitAt)
            )
        } catch {
            activityError = String(describing: error)
            log.error("live activity: \(activityError ?? "", privacy: .public)")
        }
        let state = UIApplication.shared.applicationState
        let appState = state == .active ? "active" : state == .inactive ? "inactive" : "background"
        let protectedData = UIApplication.shared.isProtectedDataAvailable
        let liveActivity = activityError ?? "started"
        func context(session: String) -> JSONValue {
            ["appState": .string(appState), "protectedData": .bool(protectedData), "liveActivity": .string(liveActivity), "session": .string(session)]
        }
        do {
            _ = try await recorder.start()
        } catch {
            self.startedAt = nil
            await endActivity()
            let message = String(describing: error)
            log.error("recording failed: \(message, privacy: .public)")
            reporter.report("voice_start_failed", message: message, data: context(session: "failed"))
            return .needsForeground
        }
        reporter.report("voice_started", message: "\(Int(Date().timeIntervalSince(began) * 1000)) ms", data: context(session: recorder.sessionNote))
        return .started
    }

    /// `stopped` is the `Recording`; `reason` the press, the limit or the system.
    private func recordingEnded(_ stopped: JSONValue?, reason: String) {
        startedAt = nil
        if let object = stopped?.objectValue, let id = object["recordingId"]?.stringValue {
            spool.add(id: id, createdAt: object["createdAt"]?.intValue ?? Int(Date().timeIntervalSince1970 * 1000), durationMs: object["durationMs"]?.intValue ?? 0)
            reporter.report("voice_stopped", message: reason, data: ["recordingId": .string(id), "durationMs": .int(object["durationMs"]?.intValue ?? 0)])
        }
        updateActivity(.sending)
        drain()
    }

    private func updateActivity(_ phase: VoiceActivityAttributes.ContentState.Phase) {
        guard let activity else { return }
        let state = activity.content.state
        nonisolated(unsafe) let updating = activity
        Task { await updating.update(ActivityContent(state: .init(phase: phase, startedAt: state.startedAt, limitAt: state.limitAt), staleDate: nil)) }
    }

    /// `showing`: what it says until it goes, `seconds` from now.
    private func endActivity(showing phase: VoiceActivityAttributes.ContentState.Phase? = nil, for seconds: TimeInterval = 0) async {
        guard let activity else { return }
        self.activity = nil
        var state = activity.content.state
        if let phase { state.phase = phase }
        let policy: ActivityUIDismissalPolicy = seconds > 0 ? .after(Date().addingTimeInterval(seconds)) : .immediate
        nonisolated(unsafe) let ending = activity
        await ending.end(ActivityContent(state: state, staleDate: nil), dismissalPolicy: policy)
    }

    // MARK: Launch

    /// Call once before launch finishes (a BGTaskScheduler rule).
    func registerBackgroundTasks() {
        for id in [Self.processingTaskId, Self.refreshTaskId] {
            BGTaskScheduler.shared.register(forTaskWithIdentifier: id, using: .main) { task in
                nonisolated(unsafe) let task = task
                MainActor.assumeIsolated { self.runBackgroundTask(task) }
            }
        }
    }

    /// A new process has no recording running, so an activity still up is a
    /// crash's or a kill's leftover, and anything in the spool is due.
    func launched() {
        ExocortexShortcuts.updateAppShortcutParameters()
        for leftover in Activity<VoiceActivityAttributes>.activities where leftover.id != activity?.id {
            nonisolated(unsafe) let ending = leftover
            Task { await ending.end(nil, dismissalPolicy: .immediate) }
        }
        drain()
    }

    func appDidBecomeActive() { drain() }

    private func runBackgroundTask(_ task: BGTask) {
        task.expirationHandler = { [weak self] in
            Task { @MainActor in self?.drainTask?.cancel() }
        }
        scheduleBackgroundRetry()
        nonisolated(unsafe) let task = task
        Task { [weak self] in
            await self?.ssh.wake()
            self?.drain()
            await self?.drainTask?.value
            task.setTaskCompleted(success: true)
        }
    }

    private func scheduleBackgroundRetry() {
        guard spool.entries(activeId: recorder.currentId).contains(where: { !$0.state.isStopped }) else { return }
        let processing = BGProcessingTaskRequest(identifier: Self.processingTaskId)
        processing.requiresNetworkConnectivity = true
        processing.requiresExternalPower = false
        let refresh = BGAppRefreshTaskRequest(identifier: Self.refreshTaskId)
        refresh.earliestBeginDate = Date().addingTimeInterval(15 * 60)
        for request in [processing, refresh] as [BGTaskRequest] {
            do {
                try BGTaskScheduler.shared.submit(request)
            } catch {
                log.error("background retry not scheduled: \(String(describing: error), privacy: .public)")
            }
        }
    }

    // MARK: Delivery

    private func beginBackgroundWindow() {
        guard backgroundTask == .invalid else { return }
        backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "Exocortex voice message") { [weak self] in
            MainActor.assumeIsolated {
                self?.scheduleBackgroundRetry()
                self?.drainTask?.cancel()
                self?.endBackgroundWindow()
            }
        }
    }

    private func endBackgroundWindow() {
        guard backgroundTask != .invalid else { return }
        UIApplication.shared.endBackgroundTask(backgroundTask)
        backgroundTask = .invalid
    }

    /// One at a time, oldest first. Safe to call whenever: on stop, when SSH
    /// connects, on foreground, from a background task.
    func drain() {
        guard drainTask == nil else {
            drainAgain = true
            return
        }
        beginBackgroundWindow()
        drainTask = Task { [weak self] in
            await self?.deliverAll()
            guard let self else { return }
            self.drainTask = nil
            if self.drainAgain, !Task.isCancelled {
                self.drainAgain = false
                self.drain()
            } else {
                await self.finishDrain()
                self.endBackgroundWindow()
            }
        }
    }

    private func finishDrain() async {
        let waiting = spool.entries(activeId: recorder.currentId).filter { !$0.state.isStopped }
        if isRecording { return }
        if waiting.isEmpty {
            await endActivity()
            return
        }
        // Not on whale yet, or not answered within this window.
        scheduleBackgroundRetry()
        let unsent = waiting.filter { $0.state == .pending }
        if unsent.isEmpty {
            await endActivity()
            return
        }
        await endActivity(showing: .saved, for: 4)
        for pending in unsent {
            guard var entry = spool.current(pending), entry.notified != true else { continue }
            entry.notified = true
            spool.save(entry)
            notify(entry.id, "Saved. Not sent yet.")
        }
    }

    private func deliverAll() async {
        guard spool.entries(activeId: recorder.currentId).contains(where: { !$0.state.isStopped }) else { return }
        guard await waitForSSH() else {
            report("voice_offline", nil, ssh.stateJSON.objectValue?["error"]?.stringValue)
            return
        }
        let http = UpdateHTTPClient(ssh: ssh)
        // Whale is transcribing. Stay for the outcome while iOS lets us (and not
        // for ever on screen), so a recording with no speech is reported now
        // rather than on the next launch.
        let deadline = Date().addingTimeInterval(Self.outcomeWait)
        while !Task.isCancelled, ssh.isConnected {
            for entry in spool.entries(activeId: recorder.currentId) where entry.state == .pending && !Task.isCancelled {
                await deliver(entry, http: http)
            }
            let waiting = spool.entries(activeId: recorder.currentId).filter { $0.state == .uploaded }
            if waiting.isEmpty || Date() > deadline || UIApplication.shared.backgroundTimeRemaining < 3 { return }
            try? await Task.sleep(for: .seconds(Self.statusPollInterval))
            for entry in waiting where !Task.isCancelled { await checkStatus(entry, http: http) }
        }
    }

    private func waitForSSH() async -> Bool {
        if ssh.isConnected { return true }
        ssh.connect()
        let deadline = Date().addingTimeInterval(Self.connectWait)
        while !ssh.isConnected, Date() < deadline, !Task.isCancelled {
            try? await Task.sleep(for: .milliseconds(200))
        }
        return ssh.isConnected
    }

    private func deliver(_ entry: VoiceSpoolEntry, http: UpdateHTTPClient) async {
        guard spool.current(entry) != nil else { return }
        let url = spool.audioURL(entry.id)
        do {
            let audio = try await Task.detached(priority: .userInitiated) { try Data(contentsOf: url, options: .mappedIfSafe) }.value
            let path = "/v1/voice/\(entry.id)?createdAt=\(entry.createdAt)&durationMs=\(entry.durationMs)\(entry.retry == true ? "&retry=1" : "")"
            let response = try await http.upload("PUT", path, body: audio, contentType: AudioRecorder.mimeType, chunkBytes: Self.chunkBytes) { [spool] in
                try spool.checkUpload(entry)
            }
            apply(response, to: entry)
        } catch {
            guard spool.current(entry) != nil else { return }
            log.error("upload failed: \(String(describing: error), privacy: .public)")
            report("voice_upload_failed", entry.id, String(describing: error))
        }
    }

    private func checkStatus(_ entry: VoiceSpoolEntry, http: UpdateHTTPClient) async {
        guard spool.current(entry) != nil else { return }
        do {
            apply(try await http.get("/v1/voice/\(entry.id)", timeout: 10, maxBytes: 64 * 1024), to: entry)
        } catch {
            log.info("status check failed: \(String(describing: error), privacy: .public)")
        }
    }

    private func apply(_ response: UpdateHTTPClient.Response, to entry: VoiceSpoolEntry) {
        guard let entry = spool.current(entry) else { return }
        let body = (try? JSONValue.parse(response.body))?.objectValue
        let answer = VoiceServerAnswer.parse(status: response.status, state: body?["state"]?.stringValue, error: body?["error"]?.stringValue)
        switch answer {
        case .delete:
            spool.remove(entry.id, delivered: true)
            report("voice_delivered", entry.id, nil)
            events.emit("actionVoice.changed")
        case .state(let state, let error):
            var next = entry
            next.state = state
            next.error = error
            if state == .uploaded { next.retry = nil }
            spool.save(next)
            guard state != entry.state else { return }
            events.emit("actionVoice.changed")
            if state.isStopped {
                report("voice_ended", entry.id, state.rawValue)
                notify(entry.id, Self.stoppedText(state))
            }
        }
    }

    private func notify(_ id: String, _ body: String) {
        Task { await notifications.postLocal(id: "action-voice-\(id)", title: "Voice message", body: body, threadId: "action-voice") }
    }

    private func report(_ event: String, _ id: String?, _ message: String?) {
        reporter.report(event, message: message, data: id.map { ["recordingId": .string($0)] })
    }

    private static func stoppedText(_ state: VoiceDeliveryState) -> String {
        switch state {
        case .noSpeech: "No speech was detected in the recording."
        case .tooShort: "The recording was too short to transcribe."
        default: "The recording could not be transcribed."
        }
    }

    // MARK: Bridge

    func listJSON() -> JSONValue {
        let rows: [JSONValue] = spool.entries(activeId: recorder.currentId).map { entry in
            var row: [String: JSONValue] = [
                "recordingId": .string(entry.id),
                "createdAt": .int(entry.createdAt),
                "durationMs": .int(entry.durationMs),
                "state": .string(entry.state.rawValue),
            ]
            if let error = entry.error { row["error"] = .string(error) }
            if let failure = entry.localFailure { row["localFailure"] = .string(failure.rawValue) }
            return .object(row)
        }
        return ["recordings": .array(rows)]
    }

    @discardableResult
    func retry(_ id: String) -> Bool {
        guard var entry = spool.entries(activeId: recorder.currentId).first(where: { $0.id == id }),
              entry.localFailure == nil || entry.localFailure == .metadata else { return false }
        entry.retry = entry.state.isStopped ? true : entry.retry
        entry.state = .pending
        entry.error = nil
        entry.notified = nil
        entry.localFailure = nil
        guard spool.save(entry) else { return false }
        events.emit("actionVoice.changed")
        drain()
        return true
    }

    /// A confirmed delivery only needs local cleanup. For anything else,
    /// request cancellation on whale when connected, even if local removal fails.
    @discardableResult
    func discard(_ id: String) -> Bool {
        let cleanup = spool.removalFailure(id) == .cleanup
        let removed = spool.remove(id, delivered: cleanup)
        events.emit("actionVoice.changed")
        if !cleanup, ssh.isConnected {
            let http = UpdateHTTPClient(ssh: ssh)
            Task { _ = try? await http.request("DELETE", "/v1/voice/\(id)", body: nil, timeout: 10, maxBytes: 64 * 1024) }
        }
        return removed
    }
}
