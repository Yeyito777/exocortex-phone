/**
 * Transcript scroller.
 *
 * Positioning rules (from the previous app's fixed bugs):
 * - never position while the viewport is zero-sized; stay invisible until placed
 *   at the tail or at the saved reading anchor (no animated automatic scrolls);
 * - while following, stay pinned to the tail as content grows (streaming);
 * - otherwise keep the reader's anchor message at the same pixel offset through
 *   prepends, image loads, expansions and keyboard changes (WebKit has no CSS
 *   scroll anchoring, so we do it: `overflow-anchor: none` + manual correction);
 * - an older-history page that arrives mid-gesture/momentum is held until the
 *   scroll settles, because setting scrollTop would kill iOS momentum;
 * - jump-to-latest stops momentum and pins to the tail at once.
 */
import { DEBUG, dlog } from "../../util/debug";
import { computed, type ReadonlySignal } from "@preact/signals";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { MessageMetadata, QueuedMessageInfo } from "../../daemon/types";
import type { Msg, PendingAI } from "../../state/transcript/model";
import type { TranscriptStore } from "../../state/transcripts";
import { useApp } from "../context";
import { IconArrowDown } from "../icons";
import { combineMeta, MessageRow, pendingAsMsg, QueuedRow } from "./messages";

const FOLLOW_SLACK = 32;
const JUMP_THRESHOLD = 120;

/**
 * Re-render at most once per animation frame for a fast-changing signal, and
 * not at all while `paused` (offscreen / mid-swipe): one update on resume.
 */
function useRafSignal<T>(sig: ReadonlySignal<T>, paused: ReadonlySignal<boolean>): T {
  const [value, setValue] = useState(() => sig.peek());
  useEffect(() => {
    let raf = 0;
    const schedule = () => {
      if (raf || paused.peek()) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        if (!paused.peek()) setValue(sig.peek());
      });
    };
    const unsub = sig.subscribe(schedule);
    const unsubPaused = paused.subscribe((p) => { if (!p) schedule(); });
    return () => { unsub(); unsubPaused(); if (raf) cancelAnimationFrame(raf); };
  }, [sig, paused]);
  return value;
}

interface Row {
  msg: Msg;
  meta: MessageMetadata | null;
}

function buildRows(messages: readonly Msg[], tail: readonly Msg[], pendingFollows: boolean): Row[] {
  const all = tail.length ? [...messages, ...tail] : messages;
  const rows: Row[] = [];
  let run: MessageMetadata[] = [];
  for (let i = 0; i < all.length; i++) {
    const m = all[i]!;
    if (m.kind === "assistant") {
      if (m.metadata) run.push(m.metadata);
      const next = all[i + 1];
      const endsGroup = next ? next.kind !== "assistant" : !pendingFollows;
      rows.push({ msg: m, meta: endsGroup ? combineMeta(run) : null });
      if (endsGroup) run = [];
    } else {
      // Instructions and hidden notices do not break an assistant group visually.
      if (m.kind === "user") run = [];
      rows.push({ msg: m, meta: null });
    }
  }
  return rows;
}

/** Metadata of the assistant run immediately before the live tail. */
function runBefore(messages: readonly Msg[]): MessageMetadata[] {
  const out: MessageMetadata[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.kind !== "assistant") break;
    if (m.metadata) out.unshift(m.metadata);
  }
  return out;
}

