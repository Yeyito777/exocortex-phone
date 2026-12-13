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
        if ProcessInfo.processInfo.environment["BACKGROUND_WORK"] == "1" {
            open("exocortex://harness/run?g=shell&a=bg%20work%20on")
        }
        Thread.sleep(forTimeInterval: 2)
        XCUIDevice.shared.press(.home)
        Thread.sleep(forTimeInterval: Double(ProcessInfo.processInfo.environment["BACKGROUND_SECONDS"] ?? "8") ?? 8)
        app.activate()
        Thread.sleep(forTimeInterval: 8)
        attach("foreground")
    }

    /// Audio round trip and pasteboard image normalisation, driven through
    /// harness controls; results land in os_log ("HARNESS URL …").
    func testAudioAndClipboardImage() throws {
        // 3000×2000 opaque image: must come back as JPEG ≤ 2048 px.
        let size = CGSize(width: 3000, height: 2000)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        UIPasteboard.general.image = UIGraphicsImageRenderer(size: size, format: format).image { context in
            UIColor.systemTeal.setFill()
            context.fill(CGRect(origin: .zero, size: size))
        }
        app.launch()
        XCTAssertTrue(app.staticTexts["Shell harness"].waitForExistence(timeout: 15))
        Thread.sleep(forTimeInterval: 2)
        for (url, wait) in [
            ("g=audio&a=permission%3F", 1.0), ("g=audio&a=start", 2.5), ("g=audio&a=stop", 1.0),
            ("g=audio&a=list", 0.5), ("g=audio&a=read%20last", 0.5), ("g=audio&a=play%20last", 3.0),
            ("g=audio&a=delete%20last", 0.5), ("g=media&a=clipboard%20img", 3.0),
        ] {
            open("exocortex://harness/run?\(url)")
            Thread.sleep(forTimeInterval: wait)
        }
        attach("audio-media")
    }

    /// Picks the first library photo through PHPicker (`media.pickPhotos`).
    func testPickPhoto() throws {
        app.launch()
        XCTAssertTrue(app.staticTexts["Shell harness"].waitForExistence(timeout: 15))
        Thread.sleep(forTimeInterval: 2)
        open("exocortex://harness/run?g=media&a=photos")
        Thread.sleep(forTimeInterval: 3)
        attach("picker")
        let photo = app.images.firstMatch
        XCTAssertTrue(photo.waitForExistence(timeout: 10), "no photos in the picker")
        photo.tap()
        Thread.sleep(forTimeInterval: 1)
        attach("selected")
        for label in ["Add", "Done"] where app.buttons[label].exists {
            app.buttons[label].tap()
            break
        }
        Thread.sleep(forTimeInterval: 4)
        attach("after-pick")
    }

    /// Picks `harness-doc.pdf` from On My iPhone (`media.pickDocuments`).
    /// Put the file into the simulator's File Provider local storage first.
    func testPickDocument() throws {
        app.launch()
        XCTAssertTrue(app.staticTexts["Shell harness"].waitForExistence(timeout: 15))
        Thread.sleep(forTimeInterval: 2)
        open("exocortex://harness/run?g=media&a=documents")
        Thread.sleep(forTimeInterval: 3)
        attach("documents")
        let file = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH 'harness-doc'")).firstMatch
        if !file.waitForExistence(timeout: 5) {
            // Navigate Browse → On My iPhone first.
            if app.buttons["Browse"].waitForExistence(timeout: 3) { app.buttons["Browse"].tap() }
            Thread.sleep(forTimeInterval: 1.5)
            let location = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'On My iPhone'")).firstMatch
            if location.waitForExistence(timeout: 5) { location.tap() }
            Thread.sleep(forTimeInterval: 2)
            attach("on-my-iphone")
        }
        XCTAssertTrue(file.waitForExistence(timeout: 8), "harness-doc.pdf not listed")
        file.tap()
        Thread.sleep(forTimeInterval: 1)
        for label in ["Open", "Done"] where app.buttons[label].exists {
            app.buttons[label].tap()
            break
        }
        Thread.sleep(forTimeInterval: 4)
        attach("after-pick")
    }

    /// Presents the share sheet (`share.present`) and closes it: resolves
    /// `{ completed: false }`.
    func testShareSheet() throws {
        app.launch()
        XCTAssertTrue(app.staticTexts["Shell harness"].waitForExistence(timeout: 15))
        Thread.sleep(forTimeInterval: 2)
        open("exocortex://harness/run?g=media&a=share")
        Thread.sleep(forTimeInterval: 3)
        attach("share-sheet")
        // The sheet's content is out of process; iOS 26's has no Close
        // button: tap outside it. The result is checked in the harness log.
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.12)).tap()
        Thread.sleep(forTimeInterval: 2)
    }

    /// Real web app (build without EXO_EMBED_HARNESS): open the chat titled
    /// `WEB_CHAT`, else the first chat in a `phone-app-test` folder
    /// (read-only: load_conversation), focus the
    /// composer, and check the page stays put while the composer rides the
    /// keyboard. Nothing is sent.
    func testWebAppComposerKeyboard() throws {
        app.launch()
        let folder = app.staticTexts["phone-app-test"].firstMatch
        let composer = app.textViews.firstMatch
        // The web app restores the last open chat; otherwise open one.
        let settings = app.buttons["Settings"].firstMatch
        let deadline = Date().addingTimeInterval(20)
        while !folder.exists && !composer.exists && !settings.exists && Date() < deadline { Thread.sleep(forTimeInterval: 0.3) }
        attach("launched")
        if !composer.exists, let title = ProcessInfo.processInfo.environment["WEB_CHAT"] {
            // A specific top-level chat (opening is read-only).
            let chatRow = app.staticTexts[title].firstMatch
            XCTAssertTrue(chatRow.waitForExistence(timeout: 10), "chat \(title) not in the sidebar")
            chatRow.tap()
        } else if !composer.exists {
            XCTAssertTrue(folder.exists, "sidebar did not load")
            // First chat row inside the folder (indented, right below it). The
            // folder's open state persists, so only expand it when needed.
            func firstChat() -> XCUIElement? {
                let folderBottom = folder.frame.maxY
                return app.staticTexts.allElementsBoundByIndex.first {
                    $0.frame.minY > folderBottom + 10 && $0.frame.minY < folderBottom + 60
                        && $0.frame.minX > 16 && $0.frame.minX < 40
                }
            }
            if firstChat() == nil {
                folder.tap()
                Thread.sleep(forTimeInterval: 1.5)
            }
            try XCTUnwrap(firstChat(), "no chat inside phone-app-test").tap()
        }
        XCTAssertTrue(composer.waitForExistence(timeout: 15), "chat did not open")
        Thread.sleep(forTimeInterval: 2)
        attach("chat-open")
        if ProcessInfo.processInfo.environment["DUMP_TREE"] == "1" { print(app.debugDescription) }
        let topButton = app.buttons.allElementsBoundByIndex.filter { $0.frame.minY > 40 && $0.frame.minY < 140 }.first
        // Re-query by label: index-bound elements re-resolve after layout changes.
        let top = app.buttons[try XCTUnwrap(topButton, "no top bar button").label].firstMatch
        let topBefore = top.frame
        let composerBefore = composer.frame

        composer.tap()
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(keyboard.waitForExistence(timeout: 5))
        Thread.sleep(forTimeInterval: 1.2)
        attach("composer-focused")
        XCTAssertEqual(top.frame.minY, topBefore.minY, accuracy: 0.5, "page shifted when the composer focused")
        XCTAssertLessThanOrEqual(composer.frame.maxY, keyboard.frame.minY + 1, "composer is under the keyboard")
        XCTAssertGreaterThan(composer.frame.maxY, keyboard.frame.minY - 120, "composer is far above the keyboard")
        XCTAssertLessThan(composer.frame.minY, composerBefore.minY, "composer did not follow the keyboard")
        composer.typeText("draft only, not sent")
        Thread.sleep(forTimeInterval: 0.5)
        XCTAssertEqual(top.frame.minY, topBefore.minY, accuracy: 0.5, "page shifted while typing")
        attach("typed")
        // Clear the draft again (never send).
        composer.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 24))
        Thread.sleep(forTimeInterval: 0.5)
    }

    /// Migration test helper (not part of the regular suite): drives the OLD
    /// native app, installed under the same bundle id, to leave user data
    /// behind. Steps come from `OLD_APP_STEPS` (space separated):
    /// `dump`, `tap:<label>`, `type:<text with _ for spaces>`, `wait:<s>`, `shot:<name>`, `back`.
    func testOldAppScript() throws {
        let steps = (ProcessInfo.processInfo.environment["OLD_APP_STEPS"] ?? "dump").split(separator: " ").map(String.init)
        app.launch()
        Thread.sleep(forTimeInterval: 4)
        for step in steps {
            let (verb, arg) = step.firstIndex(of: ":").map { (String(step[..<$0]), String(step[step.index(after: $0)...]).replacingOccurrences(of: "_", with: " ")) } ?? (step, "")
            switch verb {
            case "dump": print(app.debugDescription)
            case "tap":
                let width = app.frame.width
                let query = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@ OR identifier == %@", arg, arg))
                XCTAssertTrue(query.firstMatch.waitForExistence(timeout: 8), "no element \(arg)")
                let element = query.allElementsBoundByIndex.first { $0.frame.minX >= 0 && $0.frame.minX < width } ?? query.firstMatch
                element.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
            case "tapcontains":
                let element = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", arg)).firstMatch
                XCTAssertTrue(element.waitForExistence(timeout: 8), "no element containing \(arg)")
                element.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
            case "type":
                // The on-screen composer (other pages keep theirs offscreen).
                let width = app.frame.width
                let field = app.textViews.matching(identifier: "chat-composer-input").allElementsBoundByIndex
                    .first { $0.frame.minX >= 0 && $0.frame.minX < width } ?? app.textViews.firstMatch
                XCTAssertTrue(field.waitForExistence(timeout: 8), "no text input")
                field.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
                Thread.sleep(forTimeInterval: 0.8)
                app.typeText(arg)
            case "image":
                let photo = app.images.firstMatch
                XCTAssertTrue(photo.waitForExistence(timeout: 10), "no photos in the picker")
                photo.tap()
                Thread.sleep(forTimeInterval: 1)
                for label in ["Add", "Done"] where app.buttons[label].exists { app.buttons[label].tap(); break }
            case "tapxy":
                let xy = arg.split(separator: ",").compactMap { Double($0) }
                app.coordinate(withNormalizedOffset: CGVector(dx: xy[0], dy: xy[1])).tap()
            case "swiperight": app.swipeRight()
            case "tapif":
                let element = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", arg)).firstMatch
                if element.waitForExistence(timeout: 3) { element.tap() }
            case "wait": Thread.sleep(forTimeInterval: Double(arg) ?? 1)
            case "shot": attach(arg)
            case "back": app.navigationBars.buttons.firstMatch.tap()
            case "allow":
                let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
                if springboard.buttons["Allow"].waitForExistence(timeout: 4) { springboard.buttons["Allow"].tap() }
            default: XCTFail("unknown step \(step)")
            }
            Thread.sleep(forTimeInterval: 0.6)
        }
    }

    private func open(_ url: String) {
        XCUIDevice.shared.system.open(URL(string: url)!)
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let openButton = springboard.buttons["Open"]
        if openButton.waitForExistence(timeout: 3) { openButton.tap() }
        // Permission prompts triggered by the control (mic, paste).
        for button in [springboard.buttons["Allow"], app.buttons["Allow Paste"], springboard.buttons["Allow Paste"]] {
            if button.waitForExistence(timeout: 1) { button.tap() }
        }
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

    /// The everyday path: the app is in the background (or not running) when
    /// a notification arrives and he taps its banner. Banners come from the
    /// host while this runs (`ios/UITests/push-loop.sh`, `simctl push` every
    /// few seconds, body "Tap me"). Warm taps `TAP_ROUNDS` times (default 3),
    /// then one cold tap after terminating the app; the app must come up and
    /// stay in the foreground every time.
    func testNotificationTapFromBackground() throws {
        app.launch()
        XCTAssertTrue(app.staticTexts["Shell harness"].waitForExistence(timeout: 15))
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        open("exocortex://harness/run?g=notifications&a=request")
        if springboard.buttons["Allow"].waitForExistence(timeout: 4) { springboard.buttons["Allow"].tap() }
        let rounds = Int(ProcessInfo.processInfo.environment["TAP_ROUNDS"] ?? "3") ?? 3
        for round in 0...rounds {
            let cold = round == rounds
            XCUIDevice.shared.press(.home)
            Thread.sleep(forTimeInterval: Double(ProcessInfo.processInfo.environment["BACKGROUND_SECONDS"] ?? "4") ?? 4)
            if cold { app.terminate() }
            let banner = springboard.descendants(matching: .any).matching(NSPredicate(
                format: "identifier == 'NotificationShortLookView' AND label CONTAINS 'Tap me'")).firstMatch
            var tapped = false
            let deadline = Date().addingTimeInterval(20)
            while !tapped && Date() < deadline {
                if banner.exists && banner.isHittable {
                    banner.tap()
                    tapped = app.wait(for: .runningForeground, timeout: 3)
                } else {
                    Thread.sleep(forTimeInterval: 0.2)
                }
            }
            attach("after-tap-\(round)")
            XCTAssertTrue(tapped, "tapping the banner did not bring the app up (round \(round), cold \(cold))")
            XCTAssertTrue(app.staticTexts["Shell harness"].waitForExistence(timeout: 15), "page missing after tap (round \(round))")
            Thread.sleep(forTimeInterval: 4)
            XCTAssertEqual(app.state, .runningForeground, "app left the foreground after tap (round \(round))")
        }
    }

    private func attach(_ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
