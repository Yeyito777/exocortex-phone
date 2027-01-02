@preconcurrency import Citadel
import Crypto
import Foundation
@preconcurrency import NIO
@preconcurrency import NIOSSH
import os

/// One established SSH session: Citadel client + the root TCP channel we own
/// (so the NIOSSH handler is reachable for keepalive probes).
final class SSHSession: @unchecked Sendable {
    let client: SSHClient
    let root: Channel

    init(client: SSHClient, root: Channel) {
        self.client = client
        self.root = root
    }

    func close() {
        root.close(promise: nil)
    }
}

/// The shell's single pinned SSH connection to whale and its direct-tcpip
/// channels. Main-actor state machine; all byte handling happens on NIO event
/// loops. See docs/BRIDGE.md "ssh".
@MainActor
final class SSHConnection {
    enum Phase: String, Sendable {
        case idle, connecting, connected, waiting, failed
    }

    enum Owner { case web, shell }

    private struct OpenChannel {
        let channel: Channel
        let owner: Owner
        /// Serialises decode + write per channel so writes keep call order
        /// even when large payloads are decoded off the main thread.
        let writeQueue: DispatchQueue
    }

    private let log = Logger(subsystem: "dev.yeyito.exocortex-phone", category: "ssh")
    private let events: EventHub

    private(set) var phase: Phase = .idle
    private var attempt = 0
    private var nextRetryAt: Date?
    private var lastError: String?
    private var connectedAt: Date?

    private var generation = 0
    private var session: SSHSession?
    private var connectTask: Task<Void, Never>?
    private var retryTask: Task<Void, Never>?
    private var keepaliveTask: Task<Void, Never>?
    private var probeInFlight = false
    /// Bumped to orphan an in-flight probe whose deadline is meaningless
    /// (e.g. it spanned an app suspension).
    private var probeToken = 0
    private var userDisconnected = false
    private var identity: DeviceIdentity?

    /// Inbound channel bytes prove the link is alive even when a probe
    /// reply is queued behind bulk data (head-of-line blocking).
    private let activity = LinkActivity()

    private var channels: [String: OpenChannel] = [:]
    private var channelCounter = 0

    /// Called after every phase change (e.g. the updater starts polling).
    var onPhaseChange: [(Phase) -> Void] = []

    init(events: EventHub) {
        self.events = events
    }

    // MARK: State

    var isConnected: Bool { phase == .connected && session != nil }

    var stateJSON: JSONValue {
        var state: [String: JSONValue] = [
            "state": .string(phase.rawValue),
            "attempt": .int(attempt),
            "host": .string("\(SSHConfiguration.username)@\(SSHConfiguration.host):\(SSHConfiguration.port)"),
            "hostKeyFingerprint": .string(SSHConfiguration.hostKeyFingerprint),
        ]
        if let nextRetryAt { state["nextRetryAt"] = .int(Int(nextRetryAt.timeIntervalSince1970 * 1000)) }
        if let lastError { state["error"] = .string(lastError) }
        if let connectedAt, phase == .connected {
            state["connectedAt"] = .int(Int(connectedAt.timeIntervalSince1970 * 1000))
        }
        return .object(state)
    }

    private func setPhase(_ next: Phase) {
        phase = next
        events.emit("ssh.state", stateJSON.objectValue ?? [:])
        onPhaseChange.forEach { $0(next) }
    }

    func identityJSON() async throws -> JSONValue {
        let identity = try await loadIdentity()
        return ["publicKey": .string(identity.publicKeyOpenSSH), "fingerprint": .string(identity.fingerprint)]
    }

    private func loadIdentity() async throws -> DeviceIdentity {
        if let identity { return identity }
        let loaded = try await Task.detached(priority: .userInitiated) { try DeviceIdentityStore.loadOrCreate() }.value
        identity = loaded
        // Public material only: lets an operator authorise a new device/simulator.
        log.info("device key \(loaded.publicKeyOpenSSH, privacy: .public) (\(loaded.fingerprint, privacy: .public))")
        // Also as a file, so an operator can copy it out of the app container
        // (devicectl device copy from) without reading logs. Public key only.
        if let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first {
            try? Data((loaded.publicKeyOpenSSH + "\n").utf8).write(to: support.appendingPathComponent("device-key.pub"), options: .atomic)
        }
        return loaded
    }

    // MARK: Connect / reconnect

    /// Ensure connecting/connected now. `resetBackoff` makes the next failure
    /// retry from the initial delay.
    func connect(resetBackoff: Bool = true) {
        userDisconnected = false
        if resetBackoff { attempt = 0 }
        switch phase {
        case .connected, .connecting:
            return
        case .idle, .waiting, .failed:
            startConnect()
        }
    }

