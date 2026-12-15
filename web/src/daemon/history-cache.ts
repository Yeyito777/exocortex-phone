import type { ConversationLoadedEvent, DisplayEntry } from "./types";
import { digestHex } from "./sidebar-cache";

/** Immutable request base for the daemon's shared/src/history-delta.ts.
 * Keep JSON, never a reference to blocks that may subsequently be unfolded.
 * The digest is prepared off the open path. A miss costs only a normal load. */
export interface HistoryBase {
  readonly convId: string;
  readonly entries: string[];
  readonly hashes: string[];
}

export async function historyBase(convId: string, entries: DisplayEntry[]): Promise<HistoryBase | null> {
  const texts: string[] = [];
  let size = 0;
  for (let i = entries.length - 1; i >= 0 && texts.length < 96; i--) {
    const text = JSON.stringify(entries[i]);
    if (text.length < 192 || size + text.length > 900_000) continue;
    texts.push(text);
    size += text.length;
  }
  if (size < 2048) return null;
  return { convId, entries: texts, hashes: await Promise.all(texts.map(digestHex)) };
}

/** Rebuild before routing the event to any listener, including the request promise. */
export function expandHistory(page: ConversationLoadedEvent, base: HistoryBase): ConversationLoadedEvent | null {
  const { entryOrder, ...rest } = page;
  if (base.convId !== page.convId || !Array.isArray(entryOrder)) return null;
  const entries: DisplayEntry[] = [];
  for (const i of entryOrder) {
    if (!Number.isInteger(i)) return null;
    if (i < 0) {
      const text = base.entries[-i - 1];
      if (!text) return null;
      entries.push(JSON.parse(text));
    } else {
      const entry = page.entries[i];
      if (!entry) return null;
      entries.push(entry);
    }
  }
  return { ...rest, entries };
}
