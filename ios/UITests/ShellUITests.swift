import XCTest

/// Drives the embedded bridge harness (ios/Harness) in the simulator. Build the
/// app with `EXO_EMBED_HARNESS=1` so the harness, not web/dist, is embedded.
/// Results that are not asserted here are logged by the harness to os_log
/// (subsystem dev.yeyito.exocortex-phone, prefix "HARNESS").
@MainActor
final class ShellUITests: XCTestCase {
    private var app: XCUIApplication!

    override func setUp() async throws {
        continueAfterFailure = false
        app = XCUIApplication()
        for key in ["EXO_UPDATES_DIRECT_PORT"] {
            if let value = ProcessInfo.processInfo.environment[key] { app.launchEnvironment[key] = value }
        }
    }

    /// Focusing the bottom textarea must not scroll/shift the page; the page
    /// lifts its composer itself from the `keyboard` event.
    func testKeyboardDoesNotShiftPage() throws {
        app.launch()
        let header = app.staticTexts["Shell harness"]
        XCTAssertTrue(header.waitForExistence(timeout: 15))
        let textArea = app.textViews.firstMatch
        XCTAssertTrue(textArea.waitForExistence(timeout: 5))
        let headerBefore = header.frame
        let textAreaBefore = textArea.frame
        attach("before-focus")

        textArea.tap()
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(keyboard.waitForExistence(timeout: 5), "software keyboard did not appear (hardware keyboard connected?)")
        Thread.sleep(forTimeInterval: 1.2)
        attach("keyboard-shown")

        XCTAssertEqual(header.frame.minY, headerBefore.minY, accuracy: 0.5, "page shifted when the input focused")
        XCTAssertLessThanOrEqual(textArea.frame.maxY, keyboard.frame.minY + 1, "composer is under the keyboard")
        XCTAssertLessThan(textArea.frame.minY, textAreaBefore.minY, "composer did not follow the keyboard")

        textArea.typeText("hello from UI test")
        Thread.sleep(forTimeInterval: 0.3)
        XCTAssertEqual(header.frame.minY, headerBefore.minY, accuracy: 0.5, "page shifted while typing")
        XCTAssertNil(app.toolbars.firstMatch.exists ? app.toolbars.firstMatch : nil, "form accessory bar is visible")
        attach("typed")

        // Dismiss through the bridge (keyboard.dismiss) via the harness URL hook.
        open("exocortex://harness/run?g=haptics%2Fkeyboard&a=dismiss%20kb")
        Thread.sleep(forTimeInterval: 1.0)
        XCTAssertFalse(app.keyboards.firstMatch.exists, "keyboard.dismiss did not dismiss")
        XCTAssertEqual(textArea.frame.minY, textAreaBefore.minY, accuracy: 1, "composer did not return")
        XCTAssertEqual(header.frame.minY, headerBefore.minY, accuracy: 0.5)
        attach("dismissed")
    }

    /// Opens `HARNESS_URL` (default: run the self-test) with the app running.
    func testOpenHarnessURL() throws {
        app.launch()
        XCTAssertTrue(app.staticTexts["Shell harness"].waitForExistence(timeout: 15))
        Thread.sleep(forTimeInterval: 2)
        let urls = (ProcessInfo.processInfo.environment["HARNESS_URL"] ?? "exocortex://harness/run?g=shell&a=self-test")
            .split(separator: " ").map(String.init)
        for url in urls {
            open(url)
            Thread.sleep(forTimeInterval: Double(ProcessInfo.processInfo.environment["HARNESS_WAIT"] ?? "4") ?? 4)
        }
        attach("after-url")
    }

    /// Opens via the system (warm `url.open`; `app.open` would relaunch).
    /// Backgrounds the app for `BACKGROUND_SECONDS` (default 8), then brings
    /// it back: the shell must verify the SSH link right after foreground.
    func testBackgroundForeground() throws {
        app.launch()
        XCTAssertTrue(app.staticTexts["Shell harness"].waitForExistence(timeout: 15))
        Thread.sleep(forTimeInterval: 3)
        open("exocortex://harness/run?g=ssh&a=hold%2046281")
        Thread.sleep(forTimeInterval: 2)
        XCUIDevice.shared.press(.home)
        Thread.sleep(forTimeInterval: Double(ProcessInfo.processInfo.environment["BACKGROUND_SECONDS"] ?? "8") ?? 8)
        app.activate()
        Thread.sleep(forTimeInterval: 8)
        attach("foreground")
    }

    private func open(_ url: String) {
        XCUIDevice.shared.system.open(URL(string: url)!)
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let openButton = springboard.buttons["Open"]
        if openButton.waitForExistence(timeout: 3) { openButton.tap() }
    }

    /// Grants notification permission, posts a notification through the
    /// bridge, and taps the foreground banner (`notifications.tapped`).
    func testNotificationTap() throws {
        app.launch()
        XCTAssertTrue(app.staticTexts["Shell harness"].waitForExistence(timeout: 15))
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        open("exocortex://harness/run?g=notifications&a=request")
        let allow = springboard.buttons["Allow"]
        if allow.waitForExistence(timeout: 4) { allow.tap() }
        open("exocortex://harness/run?g=notifications&a=post%20in%203s")
        // The foreground banner is a springboard element labelled with the content.
        let banner = springboard.descendants(matching: .any)
            .matching(NSPredicate(format: "label CONTAINS 'Tap me'")).firstMatch
        if !banner.waitForExistence(timeout: 10) {
            attach("no-banner")
            print(springboard.debugDescription)
        }
        XCTAssertTrue(banner.exists, "foreground banner not shown")
        let target = banner
        attach("banner")
        target.tap()
        Thread.sleep(forTimeInterval: 2)
        attach("after-tap")
    }

    private func attach(_ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
