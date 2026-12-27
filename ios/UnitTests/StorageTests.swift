import XCTest

final class StorageTests: XCTestCase {
    private var dir: URL!

    override func setUpWithError() throws {
        dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: dir)
    }

    private func permissions(_ mode: Int, _ url: URL) throws {
        try FileManager.default.setAttributes([.posixPermissions: mode], ofItemAtPath: url.path)
    }

    func testMissingDataIsEmptyButUnreadableDataRejects() async throws {
        let storage = Storage(root: dir)
        let key = "drafts/one"
        let missing = try await storage.get(key)
        let empty = try await storage.list(prefix: "drafts/")
        XCTAssertNil(missing)
        XCTAssertEqual(empty, [])
        try await storage.remove(key)
        try await storage.removePrefix("drafts/")
        try await storage.set(key, "words")
        try await storage.set("other/one", "other")
        let drafts = dir.appendingPathComponent("drafts")
        try permissions(0, drafts)
        defer { try? permissions(0o700, drafts) }
        do { _ = try await storage.get(key); XCTFail("unreadable draft looked missing") } catch {}
        do { _ = try await storage.getMany([key]); XCTFail("unreadable draft looked missing") } catch {}
        do { _ = try await storage.list(prefix: "drafts/"); XCTFail("inaccessible folder looked empty") } catch {}
        do { _ = try await storage.list(prefix: ""); XCTFail("partial listing was returned") } catch {}
        do { try await storage.removePrefix(""); XCTFail("partial listing allowed removal") } catch {}
        try permissions(0o700, drafts)
        let values = try await storage.getMany([key, "other/one"])
        XCTAssertEqual(values[key], "words")
        XCTAssertEqual(values["other/one"], "other")
    }

    func testDeniedRemovalCanBeRetriedAndOnlyRemovesMatchingKeys() async throws {
        let storage = Storage(root: dir)
        let key = "chat/held/one"
        try await storage.set(key, "original")
        try await storage.set("chat/held/two", "later")
        try await storage.set("chat/held", "parent")
        let held = dir.appendingPathComponent("chat/held")
        try permissions(0o500, held)
        defer { try? permissions(0o700, held) }
        do { try await storage.remove(key); XCTFail("removal of held copy was refused") } catch {}
        do { try await storage.removePrefix("chat/held/"); XCTFail("prefix removal was refused") } catch {}
        let original = try await storage.get(key)
        XCTAssertEqual(original, "original")
        try permissions(0o700, held)
        try await storage.remove(key)
        try await storage.remove(key)
        let partial = try await storage.list(prefix: "chat/held")
        XCTAssertEqual(partial, ["chat/held", "chat/held/two"])
        try await storage.removePrefix("chat/held/")
        let kept = try await storage.list(prefix: "")
        XCTAssertEqual(kept, ["chat/held"])
    }
}
