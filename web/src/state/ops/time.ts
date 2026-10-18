/**
 * Time and duration helpers for the ops surfaces (accounts, usage, goals,
 * Chrono, activity). Ported from Exocortex `shared/src/duration.ts`,
 * `shared/src/goals.ts`, `tui/src/queue.ts` and `tui/src/activitypanel.ts`
 * (not part of the vendored protocol), with identical output.
 */
import type { ConversationGoal } from "../../daemon/types";

const DURATION_PART_RE = /\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)/iy;
const MAX_DATE_TIMESTAMP_MS = 8_640_000_000_000_000;

/** `2h30m`, `90s`, `1.5h` → ms; null when invalid or zero (shared/duration.ts). */
export function parseDurationMs(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const duration = value.trim();
  if (!duration) return null;
  let totalMs = 0;
  let offset = 0;
  while (offset < duration.length) {
    DURATION_PART_RE.lastIndex = offset;
    const match = DURATION_PART_RE.exec(duration);
    if (!match) return null;
    const amount = Number(match[1]);
    const unit = match[2]!.toLowerCase();
    const multiplier = unit === "ms" ? 1 : unit === "s" ? 1_000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
    totalMs += amount * multiplier;
    if (!Number.isFinite(totalMs)) return null;
    offset = DURATION_PART_RE.lastIndex;
  }
  const result = Math.round(totalMs);
  return Number.isSafeInteger(result) && result > 0 && result <= MAX_DATE_TIMESTAMP_MS - Date.now() ? result : null;
}

const GOAL_UNITS = [["d", 86_400_000], ["h", 3_600_000], ["m", 60_000], ["s", 1_000]] as const;

/** Goal duration such as `9h2m1s`, `8h3m`, `1h`, `5m` or `2d`; null if invalid or zero. */
export function parseGoalDuration(text: string): number | null {
  const match = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i.exec(text.trim());
  if (!match || !text.trim()) return null;
  const ms = GOAL_UNITS.reduce((total, [, unitMs], index) => total + Number(match[index + 1] ?? 0) * unitMs, 0);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
}

/** `1d2h`, `9h2m1s`, `0s`. */
export function formatGoalDuration(ms: number): string {
  let rest = Math.max(0, Math.floor(ms / 1_000)) * 1_000;
  const parts: string[] = [];
  for (const [unit, unitMs] of GOAL_UNITS) {
    const count = Math.floor(rest / unitMs);
    rest -= count * unitMs;
    if (count > 0) parts.push(`${count}${unit}`);
  }
  return parts.join("") || "0s";
}

/** Time the goal has spent active, excluding paused/blocked/complete periods. */
export function goalActiveMs(goal: ConversationGoal, now = Date.now()): number {
  const current = goal.status === "active" && goal.activeSince != null ? Math.max(0, now - goal.activeSince) : 0;
  return (goal.activeMs ?? 0) + current;
}

/** "HH:MM" today, else "Mon D HH:MM" (tui/src/queue.ts formatQueueDueTime). */
export function formatDueTime(dueAt: number, now = Date.now(), withSeconds = false): string {
  const due = new Date(dueAt);
  const time = due.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", ...(withSeconds ? { second: "2-digit" } : {}) });
  if (due.toDateString() === new Date(now).toDateString()) return time;
  return `${due.toLocaleDateString("en-US", { month: "short", day: "numeric" })} ${time}`;
}

