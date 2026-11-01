import AppIntents

/// Offers the voice message to the Action Button and Siri with no setup in Shortcuts.
struct ExocortexShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: ToggleVoiceMessageIntent(),
            phrases: ["Voice message to Paramount in \(.applicationName)"],
            shortTitle: "Voice to Paramount",
            systemImageName: "mic.fill"
        )
    }
}
