/**
 * Usage limits as the previous iPhone app showed them (UsageLimitsSection.swift,
 * ProviderUsage.swift), extended with the TUI's combined Claude capacity
 * (statusblocks/usage.ts): "N% remaining" (or "N/200% remaining" combined),
 * accent above 20%, warning at ≤20%, error at 0.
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
  /** "66% remaining" / "140/200% remaining". */
  label: string;
  tone: UsageTone;
  /** "Resets Oct 17, 3:00 PM", "Resets in 1h20m · 3h05m", "Reset time passed · awaiting provider update", "Reset time unavailable". */
  reset: string;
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

export function windowView(title: UsageWindowView["title"], w: UsageWindow, capacity: number, now: number): UsageWindowView {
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
    label: cap !== 100 ? `${shown}/${cap}% remaining` : `${shown}% remaining`,
    tone: usageTone(fraction),
    reset,
  };
}

export function providerUsageView(provider: string, usage: UsageData | null, receivedAt: number, connected: boolean, now = Date.now()): ProviderUsageView {
  const capacity = usage?.capacity && usage.capacity > 0 ? usage.capacity : 100;
  const windows: UsageWindowView[] = [];
  if (usage?.fiveHour) windows.push(windowView("5-hour", usage.fiveHour, capacity, now));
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
  const part = (label: string, w: UsageWindow | null) => {
    if (!w) return `${label}: n/a`;
    const v = windowView(label === "5-hour" ? "5-hour" : "Weekly", w, capacity, now);
    const r = w.resets && w.resets.length > 1 ? w.resets.filter((x) => x > now)[0] : w.resetsAt;
    return `${label}: ${v.label}${r && r > now ? ` · resets in ${formatShortTimeUntil(r, now)}` : ""}`;
  };
  return `${providerDisplayName(provider)} — ${part("5-hour", usage.fiveHour)} · ${part("weekly", usage.sevenDay)}`;
}

/** Compact chip numbers: remaining share per window (0–100) or null. */
export function compactUsage(usage: UsageData | null | undefined, now = Date.now()): { fiveHour: number | null; weekly: number | null; tone: UsageTone } | null {
  if (!usage?.fiveHour && !usage?.sevenDay) return null;
  const capacity = usage.capacity && usage.capacity > 0 ? usage.capacity : 100;
  const f = usage.fiveHour ? windowView("5-hour", usage.fiveHour, capacity, now).fraction : null;
  const w = usage.sevenDay ? windowView("Weekly", usage.sevenDay, capacity, now).fraction : null;
  return { fiveHour: f, weekly: w, tone: usageTone(Math.min(f ?? 100, w ?? 100)) };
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
