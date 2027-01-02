/**
 * The chat view's order (TUI chatorder.ts, Exocortex docs/owner-chat.md): every
 * message sits where it was sent. A message he sends while a turn runs waits in
 * the queue and is stored once the turn takes it, after whatever the agent sent
 * meanwhile (the order the model saw). The chat shows neither the wait nor the
 * delivery: his waiting messages are listed with the stored ones, all by send
 * time, so a delivery changes nothing on screen. Display only: the transcript
 * and the other views keep the stored order.
 */
import { chatMessageId } from "../../daemon/protocol/messages";
import { isOwnerPrompt, type MessageMetadata, type MessageQuote, type QueuedMessageInfo } from "../../daemon/types";
import type { Msg, UserMsg } from "../../state/transcript/model";

/** When he sent his message: when it was queued, else when its turn started. */
export function ownerSentAt(m: Msg): number | null {
  if (m.kind !== "user") return null;
  return m.metadata?.queuedAt ?? m.metadata?.startedAt ?? null;
}

/**
 * When each stored message was sent, for the chat's order, groups and day rows:
 * a reply when it was in. A reply can span many entries; each takes the last
 * known finish time at or after it, up to the next message of another kind.
 */
export function chatTimes(messages: readonly Msg[]): (number | null)[] {
  const out: (number | null)[] = new Array(messages.length).fill(null);
  let reply: number | null = null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.kind === "assistant") {
      reply ??= m.metadata?.endedAt ?? m.metadata?.startedAt ?? null;
      out[i] = reply;
      continue;
    }
    reply = null;
    if (m.kind === "user") out[i] = ownerSentAt(m);
    else if (m.kind === "system") out[i] = m.metadata?.startedAt ?? m.at ?? null;
  }
  return out;
}

/** The queue entries already in the transcript (a reconnect can bring the message before the queue catches up). */
export function deliveredEntries(messages: readonly Msg[]): { ids: ReadonlySet<string>; repeats: ReadonlySet<string> } {
  const ids = new Set<string>();
  /** Keys of messages that deliver an entry a second time (older Codex histories). */
  const repeats = new Set<string>();
  for (const m of messages) {
    const id = m.kind === "user" ? m.metadata?.queueEntryId : undefined;
    if (!id) continue;
    if (ids.has(id)) repeats.add(m.key);
    ids.add(id);
  }
  return { ids, repeats };
}

/**
 * What of the queue the chat shows: what he typed, until the transcript has it
 * (TUI ownerTyped). Everything else waiting there (notifications, his Discord
 * and WhatsApp messages among them, wakes, reports, other conversations'
 * messages) stays out, as it does once delivered.
 */
export function chatQueue(queued: readonly QueuedMessageInfo[], delivered: ReadonlySet<string>): QueuedMessageInfo[] {
  return queued.filter((q) => !delivered.has(q.id) && isOwnerPrompt(q.text, q.automation ? { automation: q.automation } : null));
}

const waiting = new WeakMap<QueuedMessageInfo, UserMsg>();

/** His waiting message as the message it becomes, kept while its queue entry is. */
export function waitingMessage(q: QueuedMessageInfo, quote: MessageQuote | null): UserMsg {
  const kept = waiting.get(q);
  const before = kept?.metadata?.replyTo;
  if (kept && before?.id === quote?.id && before?.excerpt === quote?.excerpt) return kept;
  const msg: UserMsg = {
    kind: "user", key: `q:${q.id}`, text: q.text, waiting: q,
    ...(q.images?.length ? { images: q.images } : {}),
    metadata: { messageId: chatMessageId(q.id), startedAt: q.createdAt, queuedAt: q.createdAt, queueEntryId: q.id, ...(quote ? { replyTo: quote } : {}) } as MessageMetadata,
  };
  waiting.set(q, msg);
  return msg;
}

/** One row the order places: its message, and when it was sent (null when the history doesn't say). */
export interface ChatSlot { msg: Msg; at: number | null }

/**
 * The stored rows and his waiting messages as the chat lists them, or `rows`
 * itself when nothing moves. Only his messages that waited in the queue move:
 * each goes up to right before the first message sent after it. A waiting row
 * with no time (the daemon doesn't have it yet) is the newest there is.
 */
export function chatOrder<T extends ChatSlot>(rows: readonly T[], waitingRows: readonly T[], shows: (r: T) => boolean): readonly T[] {
  // An index into `rows`, or -1 - n for waiting row n.
  let slots: number[] | null = null;
  const stand = () => slots ??= rows.map((_, index) => index);
  const indexAt = (slot: number) => (slots ? slots[slot]! : slot);
  /** The slot, among the first `end`, before which a message of his sent at `at` goes. */
  const slotFor = (at: number, end: number): number => {
    let target = end;
    for (let slot = end - 1; slot >= 0; slot--) {
      const index = indexAt(slot);
      if (index < 0) {
        if ((waitingRows[-1 - index]!.at ?? Infinity) <= at) break;
        target = slot;
        continue;
      }
      const row = rows[index]!;
      if (row.msg.kind === "instructions") break;
      if (!shows(row)) continue;
      // One he sent straight to the agent, on the phone's clock: what he queued came after it.
      if (row.msg.kind === "user" && row.msg.metadata?.queuedAt === undefined) break;
      // No time of its own (a local notice): what stands before it decides.
      if (row.at === null) continue;
      if (row.at <= at) break;
      target = slot;
    }
    // The agent's message stays in one piece with the work stored right before it.
    while (target > 0 && target < end && indexAt(target) >= 0 && indexAt(target - 1) === indexAt(target) - 1
      && rows[indexAt(target)]!.msg.kind === "assistant" && rows[indexAt(target - 1)]!.msg.kind === "assistant") target--;
    return target;
  };
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!;
    const at = queuedOwnerMessage(row.msg);
    if (at === null || !shows(row)) continue;
    // Moves so far only touched the slots before this one: it is still in its own.
    const target = slotFor(at, index);
    if (target === index) continue;
    stand().splice(index, 1);
    stand().splice(target, 0, index);
  }
  waitingRows.forEach((row, n) => {
    const end = stand().length;
    stand().splice(row.at === null ? end : slotFor(row.at, end), 0, -1 - n);
  });
  return slots ? (slots as number[]).map((index) => (index < 0 ? waitingRows[-1 - index]! : rows[index]!)) : rows;
}

/** When he sent his own message that waited in the queue, or null for any other. */
function queuedOwnerMessage(m: Msg): number | null {
  if (m.kind !== "user" || m.failed || m.metadata?.system) return null;
  const at = m.metadata?.queuedAt;
  if (at === undefined) return null;
  const automation = m.automation ?? m.metadata?.automation;
  return isOwnerPrompt(m.text, automation ? { automation } : null) ? at : null;
}
