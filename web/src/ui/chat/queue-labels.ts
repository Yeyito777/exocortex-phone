/** Queued-message labels and display order, exactly as tui/src/queue.ts (PAR-143). */
import type { QueuedMessageInfo, QueueTiming } from "../../daemon/types";

/** Wall-clock send time: `14:05`, or `Oct 10 14:05` when it is not today. */
export function formatQueueDueTime(dueAt: number, now = Date.now(), withSeconds = false): string {
  const due = new Date(dueAt);
  const time = due.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", ...(withSeconds ? { second: "2-digit" } : {}) });
  if (due.toDateString() === new Date(now).toDateString()) return time;
  return `${due.toLocaleDateString("en-US", { month: "short", day: "numeric" })} ${time}`;
}

export const QUEUE_CHOICES: Record<QueueTiming, { label: string; detail: string }> = {
  steer: { label: "Steer now", detail: "Interrupt this reply immediately" },
  "next-turn": { label: "Next tool call", detail: "Join at the next tool call, or after the reply if there’s no call" },
  "message-end": { label: "After reply", detail: "Start a new turn when this reply finishes" },
};

export function queueLabel(q: QueuedMessageInfo, now = Date.now()): string {
  if (q.source === "global-idle") {
    const w = q.waitTarget ?? { type: "global" as const };
    if (w.type === "delay") return `queued: at ${formatQueueDueTime((q.createdAt ?? now) + w.delayMs, now, w.delayMs < 3_600_000)}`;
    if (w.type === "conversation") return `queued: after ${w.label}`;
    if (w.type === "folder") return `queued: after folder ${w.label}`;
    return "queued: global idle";
  }
  if (q.timing === "steer") return "queued: steer";
  return q.timing === "next-turn" ? "queued: next turn" : "queued: message end";
}

/** Steer, next turn, message end, specific idle target, global idle. FIFO within each. */
export function orderQueued(list: readonly QueuedMessageInfo[]): QueuedMessageInfo[] {
  const buckets: QueuedMessageInfo[][] = [[], [], [], [], []];
  for (const q of list) {
    const bucket = q.source === "global-idle"
      ? (!q.waitTarget || q.waitTarget.type === "global" ? 4 : 3)
      : q.timing === "steer" ? 0 : q.timing === "next-turn" ? 1 : 2;
    buckets[bucket]!.push(q);
  }
  return buckets.flat();
}
