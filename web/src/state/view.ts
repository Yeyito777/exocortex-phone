/**
 * The transcript's four depths (Exocortex docs/owner-chat.md "Views and keys"),
 * each a superset of the one before:
 *
 * | view     | shows                                                   | TUI          |
 * |----------|---------------------------------------------------------|--------------|
 * | chat     | his messages, replies to him, sent messages, errors     | default      |
 * | messages | + quiet turns' final responses (folded as before)       | Ctrl+O       |
 * | work     | + thinking, tool calls, notifications in full           | Ctrl+I       |
 * | detail   | + tool output                                           | Ctrl+Shift+I |
 *
 * Only a conversation whose summary has `ownerChat` (any but an app's; subagents since Exocortex 5e00da3b)
 * has a chat; elsewhere the shallowest view is messages. The phone has no
 * keys: the chat menu picks a view directly (`flagsForView`); the toggles
 * below are the keys' exact rules, for tests and for parity.
 */
import type { ConversationSummary } from "../daemon/types";

export type TranscriptView = "chat" | "messages" | "work" | "detail";

export const VIEWS: readonly TranscriptView[] = ["chat", "messages", "work", "detail"];

export interface ViewFlags {
  /** Settings.showAllMessages (saved, like tui.showAllMessages). */
  showAllMessages: boolean;
  /** Settings.showTurnWork (saved, like tui.showTurnWork). */
  showTurnWork: boolean;
  /** UiStore.toolOutput (per conversation, like the TUI's showToolOutput). */
  toolOutput: boolean;
}

export function offersChat(summary: Pick<ConversationSummary, "ownerChat"> | null | undefined): boolean {
  return summary?.ownerChat === true;
}

export function currentView(flags: ViewFlags, ownerChat: boolean): TranscriptView {
  if (flags.toolOutput) return "detail";
  if (flags.showTurnWork) return "work";
  if (flags.showAllMessages || !ownerChat) return "messages";
  return "chat";
}

/** History folds (chat and messages): work and notifications fold behind marks. */
export function isFoldedView(view: TranscriptView): boolean {
  return view === "chat" || view === "messages";
}

/**
 * Picking a view in the menu. Work and Detail keep whichever of Chat and
 * Messages they were reached from, so stepping back out returns there.
 */
export function flagsForView(view: TranscriptView, flags: ViewFlags): ViewFlags {
  switch (view) {
    case "chat": return { showAllMessages: false, showTurnWork: false, toolOutput: false };
    case "messages": return { showAllMessages: true, showTurnWork: false, toolOutput: false };
    case "work": return { ...flags, showTurnWork: true, toolOutput: false };
    case "detail": return { ...flags, toolOutput: true };
  }
}

/** Ctrl+O: Chat ↔ Messages; from Work or Detail it folds everything back to the chat. Null: nothing to do. */
export function toggleAllMessages(flags: ViewFlags, ownerChat: boolean): ViewFlags | null {
  const unfolded = flags.showTurnWork || flags.toolOutput;
  if (!unfolded && !ownerChat) return null;
  return { showAllMessages: unfolded ? false : !flags.showAllMessages, showTurnWork: false, toolOutput: false };
}

/** Ctrl+I: work shown or folded; from Detail it folds everything back. */
export function toggleTurnWork(flags: ViewFlags): ViewFlags {
  if (flags.toolOutput) return { ...flags, showTurnWork: false, toolOutput: false };
  return { ...flags, showTurnWork: !flags.showTurnWork };
}

/** Ctrl+Shift+I: the detailed view on or off (back to the view it came from). */
export function toggleToolOutput(flags: ViewFlags): ViewFlags {
  return { ...flags, toolOutput: !flags.toolOutput };
}

export const VIEW_LABELS: Record<TranscriptView, { label: string; detail: string }> = {
  chat: { label: "Chat", detail: "Your messages, the replies to them and what was sent to you" },
  messages: { label: "Messages", detail: "Every reply, quiet work's too" },
  work: { label: "Work", detail: "Every tool call and notification" },
  detail: { label: "Detail", detail: "Tool calls with their output" },
};
