/** Display formatting shared by views. */

/** 0s · 12s · 3m 4s · 2h 5m 0s · 1d 2h 3m 4s (TUI metadata style). */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 1000) return "0s";
  let s = Math.floor(ms / 1000);
  const w = Math.floor(s / 604800); s -= w * 604800;
  const d = Math.floor(s / 86400); s -= d * 86400;
  const h = Math.floor(s / 3600); s -= h * 3600;
  const m = Math.floor(s / 60); s -= m * 60;
  if (w) return `${w}w ${d}d ${h}h ${m}m ${s}s`;
  if (d) return `${d}d ${h}h ${m}m ${s}s`;
  if (h) return `${h}h ${m}m ${s}s`;
  if (m) return `${m}m ${s}s`;
  return `${s}s`;
}

/** "now", "5m", "3h", "2d", "4w", "Mar 3" — compact sidebar times. */
export function formatRelative(ts: number, now = Date.now()): string {
  const diff = Math.max(0, now - ts);
  if (diff < 60_000) return "now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)}d`;
  if (diff < 30 * 86_400_000) return `${Math.floor(diff / (7 * 86_400_000))}w`;
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function formatCount(n: number): string {
  return n.toLocaleString("en-US");
}

export function formatTokens(n: number | null | undefined): string {
  if (n == null) return "—";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k`;
  return String(n);
}

/** EWMA of the last ten positive throughput samples (newest weight 1, α = 2/11). */
export function tokensPerSecond(rates: readonly number[] | undefined): number | null {
  if (!rates?.length) return null;
  const positive = rates.filter((r) => r > 0).slice(-10);
  if (!positive.length) return 0;
  const alpha = 2 / 11;
  let avg = positive[0]!;
  for (let i = 1; i < positive.length; i++) avg = alpha * positive[i]! + (1 - alpha) * avg;
  return avg;
}

export function badgeCount(n: number): string {
  return n > 99 ? "99+" : String(n);
}
