/**
 * The chat view's order (Exocortex f4f3d018, TUI chatorder.ts; docs/owner-chat.md):
 * his messages sit at the time he sent them, not when the agent took them. A
 * message he sends while a turn runs waits in the queue until the turn's next
 * tool boundary; a message the agent sent him meanwhile is stored first, as the
 * model saw it. The chat shows his earlier message above it. Display only: the
 * transcript keeps its order, and every other view shows it as stored.
 */
import { isOwnerPrompt } from "../../daemon/types";
import type { Msg } from "../../state/transcript/model";
import { isAgentMessage, isSentMessage } from "./fold";

/** When he sent his message: when it was queued, else when it was delivered. */
export function ownerSentAt(m: Msg): number | null {
  if (m.kind !== "user") return null;
  return m.metadata?.queuedAt ?? m.metadata?.startedAt ?? null;
}

/** The agent's message to him, or to another conversation, that the chat shows. */
export function isAgentSend(m: Msg): boolean {
  return isSentMessage(m) || isAgentMessage(m);
}

/** When the agent sent a message (its entry's time). */
function sendTime(m: Msg): number | undefined {
  return m.kind === "system" ? m.metadata?.startedAt : undefined;
}

/** His own message that waited in the queue (it carries when he sent it). */
function queuedOwnerMessage(m: Msg): number | null {
  if (m.kind !== "user" || m.failed || m.metadata?.system) return null;
  const at = m.metadata?.queuedAt;
  if (at === undefined) return null;
  const automation = m.automation ?? m.metadata?.automation;
  return isOwnerPrompt(m.text, automation ? { automation } : null) ? at : null;
}

/**
 * The chat's display order: his message delivered after it waited in the
 * queue moves up, across rows the chat doesn't show, to right before the first
 * of the agent's sends made after he sent it. It never crosses another prompt
 * or anything else the chat shows; moved messages keep their order among
 * themselves. Returns `rows` itself when nothing moves.
 */
export function chatDisplayOrder<T extends { msg: Msg }>(rows: readonly T[], shows: (r: T) => boolean): readonly T[] {
  let out: T[] | null = null;
  for (let index = 1; index < rows.length; index++) {
    const list: readonly T[] = out ?? rows;
    const sentAt = queuedOwnerMessage(list[index]!.msg);
    if (sentAt === null) continue;
    let target = index;
    for (let slot = index - 1; slot >= 0; slot--) {
      const before = list[slot]!;
      if (isAgentSend(before.msg)) {
        if ((sendTime(before.msg) ?? -Infinity) <= sentAt) break;
        target = slot;
      } else if (shows(before)) {
        break;
      }
    }
    if (target === index) continue;
    out ??= rows.slice();
    const [moved] = out.splice(index, 1);
    out.splice(target, 0, moved!);
  }
  return out ?? rows;
}

/**
 * The agent's sends that wait for his queued messages (live): those after the
 * transcript's last prompt, sent after the oldest of his queued messages. The
 * chat shows them after his queued bubbles, by time, as it will once the turn
 * takes them (chatDisplayOrder), so nothing jumps.
 */
export function splitWaitingSends<T extends { msg: Msg }>(rows: readonly T[], queuedSince: number | null): { rows: readonly T[]; waiting: readonly T[] } {
  if (queuedSince === null) return { rows, waiting: [] };
  const waiting: T[] = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const m = rows[i]!.msg;
    if (m.kind === "user") break;
    if (isAgentSend(m) && (sendTime(m) ?? -Infinity) > queuedSince) waiting.push(rows[i]!);
  }
  if (!waiting.length) return { rows, waiting };
  const out = new Set(waiting);
  return { rows: rows.filter((r) => !out.has(r)), waiting: waiting.reverse() };
}

/** His queued bubbles and the rows that come after the oldest of them (sends, his own unsent messages), by time. */
export function mergeTail<Q extends { createdAt: number }, T extends { msg: Msg }>(queued: readonly Q[], waiting: readonly T[]): Array<{ queued: Q } | { row: T }> {
  const out: Array<{ queued: Q } | { row: T }> = [];
  let next = 0;
  const sentAt = (r: T) => sendTime(r.msg) ?? ownerSentAt(r.msg) ?? Infinity;
  for (const q of queued) {
    while (next < waiting.length && sentAt(waiting[next]!) < q.createdAt) out.push({ row: waiting[next++]! });
    out.push({ queued: q });
  }
  for (; next < waiting.length; next++) out.push({ row: waiting[next]! });
  return out;
}
