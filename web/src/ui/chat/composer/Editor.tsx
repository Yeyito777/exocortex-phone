/**
 * The composer editor (PAR-181, 196, 210): one stable, uncontrolled
 * `<textarea>` that grows with its text to 6 lines and then scrolls.
 *
 * - The value is never echoed back while typing, and never written during
 *   IME composition, so marked text, selection and native undo survive.
 *   Completions go through `execCommand("insertText")`, which is undoable.
 * - A mirror `<div>` in the same grid cell sizes the editor (content, not
 *   focus, sets the height) and, when the text has valid commands/macros,
 *   paints the colour-highlighted text behind a transparent-text textarea.
 * - The caret stays visible after layout (growth, Return, paste), but never
 *   while the user drags or the editor decelerates from a manual scroll.
 */
import type { Signal } from "@preact/signals";
import { useEffect, useLayoutEffect, useRef } from "preact/hooks";
import type { Span } from "../../../commands/syntax";

export interface EditorState {
  text: string;
  caret: number;
  selectionEnd: number;
  composing: boolean;
  focused: boolean;
}

export interface EditorHandle {
  readonly el: HTMLTextAreaElement | null;
  focus(): void;
  /** Replace [start, end) with `text` as one undoable edit; caret after it (+ skip). */
  replaceRange(start: number, end: number, text: string, caretAdvance?: number): boolean;
  state(): EditorState;
  /** Re-run highlighting (catalog or command set changed). */
  repaint(): void;
}

interface Props {
  /** Receives the imperative handle. */
  api: { current: EditorHandle | null };
  draft: Signal<string>;
  placeholder: string;
  hidden?: boolean;
  /** Highlight spans for a text. Call repaint when the catalog changes. */
  highlight(text: string): Span[];
  /** False rejects the whole edit and keeps the protected draft. */
  onText(text: string): boolean;
  onState(state: EditorState): void;
  onFocusChange(focused: boolean): void;
  onPaste?(e: ClipboardEvent): void;
  onSubmitShortcut?(): void;
}

const USER_SCROLL_GRACE_MS = 450;

// The hidden mirror only sizes the grid. Five hard breaks already guarantee
// its six-line CSS cap, independent of wrapping, font scale and keyboard width.
const MAX_LINES = 6; // composer.css max-height
const FULL_HEIGHT = "\n".repeat(MAX_LINES - 1) + " ";
function fillsEditor(text: string): boolean {
  let offset = 0;
  for (let i = 1; i < MAX_LINES; i++) {
    const end = text.indexOf("\n", offset);
    if (end < 0) return false;
    offset = end + 1;
  }
  return true;
}

