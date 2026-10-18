/** Shared pieces of the ops screens: bars, tone text, notices, timers, rows. */
import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { showNotice as showCommandNotice } from "../../commands/run";
import type { App } from "../../state/app";
import type { Segment, Tone } from "../../state/ops/accounts-view";
import { formatRelative } from "../format";
import "./ops.css";

/** "just now", "5m ago", "3h ago", "Mar 3". */
export function ago(ts: number, now = Date.now()): string {
  const r = formatRelative(ts, now);
  return r === "now" ? "just now" : /^\d+[mhdw]$/.test(r) ? `${r} ago` : r;
}

export function toneVar(t: Tone | "accent" | "warning" | "error"): string {
  switch (t) {
    case "accent": return "var(--accent)";
    case "success": return "var(--success)";
    case "warning": return "var(--warning)";
    case "error": return "var(--error)";
    case "muted": return "var(--muted)";
    case "command": return "var(--secondary-accent)";
    default: return "var(--text)";
  }
}

export function Segments({ parts }: { parts: Segment[] }) {
  return <>{parts.map((p, i) => <span key={i} style={{ color: toneVar(p.tone) }}>{p.text}</span>)}</>;
}

/** 3pt bar; `fraction` 0–100 of the track. */
export function Bar({ fraction, color, height = 3 }: { fraction: number; color: string; height?: number }) {
  const w = Math.max(0, Math.min(100, fraction));
  return (
    <span class="ops-bar" style={{ height: `${height}px` }} aria-hidden="true">
      <span style={{ width: `${w}%`, background: color }} />
    </span>
  );
}

/** Re-render every `ms` while mounted (one timer per view). */
export function useTicker(ms: number): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/** Re-render once after `ms` (null = never); for unit-boundary repaints. */
export function useRepaintIn(ms: number | null): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (ms == null) return;
    const t = setTimeout(() => setNow(Date.now()), Math.max(250, ms + 20));
    return () => clearTimeout(t);
  }, [ms, now]);
  return now;
}

export function SectionTitle({ children, right }: { children: ComponentChildren; right?: ComponentChildren }) {
  return (
    <div class="ops-section-title">
      <span class="eyebrow">{children}</span>
      {right}
    </div>
  );
}

export function KV({ k, v, mono, tone }: { k: string; v: ComponentChildren; mono?: boolean; tone?: Tone }) {
  return (
    <div class="ops-kv">
      <span class="ops-kv-k">{k}</span>
      <span class={`ops-kv-v selectable${mono ? " mono" : ""}`} style={tone ? { color: toneVar(tone) } : undefined}>{v}</span>
    </div>
  );
}

/** A command-style result from an ops screen: a notice in the open chat (or above a new chat's composer); long text also opens the reader. */
export function showNotice(app: App, text: string, opts: { title?: string; level?: "info" | "warning" | "error" } = {}): void {
  showCommandNotice(app, { convId: app.ui.openConvId.value, draftId: app.currentDraftId() }, text, opts);
}

/** A full-width settings row that opens something (chevron on the right). */
export function NavRow({ label, detail, badge, onClick }: { label: string; detail?: ComponentChildren; badge?: ComponentChildren; onClick(): void }) {
  return (
    <button class="ops-nav-row" onClick={onClick}>
      <span class="ops-nav-text">
        <span>{label}</span>
        {detail && <span class="meta">{detail}</span>}
      </span>
      {badge}
      <span class="ops-nav-chev" aria-hidden="true">›</span>
    </button>
  );
}
