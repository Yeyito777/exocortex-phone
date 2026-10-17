import UIKit

/// Pre-warmed feedback generators so the first tap has no latency.
@MainActor
final class Haptics {
    private var impact: [String: UIImpactFeedbackGenerator] = [:]
    private let selectionGenerator = UISelectionFeedbackGenerator()
    private let notificationGenerator = UINotificationFeedbackGenerator()

    private static let styles: [String: UIImpactFeedbackGenerator.FeedbackStyle] = [
        "light": .light, "medium": .medium, "heavy": .heavy, "soft": .soft, "rigid": .rigid,
    ]

    init() {
        for (name, style) in Self.styles { impact[name] = UIImpactFeedbackGenerator(style: style) }
        prepareAll()
    }

    func prepareAll() {
        impact.values.forEach { $0.prepare() }
        selectionGenerator.prepare()
        notificationGenerator.prepare()
    }

    func impact(style: String, intensity: Double?) throws {
        guard let generator = impact[style] else { throw BridgeError.badParams("unknown impact style \(style)") }
        if let intensity {
            generator.impactOccurred(intensity: CGFloat(max(0, min(1, intensity))))
        } else {
            generator.impactOccurred()
        }
        generator.prepare()
    }

    func selection() {
        selectionGenerator.selectionChanged()
        selectionGenerator.prepare()
    }

    func notification(kind: String) throws {
        let type: UINotificationFeedbackGenerator.FeedbackType
        switch kind {
        case "success": type = .success
        case "warning": type = .warning
        case "error": type = .error
        default: throw BridgeError.badParams("unknown notification kind \(kind)")
        }
        notificationGenerator.notificationOccurred(type)
        notificationGenerator.prepare()
    }
}
