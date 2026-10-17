/** Queued-message labels and display order, exactly as tui/src/queue.ts (PAR-143). */
import type { QueuedMessageInfo } from "../../daemon/types";

/** Wall-clock send time: `14:05`, or `Oct 10 14:05` when it is not today. */
export function formatQueueDueTime(dueAt: number, now = Date.now(), withSeconds = false): string {
  const due = new Date(dueAt);
  const time = due.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", ...(withSeconds ? { second: "2-digit" } : {}) });
  if (due.toDateString() === new Date(now).toDateString()) return time;
  return `${due.toLocaleDateString("en-US", { month: "short", day: "numeric" })} ${time}`;
}

/** "queued: steer" (a person's next-turn message on a steering provider), "queued: next turn", … */
export function queueLabel(q: QueuedMessageInfo, provider: string | undefined, now = Date.now()): string {
  if (q.source === "global-idle") {
    const w = q.waitTarget ?? { type: "global" as const };
    if (w.type === "delay") return `queued: at ${formatQueueDueTime((q.createdAt ?? now) + w.delayMs, now, w.delayMs < 3_600_000)}`;
    if (w.type === "conversation") return `queued: after ${w.label}`;
    if (w.type === "folder") return `queued: after folder ${w.label}`;
    return "queued: global idle";
  }
  if (q.timing !== "next-turn") return "queued: message end";
  return q.automation || provider === "anthropic" ? "queued: next turn" : "queued: steer";
}

/** next turn, message end, specific idle target, global idle; daemon (FIFO) order within each. */
export function orderQueued(list: readonly QueuedMessageInfo[]): QueuedMessageInfo[] {
  const bucket = (q: QueuedMessageInfo) => q.source !== "global-idle" ? (q.timing === "next-turn" ? 0 : 1) : (q.waitTarget ?? { type: "global" }).type === "global" ? 3 : 2;
  const b: QueuedMessageInfo[][] = [[], [], [], []];
  for (const q of list) b[bucket(q)]!.push(q);
  return b.flat();
}
