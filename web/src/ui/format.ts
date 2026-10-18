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

export function formatTokens(n: number | null | undefined): string {
  if (n == null) return "—";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k`;
  return String(n);
}

export function badgeCount(n: number): string {
  return n > 99 ? "99+" : String(n);
}
