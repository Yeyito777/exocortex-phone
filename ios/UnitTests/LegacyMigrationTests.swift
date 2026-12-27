import XCTest

// The logic test target has no microphone or app host. Copy into its scratch directory.
enum AudioRecorder {
    static func directory(appSupport: URL) -> URL { appSupport.appendingPathComponent("NewRecordings") }
}

final class LegacyMigrationTests: XCTestCase {
    private var root: URL!
    private var defaults: UserDefaults!
    private let suiteName = "migration-" + UUID().uuidString
    private var store: Storage!
    private var paths: LegacyMigration.Paths { .init(appSupport: root, caches: root) }
    private var copied: URL { root.appendingPathComponent("storage/legacy/old-app") }

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defaults = UserDefaults(suiteName: suiteName)
        store = Storage(root: root.appendingPathComponent("storage"))
        try FileManager.default.createDirectory(at: paths.oldDrafts.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("[]".utf8).write(to: paths.oldDrafts)
    }

    override func tearDownWithError() throws {
        defaults.removePersistentDomain(forName: suiteName)
        try? FileManager.default.removeItem(at: root)
    }

    private func migrate() {
        LegacyMigration.run(storage: store, paths: paths, defaults: defaults)
    }

    private func withBlocked(_ url: URL, _ block: () throws -> Void) throws {
        let fm = FileManager.default
        let mode = try XCTUnwrap(fm.attributesOfItem(atPath: url.path)[.posixPermissions])
        try fm.setAttributes([.posixPermissions: 0], ofItemAtPath: url.path)
        defer { try? fm.setAttributes([.posixPermissions: mode], ofItemAtPath: url.path) }
        try block()
    }

    private func addRecording() throws -> URL {
        try FileManager.default.createDirectory(at: paths.oldRecordings, withIntermediateDirectories: true)
        let wav = paths.oldRecordings.appendingPathComponent("abc.wav")
        try Data(repeating: 7, count: 120).write(to: wav)
        return wav
    }

    func testInaccessibleImportKeysDoNotAuthorizeCleanup() throws {
        let wav = try addRecording()
        migrate()
        try withBlocked(copied) { migrate() }
        XCTAssertTrue(FileManager.default.fileExists(atPath: paths.oldDrafts.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: wav.path))
        XCTAssertNotNil(try store.getNow(LegacyMigration.draftsKey))
        XCTAssertNotNil(try store.getNow(LegacyMigration.recordingsKey))
        for key in try store.keysNow(prefix: LegacyMigration.prefix) {
            try FileManager.default.removeItem(at: root.appendingPathComponent("storage/" + key + "~"))
        }
        migrate()
        XCTAssertFalse(FileManager.default.fileExists(atPath: paths.oldDrafts.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: wav.path))
    }

    func testBlockedSourceFilesRetryAfterAccessReturns() throws {
        try withBlocked(paths.oldDrafts.deletingLastPathComponent()) { migrate() }
        _ = try addRecording()
        try withBlocked(paths.oldRecordings) { migrate() }
        migrate()
        XCTAssertEqual(try store.getNow(LegacyMigration.draftsKey), "[]")
        XCTAssertTrue(try store.getNow(LegacyMigration.recordingsKey)?.contains("abc.wav") == true)
    }

    func testMalformedRecordingIndexKeepsSourceAndCopyForLater() throws {
        let wav = try addRecording()
        let key = LegacyMigration.recordingsKey
        try store.setNow(key, "partial")
        migrate()
        XCTAssertTrue(FileManager.default.fileExists(atPath: wav.path))
        XCTAssertEqual(try store.getNow(key), "partial")
        try store.setNow(key, "[]")
        migrate()
        XCTAssertTrue(try store.getNow(key)?.contains("abc.wav") == true)
    }

    func testBlockedExistingRecordingListCannotBeOverwritten() throws {
        _ = try addRecording()
        let key = LegacyMigration.recordingsKey
        let first = #"[{"recordingId":"first"}]"#
        try store.setNow(key, first)
        try withBlocked(copied.appendingPathComponent("recordings~")) { migrate() }
        XCTAssertEqual(try store.getNow(key), first)
        migrate()
        let merged = try XCTUnwrap(store.getNow(key))
        XCTAssertTrue(merged.contains("first"))
        XCTAssertTrue(merged.contains("abc.wav"))
    }
}