    func disconnect() {
        userDisconnected = true
        retryTask?.cancel(); retryTask = nil
        connectTask?.cancel(); connectTask = nil
        generation &+= 1
        teardown(error: nil)
        attempt = 0
        nextRetryAt = nil
        lastError = nil
        setPhase(.idle)
    }

    /// A new page boots with auto-connect semantics, whatever the old page did.
    func pageDidReload() {
        closeChannels(owner: .web)
        if userDisconnected { connect() }
    }

    private func startConnect() {
        retryTask?.cancel(); retryTask = nil
        connectTask?.cancel()
        generation &+= 1
        let generation = generation
        attempt += 1
        nextRetryAt = nil
        setPhase(.connecting)
        log.info("connecting (attempt \(self.attempt))")
        connectTask = Task { [weak self] in
            guard let self else { return }
            do {
                let identity = try await self.loadIdentity()
                let session = try await withDeadline(
                    SSHConfiguration.connectDeadline, "SSH connect",
                    onLateSuccess: { $0.close() }
                ) { try await Self.establish(identity: identity) }
                self.didConnect(session, generation: generation)
            } catch {
                self.connectFailed(error, generation: generation)
            }
        }
    }

    nonisolated private static func establish(identity: DeviceIdentity) async throws -> SSHSession {
        let hostKey = try NIOSSHPublicKey(openSSHPublicKey: SSHConfiguration.pinnedHostKey)
        // Citadel's own bootstrap adds the SSH handlers on the event loop
        // (`connect(on:)` would add them from a task thread, which NIO forbids).
        let client = try await SSHClient.connect(
            host: SSHConfiguration.host,
            port: SSHConfiguration.port,
            authenticationMethod: .ed25519(username: SSHConfiguration.username, privateKey: identity.privateKey),
            hostKeyValidator: .trustedKeys([hostKey]),
            reconnect: .never,
            // NIOSSH sizes each channel's receive window to the maximum
            // packet size (default 128 KiB), capping throughput at ~window/RTT.
            protocolOptions: [.maximumPacketSize(SSHConfiguration.channelWindowBytes)],
            connectTimeout: .milliseconds(Int64(SSHConfiguration.tcpConnectTimeout * 1000))
        )
        guard let root = rootChannel(of: client) else {
            try? await client.close()
            throw SSHShellError("Citadel internals changed: SSH root channel not found")
        }
        return SSHSession(client: client, root: root)
    }

    /// The TCP channel under Citadel's client (`client.session.channel`),
    /// needed to reach NIOSSHHandler for keepalive probes and to observe
    /// closure. Citadel is pinned to a revision, so this layout is stable.
    nonisolated private static func rootChannel(of client: SSHClient) -> Channel? {
        guard let session = Mirror(reflecting: client).descendant("session") else { return nil }
        return Mirror(reflecting: session).descendant("channel") as? Channel
    }

    private func didConnect(_ session: SSHSession, generation: Int) {
        guard generation == self.generation, !Task.isCancelled else {
            session.close()
            return
        }
        connectTask = nil
        self.session = session
        attempt = 0
        lastError = nil
        connectedAt = Date()
        activity.touch()
        session.root.closeFuture.whenComplete { [weak self] _ in
            Task { @MainActor in self?.connectionLost(generation: generation) }
        }
        log.info("connected")
        setPhase(.connected)
        startKeepalive(generation: generation)
    }

    private func connectFailed(_ error: Error, generation: Int) {
        guard generation == self.generation else { return }
        connectTask = nil
        let message = Self.describe(error)
        lastError = message
        log.error("connect failed: \(message, privacy: .public)")
        if error is InvalidHostKey || error is DeviceIdentityError
            || (error as? SSHClientError) == .allAuthenticationOptionsFailed {
            // Not transient, and repeated auth failures would get this IP
            // penalised/banned by whale's sshd (PerSourcePenalties, fail2ban).
            // Retry only on explicit connect / foreground / path change.
            setPhase(.failed)
            return
        }
        scheduleRetry()
    }

    private func connectionLost(generation: Int) {
        guard generation == self.generation, session != nil else { return }
        log.info("connection lost")
        lastError = "SSH connection closed"
        teardown(error: lastError)
        guard !userDisconnected else { setPhase(.idle); return }
        // A link that was up gets one immediate retry before backing off.
        attempt = 0
        startConnect()
    }