export function Transcript({ store }: { store: TranscriptStore }) {
  const app = useApp();
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const anchor = useRef<{ key: string; offset: number } | null>(null);
  const positioned = useRef(false);
  const programmatic = useRef(0);
  const lastScrollAt = useRef(0);
  const lastTop = useRef(0);
  const shownMessages = useRef<readonly Msg[] | null>(null);
  const [, forceRender] = useState(0);
  const [jump, setJump] = useState(false);
  const [placed, setPlaced] = useState(false);

  const state = store.state.value!;
  const paused = useMemo(() => computed(() => app.ui.page.value !== "chat" || app.ui.paging.value), []);
  const throttledPending = useRafSignal(store.pending, paused);
  // The throttled tail can lag the store by a frame: never render it next to its own completed message.
  const pending = throttledPending && store.pending.value && !state.messages.some((m) => m.key === throttledPending.key) ? throttledPending : null;
  const queued: QueuedMessageInfo[] = app.sidebar.queueByConv.value.get(store.convId) ?? [];
  const loadingOlder = store.loadingOlder.value;
  const olderError = store.olderError.value;

  // Hold an older-history prepend while the user is mid-gesture or momentum.
  const scrolling = () => app.ui.touching.peek() || Date.now() - lastScrollAt.current < 140;
  let messages: readonly Msg[] = state.messages;
  const prev = shownMessages.current;
  if (prev && prev !== messages && positioned.current && !follow.current && isPrepend(prev, messages) && scrolling()) {
    messages = prev;
  } else {
    shownMessages.current = messages;
  }
  useEffect(() => {
    if (shownMessages.current === store.state.peek()!.messages) return;
    const t = setInterval(() => {
      if (!scrolling()) { clearInterval(t); forceRender((n) => n + 1); }
    }, 70);
    return () => clearInterval(t);
  });

  const rows = useMemo(() => buildRows(messages, state.tail, !!pending), [messages, state.tail, !!pending]);
  const pendingMeta = useMemo(() => (pending ? combineMeta([...runBefore(messages), pending.metadata]) : null), [pending, messages]);

  // ── anchoring ─────────────────────────────────────────────────────
  const captureAnchor = () => {
    const sc = scroller.current;
    const ct = content.current;
    if (!sc || !ct) return;
    const top = sc.getBoundingClientRect().top;
    const kids = ct.children;
    // Binary search the first row whose bottom is below the viewport top.
    let lo = 0, hi = kids.length - 1, found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const r = (kids[mid] as HTMLElement).getBoundingClientRect();
      if (r.bottom > top + 1) { found = mid; hi = mid - 1; } else lo = mid + 1;
    }
    // Anchor on a real message row, never on the history edge/status rows.
    let el: HTMLElement | null = null;
    for (let i = Math.max(0, found); found >= 0 && i < kids.length; i++) {
      const k = (kids[i] as HTMLElement).dataset.key;
      if (k && !k.startsWith("__") && k !== "instructions") { el = kids[i] as HTMLElement; break; }
    }
    const key = el?.dataset.key;
    anchor.current = key ? { key, offset: el!.getBoundingClientRect().top - top } : null;
  };

  const lastSetTop = useRef<number | null>(null);
  const setScrollTop = (v: number) => {
    const sc = scroller.current;
    if (!sc) return;
    programmatic.current += 1;
    sc.scrollTop = v;
    lastSetTop.current = sc.scrollTop; // clamped value the resulting scroll event will report
    requestAnimationFrame(() => requestAnimationFrame(() => { programmatic.current = Math.max(0, programmatic.current - 1); }));
  };

  const correct = () => {
    const sc = scroller.current;
    const ct = content.current;
    if (!sc || !ct || !sc.clientHeight) return;
    if (!positioned.current) {
      positioned.current = true;
      const saved = app.ui.anchors.get(store.convId);
      dlog("[transcript] initial", JSON.stringify(saved), ct.children.length, sc.scrollHeight, sc.clientHeight);
      if (saved && !saved.bottom && !saved.key.startsWith("__") && saved.key !== "instructions") {
        const el = ct.querySelector<HTMLElement>(`[data-key="${cssEscape(saved.key)}"]`);
        if (el) {
          follow.current = false;
          const delta = el.getBoundingClientRect().top - sc.getBoundingClientRect().top - saved.offset;
          setScrollTop(sc.scrollTop + delta);
          anchor.current = { key: saved.key, offset: saved.offset };
          setPlaced(true);
          return;
        }
      }
      follow.current = true;
      setScrollTop(sc.scrollHeight);
      setPlaced(true);
      return;
    }
    if (follow.current) {
      const max = sc.scrollHeight - sc.clientHeight;
      if (Math.abs(sc.scrollTop - max) > 0.5) setScrollTop(max);
      return;
    }
    const a = anchor.current;
    if (!a) return;
    const el = ct.querySelector<HTMLElement>(`[data-key="${cssEscape(a.key)}"]`);
    if (!el) return;
    const delta = el.getBoundingClientRect().top - sc.getBoundingClientRect().top - a.offset;
    if (Math.abs(delta) > 0.5) setScrollTop(sc.scrollTop + delta);
    // Still near the top after a page landed: keep paging without waiting for a scroll event.
    if (sc.scrollTop < sc.clientHeight * 1.5) app.loadOlder(store.convId);
  };

  useLayoutEffect(() => {
    const t0 = performance.now();
    correct();
    const ms = performance.now() - t0;
    if (ms > 8) dlog(`[transcript] layout+correct ${ms.toFixed(1)} ms`);
  });
  if (DEBUG) {
    (window as unknown as { __transcript?: unknown }).__transcript = { follow, anchor, positioned, programmatic, lastScrollAt };
  }

  useEffect(() => {
    const sc = scroller.current;
    const ct = content.current;
    if (!sc || !ct) return;
    const ro = new ResizeObserver(() => correct());
    ro.observe(ct);
    ro.observe(sc);
    return () => ro.disconnect();
  }, []);

  // Save where the reader is when leaving (and periodically).
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveAnchor = () => {
    if (!positioned.current) return;
    app.ui.setAnchor(store.convId, follow.current || !anchor.current ? { bottom: true } : { key: anchor.current.key, offset: anchor.current.offset });
  };
  useEffect(() => () => saveAnchor(), []);

  const onScroll = () => {
    const sc = scroller.current;
    if (!sc) return;
    const top = sc.scrollTop;
    const dist = sc.scrollHeight - sc.clientHeight - top;
    // Our own scrollTop writes (incl. clamped ones) never change follow/anchor state.
    const ours = programmatic.current > 0 || (lastSetTop.current !== null && Math.abs(top - lastSetTop.current) < 1.5 && !app.ui.touching.peek());
    if (!ours) lastSetTop.current = null;
    if (!ours) {
      lastScrollAt.current = Date.now();
      if (dist <= FOLLOW_SLACK) follow.current = true;
      else if (top < lastTop.current - 1 || app.ui.touching.peek()) follow.current = false;
      captureAnchor();
      if (saveTimer.current) clearTimeout(saveTimer.current);
      saveTimer.current = setTimeout(saveAnchor, 400);
    }
    lastTop.current = top;
    const showJump = dist > JUMP_THRESHOLD;
    if (showJump !== jump) setJump(showJump);
    if (top < sc.clientHeight * 1.5) app.loadOlder(store.convId);
  };

  const jumpToLatest = () => {
    const sc = scroller.current;
    if (!sc) return;
    app.haptic("light");
    // Stop momentum: WebKit drops it when overflow is toggled.
    sc.style.overflowY = "hidden";
    follow.current = true;
    anchor.current = null;
    requestAnimationFrame(() => {
      sc.style.overflowY = "";
      setScrollTop(sc.scrollHeight);
      setJump(false);
      saveAnchor();
    });
  };

  const onClick = (e: MouseEvent) => {
    const target = e.target as HTMLElement;
    const link = target.closest<HTMLElement>("[data-href]");
    if (link) {
      e.preventDefault();
      app.openExternal(link.dataset.href!);
      return;
    }
    const copy = target.closest<HTMLElement>("[data-copy]");
    if (copy) {
      const code = copy.closest(".code-block")?.querySelector("pre")?.textContent ?? "";
      app.copy(code);
      return;
    }
    // Tapping the transcript background dismisses the keyboard.
    if (!target.closest("button, a, input, textarea, .selectable") && document.activeElement instanceof HTMLTextAreaElement) {
      document.activeElement.blur();
    }
  };

  const hasOlder = state.window.hasOlder && state.loaded;
  return (
    <div class="transcript-wrap">
      <div class={`transcript${placed ? " placed" : ""}`} ref={scroller} onScroll={onScroll} onClick={onClick}>
        <div class="transcript-content" ref={content}>
          <div class="history-edge" data-key="__edge">
            {loadingOlder ? <span class="edge-loading"><span class="spinner" /><span class="meta">Loading earlier…</span></span> : olderError ? (
              <button class="text-btn small" onClick={() => app.loadOlder(store.convId)}>Earlier history failed · Retry</button>
            ) : hasOlder ? <span class="meta">·</span> : state.loaded && rows.length ? <span class="meta edge-label">Beginning of conversation</span> : null}
          </div>
          {rows.map((r) => <MessageRow key={r.msg.key} msg={r.msg} store={store} meta={r.meta} />)}
          {pending && <MessageRow key={pending.key} msg={pendingAsMsg(pending)} store={store} meta={pendingMeta} live />}
          {orderQueued(queued).map((q) => <QueuedRow key={`q:${q.id}`} q={q} />)}
          <TranscriptStatus store={store} empty={!rows.length && !pending} />
        </div>
      </div>
      <button class={`jump-latest${jump ? " shown" : ""}`} aria-label="Jump to latest" onClick={jumpToLatest} tabIndex={jump ? 0 : -1}>
        <IconArrowDown />
      </button>
    </div>
  );
}

