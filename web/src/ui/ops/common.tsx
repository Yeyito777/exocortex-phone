/** Shared pieces of the ops screens: bars, tone text, a plain-text reader, notices, timers. */
import { openReader as openFullReader } from "../reader/Reader";
import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { showNotice as showCommandNotice } from "../../commands/run";
import type { App } from "../../state/app";
import type { Segment, Tone } from "../../state/ops/accounts-view";
import { useApp } from "../context";
import { formatRelative } from "../format";
import { IconCopy } from "../icons";
import { openSheet } from "../overlay/overlay";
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

/** Selectable monospaced text with Copy and Share (used for long command results and the system prompt). */
export function Reader({ text, title, empty }: { text: string; title: string; empty?: string }) {
  const app = useApp();
  return (
    <div class="ops-sheet">
      <div class="ops-reader-actions">
        <button class="ops-chip-btn" onClick={() => app.copy(text)} disabled={!text}><IconCopy /> Copy full text</button>
        <button class="ops-chip-btn" onClick={() => void app.bridge.call("share.present", { text }).catch(() => {})} disabled={!text}>Share</button>
        <span class="meta ops-reader-count">{text ? `${text.length.toLocaleString("en-US")} chars` : ""}</span>
      </div>
      <div class="ops-scroll">
        {text ? <pre class="ops-reader-text selectable" aria-label={title}>{text}</pre> : <div class="ops-empty">{empty ?? "Nothing to show."}</div>}
      </div>
    </div>
  );
}

/** The shared full-text reader (Find, Copy full text, Share — ui/reader/Reader.tsx, PAR-332). */
export function openReader(title: string, text: string): void {
  openFullReader({ title, text });
}

/**
 * Show a command result (PAR-206): a local notice in the open transcript (a
 * new chat shows it above the composer); long text also opens the reader.
 */
export function showNotice(app: App, text: string, opts: { title?: string; level?: "info" | "warning" | "error" } = {}): void {
  const long = text.includes("\n") || text.length > 110;
  showCommandNotice(app, { convId: app.ui.openConvId.value, draftId: app.currentDraftId() }, text, {
    ...(opts.level ? { level: opts.level } : {}), ...(opts.title ? { title: opts.title } : {}), ...(long ? { reader: true } : {}),
  });
}

/** iOS-style switch row with a custom action (permission prompts etc.). */
export function SwitchRow({ label, detail, on, onToggle, disabled }: { label: string; detail?: ComponentChildren; on: boolean; onToggle(): void; disabled?: boolean }) {
  return (
    <button class="toggle-row" role="switch" aria-checked={on} disabled={disabled} onClick={onToggle}>
      <span class="toggle-text">
        <span>{label}</span>
        {detail && <span class="meta">{detail}</span>}
      </span>
      <span class={`switch${on ? " on" : ""}`}><span /></span>
    </button>
  );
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