    private func scheduleRetry() {
        guard !userDisconnected else { setPhase(.idle); return }
        let base = min(SSHConfiguration.backoffCap, SSHConfiguration.backoffInitial * pow(2, Double(max(0, attempt - 1))))
        let delay = min(SSHConfiguration.backoffCap, base * Double.random(in: 0.8...1.2))
        nextRetryAt = Date().addingTimeInterval(delay)
        setPhase(.waiting)
        let generation = generation
        retryTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(Int(delay * 1000)))
            guard !Task.isCancelled, let self, generation == self.generation, self.phase == .waiting else { return }
            self.startConnect()
        }
    }

    /// Drops the session and every channel (each emits `channel.closed`).
    private func teardown(error: String?) {
        keepaliveTask?.cancel(); keepaliveTask = nil
        probeInFlight = false
        let session = self.session
        self.session = nil
        connectedAt = nil
        channels.removeAll()
        session?.close()
    }

    /// Force a fresh connection now (dead link suspected).
    private func reconnectNow(reason: String) {
        log.info("reconnecting: \(reason, privacy: .public)")
        lastError = reason
        if session != nil {
            generation &+= 1
            teardown(error: reason)
        }
        attempt = 0
        startConnect()
    }

    // MARK: Liveness

    private func startKeepalive(generation: Int) {
        keepaliveTask?.cancel()
        keepaliveTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(SSHConfiguration.keepaliveInterval))
                guard !Task.isCancelled, let self, generation == self.generation else { return }
                await self.probe(timeout: SSHConfiguration.keepaliveTimeout)
            }
        }
    }

    /// Round-trips a harmless global request (cancel-tcpip-forward for a
    /// forward that does not exist; sshd answers REQUEST_FAILURE without
    /// side effects). Any reply proves the link; silence drops it.
    func probe(timeout: Double, reason: String = "Keepalive timed out") async {
        guard let session, !probeInFlight else { return }
        probeInFlight = true
        probeToken &+= 1
        let token = probeToken
        let generation = generation
        let root = session.root
        let sentAt = LinkActivity.now()
        let promise = root.eventLoop.makePromise(of: GlobalRequest.TCPForwardingResponse?.self)
        root.eventLoop.execute {
            do {
                let handler = try root.pipeline.syncOperations.handler(type: NIOSSHHandler.self)
                handler.sendTCPForwardingRequest(.cancel(host: "127.0.0.1", port: 1), promise: promise)
            } catch {
                promise.fail(error)
            }
        }
        var alive = true
        do {
            _ = try await promise.futureResult.get(timeout: timeout, "keepalive")
        } catch let error as NIOSSHError where error.type == .globalRequestRefused {
            // The expected answer.
        } catch is TimeoutError {
            alive = activity.lastInbound > sentAt
        } catch {
            alive = root.isActive
        }
        guard generation == self.generation, token == probeToken else { return }
        probeInFlight = false
        let elapsedMs = Int((LinkActivity.now() - sentAt) / 1_000_000)
        if elapsedMs > 1500 || !alive {
            let inboundAgeMs = Int((LinkActivity.now() - activity.lastInbound) / 1_000_000)
            log.info("probe took \(elapsedMs) ms (alive \(alive), last inbound \(inboundAgeMs) ms ago)")
        }
        if !alive { reconnectNow(reason: reason) }
    }

    /// The app runs again, in front of him or woken by iOS. A socket that was
    /// suspended with the app rarely says that it is dead, so it must answer,
    /// and the longer it was silent the less time it gets: after some minutes a
    /// new link is faster than asking.
    func wake() async {
        guard !userDisconnected else { return }
        if isConnected {
            let silence = activity.silence
            guard let limit = SSHConfiguration.wakeDeadlines.first(where: { silence < $0.silence }) else {
                reconnectNow(reason: "New link after the app was suspended")
                return
            }
            probeToken &+= 1
            probeInFlight = false
            await probe(timeout: limit.answer, reason: "No answer after waking")
        } else if phase != .connecting {
            connect()
        }
    }

    /// NWPathMonitor change: same as foreground, so a Wi-Fi ↔ cellular hop
    /// reconnects within the quick-probe deadline.
    func networkPathChanged(satisfied: Bool) {
        guard !userDisconnected else { return }
        if isConnected {
            Task { await probe(timeout: SSHConfiguration.quickProbeTimeout, reason: "No answer after network change") }
        } else if satisfied, phase != .connecting {
            connect()
        }
    }

    // MARK: Channels

    /// Opens an OpenSSH direct-tcpip channel to 127.0.0.1:`port` on whale.
    func openChannel(port: Int, owner: Owner, sink: @escaping (String) -> ForwardedChannelSink) async throws -> String {
        guard let session, phase == .connected else {
            throw BridgeError(.notConnected, "SSH is \(phase.rawValue)")
        }
        guard (1...65535).contains(port) else { throw BridgeError.badParams("port out of range") }
        channelCounter += 1
        let channelId = "c\(channelCounter)"
        let channelSink = sink(channelId)
        let flow = ForwardedFlowControl()
        let activity = self.activity
        let client = session.client
        let channel: Channel
        do {
            let originator = try SocketAddress(ipAddress: "127.0.0.1", port: 0)
            let settings = SSHChannelType.DirectTCPIP(
                targetHost: SSHConfiguration.targetHost,
                targetPort: SSHConfiguration.targetPort(port),
                originatorAddress: originator
            )
            nonisolated(unsafe) let unsafeClient = client
            channel = try await withDeadline(
                SSHConfiguration.channelOpenTimeout, "Channel open",
                onLateSuccess: { $0.close(promise: nil) }
            ) {
                try await unsafeClient.createDirectTCPIPChannel(using: settings) { channel in
                    flow.bind(channel)
                    return channel.pipeline.addHandler(ForwardedByteHandler(sink: channelSink, flowControl: flow, activity: activity))
                }
            }
        } catch {
            throw BridgeError.failed("Could not open channel to port \(port): \(Self.describe(error))")
        }
        guard self.session === session else {
            channel.close(promise: nil)
            throw BridgeError(.notConnected, "SSH dropped while opening the channel")
        }
        channels[channelId] = OpenChannel(
            channel: channel,
            owner: owner,
            writeQueue: DispatchQueue(label: "dev.yeyito.exocortex.channel.\(channelId)", qos: .userInitiated)
        )
        channel.closeFuture.whenComplete { [weak self] _ in
            Task { @MainActor in self?.channels.removeValue(forKey: channelId) }
        }
        return channelId
    }

    /// Writes in call order; resolves once NIOSSH has written the bytes
    /// (it holds writes while the remote window is exhausted). `provesLink`: a
    /// bulk upload, whose own bytes queue ahead of a keepalive probe on a slow
    /// uplink; each completed write counts as life, like inbound bytes do.
    func write(channelId: String, provesLink: Bool = false, payload: @escaping @Sendable () throws -> Data) async throws {
        guard let entry = channels[channelId] else {
            throw BridgeError(.notConnected, "Channel \(channelId) is not open")
        }
        let channel = entry.channel
        let activity = self.activity
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            entry.writeQueue.async {
                do {
                    let data = try payload()
                    var buffer = channel.allocator.buffer(capacity: data.count)
                    buffer.writeBytes(data)
                    channel.writeAndFlush(buffer).whenComplete { result in
                        switch result {
                        case .success:
                            if provesLink { activity.touch() }
                            continuation.resume()
                        case .failure(let error):
                            continuation.resume(throwing: BridgeError(.notConnected, "Write failed: \(Self.describe(error))"))
                        }
                    }
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }
    }

    func closeChannel(_ channelId: String) {
        channels.removeValue(forKey: channelId)?.channel.close(promise: nil)
    }

    func closeChannels(owner: Owner) {
        for (id, entry) in channels where entry.owner == owner {
            channels.removeValue(forKey: id)
            entry.channel.close(promise: nil)
        }
    }

    nonisolated static func describe(_ error: Error) -> String {
        if let error = error as? BridgeError { return error.message }
        if error is InvalidHostKey { return "Host key does not match the pinned key" }
        if (error as? SSHClientError) == .allAuthenticationOptionsFailed {
            return "Device key not authorised on whale (authorized_keys)"
        }
        if let error = error as? LocalizedError, let description = error.errorDescription { return description }
        return String(describing: error)
    }
}

struct SSHShellError: Error, LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

/// Monotonic time of the last inbound channel bytes (any thread).
final class LinkActivity: @unchecked Sendable {
    private let lock = NSLock()
    private var last: UInt64 = 0

    /// Runs on while the phone sleeps.
    static func now() -> UInt64 { clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW) }

    func touch() {
        let now = Self.now()
        lock.lock(); last = now; lock.unlock()
    }

    var lastInbound: UInt64 {
        lock.lock(); defer { lock.unlock() }
        return last
    }

    /// Seconds since anything arrived.
    var silence: Double { Double(Self.now() &- lastInbound) / 1e9 }
}
