/**
 * Relative time and the app's two shared clocks (PAR-056, PAR-344).
 *
 * `formatAgo` is the one relative-time format, the old app's sidebar style
 * (RelativeDateTimeFormatter, abbreviated, numeric): "now" under a minute,
 * then "5 min. ago", "2 hr. ago", "3 days ago", "1 wk. ago", "2 mo. ago",
 * "1 yr. ago" ("in 5 min." for future times). Every "… ago" in the app uses it.
 *
 * Clocks run only while something subscribes and are aligned to whole
 * seconds / wall-clock minutes, so every label on screen changes together:
 * `useSecondTick` for live clocks (elapsed turn time, retry countdowns),
 * `useMinuteTick` for relative times. No view runs its own interval.
 */
import { computed, signal, type Signal } from "@preact/signals";
import { useEffect, useState } from "preact/hooks";
import { localDayKey } from "./chat/metadata";

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["year", 365 * 86_400_000],
  ["month", 30 * 86_400_000],
  ["week", 7 * 86_400_000],
  ["day", 86_400_000],
  ["hour", 3_600_000],
  ["minute", 60_000],
];

let rtf: Intl.RelativeTimeFormat | null = null;

export function formatAgo(ts: number, now = Date.now()): string {
  const diff = now - ts;
  if (Math.abs(diff) < 60_000) return "now";
  rtf ??= new Intl.RelativeTimeFormat("en", { style: "short", numeric: "always" });
  const abs = Math.abs(diff);
  for (const [unit, ms] of UNITS) {
    if (abs >= ms) return rtf.format(-Math.sign(diff) * Math.floor(abs / ms), unit);
  }
  return "now";
}

// ── clocks ───────────────────────────────────────────────────────────

interface Clock { now: Signal<number>; users: number; timer: ReturnType<typeof setTimeout> | null; period: number }

function clock(period: number): Clock {
  return { now: signal(Date.now()), users: 0, timer: null, period };
}

function schedule(c: Clock): void {
  c.timer = setTimeout(() => {
    c.now.value = Date.now();
    if (c.users > 0) schedule(c); else c.timer = null;
  }, c.period - (Date.now() % c.period) + 5);
}

function subscribe(c: Clock): () => void {
  c.users += 1;
  c.now.value = Date.now();
  if (!c.timer) schedule(c);
  return () => { c.users -= 1; };
}

const seconds = clock(1000);
const minutes = clock(60_000);

/** The minute clock's time; components reading `.value` repaint each minute while anything subscribes. */
export const minuteClock = minutes.now;

/** Current time, re-rendering every second while `active`. */
export function useSecondTick(active = true): number {
  const [, force] = useState(0);
  useEffect(() => {
    if (!active) return;
    const unsub = subscribe(seconds);
    const off = seconds.now.subscribe(() => force((n) => n + 1));
    return () => { off(); unsub(); };
  }, [active]);
  return active ? seconds.now.peek() : Date.now();
}

/** Current time, re-rendering on every wall-clock minute while mounted. */
export function useMinuteTick(): number {
  useEffect(() => subscribe(minutes), []);
  return minutes.now.value;
}

/** Catch up after the app was suspended (foreground). */
export function refreshClocks(): void {
  const t = Date.now();
  seconds.now.value = t;
  minutes.now.value = t;
}

const localDay = computed(() => localDayKey(minutes.now.value));

/**
 * The phone's local calendar day. Components reading it re-render only when the
 * day changes (the minute clock runs while they are mounted, and `refreshClocks`
 * catches up after the app was suspended), not every minute.
 */
export function useLocalDay(): string {
  useEffect(() => subscribe(minutes), []);
  return localDay.value;
}
