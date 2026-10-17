import Foundation

/// Receives coalesced event batches on the main thread (the web view host).
@MainActor
protocol EventDispatchTarget: AnyObject {
    /// Delivers one batch to `window.__exoNative.dispatch`. `completion` runs
    /// once the page has processed it (or failed to).
    func dispatchEvents(_ events: [Any], completion: @escaping @MainActor () -> Void)
}

/// Native → web event queue. Thread-safe `emit` from any thread (NIO event
/// loops, audio meters, path monitors); order is the order of `emit` calls.
/// Events are coalesced into one dispatch per ~8 ms window (immediately once
/// ~256 KB is queued), consecutive `channel.lines`/`channel.data` for the same
/// channel are merged, and nothing is delivered until the page has said hello.
///
/// Channel events carry acks: inbound SSH flow control is credited back only
/// after the page has processed the bytes, so a slow page pauses the channel
/// instead of growing memory without bound.
final class EventHub: @unchecked Sendable {
    typealias Ack = @Sendable () -> Void

    static let flushInterval: TimeInterval = 0.008
    static let immediateFlushBytes = 256 * 1024

    private enum Item {
        case event([String: JSONValue])
        case lines(channelId: String, lines: [String])
        case data(channelId: String, data: Data)
    }

    private struct Entry {
        var item: Item
        var bytes: Int
        var acks: [Ack]
    }

    private let lock = NSLock()
    private var queue: [Entry] = []
    private var queuedBytes = 0
    private var flushScheduled = false
    private var immediateFlushScheduled = false
    private var deliveryEnabled = false
    /// Only touched on the main thread.
    nonisolated(unsafe) private weak var target: EventDispatchTarget?

    init() {}

    @MainActor func attach(_ target: EventDispatchTarget) { self.target = target }

    // MARK: Emitting (any thread)

    func emit(_ type: String, _ fields: [String: JSONValue] = [:], approximateBytes: Int = 128) {
        var event = fields
        event["type"] = .string(type)
        enqueue(Entry(item: .event(event), bytes: approximateBytes, acks: []))
    }

    func emitLines(channelId: String, lines: [String], bytes: Int, ack: Ack?) {
        lock.lock()
        if var last = queue.last, case .lines(let id, var existing) = last.item, id == channelId {
            existing.append(contentsOf: lines)
            last.item = .lines(channelId: id, lines: existing)
            last.bytes += bytes
            if let ack { last.acks.append(ack) }
            queue[queue.count - 1] = last
            queuedBytes += bytes
            let schedule = scheduleIfNeededLocked()
            lock.unlock()
            schedule?()
            return
        }
        lock.unlock()
        enqueue(Entry(item: .lines(channelId: channelId, lines: lines), bytes: bytes, acks: ack.map { [$0] } ?? []))
    }

    func emitData(channelId: String, data: Data, ack: Ack?) {
        lock.lock()
        if var last = queue.last, case .data(let id, var existing) = last.item, id == channelId {
            existing.append(data)
            last.item = .data(channelId: id, data: existing)
            last.bytes += data.count
            if let ack { last.acks.append(ack) }
            queue[queue.count - 1] = last
            queuedBytes += data.count
            let schedule = scheduleIfNeededLocked()
            lock.unlock()
            schedule?()
            return
        }
        lock.unlock()
        enqueue(Entry(item: .data(channelId: channelId, data: data), bytes: data.count, acks: ack.map { [$0] } ?? []))
    }

    private func enqueue(_ entry: Entry) {
        lock.lock()
        queue.append(entry)
        queuedBytes += entry.bytes
        let schedule = scheduleIfNeededLocked()
        lock.unlock()
        schedule?()
    }

    /// Returns the scheduling action to run outside the lock, if any. A
    /// delayed flush is pending at most once; crossing the size threshold
    /// additionally schedules one immediate flush.
    private func scheduleIfNeededLocked() -> (() -> Void)? {
        guard deliveryEnabled else { return nil }
        if queuedBytes >= Self.immediateFlushBytes {
            guard !immediateFlushScheduled else { return nil }
            immediateFlushScheduled = true
            flushScheduled = true
            return { DispatchQueue.main.async { MainActor.assumeIsolated { self.flush() } } }
        }
        guard !flushScheduled else { return nil }
        flushScheduled = true
        return {
            DispatchQueue.main.asyncAfter(deadline: .now() + Self.flushInterval) {
                MainActor.assumeIsolated { self.flush() }
            }
        }
    }

    // MARK: Delivery (main thread)

    /// Enabled by `shell.hello`; disabled while a page (re)loads.
    @MainActor func setDeliveryEnabled(_ enabled: Bool) {
        lock.lock()
        deliveryEnabled = enabled
        let schedule = enabled && !queue.isEmpty ? scheduleIfNeededLocked() : nil
        lock.unlock()
        schedule?()
    }

    /// On page reload: channel traffic belonged to the old page (its channels
    /// are closed), so drop it and release its flow-control credit. Other
    /// events (state changes, taps) are kept for the next page.
    @MainActor func dropChannelEvents() {
        lock.lock()
        var acks: [Ack] = []
        queue.removeAll { entry in
            let isChannel: Bool
            switch entry.item {
            case .lines, .data: isChannel = true
            case .event(let event): isChannel = event["type"]?.stringValue?.hasPrefix("channel.") == true
            }
            if isChannel {
                acks.append(contentsOf: entry.acks)
                queuedBytes -= entry.bytes
            }
            return isChannel
        }
        lock.unlock()
        acks.forEach { $0() }
    }

    @MainActor private func flush() {
        lock.lock()
        flushScheduled = false
        immediateFlushScheduled = false
        guard deliveryEnabled, let target, !queue.isEmpty else {
            lock.unlock()
            return
        }
        let entries = queue
        queue.removeAll(keepingCapacity: true)
        queuedBytes = 0
        lock.unlock()

        var batch: [Any] = []
        var batchAcks: [Ack] = []
        var batchBytes = 0
        func send() {
            guard !batch.isEmpty else { return }
            let acks = batchAcks
            target.dispatchEvents(batch) { acks.forEach { $0() } }
            batch = []
            batchAcks = []
            batchBytes = 0
        }
        for entry in entries {
            batch.append(Self.foundationEvent(entry.item))
            batchAcks.append(contentsOf: entry.acks)
            batchBytes += entry.bytes
            if batchBytes >= Self.immediateFlushBytes { send() }
        }
        send()
    }

    private static func foundationEvent(_ item: Item) -> Any {
        switch item {
        case .event(let event):
            return JSONValue.object(event).foundation
        case .lines(let channelId, let lines):
            return ["type": "channel.lines", "channelId": channelId, "lines": lines] as NSDictionary
        case .data(let channelId, let data):
            return ["type": "channel.data", "channelId": channelId, "base64": data.base64EncodedString()] as NSDictionary
        }
    }
}
