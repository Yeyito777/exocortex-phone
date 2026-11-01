import AppIntents

/// Toggles the Action Button voice message. iOS has no release event for the
/// button, so the first run starts recording and the next one stops and sends.
///
/// Compiled into the widget extension too, so its control can name it; as a
/// `LiveActivityIntent` it runs in the app's process (see LiveActivityIntent's
/// documentation), where `perform()` does the work without opening the app.
struct ToggleVoiceMessageIntent: AudioRecordingIntent, LiveActivityIntent {
    static let title: LocalizedStringResource = "Voice to Paramount"
    static let description: IntentDescription? = IntentDescription("Starts a voice message. Run it again to stop and send.")
    static let isDiscoverable = true

    /// Prefers the background. The foreground is only the fallback for when iOS
    /// refuses to start the microphone without the app on screen.
    @available(iOS 26.0, *)
    static var supportedModes: IntentModes { [.background, .foreground(.dynamic)] }

    init() {}

    func perform() async throws -> some IntentResult {
        #if !WIDGET_EXTENSION
        let result = await Shell.shared.voice.toggle()
        if case .needsForeground = result {
            guard #available(iOS 26.0, *), systemContext.currentMode.canContinueInForeground else {
                throw VoiceIntentError.microphoneUnavailable
            }
            try await continueInForeground(nil, alwaysConfirm: false)
            if case .needsForeground = await Shell.shared.voice.toggle() {
                throw VoiceIntentError.microphoneUnavailable
            }
        }
        #endif
        return .result()
    }
}

/// The Live Activity's stop button.
struct StopVoiceMessageIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "Stop Voice Message"
    static let isDiscoverable = false

    init() {}

    func perform() async throws -> some IntentResult {
        #if !WIDGET_EXTENSION
        await Shell.shared.voice.stopIfRecording(reason: "stop button")
        #endif
        return .result()
    }
}

enum VoiceIntentError: Error, CustomLocalizedStringResourceConvertible {
    case microphoneUnavailable

    var localizedStringResource: LocalizedStringResource {
        switch self {
        case .microphoneUnavailable: "The microphone could not start."
        }
    }
}
