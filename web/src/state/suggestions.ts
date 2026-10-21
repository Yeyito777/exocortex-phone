/**
 * Next-message suggestions (PAR-401): the daemon's prediction of the user's
 * next message in a conversation (`experimental.nextMessageSuggestions` on the
 * daemon; nothing arrives when it is off). A new turn makes it stale.
 */
import { signal } from "@preact/signals";
import type { Event } from "../daemon/types";

export class SuggestionStore {
  readonly byConv = signal<ReadonlyMap<string, string>>(new Map());

  /** Track suggestion state; true when the event is fully handled here. */
  observe(e: Event): boolean {
    if (e.type === "next_message_suggestion") {
      this.set(e.convId, e.text);
      return true;
    }
    if (e.type === "streaming_started" || e.type === "user_message") this.set(e.convId, null);
    return false;
  }

  for(convId: string | null): string | null {
    return convId ? this.byConv.value.get(convId) ?? null : null;
  }

  private set(convId: string, text: string | null): void {
    const cur = this.byConv.peek();
    if ((cur.get(convId) ?? null) === text) return;
    const next = new Map(cur);
    if (text) next.set(convId, text);
    else next.delete(convId);
    this.byConv.value = next;
  }
}
