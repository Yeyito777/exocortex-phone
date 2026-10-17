/**
 * OpenAI prewarm while composing (PAR-195, TUI `prewarm.ts`): reserve the
 * provider transport with `prewarm_conversation`, at most once per 30 s for
 * each conversation + model + effort + speed. A draft reserves a client
 * conversation id, which its first send then uses (no history is created).
 */
import { newConversationId } from "../util/id";

const WINDOW_MS = 30_000;

export interface PrewarmContext {
  convId: string | null;
  draftId: string;
  provider: string | undefined;
  model: string | undefined;
  effort: string | undefined;
  fastMode: boolean | string;
  eligible: boolean;
}

export class Prewarmer {
  private readonly draftIds = new Map<string, string>();
  private lastKey: string | null = null;
  private lastAt = 0;

  constructor(
    private readonly send: (convId: string, draft: boolean) => void,
    private readonly now: () => number = Date.now,
    private readonly generateId: () => string = newConversationId,
  ) {}

  observe(c: PrewarmContext): void {
    if (!c.eligible || c.provider !== "openai" || !c.model) return;
    let convId = c.convId;
    if (!convId) {
      convId = this.draftIds.get(c.draftId) ?? this.generateId();
      this.draftIds.set(c.draftId, convId);
    }
    const key = `${convId}:${c.model}:${c.effort}:${c.fastMode}`;
    const t = this.now();
    if (key === this.lastKey && t - this.lastAt < WINDOW_MS) return;
    this.lastKey = key;
    this.lastAt = t;
    this.send(convId, c.convId === null);
  }

  /** The id a draft's prewarm reserved (its new conversation should use it). */
  takeDraftId(draftId: string): string | null {
    const id = this.draftIds.get(draftId) ?? null;
    this.draftIds.delete(draftId);
    return id;
  }
}
