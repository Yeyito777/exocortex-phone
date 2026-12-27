/**
 * Find in chat (PAR-331, PAR-339): searches the loaded transcript (debounced
 * 180 ms, case- and diacritic-insensitive, ≤500 results). Each preview starts
 * 80 characters before the match (≤350 characters) under its role label.
 * Tapping a result closes the sheet, scrolls to the message and pauses
 * following. "Load all & search" pages in the rest of the history first.
 */
import { isFoldedView } from "../../state/view";
import { useEffect, useMemo, useState } from "preact/hooks";
import { effect } from "@preact/signals";
import type { App } from "../../state/app";
import type { Msg } from "../../state/transcript/model";
import type { TranscriptStore } from "../../state/transcripts";
import { useApp } from "../context";
import { openSheet } from "../overlay/overlay";
import { transcriptControl } from "./control";
import { isHiddenMsg } from "./messages";
import { msgPlainText, roleLabel, type PlainTextEnv } from "./plaintext";
import { disclosureSet, toggleExpanded } from "./expansion";
import { notificationLabel, ownSubagentIds, planChat, planFold } from "./fold";
import "./search.css";

export const SEARCH_DEBOUNCE_MS = 180;
export const SEARCH_MAX_RESULTS = 500;
const PREVIEW_BEFORE = 80;
const PREVIEW_MAX = 350;

/** Fold whole strings in the engine. Treat final sigma like the medial form
 * so a standalone query also matches the middle of a Greek word. */
export function fold(text: string): string {
  const lower = text.toLowerCase();
  return /[^\x00-\x7f]/.test(lower) ? lower.normalize("NFD").replace(/\p{M}/gu, "").replaceAll("ς", "σ") : lower;
}

/** Hits are visited in order. Skip ASCII runs and track only the shift
 * caused by earlier Unicode characters, without a per-character table.
 * A partial match inside a decomposed syllable highlights its source. */
function originalOffsets(text: string) {
  const nonAscii = /[^\x00-\x7f]/gu;
  let item = nonAscii.exec(text);
  let shift = 0;
  return (at: number, end = false) => {
    while (item) {
      const start = item.index + shift;
      if (at < start) break;
      const length = fold(item[0]).length;
      if (at < start + length) return item.index + (end && at > start ? item[0].length : 0);
      shift += length - item[0].length;
      item = nonAscii.exec(text);
    }
    return at - shift;
  };
}

export interface SearchHit {
  key: string;
  role: string;
  preview: string;
  /** Match range inside `preview`. */
  start: number;
  end: number;
}

export function searchMessages(msgs: readonly Msg[], query: string, env: PlainTextEnv, max = SEARCH_MAX_RESULTS): SearchHit[] {
  const q = fold(query.trim());
  if (!q) return [];
  const hits: SearchHit[] = [];
  for (const m of msgs) {
    if (isHiddenMsg(m)) continue;
    const text = msgPlainText(m, env);
    if (!text) continue;
    const folded = fold(text);
    const first = folded.indexOf(q);
    if (first < 0) continue;
    const offset = originalOffsets(text);
    for (let at = first; at >= 0; at = folded.indexOf(q, at + q.length)) {
      const s = offset(at);
      const e = offset(at + q.length, true);
      let from = Math.max(0, s - PREVIEW_BEFORE);
      let to = Math.min(text.length, from + PREVIEW_MAX);
      // Keep the preview and its ellipses on code point boundaries.
      if (/[\udc00-\udfff]/.test(text.charAt(from))) from++;
      if (/[\udc00-\udfff]/.test(text.charAt(to))) to--;
      const raw = text.slice(from, to);
      const lead = from > 0 ? "…" : "";
      const preview = `${lead}${raw.replace(/\s+/g, " ")}${to < text.length ? "…" : ""}`;
      // Whitespace collapsing shifts offsets: recompute the match inside the collapsed preview.
      const before = `${lead}${text.slice(from, s).replace(/\s+/g, " ")}`;
      const matchLen = text.slice(s, Math.min(e, to)).replace(/\s+/g, " ").length;
      hits.push({ key: m.key, role: roleLabel(m), preview, start: before.length, end: Math.min(preview.length, before.length + matchLen) });
      if (hits.length >= max) return hits;
    }
  }
  return hits;
}