/** Activity-panel elapsed time: `Ns`, `Mm Ss`, `Hh Mm`, `Dd Hh`, `Ww Dd`. */
export function formatTaskElapsed(startedAt: number, now = Date.now()): string {
  const totalSeconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}m ${totalSeconds % 60}s`;
  const totalHours = Math.floor(totalMinutes / 60);
  if (totalHours < 24) return `${totalHours}h ${totalMinutes % 60}m`;
  const totalDays = Math.floor(totalHours / 24);
  if (totalDays < 7) return `${totalDays}d ${totalHours % 24}h`;
  return `${Math.floor(totalDays / 7)}w ${totalDays % 7}d`;
}

/** Chrono countdown: `in Ns/Nm/Nh/Nd` or `due`. */
export function formatTaskCountdown(dueAt: number, now = Date.now()): string {
  const remainingSeconds = Math.ceil((dueAt - now) / 1000);
  if (remainingSeconds <= 0) return "due";
  if (remainingSeconds < 60) return `in ${remainingSeconds}s`;
  const remainingMinutes = Math.ceil(remainingSeconds / 60);
  if (remainingMinutes < 60) return `in ${remainingMinutes}m`;
  const remainingHours = Math.ceil(remainingMinutes / 60);
  if (remainingHours < 24) return `in ${remainingHours}h`;
  return `in ${Math.ceil(remainingHours / 24)}d`;
}

/** Accounts-screen durations: `45m`, `2h05m`, `3d4h` (tui/src/accountsscreen.ts). */
export function formatAccountDuration(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  if (days > 0) return hours > 0 ? `${days}d${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h${mins < 10 ? "0" : ""}${mins}m` : `${hours}h`;
  return `${mins}m`;
}

/** Combined-usage reset list entries: "1h20m", "3d4h", "now" (tui/src/statusblocks/usage.ts). */
export function formatShortTimeUntil(resetMs: number, now = Date.now()): string {
  const diff = Math.floor((resetMs - now) / 1000);
  if (diff <= 0) return "now";
  const days = Math.floor(diff / 86400);
  const hours = Math.floor((diff % 86400) / 3600);
  const mins = Math.floor((diff % 3600) / 60);
  if (days > 0) return hours > 0 ? `${days}d${hours}h` : `${days}d`;
  if (hours > 0) return `${hours}h${mins < 10 ? "0" : ""}${mins}m`;
  return `${mins}m`;
}

/** "Oct 17, 2:30 PM" — the old app's `.abbreviated` date + `.shortened` time. */
export function formatDateTime(ts: number): string {
  return new Date(ts).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
}

/**
 * Delay until a time label of this kind can change: seconds during the first
 * hour, then minute/hour/day units (activitypanel.ts msUntilTaskPanelEntryUpdate).
 * `dueAt` makes it a countdown. Null when the label is static.
 */
export function msUntilLabelChange(startedAt: number, now = Date.now(), dueAt?: number): number | null {
  if (!Number.isFinite(now) || !Number.isFinite(startedAt)) return null;
  if (dueAt !== undefined) {
    if (!Number.isFinite(dueAt)) return null;
    const remainingMs = dueAt - now;
    if (remainingMs <= 0) return null;
    const remainingSeconds = Math.ceil(remainingMs / 1000);
    const unitMs = remainingSeconds < 60 ? 1000
      : Math.ceil(remainingSeconds / 60) < 60 ? 60_000
        : Math.ceil(remainingSeconds / 3600) < 24 ? 3_600_000 : 86_400_000;
    const remainder = remainingMs % unitMs;
    return remainder === 0 ? unitMs : remainder;
  }
  const elapsedMs = Math.max(0, now - startedAt);
  const unitMs = elapsedMs < 3_600_000 ? 1000 : elapsedMs < 86_400_000 ? 60_000 : elapsedMs < 7 * 86_400_000 ? 3_600_000 : 86_400_000;
  const remainder = elapsedMs % unitMs;
  return remainder === 0 ? unitMs : unitMs - remainder;
}

/** "◆ active · 3 turns · 12m of 1h" (/goal status, Goal sheet). */
export function goalSummaryLine(goal: ConversationGoal, now = Date.now()): string {
  const used = formatGoalDuration(goalActiveMs(goal, now));
  return [
    `${goal.status === "active" ? "◆" : "◇"} ${goal.status}`,
    `${goal.turns} turn${goal.turns === 1 ? "" : "s"}`,
    goal.maxTimeMs ? `${used} of ${formatGoalDuration(goal.maxTimeMs)}` : `${used} active`,
  ].join(" · ");
}
