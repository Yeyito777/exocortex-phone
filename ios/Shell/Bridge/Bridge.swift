import Foundation
import os
import WebKit

/// Web → native calls (docs/BRIDGE.md). Each method is an async handler on
/// the main actor that must not block it: I/O and heavy work are awaited off
/// the main thread by the capability objects.
///
/// Adding a method is additive: register a new name in `register()`; it is
/// listed in `hello.methods` automatically.
@MainActor
final class Bridge {
    typealias Handler = @MainActor (BridgeParams) async throws -> JSONValue

    private let log = Logger(subsystem: "dev.yeyito.exocortex-phone", category: "bridge")
    private var handlers: [String: Handler] = [:]
    unowned let shell: Shell

    init(shell: Shell) {
        self.shell = shell
        register()
    }

    var methodNames: [String] { handlers.keys.sorted() }

    func handle(method: String, params: JSONValue?) async -> Result<JSONValue, BridgeError> {
        guard let handler = handlers[method] else {
            return .failure(BridgeError(.unknownMethod, "Unknown method \(method)"))
        }
        do {
            return .success(try await handler(BridgeParams(params)))
        } catch {
            let bridgeError = BridgeError.wrap(error)
            if bridgeError.code != .cancelled {
                log.error("\(method, privacy: .public) failed: \(bridgeError.wireString, privacy: .public)")
            }
            return .failure(bridgeError)
        }
    }

    private func on(_ name: String, _ handler: @escaping Handler) {
        handlers[name] = handler
    }

