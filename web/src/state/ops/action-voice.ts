/** Recordings the Action Button made that have not reached Paramount yet (docs/ACTION_VOICE.md). */
import { formatDateTime } from "./time";

export type ActionVoiceState = "pending" | "uploaded" | "no_speech" | "too_short" | "failed";

export interface ActionVoiceRecording {
  recordingId: string;
  createdAt: number;
  durationMs: number;
  state: ActionVoiceState;
  error?: string;
  localFailure?: "metadata" | "discard" | "cleanup";
}

export interface ActionVoiceRow {
  recordingId: string;
  /** "0:12 · Nov 1, 2026, 6:07 PM". */
  title: string;
  status: string;
  /** The tone of a recording that waits for a decision. */
  stopped: boolean;
  canRetry: boolean;
  delivered: boolean;
}

export function formatRecordingLength(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function actionVoiceRow(r: ActionVoiceRecording): ActionVoiceRow {
  const status = r.localFailure === "metadata" ? "Recording status unavailable."
    : r.localFailure === "discard" ? "Could not confirm discard."
    : r.localFailure === "cleanup" ? "Message delivered. Could not remove the recording."
    : r.state === "pending" ? "Not sent yet"
    : r.state === "uploaded" ? "Transcribing"
    : r.state === "no_speech" ? "No speech was detected in the recording."
    : r.state === "too_short" ? "The recording was too short to transcribe."
    : `Could not be transcribed${r.error ? `: ${r.error}` : "."}`;
  const stopped = r.state === "no_speech" || r.state === "too_short" || r.state === "failed";
  return {
    recordingId: r.recordingId,
    title: `${formatRecordingLength(r.durationMs)} · ${formatDateTime(r.createdAt)}`,
    status,
    stopped,
    canRetry: r.localFailure ? r.localFailure === "metadata" : stopped || r.state === "pending",
    delivered: r.localFailure === "cleanup",
  };
}
