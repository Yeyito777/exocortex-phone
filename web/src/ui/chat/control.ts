/** Imperative handles of mounted transcripts (Find in chat reveals a message). */
export interface TranscriptControl {
  /** Scroll the message with this key into view and pause following. False if not loaded. */
  reveal(key: string): boolean;
}

const controls = new Map<string, TranscriptControl>();

export function registerTranscriptControl(convId: string, c: TranscriptControl): () => void {
  controls.set(convId, c);
  return () => { if (controls.get(convId) === c) controls.delete(convId); };
}

export function transcriptControl(convId: string): TranscriptControl | undefined {
  return controls.get(convId);
}