/**
 * Open what a hit is folded inside (its turn's work or the notification), so
 * revealing it shows the match (TUI `/` does the same).
 */
export function openFoldedHit(app: App, store: TranscriptStore, key: string, query: string): void {
  const view = app.viewOf(store.convId);
  if (!isFoldedView(view)) return;
  const s = store.current;
  const msgs = [...s.messages, ...s.tail];
  const msg = msgs.find((m) => m.key === key);
  if (!msg) return;
  // A hit in quiet work the chat folds away: the Messages view shows it (then its fold opens as there).
  if (view === "chat" && planChat(msgs, false, !s.window.hasOlder).hidden.has(key)) app.setView("messages");
  const settings = app.settings.value.peek();
  // A top-level conversation's own subagents' messages fold like notifications (Transcript).
  const subagents = ownSubagentIds(store.convId, app.sidebar.conversations.peek());
  const ownSubagent = subagents ? (id: string) => subagents.has(id) : undefined;
  if ((settings.foldStyle ?? "gutter") === "gutter") {
    // Gutter style: open the folded stretch holding the hit (a reply's own words already show).
    const toggledNow = disclosureSet(store.convId).peek();
    const plan = planFold(msgs, null, (k) => toggledNow.has(k), "gutter", settings.foldMarks !== false, undefined, ownSubagent);
    const entry = plan.gutter.get(key);
    if (!entry || entry.open) return;
    const own = msg.kind === "assistant" ? plan.byKey.get(key) : null;
    if (entry.role !== "host" || (msg.kind === "assistant" && own?.hidden?.size && hiddenHas(app, msg, own.hidden, query))) toggleExpanded(store.convId, entry.group);
    return;
  }
  // A hit inside a closed run of background turns opens the run first.
  const run = planFold(msgs, null, (k) => disclosureSet(store.convId).peek().has(k), "rows", true, undefined, ownSubagent).runs.get(key);
  if (run && !run.open) toggleExpanded(store.convId, run.run);
  const toggled = disclosureSet(store.convId).peek();
  if (msg.kind === "user" || msg.kind === "system") {
    // Notifications and informational notices open with their turn.
    const merged = planFold(msgs, null, (k) => toggled.has(k), "rows", true, undefined, ownSubagent).merged.get(key);
    if (merged) { if (!merged.open) toggleExpanded(store.convId, merged.turn); return; }
    if (msg.kind === "user" && notificationLabel(msg, ownSubagent) && !toggled.has(msg.key)) toggleExpanded(store.convId, msg.key);
    return;
  }
  if (msg.kind !== "assistant") return;
  const plan = planFold(msgs, null, (turn) => toggled.has(turn), "rows", true, undefined, ownSubagent).byKey.get(key);
  if (!plan?.hidden?.size || plan.open) return;
  if (hiddenHas(app, msg, plan.hidden, query)) toggleExpanded(store.convId, plan.turn);
}

function hiddenHas(app: App, msg: Extract<Msg, { kind: "assistant" }>, hidden: ReadonlySet<number>, query: string): boolean {
  // Match the text Find indexed, including tool details derived from input.
  const text = msgPlainText({ ...msg, blocks: msg.blocks.filter((_, i) => hidden.has(i)) }, {
    tools: app.daemon.tools.peek(), styles: app.daemon.externalStyles.peek(),
  });
  const q = fold(query.trim());
  return !!q && fold(text).includes(q);
}