    // swiftlint:disable:next function_body_length
    private func register() {
        let shell = self.shell

        // MARK: shell
        on("shell.hello") { _ in shell.hello() }
        on("shell.ready") { params in
            shell.updater.markReady(version: try params.optionalString("version") ?? shell.updater.boot.version)
            shell.events.setDeliveryEnabled(true)
            return .null
        }
        on("shell.reload") { params in
            let applyStaged = try params.optionalBool("applyStaged") ?? true
            // Reply first; the reload tears the page (and this call) down.
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    if !(applyStaged && shell.updater.applyStaged(reason: "shell.reload")) { shell.reloadPage() }
                }
            }
            return .null
        }
        on("shell.log") { params in
            let level = try params.optionalString("level") ?? "info"
            let message = try params.string("message")
            shell.webLog(level: level, message: message, data: params["data"])
            return .null
        }
        on("shell.openURL") { params in
            guard let url = URL(string: try params.string("url")), let scheme = url.scheme,
                  scheme != BundleSchemeHandler.scheme else { throw BridgeError.badParams("invalid url") }
            return ["opened": .bool(await UIApplication.shared.open(url))]
        }
        on("shell.setIdleTimerDisabled") { params in
            shell.setWebIdleTimerDisabled(try params.bool("disabled"))
            return .null
        }
        on("shell.setAppearance") { params in
            try shell.setAppearance(params)
            return .null
        }
        on("shell.setBackgroundWork") { params in
            shell.setBackgroundWork(active: try params.bool("active"), reason: try params.optionalString("reason"))
            return .null
        }
        on("shell.getState") { _ in shell.stateJSON }

        // MARK: ssh / channels
        on("ssh.status") { _ in shell.ssh.stateJSON }
        on("ssh.connect") { _ in
            shell.ssh.connect(resetBackoff: true)
            return shell.ssh.stateJSON
        }
        on("ssh.disconnect") { _ in
            shell.ssh.disconnect()
            return .null
        }
        on("channel.open") { params in
            let port = try params.int("port")
            let framingName = try params.optionalString("framing") ?? "lines"
            guard let framing = BridgeChannelSink.Framing(rawValue: framingName) else {
                throw BridgeError.badParams("framing must be \"lines\" or \"raw\"")
            }
            let events = shell.events
            let id = try await shell.ssh.openChannel(port: port, owner: .web) { channelId in
                BridgeChannelSink(channelId: channelId, framing: framing, events: events)
            }
            return ["channelId": .string(id)]
        }
        on("channel.write") { params in
            let channelId = try params.string("channelId")
            let data = try params.string("data")
            let encoding = try params.optionalString("encoding") ?? "utf8"
            guard encoding == "utf8" || encoding == "base64" else {
                throw BridgeError.badParams("encoding must be \"utf8\" or \"base64\"")
            }
            try await shell.ssh.write(channelId: channelId) {
                if encoding == "base64" {
                    guard let decoded = Data(base64Encoded: data) else { throw BridgeError.badParams("data is not valid base64") }
                    return decoded
                }
                return Data(data.utf8)
            }
            return .null
        }
        on("channel.close") { params in
            shell.ssh.closeChannel(try params.string("channelId"))
            return .null
        }
        on("identity.get") { _ in try await shell.ssh.identityJSON() }

        // MARK: storage
        on("storage.get") { params in
            JSONValue(try await shell.storage.get(try params.string("key")))
        }
        on("storage.getMany") { params in
            let values = try await shell.storage.getMany(try params.stringArray("keys"))
            return .object(values.mapValues { JSONValue($0) })
        }
        on("storage.set") { params in
            try await shell.storage.set(try params.string("key"), try params.string("value"))
            return .null
        }
        on("storage.setMany") { params in
            var entries: [String: String] = [:]
            for (key, value) in try params.object("entries") {
                guard let string = value.stringValue else { throw BridgeError.badParams("entries values must be strings") }
                entries[key] = string
            }
            try await shell.storage.setMany(entries)
            return .null
        }
        on("storage.remove") { params in
            try await shell.storage.remove(try params.string("key"))
            return .null
        }
        on("storage.list") { params in
            let keys = try await shell.storage.list(prefix: try params.optionalString("prefix") ?? "")
            return ["keys": .array(keys.map { .string($0) })]
        }
        on("storage.removePrefix") { params in
            try await shell.storage.removePrefix(try params.string("prefix"))
            return .null
        }

        // MARK: notifications & push
        on("notifications.status") { _ in await shell.notifications.status() }
        on("notifications.request") { _ in try await shell.notifications.request() }
        on("notifications.post") { params in
            try await shell.notifications.post(params)
            return .null
        }
        on("notifications.remove") { params in
            await shell.notifications.remove(ids: try params.optionalStringArray("ids"),
                                             threadId: try params.optionalString("threadId"))
            return .null
        }
        on("notifications.setBadge") { params in
            try await shell.notifications.setBadge(try params.int("count"))
            return .null
        }
        on("push.register") { _ in
            try shell.notifications.register()
            return .null
        }

        // MARK: Action Button voice messages
        on("actionVoice.list") { _ in shell.voice.listJSON() }
        on("actionVoice.retry") { params in
            guard shell.voice.retry(try params.string("recordingId")) else {
                throw BridgeError.failed("Could not retry recording.")
            }
            return .null
        }
        on("actionVoice.discard") { params in
            guard shell.voice.discard(try params.string("recordingId")) else {
                throw BridgeError.failed("Could not confirm discard.")
            }
            return .null
        }

        // MARK: audio
        on("audio.permission") { params in
            await shell.audio.permission(request: try params.optionalBool("request") ?? false)
        }
        on("audio.start") { _ in try await shell.audio.start() }
        on("audio.stop") { _ in try shell.audio.stop() }
        on("audio.cancel") { _ in
            shell.audio.cancel()
            return .null
        }
        on("audio.list") { _ in try await shell.audio.list() }
        on("audio.read") { params in try await shell.audio.read(try params.string("recordingId")) }
        on("audio.delete") { params in
            try shell.audio.delete(try params.string("recordingId"))
            return .null
        }
        on("audio.play") { params in
            try shell.audio.play(try params.string("recordingId"))
            return .null
        }
        on("audio.stopPlayback") { _ in
            shell.audio.stopPlayback()
            return .null
        }

        // MARK: media
        on("media.pickPhotos") { params in try await shell.media.pickPhotos(limit: try params.optionalInt("limit") ?? 10) }
        on("media.takePhoto") { _ in try await shell.media.takePhoto() }
        on("media.pickDocuments") { params in
            try await shell.media.pickDocuments(maxTextChars: try params.optionalInt("maxTextChars") ?? MediaNormalizer.defaultMaxTextChars)
        }
        on("media.clipboardImage") { _ in try await shell.media.clipboardImage() }
        on("media.save") { params in
            let base64 = try params.string("base64")
            let name = try params.optionalString("name") ?? "file"
            let data = try await Task.detached { () throws -> Data in
                guard let data = Data(base64Encoded: base64) else { throw BridgeError.badParams("base64 is invalid") }
                return data
            }.value
            return ["saved": .bool(try await shell.media.share(text: nil, url: nil, files: [(name, data)]))]
        }

        // MARK: haptics, clipboard, share, keyboard
        on("haptics.impact") { params in
            try shell.haptics.impact(style: try params.optionalString("style") ?? "medium",
                                     intensity: try params.optionalDouble("intensity"))
            return .null
        }
        on("haptics.selection") { _ in
            shell.haptics.selection()
            return .null
        }
        on("haptics.notification") { params in
            try shell.haptics.notification(kind: try params.string("kind"))
            return .null
        }
        on("clipboard.writeText") { params in
            UIPasteboard.general.string = try params.string("text")
            return .null
        }
        on("clipboard.readText") { _ in JSONValue(UIPasteboard.general.string) }
        on("share.present") { params in
            var files: [(name: String, data: Data)] = []
            for value in params["files"]?.arrayValue ?? [] {
                guard let name = value["name"]?.stringValue, let base64 = value["base64"]?.stringValue,
                      let data = Data(base64Encoded: base64) else {
                    throw BridgeError.badParams("files entries need name and base64")
                }
                files.append((name, data))
            }
            let url = try params.optionalString("url").flatMap { URL(string: $0) }
            let completed = try await shell.media.share(text: try params.optionalString("text"), url: url, files: files)
            return ["completed": .bool(completed)]
        }
        on("keyboard.dismiss") { _ in
            shell.viewController?.dismissKeyboard()
            return .null
        }

        // MARK: updates
        on("updates.status") { _ in shell.updater.statusJSON }
        on("updates.check") { _ in
            await shell.updater.checkNow()
            return shell.updater.statusJSON
        }
        on("updates.apply") { _ in
            guard shell.updater.state.staged != nil else { throw BridgeError.unavailable("No staged bundle") }
            DispatchQueue.main.async {
                MainActor.assumeIsolated { _ = shell.updater.applyStaged(reason: "updates.apply") }
            }
            return .null
        }
        on("updates.rollback") { _ in
            DispatchQueue.main.async {
                MainActor.assumeIsolated { shell.updater.rollback(reason: "updates.rollback") }
            }
            return .null
        }
        on("updates.list") { _ in await shell.updater.listJSON() }
    }
}

/// The `exo` WKScriptMessageHandlerWithReply. Weak so the user content
/// controller does not retain the bridge.
final class BridgeMessageProxy: NSObject, WKScriptMessageHandlerWithReply {
    private weak var bridge: Bridge?

    init(_ bridge: Bridge) {
        self.bridge = bridge
    }

    func userContentController(
        _ controller: WKUserContentController,
        didReceive message: WKScriptMessage,
        replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void
    ) {
        let body = JSONValue(foundation: message.body)
        MainActor.assumeIsolated {
            guard let bridge else {
                replyHandler(nil, "unavailable: shell is shutting down")
                return
            }
            guard let method = body["method"]?.stringValue else {
                replyHandler(nil, "bad_params: message needs a string \"method\"")
                return
            }
            Task { @MainActor in
                switch await bridge.handle(method: method, params: body["params"]) {
                case .success(let value): replyHandler(value.foundation, nil)
                case .failure(let error): replyHandler(nil, error.wireString)
                }
            }
        }
    }
}
