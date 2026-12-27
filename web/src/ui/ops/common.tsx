/** Shared pieces of the ops screens: bars, tone text, notices, timers, rows. */
import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { showNotice as showCommandNotice } from "../../commands/run";
import type { App } from "../../state/app";
import type { Segment, Tone } from "../../state/ops/accounts-view";
import "./ops.css";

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
/** `fraction` (0–100) of the bar's open part; the last `crossed` percent of the bar is crossed out. */
export function Bar({ fraction, color, height = 3, crossed = 0 }: { fraction: number; color: string; height?: number; crossed?: number }) {
  const out = Math.max(0, Math.min(100, crossed));
  const w = (Math.max(0, Math.min(100, fraction)) * (100 - out)) / 100;
  return (
    <span class="ops-bar" style={{ height: `${height}px` }} aria-hidden="true">
      <span style={{ width: `${w}%`, background: color }} />
      {out > 0 && <i class="ops-bar-crossed" style={{ width: `${out}%` }} />}
    </span>
  );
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
export function showNotice(app: App, text: string, opts: { title?: string; reader?: boolean; level?: "info" | "warning" | "error" } = {}): void {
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
