import type { Msg } from "../../state/transcript/model";

/** Imperative handles of mounted transcripts (Find in chat reveals a message). */
export interface TranscriptControl {
  /** Scroll the message with this key into view and pause following. False if not loaded. */
  reveal(key: string): boolean;
  /** Pin to the newest message (a chat send while scrolled up, F1). */
  toLatest(): void;
  /** After the next render, put the first row carrying fold `fold`'s toggle at viewport y `top`. */
  pinFold(fold: string, top: number): void;
  /** The messages a fold (turn, gutter group, run) shows once opened. */
  foldMembers(fold: string): Msg[];
}

const controls = new Map<string, TranscriptControl>();

export function registerTranscriptControl(convId: string, c: TranscriptControl): () => void {
  controls.set(convId, c);
  return () => { if (controls.get(convId) === c) controls.delete(convId); };
}

export function transcriptControl(convId: string): TranscriptControl | undefined {
  return controls.get(convId);
}