export function Editor(props: Props) {
  const ta = useRef<HTMLTextAreaElement>(null);
  const mirror = useRef<HTMLDivElement>(null);
  const grow = useRef<HTMLDivElement>(null);
  const restoredPrefix = useRef("");
  const linePosition = useRef<{ prefix: string; width: number; height: string; top: number } | null>(null);
  const live = useRef(props);
  live.current = props;
  const st = useRef({ composing: false, touching: false, lastTouchEnd: -Infinity, lastUserScroll: -Infinity, selfScroll: false, revealQueued: false, emitQueued: false, slash: false, capped: false, painted: null as string | null });

  const state = (): EditorState => {
    const el = ta.current;
    return {
      text: el?.value ?? "",
      caret: el?.selectionStart ?? 0,
      selectionEnd: el?.selectionEnd ?? 0,
      composing: st.current.composing,
      focused: !!el && document.activeElement === el,
    };
  };

  const emit = () => {
    if (st.current.emitQueued) return;
    st.current.emitQueued = true;
    queueMicrotask(() => {
      st.current.emitQueued = false;
      live.current.onState(state());
    });
  };

  /** Paint the mirror: plain text, or highlighted spans (then the textarea text goes transparent). */
  const paint = (text: string) => {
    const m = mirror.current;
    const g = grow.current;
    // The draft subscriber and the input event see the same keystroke. Only
    // highlight once, even for long prompts with slash commands.
    if (!m || !g || st.current.painted === text) return;
    const spans = text.includes("/") ? live.current.highlight(text) : [];
    st.current.painted = text;
    const full = !spans.length && fillsEditor(text);
    if (full) {
      if (!st.current.capped) m.textContent = FULL_HEIGHT;
    } else if (!spans.length) {
      m.textContent = `${text} `;
    } else {
      const frag = document.createDocumentFragment();
      let pos = 0;
      for (const s of spans) {
        if (s.start > pos) frag.append(text.slice(pos, s.start));
        const mark = document.createElement("span");
        mark.className = "cmd";
        mark.textContent = text.slice(s.start, s.end);
        frag.append(mark);
        pos = s.end;
      }
      frag.append(`${text.slice(pos)} `);
      m.replaceChildren(frag);
    }
    g.classList.toggle("hl", spans.length > 0);
    // The short sizing placeholder couldn't scroll. Match the editor as soon
    // as the mirror becomes visible, even during manual-scroll grace.
    if (st.current.capped && spans.length && ta.current) m.scrollTop = ta.current.scrollTop;
    if (!full) linePosition.current = null;
    st.current.capped = full;
    // Autocorrect/capitalisation off for commands (PAR-181).
    const slash = text.trimStart().startsWith("/");
    if (slash !== st.current.slash && ta.current) {
      st.current.slash = slash;
      ta.current.setAttribute("autocapitalize", slash ? "off" : "sentences");
      ta.current.setAttribute("autocorrect", slash ? "off" : "on");
      ta.current.spellcheck = !slash;
    }
  };

  /**
   * The caret's box in scroll coordinates: a marker is placed at the caret in
   * the mirror (same layout as the textarea), measured, and the mirror restored
   * in the same frame.
   */
  const caretBox = (): { top: number; bottom: number } | null => {
    const el = ta.current;
    const m = mirror.current;
    if (!el || !m) return null;
    const text = el.value;
    const caret = el.selectionEnd;
    const kept = [...m.childNodes];
    const marker = document.createElement("span");
    marker.textContent = "\u200b";
    let base: number;
    if (st.current.capped) {
      // Hard breaks isolate wrapping. When editing one line of a long
      // draft, measure only that line after locating it once. Keep enough
      // blank lines in the hidden mirror for the six-row sizing cap.
      const start = caret ? text.lastIndexOf("\n", caret - 1) + 1 : 0;
      const end = text.indexOf("\n", caret);
      const prefix = text.slice(0, start);
      const width = m.getBoundingClientRect().width;
      const height = getComputedStyle(m).lineHeight;
      const prev = linePosition.current;
      const reuse = prev && prev.width === width && prev.height === height && prev.prefix === prefix;
      const line = document.createElement("span");
      line.append(text.slice(start, caret), marker, end < 0 ? `${text.slice(caret)} ` : text.slice(caret, end));
      m.replaceChildren(reuse ? "" : prefix, line, FULL_HEIGHT);
      const top = line.getBoundingClientRect().top;
      base = reuse ? top - prev.top : m.getBoundingClientRect().top - m.scrollTop;
      if (!reuse) linePosition.current = { prefix, width, height, top: top - base };
    } else {
      m.replaceChildren(text.slice(0, caret), marker, `${text.slice(caret)} `);
      base = m.getBoundingClientRect().top - m.scrollTop;
    }
    const rect = marker.getBoundingClientRect();
    m.replaceChildren(...kept);
    return rect.height ? { top: rect.top - base, bottom: rect.bottom - base } : null;
  };

  const reveal = () => {
    if (st.current.revealQueued) return;
    st.current.revealQueued = true;
    requestAnimationFrame(() => {
      st.current.revealQueued = false;
      const el = ta.current;
      if (!el || document.activeElement !== el || el.selectionStart !== el.selectionEnd) return;
      if (st.current.touching || performance.now() - st.current.lastUserScroll < USER_SCROLL_GRACE_MS) return;
      if (el.scrollHeight <= el.clientHeight + 1) return;
      if (mirror.current) mirror.current.scrollTop = el.scrollTop;
      let y = el.scrollTop;
      if (el.selectionEnd === el.value.length) {
        // Typing at the end: pinned to the end, padding included.
        y = el.scrollHeight - el.clientHeight;
      } else {
        const box = caretBox();
        if (!box) return;
        const pad = 9;
        if (box.bottom + pad > y + el.clientHeight) y = box.bottom + pad - el.clientHeight;
        else if (box.top - pad < y) y = Math.max(0, box.top - pad);
      }
      if (Math.abs(y - el.scrollTop) > 0.5) {
        const before = el.scrollTop;
        el.scrollTop = y;
        if (el.scrollTop !== before) st.current.selfScroll = true;
        if (mirror.current) mirror.current.scrollTop = el.scrollTop;
      }
    });
  };

  // Draft (re)binding and programmatic changes (clear after send, restore after failure).
  useLayoutEffect(() => {
    const apply = (v: string) => {
      const el = ta.current;
      if (!el) return;
      if (st.current.composing) {
        // Failed sends and late draft loads prepend earlier text. Keep it
        // in the draft without replacing the IME's marked range on screen.
        restoredPrefix.current = v.length > el.value.length && v.endsWith(el.value) ? v.slice(0, v.length - el.value.length) : "";
      } else if (el.value !== v) {
        el.value = v;
        reveal();
      }
      paint(el.value);
      emit();
    };
    apply(props.draft.peek());
    return props.draft.subscribe(apply);
  }, [props.draft]);

  useEffect(() => {
    const onSel = () => { if (document.activeElement === ta.current) { emit(); reveal(); } };
    document.addEventListener("selectionchange", onSel);
    // Rotation and a shrinking editor can hide the caret without moving
    // the selection or firing a scroll event (notably in WebKit).
    const resize = new ResizeObserver(reveal);
    if (ta.current) resize.observe(ta.current);
    return () => {
      document.removeEventListener("selectionchange", onSel);
      resize.disconnect();
    };
  }, []);

  props.api.current ??= {
    get el() { return ta.current; },
    focus() { ta.current?.focus({ preventScroll: true }); },
    replaceRange(start: number, end: number, text: string, caretAdvance = 0) {
      const el = ta.current;
      if (!el || st.current.composing) return false;
      if (document.activeElement !== el) el.focus({ preventScroll: true });
      el.setSelectionRange(start, end);
      // Undoable native edit; it fires `input` like typing does.
      let ok = false;
      try { ok = document.execCommand("insertText", false, text); } catch { ok = false; }
      if (!ok || el.value.slice(start, start + text.length) !== text) {
        el.setRangeText(text, start, end, "end");
        onInput();
      }
      const caret = start + text.length + caretAdvance;
      el.setSelectionRange(caret, caret);
      emit();
      reveal();
      return true;
    },
    state,
    repaint() {
      st.current.painted = null;
      if (ta.current) paint(ta.current.value);
    },
  };

  const onInput = () => {
    const el = ta.current;
    if (!el) return;
    if (!live.current.onText(restoredPrefix.current + el.value) && !st.current.composing) {
      el.value = live.current.draft.peek();
    }
    paint(el.value);
    // Typing at the end pins the end now (not a frame later); reveal() handles the rest.
    if (el.selectionEnd === el.value.length && el.scrollHeight > el.clientHeight && !st.current.touching) {
      const before = el.scrollTop;
      el.scrollTop = el.scrollHeight;
      if (el.scrollTop !== before) st.current.selfScroll = true;
    }
    emit();
    reveal();
  };

  const onScroll = () => {
    const el = ta.current;
    if (!el) return;
    if (mirror.current) mirror.current.scrollTop = el.scrollTop;
    if (st.current.selfScroll) { st.current.selfScroll = false; return; }
    // Only finger-driven scrolls (drag + momentum) are manual; WebKit's own caret scrolls are not.
    const now = performance.now();
    if (st.current.touching || now - st.current.lastTouchEnd < 1200) st.current.lastUserScroll = now;
    // WebKit revealed the caret itself (before our growth settled): keep it fully visible.
    else reveal();
  };

  return (
    <div class={`composer-grow${props.hidden ? " hidden" : ""}`} ref={grow}>
      <div class="composer-mirror" ref={mirror} aria-hidden="true" />
      <textarea
        ref={ta}
        rows={1}
        placeholder={props.placeholder}
        aria-label="Message Exocortex"
        enterkeyhint="enter"
        autoCapitalize="sentences"
        autoComplete="off"
        onInput={onInput}
        onScroll={onScroll}
        onKeyDown={(e) => {
          // Hardware keyboards (iPad, dev): ⌘/Ctrl+Return submits. Return alone is a newline.
          if (e.key !== "Enter" || !(e.metaKey || e.ctrlKey)) return;
          e.preventDefault();
          // A held key must not resubmit a just-restored draft. Some
          // keyboards report the final IME keydown outside composition.
          if (!e.repeat && !e.isComposing && e.keyCode !== 229) live.current.onSubmitShortcut?.();
        }}
        onCompositionStart={() => { st.current.composing = true; emit(); }}
        onCompositionEnd={(e) => {
          st.current.composing = false;
          if (restoredPrefix.current) {
            e.currentTarget.setRangeText(restoredPrefix.current, 0, 0, "preserve");
            restoredPrefix.current = "";
          }
          onInput();
        }}
        onTouchStart={() => { st.current.touching = true; }}
        onTouchEnd={() => { st.current.touching = false; st.current.lastTouchEnd = performance.now(); }}
        onTouchCancel={() => { st.current.touching = false; st.current.lastTouchEnd = performance.now(); }}
        onPaste={(e) => live.current.onPaste?.(e)}
        onFocus={() => { live.current.onFocusChange(true); emit(); }}
        onBlur={() => { live.current.onFocusChange(false); emit(); }}
      />
    </div>
  );
}
