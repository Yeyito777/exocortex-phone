/**
 * Usage limits as the previous iPhone app showed them (UsageLimitsSection.swift,
 * ProviderUsage.swift), extended with the TUI's combined Claude capacity
 * (statusblocks/usage.ts): "N% remaining" (or "N/200% remaining" combined),
 * accent above 20%, warning at ≤20%, error at 0. Accounts with no 5-hour limit
 * are left out of the 5-hour row and their share of its bar is crossed out; with
 * none left to count, the row reads "Not applicable".
 */
import type { ProviderId, UsageData, UsageWindow } from "../../daemon/types";
import { formatDateTime, formatShortTimeUntil } from "./time";

export const STALE_AFTER_MS = 300_000;
const MAX_RESETS_SHOWN = 2;

export type UsageTone = "accent" | "warning" | "error";

export interface UsageWindowView {
  title: "5-hour" | "Weekly";
  /** Remaining share of capacity, 0–100 (bar fill). */
  fraction: number;
  /** "66% remaining" / "140/200% remaining" / "Not applicable". */
  label: string;
  tone: UsageTone;
  /** "Resets Oct 17, 3:00 PM", "Resets in 1h20m · 3h05m", "Reset time passed · awaiting provider update", "Reset time unavailable"; "" when not applicable. */
  reset: string;
  /** Share of the bar crossed out, 0–100: accounts this window does not apply to. `fraction` is of the rest. */
  crossed: number;
  /** "1 of 2 accounts", when some accounts are left out. */
  scope?: string;
}

export interface ProviderUsageView {
  provider: string;
  name: string;
  badge: "LAST KNOWN" | "OFFLINE · LAST KNOWN" | null;
  empty: boolean;
  windows: UsageWindowView[];
  resets?: { available: number; nextExpires: string | null };
  capacity: number;
}

export function providerDisplayName(id: string): string {
  switch (id) {
    case "openai": return "OpenAI";
    case "anthropic": return "Anthropic";
    case "deepseek": return "DeepSeek";
    default: return id ? id[0]!.toUpperCase() + id.slice(1) : id;
  }
}

export function usageTone(remainingPct: number): UsageTone {
  return remainingPct <= 0 ? "error" : remainingPct <= 20 ? "warning" : "accent";
}

/** The 5-hour row when only some combined accounts have the limit: their capacity and the others' share of the bar. */
export function fiveHourShare(usage: UsageData, capacity: number): { capacity: number; crossed: number; limited: number; total: number } | null {
  const limited = usage.fiveHourCapacity;
  if (limited === undefined || limited <= 0 || limited >= capacity) return null;
  return { capacity: limited, crossed: (1 - limited / capacity) * 100, limited: Math.round(limited / 100), total: Math.round(capacity / 100) };
}

/** No account has a 5-hour limit. A null window without this is only unknown. */
export function fiveHourNotApplicable(usage: UsageData): boolean {
  return !usage.fiveHour && (usage.noFiveHourLimit === true || usage.fiveHourCapacity === 0);
}

const NOT_APPLICABLE_ROW: UsageWindowView = { title: "5-hour", fraction: 0, label: "Not applicable", tone: "accent", reset: "", crossed: 100 };

/** The 5-hour row, from whichever accounts have the limit; null when there is nothing to show for it. */
function fiveHourView(usage: UsageData, capacity: number, now: number): UsageWindowView | null {
  if (fiveHourNotApplicable(usage)) return NOT_APPLICABLE_ROW;
  const share = fiveHourShare(usage, capacity);
  if (!share) return usage.fiveHour ? windowView("5-hour", usage.fiveHour, capacity, now) : null;
  const scope = { crossed: share.crossed, scope: `${share.limited} of ${share.total} accounts` };
  if (usage.fiveHour) return { ...windowView("5-hour", usage.fiveHour, share.capacity, now, true), ...scope };
  return { title: "5-hour", fraction: 0, label: `?/${share.capacity}% remaining`, tone: "accent", reset: "Reset time unavailable", ...scope };
}

export function windowView(title: UsageWindowView["title"], w: UsageWindow, capacity: number, now: number, forceCapacity = false): UsageWindowView {
  const cap = capacity > 0 ? capacity : 100;
  const used = Math.min(cap, Math.max(0, w.utilization));
  const remaining = cap - used;
  const fraction = (remaining / cap) * 100;
  const shown = Math.round(remaining);
  let reset: string;
  const future = (w.resets ?? []).filter((r) => r > now);
  if ((w.resets?.length ?? 0) > 1) {
    reset = future.length ? `Resets in ${future.slice(0, MAX_RESETS_SHOWN).map((r) => formatShortTimeUntil(r, now)).join(" · ")}` : "Reset time passed · awaiting provider update";
  } else if (w.resetsAt == null) reset = "Reset time unavailable";
  else if (w.resetsAt <= now) reset = "Reset time passed · awaiting provider update";
  else reset = `Resets ${formatDateTime(w.resetsAt)}`;
  return {
    title,
    fraction,
    label: cap !== 100 || forceCapacity ? `${shown}/${cap}% remaining` : `${shown}% remaining`,
    tone: usageTone(fraction),
    reset,
    crossed: 0,
  };
}

