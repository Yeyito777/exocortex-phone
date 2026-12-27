/**
 * Sheets and menus. Open one from anywhere:
 *
 *   openActionSheet({ title, actions: [{ label, run }] })
 *   openSheet((close) => <MySheet onDone={close} />, { title })
 *
 * The host renders a dimmed backdrop + bottom sheet with native-like slide/fade;
 * tapping the backdrop or swiping the sheet down closes it.
 */
import { signal, type Signal } from "@preact/signals";
import type { ComponentChildren, VNode } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { useApp } from "../context";
import "./overlay.css";

export interface SheetAction {
  label: string;
  detail?: string;
  icon?: VNode;
  destructive?: boolean;
  disabled?: boolean;
  run(): void | Promise<void>;
}

interface OverlayEntry {
  id: number;
  closing: Signal<boolean>;
  actionMenu?: boolean;
  title?: string;
  /** Only the first dismissal can activate a menu action. */
  render(close: () => boolean): ComponentChildren;
  onClose?: () => void;
  /** Return false to refuse backdrop/swipe dismissal (e.g. while waiting for the daemon). */
  canClose?: () => boolean;
  /** Fixed-height sheet whose body lays out its own scroll area (and footer). */
  tall?: boolean;
}

const stack = signal<readonly OverlayEntry[]>([]);
let seq = 0;

/** Shortcuts belong to the sheet as soon as it opens. A sheet sliding
 * away has already given control back to the view underneath. */
export function hasActiveSheet(): boolean {
  return stack.peek().some(entry => !entry.closing.peek());
}

export function openSheet(render: OverlayEntry["render"], opts: { title?: string; actionMenu?: boolean; onClose?: () => void; tall?: boolean; canClose?: () => boolean } = {}): () => void {
  const entry: OverlayEntry = { id: ++seq, closing: signal(false), render, ...opts };
  stack.value = [...stack.value, entry];
  return () => closeOverlay(entry.id);
}

export function closeOverlay(id?: number): void {
  const entry = id === undefined ? stack.value[stack.value.length - 1] : stack.value.find((e) => e.id === id);
  if (!entry) return;
  entry.closing.value = true;
  stack.value = stack.value.filter((e) => e.id !== entry.id);
  entry.onClose?.();
}

/** Dismiss stale actions on navigation, without losing edits in a form. */
export function closeActionSheets(): void {
  for (const e of stack.peek()) if (e.actionMenu) closeOverlay(e.id);
}

export function closeAllOverlays(): void {
  for (const e of [...stack.value].reverse()) closeOverlay(e.id);
}

export function openActionSheet(opts: { title?: string; message?: string; actions: SheetAction[] }): () => void {
  return openSheet((close) => (
    <div class="action-list">
      {opts.message && <div class="action-message">{opts.message}</div>}
      {opts.actions.map((a) => (
        <button
          class={`action-item${a.destructive ? " destructive" : ""}`}
          disabled={a.disabled}
          onClick={() => { if (close()) void a.run(); }}
        >
          {a.icon && <span class="action-icon">{a.icon}</span>}
          <span class="action-text">
            <span class="action-label">{a.label}</span>
            {a.detail && <span class="action-detail">{a.detail}</span>}
          </span>
        </button>
      ))}
      <button class="action-item cancel" onClick={close}>Cancel</button>
    </div>
  ), { actionMenu: true, ...(opts.title ? { title: opts.title } : {}) });
}

/** Ask for confirmation before a destructive action. */
export function confirmAction(opts: { title: string; message?: string; confirm: string; run(): void | Promise<void> }): void {
  openActionSheet({
    title: opts.title,
    ...(opts.message ? { message: opts.message } : {}),
    actions: [{ label: opts.confirm, destructive: true, run: opts.run }],
  });
}

export function OverlayHost() {
  const app = useApp();
  const entries = stack.value;
  useEffect(() => {
    app.ui.sheetsOpen.value = entries.length > 0;
  }, [entries.length]);
  return <>{entries.map((e) => <SheetFrame key={e.id} entry={e} />)}</>;
}

function SheetFrame({ entry }: { entry: OverlayEntry }) {
  const [shown, setShown] = useState(false);
  const sheet = useRef<HTMLDivElement>(null);
  const drag = useRef<{ y0: number; dy: number } | null>(null);
  useEffect(() => {
    const r = requestAnimationFrame(() => setShown(true));
    return () => cancelAnimationFrame(r);
  }, []);
  const close = () => {
    if (entry.closing.peek()) return false;
    entry.closing.value = true;
    setTimeout(() => closeOverlay(entry.id), 220);
    return true;
  };
  const onTouchStart = (e: TouchEvent) => {
    const t = e.touches[0];
    if (t) drag.current = { y0: t.clientY, dy: 0 };
  };
  const onTouchMove = (e: TouchEvent) => {
    const t = e.touches[0];
    const d = drag.current;
    if (!t || !d || !sheet.current) return;
    d.dy = Math.max(0, t.clientY - d.y0);
    sheet.current.style.transition = "none";
    sheet.current.style.transform = `translateY(${d.dy}px)`;
  };
  const finishDrag = (cancelled: boolean) => {
    const d = drag.current;
    drag.current = null;
    if (!sheet.current) return;
    sheet.current.style.transition = "";
    sheet.current.style.transform = "";
    if (!cancelled && d && d.dy > 90) dismiss();
  };
  const dismiss = () => {
    if (entry.canClose && !entry.canClose()) return;
    close();
  };
  return (
    <div class={`overlay${shown && !entry.closing.value ? " shown" : ""}`} inert={entry.closing.value}>
      <div class="overlay-backdrop" onClick={dismiss} />
      <div class={`sheet${entry.tall ? " tall" : ""}`} ref={sheet} role="dialog" aria-label={entry.title}>
        <div class="sheet-grabber" onTouchStart={onTouchStart} onTouchMove={onTouchMove}
          onTouchEnd={() => finishDrag(false)} onTouchCancel={() => finishDrag(true)}>
          <span />
          {entry.title && <div class="sheet-title eyebrow">{entry.title}</div>}
        </div>
        <div class="sheet-body">{entry.render(close)}</div>
      </div>
    </div>
  );
}
