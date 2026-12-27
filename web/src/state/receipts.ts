import type { Event } from "../daemon/types";

/** Direct sends require their timestamp as well as their id. A queue row
 * and the user turn that consumes it carry the same queue id. */
export function messageKey(convId: string, id: string, startedAt?: number): string {
  return JSON.stringify([convId, id, startedAt]);
}

export function someReceipt(e: Event, match: (convId: string, id: string, startedAt?: number) => boolean): boolean {
  if (e.type === "queue_updated") return e.messages.some(m => match(m.convId, m.id));
  if (e.type === "user_message") return (!!e.queueId && match(e.convId, e.queueId))
    || (!!e.directSendId && e.startedAt !== undefined && match(e.convId, e.directSendId, e.startedAt));
  if (e.type !== "conversation_loaded" && e.type !== "conversation_history_loaded" && e.type !== "history_updated") return false;
  return e.entries.some(entry => {
    if (entry.type !== "user" || !entry.metadata) return false;
    const { queueEntryId, directSendId, startedAt } = entry.metadata;
    return (!!queueEntryId && match(e.convId, queueEntryId))
      || (!!directSendId && startedAt !== undefined && match(e.convId, directSendId, startedAt));
  });
}

/** A lost reply never warrants repeating a send or matching by clock or text alone. */
export function hasReceipt(e: Event, convId: string, id: string, startedAt?: number): boolean {
  return someReceipt(e, (conv, key, time) => conv === convId && key === id && time === startedAt);
}