export function providerUsageView(provider: string, usage: UsageData | null, receivedAt: number, connected: boolean, now = Date.now()): ProviderUsageView {
  const capacity = usage?.capacity && usage.capacity > 0 ? usage.capacity : 100;
  const windows: UsageWindowView[] = [];
  const fiveHour = usage && fiveHourView(usage, capacity, now);
  if (fiveHour) windows.push(fiveHour);
  if (usage?.sevenDay) windows.push(windowView("Weekly", usage.sevenDay, capacity, now));
  const credits = usage?.resetCredits;
  return {
    provider,
    name: providerDisplayName(provider),
    badge: !connected ? "OFFLINE · LAST KNOWN" : now - receivedAt > STALE_AFTER_MS ? "LAST KNOWN" : null,
    empty: !windows.length && credits == null,
    windows,
    ...(credits ? { resets: { available: Math.max(0, Math.floor(credits.availableCount)), nextExpires: credits.nextExpiresAt ? formatDateTime(credits.nextExpiresAt) : null } } : {}),
    capacity,
  };
}

/** "5-hour: 66% remaining · resets in 2h10m · weekly: …" (/usage summary). */
export function usageSummaryLine(provider: ProviderId | string, usage: UsageData | null | undefined, now = Date.now()): string {
  if (!usage?.fiveHour && !usage?.sevenDay) return `${providerDisplayName(provider)}: no usage reported yet.`;
  const capacity = usage.capacity && usage.capacity > 0 ? usage.capacity : 100;
  const part = (label: string, w: UsageWindow | null, v: UsageWindowView | null) => {
    if (!v) return `${label}: n/a`;
    const r = !w ? null : w.resets && w.resets.length > 1 ? w.resets.filter((x) => x > now)[0] : w.resetsAt;
    return `${label}: ${v.crossed === 100 ? "not applicable" : v.label}${r && r > now ? ` · resets in ${formatShortTimeUntil(r, now)}` : ""}`;
  };
  const weekly = usage.sevenDay && windowView("Weekly", usage.sevenDay, capacity, now);
  return `${providerDisplayName(provider)} — ${part("5-hour", usage.fiveHour, fiveHourView(usage, capacity, now))} · ${part("weekly", usage.sevenDay, weekly)}`;
}

export interface CompactUsage {
  /** Remaining share per window (0–100) or null. The 5-hour one is of the accounts that have the limit. */
  fiveHour: number | null;
  weekly: number | null;
  tone: UsageTone;
  /** Share of the 5-hour bar crossed out, 0–100 (100: no account has the limit). */
  fiveHourCrossed: number;
  /** "1 of 2 accounts", when some accounts have no 5-hour limit. */
  fiveHourScope?: string;
}

/** Compact chip numbers. */
export function compactUsage(usage: UsageData | null | undefined, now = Date.now()): CompactUsage | null {
  if (!usage?.fiveHour && !usage?.sevenDay) return null;
  const capacity = usage.capacity && usage.capacity > 0 ? usage.capacity : 100;
  const five = fiveHourView(usage, capacity, now);
  const f = usage.fiveHour && five ? five.fraction : null;
  const w = usage.sevenDay ? windowView("Weekly", usage.sevenDay, capacity, now).fraction : null;
  return {
    fiveHour: f,
    weekly: w,
    tone: usageTone(Math.min(f ?? 100, w ?? 100)),
    fiveHourCrossed: five?.crossed ?? 0,
    ...(five?.scope ? { fiveHourScope: five.scope } : {}),
  };
}

/** The 5-hour figure in a compact summary: "99% left", "not applicable", "unknown". */
export function compactFiveHourText(c: CompactUsage): string {
  if (c.fiveHourCrossed === 100) return "not applicable";
  return c.fiveHour == null ? "unknown" : `${Math.round(c.fiveHour)}% left`;
}

export function usageResetMessage(outcome: string, remaining?: number): string {
  const suffix = remaining === undefined ? "" : ` You have ${remaining} usage ${remaining === 1 ? "reset" : "resets"} left.`;
  switch (outcome) {
    case "reset": return `Usage reset.${suffix}`;
    case "already_redeemed": return `Usage was already reset.${suffix}`;
    case "nothing_to_reset": return "Your usage does not need a reset right now.";
    case "no_credit": return "No usage limit resets are available.";
    default: return `Usage reset: ${outcome}`;
  }
}
