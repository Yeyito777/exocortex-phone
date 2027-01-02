/**
 * Where the app opens after a while away: straight in one chat, at its newest
 * message, like a messenger. Settings ("Opens to") can name the chat or keep
 * the place he left; otherwise it is the pinned chat he writes in most.
 */
import { signal } from "@preact/signals";

/** Back within this time, everything stands where he left it. */
export const HOME_AFTER_MS = 30 * 60_000;
/** How many of his last messages say which chat is home. */
const WROTE_KEPT = 20;

/** Settings.opensTo: "" = the pinned chat he writes in most, LAST = where he left off, else a conversation id. */
export const OPENS_LAST = "last";

type Chats = ReadonlyMap<string, { pinned: boolean }>;

export class HomeStore {
  /** The pinned chats his last messages went to, newest last (saved in `ui`). */
  readonly wrote = signal<readonly string[]>([]);

  constructor(private readonly opensTo: () => string, private readonly chats: () => Chats) {}

  hydrate(raw: unknown): void {
    if (Array.isArray(raw)) this.wrote.value = raw.filter((id): id is string => typeof id === "string").slice(-WROTE_KEPT);
  }

  note(convId: string): void {
    if (this.chats().get(convId)?.pinned) this.wrote.value = [...this.wrote.value, convId].slice(-WROTE_KEPT);
  }

  /** The chat to open, or null to stay where he left off. */
  chat(): string | null {
    const chosen = this.opensTo();
    if (chosen === OPENS_LAST) return null;
    if (chosen && this.chats().has(chosen)) return chosen;
    return this.mostWritten();
  }

  /** The pinned chat with most of his last messages; the later one when two have as many. */
  mostWritten(): string | null {
    const count = new Map<string, number>();
    let best: string | null = null;
    for (const id of this.wrote.value) {
      if (!this.chats().get(id)?.pinned) continue;
      const n = (count.get(id) ?? 0) + 1;
      count.set(id, n);
      if (n >= (best ? count.get(best)! : 0)) best = id;
    }
    return best;
  }
}
