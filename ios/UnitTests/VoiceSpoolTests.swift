import XCTest

final class VoiceSpoolTests: XCTestCase {
    private var dir: URL!
    private var spool: VoiceSpool { VoiceSpool(dir: dir) }

    override func setUpWithError() throws {
        dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: dir)
    }

    /// AVAudioRecorder's layout: a filler chunk before `data`.
    private func wav(pcmBytes: Int, declared: Int? = nil, riffPlaceholder: Bool = false) -> Data {
        func le32(_ v: Int) -> Data { Data((0..<4).map { UInt8((v >> (8 * $0)) & 0xFF) }) }
        let filler = 4044
        var data = Data("RIFF".utf8)
        data += le32(riffPlaceholder ? 0 : 4 + 8 + filler + 8 + pcmBytes)
        data += Data("WAVEFLLR".utf8)
        data += le32(filler) + Data(count: filler)
        data += Data("data".utf8)
        data += le32(declared ?? pcmBytes) + Data(repeating: 7, count: pcmBytes)
        return data
    }

    private func writeWav(_ id: String, _ data: Data) throws {
        try data.write(to: spool.audioURL(id))
    }

    func testEntriesAreOldestFirstAndLeaveOutTheActiveRecording() throws {
        for (id, at) in [("b", 2000), ("a", 3000), ("c", 1000), ("live", 500)] {
            try writeWav(id, wav(pcmBytes: 100))
            if id != "live" { spool.add(id: id, createdAt: at, durationMs: 10) }
        }
        XCTAssertEqual(spool.entries(activeId: "live").map(\.id), ["c", "b", "a"])
    }

    func testStateSurvivesASecondSpoolInstance() throws {
        try writeWav("a", wav(pcmBytes: 100))
        spool.add(id: "a", createdAt: 1, durationMs: 10)
        var entry = try XCTUnwrap(spool.entries(activeId: nil).first)
        XCTAssertEqual(entry.state, .pending)
        entry.state = .noSpeech
        entry.notified = true
        spool.save(entry)
        XCTAssertEqual(VoiceSpool(dir: dir).entries(activeId: nil), [entry])
    }

    func testARecordingCutOffByACrashIsRepairedAndRecovered() throws {
        try writeWav("crashed", wav(pcmBytes: 32_000, declared: 0, riffPlaceholder: true))
        let entry = try XCTUnwrap(spool.entries(activeId: nil).first)
        XCTAssertEqual(entry.id, "crashed")
        XCTAssertEqual(entry.state, .pending)
        XCTAssertEqual(entry.durationMs, 1000)
        XCTAssertEqual(WavFile.repairHeader(spool.audioURL("crashed")), 32_000)
        let repaired = try Data(contentsOf: spool.audioURL("crashed"))
        XCTAssertEqual(repaired[4], UInt8((repaired.count - 8) & 0xFF))
    }

    func testARecordingWithNoAudioInItIsRemovedNotListed() throws {
        try writeWav("empty", wav(pcmBytes: 0))
        try Data("junk".utf8).write(to: spool.audioURL("junk"))
        XCTAssertEqual(spool.entries(activeId: nil), [])
        XCTAssertFalse(FileManager.default.fileExists(atPath: spool.audioURL("empty").path))
    }

    func testAFileThatIsNotAWavIsNeverRemoved() throws {
        let bytes = Data(repeating: 1, count: 500)
        try bytes.write(to: spool.audioURL("other"))
        XCTAssertEqual(spool.entries(activeId: nil), [])
        XCTAssertEqual(try Data(contentsOf: spool.audioURL("other")), bytes)
    }

    func testRemoveTakesEveryFileOfARecording() throws {
        try writeWav("a", wav(pcmBytes: 100))
        try Data("{}".utf8).write(to: dir.appendingPathComponent("a.json"))
        spool.add(id: "a", createdAt: 1, durationMs: 10)
        spool.remove("a")
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: dir.path), [])
    }

    func testRefusedRemovalKeepsTheReceiptAndBlocksUploadsAcrossRelaunch() throws {
        for delivered in [false, true] {
            let live = spool
            let clip = live.audioURL("clip")
            // A directory here deterministically refuses a file unlink.
            try FileManager.default.createDirectory(at: clip, withIntermediateDirectories: true)
            let pending = VoiceSpoolEntry(id: "clip", createdAt: 1, durationMs: 10, state: .pending)
            XCTAssertTrue(live.save(pending))
            let sidecar = dir.appendingPathComponent("clip.delivery.json")
            let original = try Data(contentsOf: sidecar)
            XCTAssertFalse(live.remove("clip", delivered: delivered))
            XCTAssertThrowsError(try live.checkUpload(pending))
            XCTAssertEqual(try Data(contentsOf: sidecar), original)
            let relaunched = VoiceSpool(dir: dir)
            let held = try XCTUnwrap(relaunched.entries(activeId: nil).first)
            XCTAssertEqual(held.state, .failed)
            XCTAssertEqual(held.localFailure, delivered ? .cleanup : .discard)
            XCTAssertFalse(relaunched.save(pending))
            XCTAssertThrowsError(try relaunched.checkUpload(pending))
            try FileManager.default.removeItem(at: clip)
            try writeWav("clip", wav(pcmBytes: 3200))
            XCTAssertTrue(relaunched.remove("clip"))
            XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: dir.path), [])
        }
    }

    func testAbsentAudioCountsAsRemovedEvenIfTheSidecarCannotBeDeleted() throws {
        let sidecar = dir.appendingPathComponent("clip.delivery.json")
        try FileManager.default.createDirectory(at: sidecar, withIntermediateDirectories: true)
        XCTAssertTrue(spool.remove("clip"))
        XCTAssertEqual(spool.entries(activeId: nil), [])
        XCTAssertTrue(FileManager.default.fileExists(atPath: sidecar.path))
    }

    func testRecordingListRejectsAnInaccessibleDirectoryAndRetriesAfterUnlock() throws {
        let folder = dir.appendingPathComponent("clips")
        let fm = FileManager.default
        XCTAssertEqual(try WavFile.directoryContents(folder), [])
        try fm.createDirectory(at: folder, withIntermediateDirectories: true)
        XCTAssertEqual(try WavFile.directoryContents(folder), [])
        try wav(pcmBytes: 3200).write(to: folder.appendingPathComponent("one.wav"))
        try fm.setAttributes([.posixPermissions: 0], ofItemAtPath: folder.path)
        defer { try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: folder.path) }
        XCTAssertThrowsError(try WavFile.directoryContents(folder))
        try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: folder.path)
        XCTAssertEqual(try WavFile.directoryContents(folder), ["one.wav"])
    }

    func testWavReadErrorDoesNotMeanTheRecordingIsEmpty() throws {
        let unreadable = spool.audioURL("clip")
        try FileManager.default.createDirectory(at: unreadable, withIntermediateDirectories: true)
        let sentinel = unreadable.appendingPathComponent("keep")
        try Data("keep".utf8).write(to: sentinel)
        XCTAssertEqual(spool.entries(activeId: nil), [])
        XCTAssertEqual(try Data(contentsOf: sentinel), Data("keep".utf8))
    }

    func testTemporarySidecarFailureCannotRetryAStoppedRecording() throws {
        try writeWav("clip", wav(pcmBytes: 32_000))
        let stopped = VoiceSpoolEntry(id: "clip", createdAt: 1, durationMs: 1000, state: .noSpeech)
        let sidecar = dir.appendingPathComponent("clip.delivery.json")
        let saved = try JSONEncoder().encode(stopped)
        try FileManager.default.createDirectory(at: sidecar, withIntermediateDirectories: true)
        XCTAssertEqual(spool.entries(activeId: nil), [])
        XCTAssertEqual(try Data(contentsOf: spool.audioURL("clip")), wav(pcmBytes: 32_000))
        try FileManager.default.removeItem(at: sidecar)
        try saved.write(to: sidecar)
        XCTAssertEqual(spool.entries(activeId: nil), [stopped])
    }

    func testMalformedOrMismatchedSidecarNeedsAnExplicitRetryAndKeepsTheOriginalFiles() throws {
        let other = VoiceSpoolEntry(id: "other", createdAt: 1, durationMs: 1000, state: .uploaded)
        let sidecar = dir.appendingPathComponent("clip.delivery.json")
        let audio = wav(pcmBytes: 32_000, declared: 0, riffPlaceholder: true)
        try writeWav("clip", audio)
        for data in [Data("partial".utf8), try JSONEncoder().encode(other)] {
            try data.write(to: sidecar)
            let entry = try XCTUnwrap(spool.entries(activeId: nil).first)
            XCTAssertEqual(entry.id, "clip")
            XCTAssertEqual(entry.state, .failed)
            XCTAssertEqual(entry.localFailure, .metadata)
            XCTAssertTrue(entry.state.isStopped)
            XCTAssertEqual(try Data(contentsOf: spool.audioURL("clip")), audio)
            XCTAssertEqual(try Data(contentsOf: sidecar), data)
            XCTAssertFalse(FileManager.default.fileExists(atPath: spool.audioURL("other").path))
        }
    }

    func testQueuedUploadStopsAfterDiscardEvenWithTheBytesAlreadyInMemory() throws {
        try writeWav("clip", wav(pcmBytes: 32_000))
        spool.add(id: "clip", createdAt: 1, durationMs: 1000)
        let pending = try XCTUnwrap(spool.entries(activeId: nil).first)
        let validate: @Sendable () throws -> Void = { [spool] in try spool.checkUpload(pending) }
        XCTAssertNoThrow(try validate())
        spool.remove("clip")
        XCTAssertThrowsError(try validate()) { XCTAssertTrue($0 is CancellationError) }
        XCTAssertNil(spool.current(pending))
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: dir.path), [])
    }

    func testDelayedStatusCannotReplaceANewerRetryOrResurrectRemovedAudio() throws {
        try writeWav("clip", wav(pcmBytes: 32_000))
        let uploaded = VoiceSpoolEntry(id: "clip", createdAt: 1, durationMs: 1000, state: .uploaded)
        spool.save(uploaded)
        XCTAssertEqual(spool.current(uploaded), uploaded)
        XCTAssertThrowsError(try spool.checkUpload(uploaded))
        var retry = uploaded
        retry.state = .pending
        retry.retry = true
        spool.save(retry)
        XCTAssertNil(spool.current(uploaded))
        XCTAssertNoThrow(try spool.checkUpload(retry))
        try FileManager.default.removeItem(at: spool.audioURL(retry.id))
        XCTAssertNil(spool.current(retry))
        XCTAssertThrowsError(try spool.checkUpload(retry))
    }

    func testSavedNotificationDoesNotInterruptAnUploadOrLoseItsFlag() throws {
        try writeWav("clip", wav(pcmBytes: 32_000))
        let pending = VoiceSpoolEntry(id: "clip", createdAt: 1, durationMs: 1000, state: .pending)
        var notified = pending
        notified.notified = true
        spool.save(notified)
        XCTAssertNoThrow(try spool.checkUpload(pending))
        XCTAssertEqual(spool.current(pending), notified)
    }

    func testUploadCheckDoesNotRepairOrOverwriteUnreadableMetadata() throws {
        try writeWav("clip", wav(pcmBytes: 32_000))
        spool.add(id: "clip", createdAt: 1, durationMs: 1000)
        let entry = try XCTUnwrap(spool.entries(activeId: nil).first)
        let url = dir.appendingPathComponent("clip.delivery.json")
        let unreadable = Data("partial".utf8)
        try unreadable.write(to: url)
        XCTAssertNil(spool.current(entry))
        XCTAssertThrowsError(try spool.checkUpload(entry))
        XCTAssertEqual(try Data(contentsOf: url), unreadable)
        XCTAssertEqual(try Data(contentsOf: spool.audioURL("clip")), wav(pcmBytes: 32_000))
    }

    func testOnlyDeliveredDeletesTheCopy() {
        XCTAssertEqual(VoiceServerAnswer.parse(status: 200, state: "delivered", error: nil), .delete)
        XCTAssertEqual(VoiceServerAnswer.parse(status: 200, state: "pending", error: "x"), .state(.uploaded, error: "x"))
        XCTAssertEqual(VoiceServerAnswer.parse(status: 200, state: "no_speech", error: nil), .state(.noSpeech, error: nil))
        XCTAssertEqual(VoiceServerAnswer.parse(status: 200, state: "too_short", error: nil), .state(.tooShort, error: nil))
        XCTAssertEqual(VoiceServerAnswer.parse(status: 200, state: "failed", error: "e"), .state(.failed, error: "e"))
        // Whale lost it, is disabled, or answered nonsense: it goes up again.
        XCTAssertEqual(VoiceServerAnswer.parse(status: 404, state: nil, error: nil), .state(.pending, error: nil))
        XCTAssertEqual(VoiceServerAnswer.parse(status: 503, state: nil, error: "off"), .state(.pending, error: "off"))
        XCTAssertEqual(VoiceServerAnswer.parse(status: 200, state: nil, error: nil), .state(.pending, error: nil))
        // A state from a newer server keeps the copy.
        XCTAssertEqual(VoiceServerAnswer.parse(status: 200, state: "new_state", error: nil), .state(.uploaded, error: nil))
    }

    func testStoppedStatesWaitForTheOwner() {
        XCTAssertTrue(VoiceDeliveryState.noSpeech.isStopped)
        XCTAssertTrue(VoiceDeliveryState.tooShort.isStopped)
        XCTAssertTrue(VoiceDeliveryState.failed.isStopped)
        XCTAssertFalse(VoiceDeliveryState.pending.isStopped)
        XCTAssertFalse(VoiceDeliveryState.uploaded.isStopped)
    }
}