export function openFindInChat(app: App, store: TranscriptStore): void {
  const current = () => app.ui.page.value === "chat" && app.ui.openConvId.value === store.convId;
  if (!current()) return; // the lazy chunk may have arrived after navigation
  const dismiss = openSheet((close) => <FindSheet store={store} onPick={(key, query) => {
    close();
    if (!current()) return;
    openFoldedHit(app, store, key, query);
    const revision = app.ui.navigationRevision;
    setTimeout(() => {
      if (revision === app.ui.navigationRevision && current()) transcriptControl(store.convId)?.reveal(key);
    }, 240);
  }} />, { title: "Find in chat", tall: true, onClose: () => stop() });
  // A notification tap can change chats without leaving the chat page.
  const stop = effect(() => { if (!current()) dismiss(); });
}

/** Page in all older history (bounded), resolving when done. */
export async function loadAllHistory(app: App, store: TranscriptStore, maxPages = 60): Promise<void> {
  const revision = app.ui.navigationRevision;
  for (let i = 0; i < maxPages; i++) {
    if (revision !== app.ui.navigationRevision || app.ui.openConvId.peek() !== store.convId) return;
    const w = store.current.window;
    if (!w.hasOlder || (w.startIndex <= 0 && w.startBlockIndex <= 0)) return;
    app.loadOlder(store.convId);
    if (!store.loadingOlder.peek()) return;
    await new Promise<void>((resolve) => {
      const off = store.loadingOlder.subscribe((l) => { if (!l) { queueMicrotask(() => off()); resolve(); } });
    });
    // A long reply can span pages within one entry. Both coordinates
    // must stand still for a page to have made no progress.
    const next = store.current.window;
    if (store.olderError.peek() || (next.startIndex === w.startIndex && next.startBlockIndex === w.startBlockIndex)) return;
  }
}

function FindSheet({ store, onPick }: { store: TranscriptStore; onPick(key: string, query: string): void }) {
  const app = useApp();
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [loadingAll, setLoadingAll] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(query), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [query]);
  const state = store.state.value!;
  // Folded history left the work out: search it too once it is in (the TUI's / fetches it first).
  useEffect(() => { void app.elided.fillAll(store.convId); }, [state.messages]);
  const hits = useMemo(() => searchMessages([...state.messages, ...state.tail], debounced, {
    tools: app.daemon.tools.peek(), styles: app.daemon.externalStyles.peek(), outputs: store.toolOutputs.peek(), withOutputs: false,
  }), [state.messages, state.tail, debounced]);
  const hasOlder = state.window.hasOlder;
  const loadAll = async () => {
    setLoadingAll(true);
    try { await loadAllHistory(app, store); } finally { setLoadingAll(false); }
  };
  return (
    <div class="find">
      <div class="find-controls">
        <div class="find-bar">
          <input class="find-input" type="search" placeholder="Search this conversation" aria-label="Search this conversation" value={query} autoFocus enterKeyHint="search"
            onInput={(e) => setQuery((e.target as HTMLInputElement).value)} />
          <span class="meta find-count" aria-live="polite">{debounced.trim() ? `${hits.length >= SEARCH_MAX_RESULTS ? "500+" : hits.length} result${hits.length === 1 ? "" : "s"}` : ""}</span>
        </div>
        {hasOlder && (
          <div class="find-note meta">
            <span>Search covers loaded history. Load earlier messages to search further.</span>
            <button class="btn secondary" disabled={loadingAll} onClick={() => void loadAll()}>{loadingAll ? "Loading…" : "Load all & search"}</button>
          </div>
        )}
      </div>
      <div class="find-results">
        {hits.map((h) => (
          <button class="find-hit" key={`${h.key}:${h.start}:${h.preview.length}`} onClick={() => { app.haptic("selection"); onPick(h.key, debounced); }}>
            <span class="eyebrow find-role">{h.role}</span>
            <span class="find-preview">{h.preview.slice(0, h.start)}<mark>{h.preview.slice(h.start, h.end)}</mark>{h.preview.slice(h.end)}</span>
          </button>
        ))}
        {debounced.trim() && !hits.length && <div class="find-empty meta">No matches in the loaded history.</div>}
      </div>
    </div>
  );
}