function TranscriptStatus({ store, empty }: { store: TranscriptStore; empty: boolean }) {
  const app = useApp();
  const loading = store.loading.value;
  const error = store.loadError.value;
  if (error) {
    return (
      <div class="transcript-status" data-key="__status">
        <span class="error-text">{error}</span>
        <button class="text-btn small" onClick={() => app.requestLoad(store.convId)}>Retry</button>
      </div>
    );
  }
  if (empty && loading) return <div class="transcript-status" data-key="__status"><span class="spinner" /><span class="meta">Loading conversation…</span></div>;
  if (empty && store.state.value!.loaded) return <div class="transcript-status" data-key="__status"><span class="meta">No messages yet</span></div>;
  return <div class="transcript-end" data-key="__end" />;
}

function orderQueued(q: QueuedMessageInfo[]): QueuedMessageInfo[] {
  const rank = (m: QueuedMessageInfo) => (m.source === "global-idle" ? 2 : m.timing === "next-turn" ? 0 : 1);
  return [...q].sort((a, b) => rank(a) - rank(b) || a.createdAt - b.createdAt);
}

function isPrepend(prev: readonly Msg[], next: readonly Msg[]): boolean {
  if (next.length <= prev.length || !prev.length) return false;
  const firstKey = (l: readonly Msg[]) => l.find((m) => m.kind !== "instructions")?.key;
  return prev[prev.length - 1]!.key === next[next.length - 1]!.key && firstKey(prev) !== firstKey(next);
}

function cssEscape(s: string): string {
  return typeof CSS !== "undefined" && CSS.escape ? CSS.escape(s) : s.replace(/["\\]/g, "\\$&");
}

export type { PendingAI };
