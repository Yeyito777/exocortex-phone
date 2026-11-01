import ActivityKit
import AppIntents
import SwiftUI
import WidgetKit

@main
struct VoiceWidgets: WidgetBundle {
    var body: some Widget {
        VoiceLiveActivity()
        VoiceControl()
    }
}

/// What the Action Button binds to directly (Settings → Action Button → Controls).
struct VoiceControl: ControlWidget {
    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: "dev.yeyito.exocortex-phone.voice") {
            ControlWidgetButton(action: ToggleVoiceMessageIntent()) {
                Label("Voice to Paramount", systemImage: "mic.fill")
            }
        }
        .displayName("Voice to Paramount")
    }
}

struct VoiceLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: VoiceActivityAttributes.self) { context in
            HStack(spacing: 12) {
                PhaseIcon(phase: context.state.phase).font(.title2)
                VStack(alignment: .leading, spacing: 2) {
                    Text(context.state.title).font(.headline)
                    if context.state.phase == .recording { ElapsedTime(state: context.state).font(.subheadline.monospacedDigit()) }
                }
                Spacer()
                if context.state.phase == .recording { StopButton() }
            }
            .padding()
            .activityBackgroundTint(.black)
            .activitySystemActionForegroundColor(.white)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) { PhaseIcon(phase: context.state.phase).font(.title2) }
                DynamicIslandExpandedRegion(.center) { Text(context.state.title).font(.headline) }
                DynamicIslandExpandedRegion(.trailing) {
                    if context.state.phase == .recording { ElapsedTime(state: context.state).font(.headline.monospacedDigit()) }
                }
                DynamicIslandExpandedRegion(.bottom) {
                    if context.state.phase == .recording { StopButton() }
                }
            } compactLeading: {
                PhaseIcon(phase: context.state.phase)
            } compactTrailing: {
                if context.state.phase == .recording {
                    ElapsedTime(state: context.state).monospacedDigit().frame(maxWidth: 44).foregroundStyle(.red)
                }
            } minimal: {
                PhaseIcon(phase: context.state.phase)
            }
            .keylineTint(.red)
        }
    }
}

private extension VoiceActivityAttributes.ContentState {
    var title: String {
        switch phase {
        case .recording: "Recording"
        case .sending: "Sending"
        case .saved: "Saved"
        }
    }
}

private struct PhaseIcon: View {
    let phase: VoiceActivityAttributes.ContentState.Phase

    var body: some View {
        switch phase {
        case .recording: Image(systemName: "mic.fill").foregroundStyle(.red)
        case .sending: Image(systemName: "arrow.up.circle.fill").foregroundStyle(.secondary)
        case .saved: Image(systemName: "tray.and.arrow.down.fill").foregroundStyle(.orange)
        }
    }
}

private struct ElapsedTime: View {
    let state: VoiceActivityAttributes.ContentState

    var body: some View {
        Text(timerInterval: state.startedAt...max(state.limitAt, state.startedAt), countsDown: false)
    }
}

private struct StopButton: View {
    var body: some View {
        Button(intent: StopVoiceMessageIntent()) {
            Label("Stop", systemImage: "stop.fill").labelStyle(.iconOnly)
        }
        .tint(.red)
    }
}
