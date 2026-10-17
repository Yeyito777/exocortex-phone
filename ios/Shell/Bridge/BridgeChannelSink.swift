import Foundation

/// Delivers a web-owned channel's bytes as `channel.lines` / `channel.data`
/// events. Runs on the channel's event loop (so framing is serial per channel).
final class BridgeChannelSink: ForwardedChannelSink, @unchecked Sendable {
    enum Framing: String { case lines, raw }

    private let channelId: String
    private let framing: Framing
    private let events: EventHub
    private var framer = LineFramer()

    init(channelId: String, framing: Framing, events: EventHub) {
        self.channelId = channelId
        self.framing = framing
        self.events = events
    }

    func received(_ data: Data, credit: @escaping @Sendable (Int) -> Void) {
        let count = data.count
        switch framing {
        case .raw:
            events.emitData(channelId: channelId, data: data, ack: { credit(count) })
        case .lines:
            let lines = framer.append(data)
            if lines.isEmpty {
                // Partial line: held in the framer, bounded by the line itself.
                credit(count)
            } else {
                events.emitLines(channelId: channelId, lines: lines, bytes: count, ack: { credit(count) })
            }
        }
    }

    func closed(error: String?) {
        if framing == .lines, let tail = framer.drain() {
            events.emitLines(channelId: channelId, lines: [tail], bytes: tail.utf8.count, ack: nil)
        }
        var fields: [String: JSONValue] = ["channelId": .string(channelId)]
        if let error { fields["error"] = .string(error) }
        events.emit("channel.closed", fields)
    }
}
