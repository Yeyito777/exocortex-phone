/**
 * Sidebar timestamps: "now" under a minute, otherwise iOS's abbreviated
 * relative style ("5 min. ago", "2 hr. ago", "3 days ago"), refreshed by one
 * 60 s ticker for the whole list (PAR-056).
 */
import { signal } from "@preact/signals";

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["year", 365 * 86_400_000],
  ["month", 30 * 86_400_000],
  ["week", 7 * 86_400_000],
  ["day", 86_400_000],
  ["hour", 3_600_000],
  ["minute", 60_000],
];

let rtf: Intl.RelativeTimeFormat | null = null;

export function formatAgo(ts: number, now: number): string {
  const diff = now - ts;
  if (Math.abs(diff) < 60_000) return "now";
  rtf ??= new Intl.RelativeTimeFormat("en", { style: "short", numeric: "always" });
  const abs = Math.abs(diff);
  for (const [unit, ms] of UNITS) {
    if (abs >= ms) return rtf.format(-Math.sign(diff) * Math.floor(abs / ms), unit);
  }
  return "now";
}

/** The one minute clock (aligned to wall-clock minutes while anything reads it). */
export const minuteClock = signal(Date.now());
let started = false;

export function startMinuteClock(): () => void {
  if (started) return () => {};
  started = true;
  let timer: ReturnType<typeof setTimeout>;
  const arm = () => {
    timer = setTimeout(() => { minuteClock.value = Date.now(); arm(); }, 60_000 - (Date.now() % 60_000) + 50);
  };
  minuteClock.value = Date.now();
  arm();
  return () => { clearTimeout(timer); started = false; };
}
