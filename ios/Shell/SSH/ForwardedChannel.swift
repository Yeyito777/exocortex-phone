import Foundation
@preconcurrency import NIO

/// Consumer of one direct-tcpip channel. All calls arrive on the channel's NIO
/// event loop, in order. `closed` is called exactly once.
protocol ForwardedChannelSink: AnyObject, Sendable {
    /// `credit(n)` must eventually be called for every received byte; until
    /// then the bytes count against the channel's inbound budget (1 MiB high
    /// watermark), past which reading pauses.
    func received(_ data: Data, credit: @escaping @Sendable (Int) -> Void)
    func closed(error: String?)
}

/// Inbound bytes → sink, with back-pressure. Remote EOF closes the channel:
/// every forwarded service here is request/stream oriented, and closing is
/// what makes sshd send CHANNEL_CLOSE once the target socket is done.
final class ForwardedByteHandler: ChannelInboundHandler, @unchecked Sendable {
    typealias InboundIn = ByteBuffer

    private let sink: ForwardedChannelSink
    private let flowControl: ForwardedFlowControl
    private let activity: LinkActivity?
    private var lastError: String?
    private var closeReported = false

    init(sink: ForwardedChannelSink, flowControl: ForwardedFlowControl, activity: LinkActivity? = nil) {
        self.sink = sink
        self.flowControl = flowControl
        self.activity = activity
    }

    func channelRead(context: ChannelHandlerContext, data: NIOAny) {
        var buffer = unwrapInboundIn(data)
        guard let bytes = buffer.readBytes(length: buffer.readableBytes), !bytes.isEmpty else { return }
        activity?.touch()
        flowControl.received(bytes.count)
        let flow = flowControl
        sink.received(Data(bytes)) { flow.consumed($0) }
    }

    func userInboundEventTriggered(context: ChannelHandlerContext, event: Any) {
        if let event = event as? ChannelEvent, event == .inputClosed {
            context.close(promise: nil)
            return
        }
        context.fireUserInboundEventTriggered(event)
    }

    func channelInactive(context: ChannelHandlerContext) {
        reportClosed()
        context.fireChannelInactive()
    }

    func handlerRemoved(context: ChannelHandlerContext) {
        reportClosed()
    }

    func errorCaught(context: ChannelHandlerContext, error: Error) {
        if lastError == nil { lastError = String(describing: error) }
        context.close(promise: nil)
    }

    private func reportClosed() {
        guard !closeReported else { return }
        closeReported = true
        sink.closed(error: lastError)
    }
}

/// Ported from exocortex-phone-client. The channel is bound once during
/// pipeline construction. All budget state and autoRead changes execute on
/// that same NIO event loop.
final class ForwardedFlowControl: @unchecked Sendable {
    private var channel: Channel?
    private var budget = InboundByteBudget()

    func bind(_ channel: Channel) { self.channel = channel }

    func received(_ bytes: Int) {
        guard let channel else { return }
        channel.eventLoop.preconditionInEventLoop()
        if budget.received(bytes) {
            channel.setOption(ChannelOptions.autoRead, value: false).whenFailure { _ in }
        }
    }

    func consumed(_ bytes: Int) {
        guard let channel else { return }
        channel.eventLoop.execute { [self] in
            if budget.consumed(bytes), channel.isActive {
                channel.setOption(ChannelOptions.autoRead, value: true).whenFailure { _ in }
                channel.read()
            }
        }
    }
}

/// Splits a byte stream on `\n` into UTF-8 lines, holding partial trailing
/// data. Confined to one channel's event loop.
struct LineFramer {
    private var pending = Data()

    var hasPending: Bool { !pending.isEmpty }

    mutating func append(_ data: Data) -> [String] {
        var lines: [String] = []
        var buffer: Data
        if pending.isEmpty {
            buffer = data
        } else {
            pending.append(data)
            buffer = pending
        }
        var consumed = 0
        buffer.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
            guard let base = raw.baseAddress else { return }
            var start = 0
            let count = raw.count
            while start < count,
                  let hit = memchr(base + start, 0x0A, count - start) {
                let end = base.distance(to: UnsafeRawPointer(hit))
                let line = UnsafeRawBufferPointer(rebasing: raw[start..<end])
                lines.append(String(decoding: line, as: UTF8.self))
                start = end + 1
            }
            consumed = start
        }
        if consumed == buffer.count {
            pending = Data()
        } else if consumed == 0 {
            pending = buffer
        } else {
            buffer.removeSubrange(buffer.startIndex..<(buffer.startIndex + consumed))
            pending = buffer
        }
        return lines
    }

    /// Remaining unterminated data, if any (delivered as a final line on close).
    mutating func drain() -> String? {
        guard !pending.isEmpty else { return nil }
        defer { pending = Data() }
        return String(decoding: pending, as: UTF8.self)
    }
}
