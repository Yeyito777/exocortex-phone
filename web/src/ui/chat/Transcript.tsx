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
 * - jump-to-latest stops momentum and pins to the tail at once.
 *
 * Virtualisation (PAR-341): only a window of rows (≈ 2.5 viewports either
 * side of the visible area) is mounted; the rest is a top padding and a bottom
 * spacer sized from measured heights or estimates. Writing scrollTop during a
 * gesture or momentum would stop iOS momentum, so any shift above the anchor
 * (rows mounted/unmounted above it, older pages prepended, images growing) is
 * absorbed by adjusting the top padding instead ("drift"). When scrolling is
 * idle the drift is normalised (padding back to its estimate, scrollTop moved
 * by the same amount): the visible text never moves.
 *
 * While older pages remain, RUNWAY of empty space lies above the first loaded
 * row. Pages land in it without a scrollTop write, so a reader who swipes up
 * faster than they load keeps going. Without it the shift had nothing to be
 * absorbed into at the top, and every swipe stopped there until he let go.
 * At rest in the empty space (a hard fling, a tap on the status bar) the first
 * row comes back to the middle of the view.
 */
import { DEBUG, dlog } from "../../util/debug";
import { computed, useComputed, type ReadonlySignal } from "@preact/signals";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { ownerRelayedText, type MessageMetadata, type QueuedMessageInfo } from "../../daemon/types";
import { identityBase, nextKey, type Msg, type PendingAI, type SystemMsg, type TranscriptState, type UserMsg } from "../../state/transcript/model";
import type { FailedSend } from "../../state/app";
import type { TranscriptStore } from "../../state/transcripts";
import { useApp } from "../context";
import { IconArrowDown } from "../icons";
import { estimateRowHeight, spacerSum } from "./estimate";
import { chatDayLabel, footerMetadata, isTerminalNotice, segmentMetadata } from "./metadata";
import { isHiddenMsg, MessageRow, pendingAsMsg } from "./messages";
import { useLocalDay } from "../time";
import { orderQueued, QueuedRow } from "../turns/QueuedRow";
import { onlyDismisses, onTranscriptClick, onTranscriptCopy } from "./interactions";
import { registerTranscriptControl } from "./control";
import { openFileLink } from "./filelinks";
import { closeFoldsOnShowAll, disclosureSet, loadDisclosures } from "./expansion";
import { useSwipeReply } from "./swipe-reply";
import { queuedReplyTarget, takesReply } from "../../state/chat-reply";
import { chatReactions, chatTurnMetadata, isReaction, isAgentMessage, isSentMessage, ownerRelay, reactionFor, notificationLabel, ownSubagentIds, liveFoldShape, planFold, sameFold, sameGutter, sameRun, type GutterEntry, type AssistantFold, type LiveFold, type MergedFold, type OwnSubagent, type RunFold } from "./fold";
import { isFoldedView } from "../../state/view";
import { ChatDayRow } from "./sent";
import { chatDisplayOrder, mergeTail, ownerSentAt, splitWaitingSends } from "./chat-order";
import { groupDay, messageGroups, type GroupItem, type GroupPlace, type RowGroup } from "./groups";
import { textScale } from "../a11y/textsize";
import "./transcript.css";

/** Follow resumes within 12 pt of the tail (PAR-167). */
const FOLLOW_SLACK = 12;
/** Jump to latest appears beyond 120 pt (PAR-169). */
const JUMP_THRESHOLD = 120;
/** Rows mounted beyond the viewport, in viewports, on each side (grow at 1.5, shrink past 3). */
const MOUNT_AHEAD = 1.5;
const UNMOUNT_BEYOND = 3;
const ROW_GAP = 14;
const NO_QUEUE: QueuedMessageInfo[] = [];
const IDLE_MS = 140;
/** Empty space above the first row while older pages remain: what swipes without a pause can use up. */
const RUNWAY = 20_000;
/** Older pages are asked for this many viewports before the first loaded row. */
const LOAD_AHEAD = 3;

/**
 * Re-render at most once per animation frame for a fast-changing signal, and
 * not at all while `paused` (offscreen / mid-swipe): one update on resume.
 */
function useStreamFrames(store: TranscriptStore, paused: ReadonlySignal<boolean>, hidden: boolean) {
  const [, update] = useState(0);
  useEffect(() => {
    // Chat only shows a clock. A new turn, a send or completion comes through
    // the structural signals below. No frame requests for invisible tokens.
    if (hidden) return;
    let raf = 0;
    const schedule = () => {
      if (raf || paused.peek()) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        if (!paused.peek()) update((n) => n + 1);
      });
    };
    const unsub = store.pending.subscribe(schedule);
    const unsubPaused = paused.subscribe((p) => { if (!p) schedule(); });
    return () => { unsub(); unsubPaused(); if (raf) cancelAnimationFrame(raf); };
  }, [store, paused, hidden]);
}

interface Row {
  msg: Msg;
  meta: MessageMetadata | null;
  fold: AssistantFold | null;
  /** A folded notification (one line). */
  folded: boolean;
  /** Its place in a run of background turns. */
  run: RunFold | null;
  /** A notification folded into its turn's work row (shown only while the turn is open). */
  merged: MergedFold | null;
  /** Its place in a fold group (gutter style). */
  gutter: GutterEntry | null;
  /** A user message's notification label, or null for a prompt. */
  note: string | null;
  /** The chat view folds it away: quiet work (planChat). A reaction entry, in every view (its chip is under his message). */
  chatHidden: boolean;
  /** The agent's reaction to this message of his: a chip under it. */
  reaction?: string | null;
}

function buildRows(messages: readonly Msg[], tail: readonly Msg[], pendingFollows: boolean, folds: ReadonlyMap<string, AssistantFold> | null, runs: ReadonlyMap<string, RunFold>, merged: ReadonlyMap<string, MergedFold>, gutter: ReadonlyMap<string, GutterEntry>, isOpen: (key: string) => boolean, ownSubagent: OwnSubagent | undefined, chatHidden: ReadonlySet<string>, chat = false): Row[] {
  const all = tail.length ? [...messages, ...tail] : messages;
  const metas = footerMetadata(all, pendingFollows && !tail.length);
  // Folded work that shows nothing (a turn a notice split, its first part all folded) leaves no lone footer.
  const shows = (m: Msg) => {
    if (m.kind !== "assistant") return true;
    const f = folds?.get(m.key);
    return !f?.hidden || !!f.summary || m.blocks.some((_, bi) => !f.hidden!.has(bi));
  };
  const footerShows = (i: number) => {
    for (let j = i; j >= 0 && all[j]!.kind === "assistant"; j--) if (shows(all[j]!)) return true;
    return false;
  };
  const reactions = chatReactions(all);
  return all.map((msg, i) => {
    const note = msg.kind === "user" && !msg.metadata?.system ? notificationLabel(msg, ownSubagent, chat) : null;
    const reaction = reactionFor(msg, reactions);
    return {
      msg,
      // The chat counts a reply's time from his oldest message it answers (TUI chatTurnMetadata).
      meta: metas.has(i) && (!folds || footerShows(i)) ? (chat ? chatTurnMetadata(all, i, metas.get(i)!) : metas.get(i)!) : null,
      fold: folds?.get(msg.key) ?? null,
      folded: !!folds && note !== null && !isOpen(msg.key),
      run: runs.get(msg.key) ?? null,
      merged: merged.get(msg.key) ?? null,
      gutter: gutter.get(msg.key) ?? null,
      note,
      chatHidden: chatHidden.has(msg.key) || isReaction(msg),
      ...(reaction ? { reaction } : {}),
    };
  });
}

type MergedMap = ReadonlyMap<string, MergedFold>;
const NO_MERGED: MergedMap = new Map();

/** Merged-notification entries keep their object while unchanged (memoised rows). */
/** Gutter entries keep their object while unchanged (memoised rows); `onChange` gets keys whose entry changed. */
function useStableGutter(next: ReadonlyMap<string, GutterEntry> | null, onChange: (keys: string[]) => void): ReadonlyMap<string, GutterEntry> {
  const prev = useRef<{ next: ReadonlyMap<string, GutterEntry> | null; out: Map<string, GutterEntry> }>({ next: null, out: new Map() });
  if (prev.current.next === next) return prev.current.out;
  const old = prev.current.out;
  const out = new Map<string, GutterEntry>();
  const changed: string[] = [];
  for (const [key, entry] of next ?? []) {
    const before = old.get(key);
    const kept = before && sameGutter(before, entry) ? before : entry;
    if (kept !== before) changed.push(key);
    out.set(key, kept);
  }
  for (const key of old.keys()) if (!out.has(key)) changed.push(key);
  prev.current = { next, out: changed.length ? out : old };
  if (changed.length) onChange(changed);
  return prev.current.out;
}

function useStableMerged(next: MergedMap | null): MergedMap {
  const prev = useRef<{ next: MergedMap | null; out: MergedMap }>({ next: null, out: NO_MERGED });
  if (prev.current.next === next) return prev.current.out;
  const old = prev.current.out;
  const out = new Map<string, MergedFold>();
  let same = old.size === (next?.size ?? 0);
  for (const [key, entry] of next ?? []) {
    const before = old.get(key);
    const kept = before && before.turn === entry.turn && before.open === entry.open && before.lead === entry.lead ? before : entry;
    if (kept !== before) same = false;
    out.set(key, kept);
  }
  prev.current = { next, out: same ? old : out };
  return prev.current.out;
}

/**
 * Folded history hides queued notifications too: only prompts wait at the bottom
 * (the owner's own, typed or relayed, and a parent conversation's), not a
 * top-level conversation's own subagents' messages.
 */
function ownQueued(q: QueuedMessageInfo, ownSubagent: OwnSubagent | undefined): boolean {
  if (q.automation?.kind === "exo_send") return !(q.automation.sourceId && ownSubagent?.(q.automation.sourceId));
  return ownerWords(q);
}

/** His own words, typed or relayed: all the chat view shows of the queue, as sent. */
function ownerWords(q: QueuedMessageInfo): boolean {
  return !q.automation || ownerRelayedText(q.text, { automation: q.automation }) !== null;
}

const NO_HIDDEN: ReadonlySet<string> = new Set();

/** A run of background turns hides every member but its row while closed. */
function runHidden(run: RunFold | null): boolean {
  return !!run && !run.open && run.header === null;
}

/** Whether a row draws anything in the chat view (hidden quiet work, closed folds and wholly folded work don't). */
function rowShows(r: Row): boolean {
  if (r.chatHidden || runHidden(r.run) || (r.merged && !r.merged.open) || (r.gutter && !r.gutter.open && r.gutter.role !== "host")) return false;
  const m = r.msg;
  if (isHiddenMsg(m)) return false;
  if (m.kind === "assistant" && r.fold?.hidden) {
    const hidden = r.fold.hidden;
    return !!r.fold.summary || (!!r.meta && !r.fold.metaHidden) || m.blocks.some((b, i) => !hidden.has(i) && ((b.type !== "text" && b.type !== "thinking") || !!b.text.trim()));
  }
  return true;
}

/** Mirror MessageRow's zero-height cases, keeping toggle hosts and image strips. */
function mountRow(r: Row): boolean {
  const m = r.msg;
  if (r.chatHidden || isHiddenMsg(m)) return false;
  if (isSentMessage(m) || isAgentMessage(m)) return true;
  if (r.gutter && !r.gutter.open) return r.gutter.role !== "hidden";
  if (r.run && !r.run.open) return r.run.header !== null;
  if (r.merged && !r.merged.open && !(r.run?.open && r.run.header !== null)) return false;
  const hidden = r.fold?.hidden;
  if (m.kind === "assistant" && hidden && !r.fold?.summary && (!r.meta || r.fold?.metaHidden)) {
    return hidden.size < m.blocks.length || m.blocks.some((b) => b.type === "tool_result" && b.images?.length);
  }
  return true;
}

/** When a row's message happened, for its day row: a reply's finish, a message's start, a live notice's arrival. */
function rowTime(m: Msg): number | null {
  if (m.kind === "assistant") return m.metadata?.endedAt ?? m.metadata?.startedAt ?? null;
  // His message: when he sent it (queued), not when the turn took it (Exocortex f4f3d018).
  if (m.kind === "user") return ownerSentAt(m);
  if (m.kind === "system") return m.metadata?.startedAt ?? m.at ?? null;
  return null;
}

/**
 * The chat view's day dividers (F3, Discord's): one before the first shown
 * message of each local day (a day of only quiet work gets none), the full
 * date (`December 10, 2026`). Returns the rows with them in, and the day of
 * the last shown one.
 */
/**
 * `startUnknown`: older pages are still to come, so where the oldest loaded
 * message's day starts isn't known yet; it gets no day row (one there would
 * climb as pages came in; TUI c94b2481).
 */
function withDayRows(rows: readonly Row[], now: number, startUnknown = false): { rows: Row[]; lastDay: string | null } {
  const out: Row[] = [];
  let day: string | null = null;
  let first = true;
  for (const r of rows) {
    const t = rowShows(r) ? rowTime(r.msg) : null;
    if (t !== null) {
      const key = groupDay(t);
      if (key !== day) {
        const skip = first && startUnknown;
        day = key;
        first = false;
        if (!skip) out.push({ msg: { kind: "system", key: `day:${key}`, text: chatDayLabel(t), day: true }, meta: null, fold: null, folded: false, run: null, merged: null, gutter: null, note: null, chatHidden: false });
      }
    }
    out.push(r);
  }
  return { rows: out, lastDay: day };
}

/**
 * His refused chat sends (F8) as rows where he sent them: before the first
 * row that came after, so a reply landing later and his next messages go
 * below, and the bubble never floats to the bottom.
 */
function withFailedSends(rows: Row[], failed: readonly (FailedSend & { sending?: true })[]): Row[] {
  if (!failed.length) return rows;
  const out = [...rows];
  for (const f of [...failed].sort((a, b) => a.at - b.at)) {
    let at = out.length;
    for (let i = 0; i < out.length; i++) {
      const t = rowTime(out[i]!.msg);
      if (t !== null && t > f.at && !out[i]!.msg.key.startsWith("f:")) { at = i; break; }
    }
    const msg: UserMsg = { kind: "user", key: `f:${f.id}`, text: f.text, ...(f.images?.length ? { images: f.images } : {}), metadata: { startedAt: f.at, ...(f.replyTo ? { replyTo: f.replyTo } : {}) } as MessageMetadata, failed: { id: f.id, convId: f.convId, reason: f.reason, restored: f.restored, ...(f.unconfirmed ? { unconfirmed: f.unconfirmed } : {}), ...(f.sending ? { sending: true } : {}) } };
    out.splice(at, 0, { msg, meta: null, fold: null, folded: false, run: null, merged: null, gutter: null, note: null, chatHidden: false });
  }
  return out;
}

/** A row's part in the chat's message groups (groups.ts): his plain bubbles and the agent's replies and sent messages join; other shown rows end a group. */
function groupItem(r: Row): GroupItem {
  const key = r.msg.key;
  const m = r.msg;
  // His relayed Discord/WhatsApp message ends a group even where the chat folds it away: the agent's
  // messages before and after it answer different things (TUI, his Dec 10 'OK' between two sends).
  if (m.kind === "user" && !m.failed && ownerRelay(m)) return { key, side: "break" };
  if (!rowShows(r)) return { key, side: "skip" };
  if (m.kind === "user") {
    // A bubble with a status or provenance line under it (a relay, a failed or held send) stands alone.
    const plain = !m.failed && !m.metadata?.system && !r.note && !m.automation && !ownerRelay(m);
    return plain ? { key, side: "owner", at: rowTime(m), quote: !!m.metadata?.replyTo } : { key, side: "break" };
  }
  if (isSentMessage(m)) return { key, side: "agent", at: rowTime(m), quote: !!(m as SystemMsg).metadata?.sent?.replyTo };
  if (m.kind === "assistant" && !r.fold?.summary) return { key, side: "agent", at: rowTime(m), quote: false };
  return { key, side: "break" };
}

/** Where a row sits in its group, as one value for the memoised row. */
function groupPlace(g: GroupPlace | undefined): RowGroup {
  if (!g || (g.first && g.last)) return null;
  return g.first ? "first" : g.last ? "last" : "mid";
}

/** A message to him (a reply, a sent message, an error), for the new-message cue (F2). */
function toOwner(r: Row): boolean {
  if (!rowShows(r)) return false;
  return (r.msg.kind === "assistant" && !!r.meta) || isSentMessage(r.msg) || isTerminalNotice(r.msg);
}

/** A message's identity across re-keying (history keys renumber as pages arrive). */
function ownerIdent(m: Msg): string {
  if (m.kind === "system") return `s:${m.metadata?.startedAt ?? ""}:${m.text.slice(0, 80)}`;
  return `${m.kind}:${m.kind === "instructions" ? m.key : m.metadata?.startedAt ?? m.key}`;
}

/** Run plans keep their object while unchanged (memoised rows); `onChange` gets keys whose run changed. */
function useStableRuns(next: ReadonlyMap<string, RunFold> | null, onChange: (keys: string[]) => void): ReadonlyMap<string, RunFold> {
  const prev = useRef<{ next: ReadonlyMap<string, RunFold> | null; out: Map<string, RunFold> }>({ next: null, out: new Map() });
  if (prev.current.next === next) return prev.current.out;
  const old = prev.current.out;
  const out = new Map<string, RunFold>();
  const changed: string[] = [];
  for (const [key, run] of next ?? []) {
    const before = old.get(key);
    out.set(key, before && sameRun(before, run) ? before : run);
    if (!before || !sameRun(before, run)) changed.push(key);
  }
  for (const key of old.keys()) if (!out.has(key)) changed.push(key);
  const same = !changed.length && out.size === old.size;
  prev.current = { next, out: same ? old : out };
  if (changed.length) onChange(changed);
  return prev.current.out;
}

interface StableFolds {
  byKey: Map<string, AssistantFold> | null;
  live: LiveFold | null;
}

/**
 * Fold plans keep their object while unchanged so memoised rows do not
 * re-render on every streaming frame. `onChange` gets the keys whose plan
 * changed (their measured heights no longer hold).
 */
function useStableFolds(next: ReadonlyMap<string, AssistantFold> | null, live: LiveFold | null, onChange: (keys: string[]) => void): StableFolds {
  const prev = useRef<{ next: ReadonlyMap<string, AssistantFold> | null; live: LiveFold | null; out: StableFolds }>({ next: null, live: null, out: { byKey: null, live: null } });
  if (prev.current.next === next && prev.current.live === live) return prev.current.out;
  const old = prev.current.out;
  let byKey: Map<string, AssistantFold> | null = null;
  const changed: string[] = [];
  if (next) {
    byKey = new Map();
    let same = !!old.byKey && old.byKey.size === next.size;
    for (const [key, fold] of next) {
      const before = old.byKey?.get(key);
      const kept = before && sameFold(before, fold) ? before : fold;
      if (kept !== before) { same = false; if (before) changed.push(key); }
      byKey.set(key, kept);
    }
    if (same) byKey = old.byKey;
  }
  const stableLive = old.live && sameFold(old.live, live) ? old.live : live;
  const out = byKey === old.byKey && stableLive === old.live ? old : { byKey, live: stableLive };
  prev.current = { next, live, out };
  if (changed.length) onChange(changed);
  return out;
}

interface Win {
  /** Key of the first mounted row (null = from the start). */
  lo: string | null;
  /** Key of the first row after the mounted window (null = through the end). */
  hi: string | null;
}

/** The live turn of a chat shown from the cache while it streams: empty until the daemon's load brings its blocks. */
function cachedLiveTail(state: TranscriptState): PendingAI {
  const run = state.cachedRun;
  return {
    key: run?.key ?? "live:cached",
    blocks: [],
    metadata: { startedAt: run?.startedAt ?? 0, endedAt: null, model: run?.model ?? state.model ?? "", tokens: 0 },
    blockOffset: 0,
    committed: [],
    hydrated: true,
  };
}

export function Transcript({ store }: { store: TranscriptStore }) {
  const app = useApp();
  const liveState = store.state.value!;
  const preview = store.preview.value;
  const state = preview && app.viewOf(store.convId) === "chat" ? preview : liveState;
  const cold = !state.loaded && !state.fromCache && !state.messages.length && !state.tail.length && !state.pending && !state.cachedRun;
  // Only a structural change crosses this boundary. The body samples the
  // live blocks on animation frames and the clock listens for status changes.
  const previewing = state !== liveState;
  const body = useMemo(() => {
    if (cold) return <TranscriptStatus store={store} empty loaded={false} />;
    return <TranscriptBody key={previewing ? "preview" : "history"} store={store} state={state} previewing={previewing} />;
  }, [
    store, cold, previewing, state.messages, state.tail, state.window.hasOlder, state.loaded, state.fromCache, state.cachedRun,
    state.pending?.key, state.pending?.metadata.startedAt, state.pending?.metadata.workTimerStartedAt,
  ]);
  return <div class="transcript-wrap" inert={state !== liveState}>{body}</div>;
}

function TranscriptBody({ store, state, previewing }: { store: TranscriptStore; state: TranscriptState; previewing: boolean }) {
  const app = useApp();
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const vrows = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const anchor = useRef<{
    key: string;
    offset: number;
    line?: { range: Range; top: number; width: number };
    partial?: { start: number; height: number };
  } | null>(null);
  const positioned = useRef(false);
  const lastScrollAt = useRef(0);
  const lastTop = useRef(0);
  const placedHeight = useRef(0);
  const heights = useRef(new Map<string, number>());
  /** Top padding = estimated height of the rows above the window + drift. */
  const drift = useRef(0);
  const topPad = useRef(0);
  const [jump, setJump] = useState(false);
  const [placed, setPlaced] = useState(false);
  /** The view is past the first loaded row, in the runway. */
  const [beyond, setBeyond] = useState(false);
  const [, forceRender] = useState(0);
  // Captured once at mount: opening an unread chat lands on its latest response (PAR-105).
  const openedUnread = useRef(app.sidebar.conversations.peek().get(store.convId)?.unread ?? false);

  const view = useComputed(() => app.viewOf(store.convId)).value;
  const chat = view === "chat";
  const { messages, tail, loaded, fromCache, cachedRun } = state;
  const more = state.window.hasOlder;
  const paused = useMemo(() => computed(() => app.ui.page.value !== "chat" || app.ui.paging.value), []);
  // Chat never displays streaming blocks. Keep just the clock so the working
  // row doesn't collect results, join thinking fragments or fetch hidden work.
  const clock = useMemo(() => {
    const p = state.pending;
    return chat && p ? { ...p, blocks: [], committed: [] } : null;
  }, [state, chat]);
  const streamingNow = useComputed(() => !!app.sidebar.conversations.value.get(store.convId)?.streaming).value;
  const cachedLive = useMemo(() => (!loaded && (fromCache || previewing) && !state.pending && (streamingNow || (previewing && cachedRun)) ? cachedLiveTail(state) : null), [state, streamingNow]);
  const pending = (chat ? clock : store.pending.peek()) ?? cachedLive;
  const queued = useComputed(() => app.sidebar.queueByConv.value.get(store.convId) ?? NO_QUEUE).value;
  const loadingOlder = store.loadingOlder.value;
  const olderError = store.olderError.value;
  const scale = textScale(app.settings.value.value.textSize);

  // The view (state/view.ts): Chat and Messages fold finished turns and notifications; Chat also
  // folds quiet work away. Work and Detail wait folded for the work folded pages left out (App.showWork).
  const collapse = isFoldedView(view) || store.unfolding.value;
  const startsTranscript = !more;
  const foldStyle = app.settings.value.value.foldStyle ?? "gutter";
  const foldMarks = app.settings.value.value.foldMarks !== false;
  const toggled = disclosureSet(store.convId).value;
  const isOpen = (key: string) => toggled.has(key);
  // A top-level conversation's own subagents: their messages fold like notifications.
  // Keyed by the id list so a sidebar update that changes no parent keeps the plan.
  const subagentList = useComputed(() => {
    const ids = ownSubagentIds(store.convId, app.sidebar.conversations.value);
    return ids ? [...ids].sort().join(" ") : null;
  }).value;
  const ownSubagent = useMemo<OwnSubagent | undefined>(() => {
    if (subagentList === null) return undefined;
    const ids = new Set(subagentList ? subagentList.split(" ") : []);
    return (id) => ids.has(id);
  }, [subagentList]);
  const shape = useMemo(() => collapse && pending ? liveFoldShape(pending.blocks) : null, [collapse, pending?.blocks]);
  const plan = useMemo(
    // Notices that came in mid-stream (the tail) belong to the live turn: it stays planned as live.
    () => (collapse ? planFold(tail.length ? [...messages, ...tail] : messages, pending ? pending.blocks : null, isOpen, foldStyle, foldMarks, pending && (pending !== cachedLive || cachedRun) ? pending.metadata.startedAt : undefined, ownSubagent, chat ? { startsTranscript } : undefined) : null),
    [collapse, chat, startsTranscript, messages, tail, shape, pending?.metadata.startedAt, toggled, foldStyle, foldMarks, ownSubagent, cachedRun],
  );
  const folds = useStableFolds(plan?.byKey ?? null, plan?.live ?? null, (keys) => { for (const key of keys) heights.current.delete(key); });
  const lastCollapse = useRef(`${collapse}:${chat}`);
  if (lastCollapse.current !== `${collapse}:${chat}`) { lastCollapse.current = `${collapse}:${chat}`; heights.current.clear(); }
  const runs = useStableRuns(plan?.runs ?? null, (keys) => { for (const key of keys) heights.current.delete(key); });
  const merged = useStableMerged(plan?.merged ?? null);
  const gutter = useStableGutter(plan?.gutter ?? null, (keys) => { for (const key of keys) heights.current.delete(key); });
  const chatHidden = plan?.chatHidden ?? NO_HIDDEN;
  const today = useLocalDay();
  const allFailed = app.failedSends.value;
  const allHeld = app.heldSends.value;
  const kept = app.chatRecovery.rows.value;
  const failedHere = useMemo(() => (chat ? [
    ...allFailed.filter((f) => f.convId === store.convId),
    ...kept.filter((f) => !f.creation && f.convId === store.convId),
    ...allHeld.filter((h) => h.convId === store.convId).map((h): FailedSend & { sending: true } => ({ id: h.id, convId: h.convId, at: h.at, text: h.text, ...(h.images ? { images: h.images } : {}), ...(h.replyTo ? { replyTo: h.replyTo } : {}), reason: h.waitingFor, restored: false, sending: true })),
  ] : []), [chat, allFailed, allHeld, kept, store.convId]);
  // His plain queued bubbles at the bottom, as the chat shows them (sent, in order).
  const chatQueued = useMemo(() => (chat ? orderQueued(queued.filter(ownerWords)) : []), [chat, queued]);
  const queuedSinceAt = useMemo(() => chatQueued.length ? Math.min(...chatQueued.map((q) => q.createdAt)) : null, [chatQueued]);
  const days = useMemo(() => {
    const built = buildRows(messages, tail, !!pending, folds.byKey, runs, merged, gutter, isOpen, ownSubagent, chatHidden, chat);
    if (!chat) return { rows: built, lastDay: null, waiting: [] as readonly Row[] };
    // His messages where he sent them (chat-order.ts): moved up past folded work above the agent's later sends;
    // live, the agent's sends newer than his queued messages wait below their bubbles.
    const split = splitWaitingSends(chatDisplayOrder(built, rowShows), queuedSinceAt);
    // Likewise his own sends the daemon doesn't have yet, made after one that waits there.
    const after = (f: { at: number }) => queuedSinceAt !== null && f.at > queuedSinceAt;
    return {
      ...withDayRows(withFailedSends([...split.rows], failedHere.filter((f) => !after(f))), Date.now(), more),
      waiting: withFailedSends([...split.waiting], failedHere.filter(after)),
    };
  }, [more, messages, tail, !!pending, folds.byKey, runs, merged, gutter, toggled, ownSubagent, chatHidden, chat, today, failedHere, queuedSinceAt]);
  // Hidden members still participate in grouping (a folded relay breaks
  // a group), search and fold expansion. They need no placeholder DOM nodes.
  const rows = useMemo(() => days.rows.filter(mountRow), [days.rows]);
  // The bottom of the chat: his queued bubbles and the sends that wait for them, by time.
  const chatTail = useMemo(() => mergeTail(chatQueued, days.waiting), [chatQueued, days.waiting]);
  /** The rows the chat shows, the waiting sends last: for what counts as new, replies and swipes. */
  const shownRows = useMemo(() => (days.waiting.length ? [...rows, ...days.waiting] : rows), [rows, days.waiting]);
  const todayRow = chat && days.lastDay !== today && chatQueued.length > 0;
  // Message groups (Discord's): his bubbles stack, the agent's info line only on a group's last.
  const groups = useMemo(() => {
    if (!chat) return null;
    const items: GroupItem[] = days.rows.map(groupItem);
    if (todayRow) items.push({ key: "__today", side: "break" });
    for (const item of chatTail) {
      if ("row" in item) { items.push(groupItem(item.row)); continue; }
      const q = item.queued;
      items.push(q.automation ? { key: `q:${q.id}`, side: "break" } : { key: `q:${q.id}`, side: "owner", at: q.createdAt, quote: !!q.replyTo });
    }
    return messageGroups(items);
  }, [chat, days.rows, chatTail, todayRow, today]);
  // Swipe left on a bubble to reply to it (Exocortex docs/owner-chat.md "His replies").
  const rowsNow = useRef(shownRows);
  rowsNow.current = shownRows;
  const swipeable = useComputed(() => !!app.sidebar.conversations.value.get(store.convId)?.ownerChat).value;
  useSwipeReply(scroller, swipeable && !previewing, (key) => {
    if (key.startsWith("q:")) {
      const id = key.slice(2);
      const q = app.sidebar.queueByConv.peek().get(store.convId)?.find(item => item.id === id);
      if (!q) return;
      if (app.queueOps.isOptimistic(id)) { app.ui.toast("That message isn't sent yet.", "warning"); return; }
      const target = queuedReplyTarget(q);
      if (target) app.replyTo(store.convId, target);
      return;
    }
    if (key.startsWith("f:")) { app.ui.toast("That message isn't sent yet.", "warning"); return; }
    const msg = rowsNow.current.find((r) => r.msg.key === key)?.msg;
    if (msg && takesReply(msg)) app.replyTo(store.convId, msg);
  }, () => app.haptic("selection"));
  // A cached chat whose turn started after it was saved: no start to time the footer from.
  // The chat's working row has no metadata line (no tokens/s while a reply is on its way).
  const pendingMeta = useMemo(() => (pending && !chat && (pending !== cachedLive || cachedRun) ? segmentMetadata(messages, messages.length - 1, pending.metadata) : null), [pending?.metadata, messages, chat, cachedLive, cachedRun]);
  // Use the future history key only for Preact reconciliation, so a
  // completed fence or table keeps its actual scroll element. Recompute on
  // every history change (backfill can renumber pieces of the same turn).
  // The model and data-key keep their distinct live namespace.
  const pendingRow = useMemo(() => pending && !chat ? {
    live: pending.key,
    done: nextKey(messages, identityBase("assistant", pending.metadata.startedAt, undefined)),
  } : null, [messages, chat, pending?.key, pending?.metadata.startedAt]);
  const previousPending = useRef(pendingRow);
  const pendingMsg = useMemo(() => pending && pendingAsMsg(pending), [pending]);
  // The chat shows nothing of a quiet live turn; the sidebar's busy marker and the header cover it.
  // His own message queued on it shows the Working row at once, timed from his oldest queued message,
  // the work still hidden (TUI 4b634f33); automated queued input doesn't.
  const queuedSince = chat && folds.live?.chat === "quiet" ? queuedSinceAt : null;
  const liveFold = useMemo(() => {
    if (!folds.live || !chat || !pending) return folds.live;
    if (queuedSince !== null) return { ...folds.live, chat: "owner" as const, since: queuedSince };
    if (folds.live.chat !== "owner") return folds.live;
    const all = tail.length ? [...messages, ...tail] : messages;
    return { ...folds.live, since: chatTurnMetadata(all, all.length, pending.metadata).startedAt };
  }, [folds.live, queuedSince, chat, messages, tail, clock, cachedLive]);
  const showPending = !!pending && liveFold?.chat !== "quiet";
  // Window boundaries may fold away. Map each to the same position
  // between its visible neighbours so opening/closing folds keeps the pin.
  const indexByKey = useMemo(() => {
    const index = new Map<string, number>();
    let visible = 0;
    for (const r of days.rows) {
      index.set(r.msg.key, visible);
      if (r === rows[visible]) visible++;
    }
    return index;
  }, [days.rows, rows]);
  // Messages to him he hasn't been at the bottom for (F2): what was there when it opened counts as seen.
  const seenOwner = useRef<Set<string> | null>(null);
  if (chat) seenOwner.current ??= new Set(shownRows.filter(toOwner).map((r) => ownerIdent(r.msg)));
  const markOwnerSeen = () => {
    if (!chat) return;
    const seen = seenOwner.current!;
    for (let i = shownRows.length - 1; i >= 0; i--) {
      const r = shownRows[i]!;
      if (!toOwner(r)) continue;
      const id = ownerIdent(r.msg);
      if (seen.has(id)) break;
      seen.add(id);
    }
  };
  let unseenOwner = 0;
  if (chat) {
    for (let i = shownRows.length - 1; i >= 0; i--) {
      const r = shownRows[i]!;
      if (!toOwner(r)) continue;
      if (seenOwner.current!.has(ownerIdent(r.msg))) break;
      unseenOwner += 1;
    }
  }

  // ── window ────────────────────────────────────────────────────────
  const width = Math.max(200, (scroller.current?.clientWidth || 390) - 28);
  const viewH = () => scroller.current?.clientHeight || 700;
  const est = (i: number) => {
    const r = rows[i]!;
    const folded = r.folded || (!!r.run && !r.run.open);
    return (heights.current.get(r.msg.key) ?? estimateRowHeight(r.msg, width, scale, folded ? "folded" : r.fold)) + ROW_GAP;
  };
  const resolveWin = (w: Win): [number, number] => {
    // lo is always a key (null only while there are no rows) so prepended pages stay unmounted.
    let lo = w.lo === null ? (rows.length ? tailStart(rows.length) : 0) : indexByKey.get(w.lo) ?? -1;
    let hi = w.hi === null ? rows.length : indexByKey.get(w.hi) ?? -1;
    if (lo < 0 || hi < 0 || hi <= lo) {
      // A window key vanished (unwind, reload): fall back to the tail window.
      hi = rows.length;
      lo = tailStart(rows.length);
    }
    return [lo, hi];
  };
  /** First index of a window ending at `end` that covers ~3 viewports. */
  const tailStart = (end: number) => {
    let h = 0;
    let i = end;
    const need = viewH() * (1 + MOUNT_AHEAD * 2);
    while (i > 0 && (h < need || end - i < 12)) { i -= 1; h += est(i); }
    return i;
  };
  const windowAround = (index: number): Win => {
    let h = 0, lo = index;
    const need = viewH() * (MOUNT_AHEAD + 0.5);
    while (lo > 0 && h < need) { lo -= 1; h += est(lo); }
    h = 0;
    let hi = index;
    while (hi < rows.length && h < need + viewH()) { h += est(hi); hi += 1; }
    return { lo: rows[lo]?.msg.key ?? null, hi: hi >= rows.length ? null : rows[hi]!.msg.key };
  };

  const tailWin = (): Win => ({ lo: rows.length ? rows[tailStart(rows.length)]!.msg.key : null, hi: null });
  // First render: open near the saved anchor (or the tail).
  const [win, setWin] = useState<Win>(() => {
    const saved = app.ui.anchors.get(store.convId);
    const idx = saved && !saved.bottom ? indexByKey.get(saved.key) : undefined;
    return idx !== undefined ? windowAround(idx) : tailWin();
  });
  const winRef = useRef(win);
  winRef.current = win;
  const [lo, hi] = resolveWin(win);
  const above = useMemo(() => spacerSum(0, est), [rows, scale, width]);
  const below = useMemo(() => spacerSum(rows.length, est), [rows, scale, width]);
  const estAbove = above(lo) + (more ? RUNWAY : 0);
  const estBelow = below(hi);
  const atEnd = hi >= rows.length;
  useStreamFrames(store, paused, chat || !atEnd);

  // ── anchoring ─────────────────────────────────────────────────────
  const rowEls = () => vrows.current!.children as HTMLCollectionOf<HTMLElement>;
  const partialStart = (key: string) => {
    const first = messages[0]?.kind === "instructions" ? messages[1] : messages[0];
    return first?.kind === "assistant" && first.key === key ? first.blockStart ?? 0 : 0;
  };
  const captureAnchor = () => {
    const sc = scroller.current;
    if (!sc || !vrows.current) return;
    const top = sc.getBoundingClientRect().top;
    const kids = rowEls();
    // Binary search the first row whose bottom is below the viewport top.
    let a = 0, b = kids.length - 1, found = -1;
    while (a <= b) {
      const mid = (a + b) >> 1;
      const r = kids[mid]!.getBoundingClientRect();
      if (r.bottom > top + 1) { found = mid; b = mid - 1; } else a = mid + 1;
    }
    let el: HTMLElement | null = null;
    for (let i = Math.max(0, found); found >= 0 && i < kids.length; i++) {
      const k = kids[i]!.dataset.key;
      if (k && !k.startsWith("__") && !k.startsWith("day:") && k !== "instructions") { el = kids[i]!; break; }
    }
    const key = el?.dataset.key;
    if (!key || !el) { anchor.current = null; return; }
    const rect = el.getBoundingClientRect();
    const start = partialStart(key);
    anchor.current = { key, offset: rect.top - top, partial: start ? { start, height: rect.height } : undefined };
  };

  // Pixel offsets into long paragraphs become meaningless after rotation.
  // Remember the visible line once scrolling settles, outside the gesture path.
  const rememberLine = () => {
    const sc = scroller.current;
    const a = anchor.current;
    if (!sc || !a || follow.current || a.offset >= -24) return;
    const rect = sc.getBoundingClientRect();
    const range = document.caretRangeFromPoint?.(rect.left + rect.width / 2, rect.top + 12);
    if (!range || range.startContainer.nodeType !== Node.TEXT_NODE || !keyEl(a.key)?.contains(range.startContainer)) return;
    const top = range.getBoundingClientRect().top - rect.top;
    if (Math.abs(top) < 40) a.line = { range, top, width: sc.clientWidth };
  };

  const foldPin = useRef<{ fold: string; top: number } | null>(null);
  const lastSetTop = useRef<number | null>(null);
  const setScrollTop = (v: number) => {
    const sc = scroller.current;
    if (!sc) return;
    sc.scrollTop = v;
    lastSetTop.current = sc.scrollTop; // clamped value the resulting scroll event will report
  };

  const scrolling = () => app.ui.touching.peek() || Date.now() - lastScrollAt.current < IDLE_MS;

  const applyPad = () => {
    const el = vrows.current;
    if (!el) return;
    const pad = estAboveRef.current + drift.current;
    if (topPad.current === pad) return;
    topPad.current = pad;
    // Negative drift (rows above turned out taller than estimated) pulls the rows up until normalised.
    el.style.paddingTop = `${Math.max(0, pad)}px`;
    el.style.marginTop = pad < 0 ? `${pad}px` : "";
  };
  const estAboveRef = useRef(estAbove);
  estAboveRef.current = estAbove;

  /** Put the padding back to its estimate; move scrollTop by the same amount (idle only). */
  const normalize = () => {
    const sc = scroller.current;
    if (!sc || Math.abs(drift.current) < 0.5) return;
    // Shrinking the spacer can clamp scrollTop. Compute the target first or
    // the clamped distance gets subtracted twice when estimates were high.
    const target = sc.scrollTop - drift.current;
    drift.current = 0;
    applyPad();
    if (!follow.current) setScrollTop(target);
  };

  /** At rest past the first loaded row: back to it, with room for what is loading (idle only). */
  const leaveRunway = () => {
    const sc = scroller.current;
    const first = vrows.current && rowEls()[0];
    if (!sc || !first || follow.current || !more || resolveWin(winRef.current)[0] > 0) return;
    const gap = first.offsetTop - sc.scrollTop;
    if (gap <= sc.clientHeight / 2) return;
    setScrollTop(first.offsetTop - sc.clientHeight / 2);
    captureAnchor();
  };

  const keyEl = (key: string) => vrows.current?.querySelector<HTMLElement>(`:scope > [data-key="${cssEscape(key)}"]`) ?? null;

  /** The newest reply shown (by its turn's start, which a canonical copy keeps): F29 knows one just landed. */
  const latestReply = useRef<string | null | undefined>(undefined);
  /**
   * Chat: a reply taller than the pane lands at its first row when he was at
   * the bottom (F29, TUI 771bc25b). Runs from the render's layout effect, with
   * that render's rows (the resize observer's `correct` is an older closure).
   */
  const placeLandedReply = (): boolean => {
    const sc = scroller.current;
    if (!chat || !sc) return false;
    const reply = latestChatReply(shownRows);
    const id = reply ? ownerIdent(reply.msg) : null;
    const landed = latestReply.current !== undefined && id !== null && id !== latestReply.current;
    latestReply.current = id;
    if (!landed || !positioned.current || !follow.current) return false;
    const start = replyStart(shownRows);
    const el = start ? keyEl(start) : null;
    if (!el || sc.scrollHeight - el.offsetTop <= sc.clientHeight) return false;
    follow.current = false;
    drift.current = 0;
    applyPad();
    setScrollTop(el.offsetTop - 8);
    anchor.current = { key: start!, offset: 8 };
    return true;
  };
  const correct = () => {
    const sc = scroller.current;
    const ct = content.current;
    if (!sc || !ct || !sc.clientHeight) return;
    placedHeight.current = sc.clientHeight;
    applyPad();

    if (!positioned.current) {
      positioned.current = true;
      const saved = app.ui.anchors.get(store.convId);
      dlog("[transcript] initial", JSON.stringify(saved), rows.length, sc.scrollHeight, sc.clientHeight);
      if (saved && !saved.bottom && !saved.key.startsWith("__") && saved.key !== "instructions") {
        const el = keyEl(saved.key);
        if (el) {
          follow.current = false;
          const delta = el.getBoundingClientRect().top - sc.getBoundingClientRect().top - saved.offset;
          setScrollTop(sc.scrollTop + delta);
          anchor.current = { key: saved.key, offset: saved.offset };
          setPlaced(true);
          return;
        }
      }
      if (openedUnread.current && !saved) {
        const key = latestResponseStart(rows);
        const el = key ? keyEl(key) : null;
        if (el && sc.scrollHeight - el.offsetTop > sc.clientHeight) {
          follow.current = false;
          setScrollTop(el.offsetTop - 8);
          anchor.current = { key: key!, offset: 8 };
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
      if (drift.current) { drift.current = 0; applyPad(); }
      const max = sc.scrollHeight - sc.clientHeight;
      if (Math.abs(sc.scrollTop - max) > 0.5) setScrollTop(max);
      return;
    }
    const a = anchor.current;
    if (!a) return;
    const el = keyEl(a.key);
    if (!el) return;
    // At a block cursor the older page extends this same row upward.
    // Its existing suffix stays fixed relative to the bottom of the row.
    const start = partialStart(a.key);
    if (a.partial || start) {
      const height = el.getBoundingClientRect().height;
      if (a.partial && start < a.partial.start) a.offset -= height - a.partial.height;
      a.partial = start ? { start, height } : undefined;
    }
    const line = a.line;
    if (line && line.width !== sc.clientWidth && el.contains(line.range.startContainer)) {
      const rect = line.range.getBoundingClientRect();
      if (rect.height) a.offset = line.top - (rect.top - el.getBoundingClientRect().top);
      line.width = sc.clientWidth;
    }
    const delta = el.getBoundingClientRect().top - sc.getBoundingClientRect().top - a.offset;
    if (Math.abs(delta) > 0.5) {
      // Absorb the shift in the padding above the rows: no scrollTop write, momentum survives.
      drift.current -= delta;
      applyPad();
      const rest = el.getBoundingClientRect().top - sc.getBoundingClientRect().top - a.offset;
      // Clamped at the very top (nothing above to absorb into): fall back to scrolling.
      if (Math.abs(rest) > 0.5) setScrollTop(sc.scrollTop + rest);
    }
    if (!scrolling()) normalize();
  };

  /** Grow/shrink the mounted window around the viewport. */
  const updateWindow = () => {
    const sc = scroller.current;
    const box = vrows.current;
    if (!sc || !box || !positioned.current) return;
    const [curLo, curHi] = resolveWin(winRef.current);
    // The virtual rows come first in the box (then the live row and queued shadows). Offsets are
    // in scroll-content coordinates (.transcript is the offsetParent).
    const all = rowEls();
    const count = Math.min(all.length, curHi - curLo);
    const vh = sc.clientHeight;
    const viewTop = sc.scrollTop;
    const viewBot = viewTop + vh;
    // A reply or a keyboard resize can move the tail without a scroll event.
    const showJump = sc.scrollHeight - viewBot > JUMP_THRESHOLD;
    if (showJump !== jump) setJump(showJump);
    let nLo = curLo, nHi = curHi;
    const first = all[0], last = all[all.length - 1];
    const firstTop = first ? first.offsetTop : box.offsetTop;
    const lastBot = last ? last.offsetTop + last.offsetHeight : box.offsetTop;
    const past = more && curLo === 0 && !!first && firstTop > viewTop + 24;
    if (past !== beyond) setBeyond(past);
    // Grow above.
    if (curLo > 0 && firstTop > viewTop - vh * MOUNT_AHEAD) {
      let need = firstTop - (viewTop - vh * (MOUNT_AHEAD + 0.5));
      while (nLo > 0 && need > 0) { nLo -= 1; need -= est(nLo); }
    }
    // Grow below.
    if (curHi < rows.length && lastBot < viewBot + vh * MOUNT_AHEAD) {
      let need = viewBot + vh * (MOUNT_AHEAD + 0.5) - lastBot;
      while (nHi < rows.length && need > 0) { need -= est(nHi); nHi += 1; }
    }
    // Shrink above: drop rows whose bottom is far above the viewport (exact heights recorded).
    if (nLo === curLo) {
      let i = 0;
      while (i < count - 1 && all[i]!.offsetTop + all[i]!.offsetHeight < viewTop - vh * UNMOUNT_BEYOND) {
        heights.current.set(all[i]!.dataset.key!, all[i]!.offsetHeight);
        i += 1;
      }
      if (i > 0) nLo = curLo + i;
    }
    // Shrink below (never while following the tail).
    if (nHi === curHi && !follow.current) {
      let j = count - 1;
      let dropped = 0;
      while (j > 0 && all[j]!.offsetTop > viewBot + vh * UNMOUNT_BEYOND) {
        heights.current.set(all[j]!.dataset.key!, all[j]!.offsetHeight);
        j -= 1;
        dropped += 1;
      }
      if (dropped) nHi = curHi - dropped;
    }
    if (follow.current) nHi = rows.length;
    if (nLo === curLo && nHi === curHi) return;
    // Anchor on what is visible now; correct() keeps it in place after the render.
    if (!follow.current) captureAnchor();
    const next: Win = { lo: rows[Math.max(0, nLo)]?.msg.key ?? null, hi: nHi >= rows.length ? null : rows[nHi]!.msg.key };
    winRef.current = next;
    setWin(next);
  };

  useLayoutEffect(() => {
    const t0 = performance.now();
    const prior = previousPending.current;
    previousPending.current = pendingRow;
    if (prior && prior.live !== pending?.key && anchor.current?.key === prior.live && indexByKey.has(prior.done)) {
      anchor.current.key = prior.done;
    }
    // A tapped fold: its toggle keeps the tapped spot, so what opened reads below it.
    const pin = foldPin.current;
    foldPin.current = null;
    const pinned = pin ? vrows.current?.querySelector<HTMLElement>(`:scope > [data-fold~="${cssEscape(pin.fold)}"]`) : null;
    if (pin && pinned?.dataset.key && scroller.current) {
      follow.current = false;
      anchor.current = { key: pinned.dataset.key, offset: pin.top - scroller.current.getBoundingClientRect().top };
    }
    // Pin a provisional (tail) window to a key once rows exist, so later appends/prepends don't move it.
    if (winRef.current.lo === null && rows.length) {
      const w = { ...winRef.current, lo: rows[lo]!.msg.key };
      winRef.current = w;
      setWin(w);
    }
    if (!placeLandedReply()) correct();
    if (follow.current) markOwnerSeen();
    updateWindow();
    if (!previewing) observeToolOutputs();
    // A page of only quiet work shows nothing in the chat: page older history in while the top is near.
    if ((chat || beyond) && positioned.current) maybeLoadOlder();
    const ms = performance.now() - t0;
    if (ms > 8) dlog(`[transcript] layout+correct ${ms.toFixed(1)} ms`);
  });
  if (DEBUG) {
    (window as unknown as { __transcript?: unknown }).__transcript = { follow, anchor, positioned, lastScrollAt, drift, win: winRef, heights, reveal: (k: string) => revealRef.current(k), openFileLink: (t: string) => openFileLink(app, store.convId, t) };
  }

  const maybeLoadOlder = () => {
    const sc = scroller.current;
    if (!sc || previewing || store.olderError.peek()) return;
    const [curLo] = resolveWin(winRef.current);
    if (curLo === 0 && sc.scrollTop < Math.max(0, topPad.current) + sc.clientHeight * LOAD_AHEAD) app.loadOlder(store.convId);
  };

  // Resize and idle callbacks outlive individual renders. Always use the
  // latest rows and estimates (a cold page can be empty on the first render).
  const layout = useRef({ correct, updateWindow, maybeLoadOlder, leaveRunway });
  layout.current = { correct, updateWindow, maybeLoadOlder, leaveRunway };
  useEffect(() => {
    const sc = scroller.current;
    const ct = content.current;
    if (!sc || !ct) return;
    const ro = new ResizeObserver(() => {
      layout.current.correct();
      layout.current.updateWindow();
    });
    ro.observe(ct);
    ro.observe(sc);
    return () => ro.disconnect();
  }, []);

  // Normalise drift once scrolling settles.
  const idleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleIdle = () => {
    if (idleTimer.current) clearTimeout(idleTimer.current);
    idleTimer.current = setTimeout(() => {
      idleTimer.current = null;
      if (scrolling()) { scheduleIdle(); return; }
      normalize();
      layout.current.leaveRunway();
      rememberLine();
      layout.current.updateWindow();
      layout.current.maybeLoadOlder();
    }, IDLE_MS + 20);
  };
  useEffect(() => app.ui.touching.subscribe((t) => { if (!t) scheduleIdle(); }), []);

  // Save where the reader is when leaving (and periodically).
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveAnchor = () => {
    if (previewing || !positioned.current) return;
    app.ui.setAnchor(store.convId, follow.current || !anchor.current ? { bottom: true } : { key: anchor.current.key, offset: Math.min(anchor.current.offset, 48) }); // never reopen in the runway
  };
  useEffect(() => () => saveAnchor(), []);
  // Paging away from the chat saves the position too (pages stay mounted).
  useEffect(() => app.ui.page.subscribe((p) => { if (p !== "chat") saveAnchor(); }), []);

  const onScroll = () => {
    const sc = scroller.current;
    if (!sc) return;
    // WebKit can clamp against the taller viewport before it restores
    // the home indicator inset when the keyboard closes. That scroll can
    // arrive before ResizeObserver and look like a swipe up by the inset.
    if (follow.current && sc.clientHeight > placedHeight.current && !app.ui.touching.peek()) {
      layout.current.correct();
    }
    // Reflow can clamp scrollTop before ResizeObserver runs. That scroll
    // belongs to the rotation, not a drag to the tail. Keep the old line
    // until correct() can measure it at the new width.
    const line = anchor.current?.line;
    if (line && !follow.current && line.width !== sc.clientWidth && !app.ui.touching.peek()) {
      layout.current.correct();
      if (line.width === sc.clientWidth) {
        lastTop.current = sc.scrollTop;
        return;
      }
    }
    const top = sc.scrollTop;
    const dist = sc.scrollHeight - sc.clientHeight - top;
    // Our own scrollTop writes (incl. clamped ones) never change follow/anchor state. A scroll event
    // is ours only if it reports exactly the last value we wrote and no finger is down — never a
    // time window (a frame-count window swallowed real user scrolls on slow frames).
    const ours = lastSetTop.current !== null && Math.abs(top - lastSetTop.current) < 1.5 && !app.ui.touching.peek();
    if (!ours) lastSetTop.current = null;
    if (!ours) {
      lastScrollAt.current = Date.now();
      if (dist <= FOLLOW_SLACK) { follow.current = true; markOwnerSeen(); }
      else if (top < lastTop.current - 1 || app.ui.touching.peek()) follow.current = false;
      captureAnchor();
      if (saveTimer.current) clearTimeout(saveTimer.current);
      saveTimer.current = setTimeout(saveAnchor, 400);
      scheduleIdle();
    }
    lastTop.current = top;
    updateWindow();
    maybeLoadOlder();
  };

  const jumpToLatest = (haptic = true) => {
    const sc = scroller.current;
    if (!sc) return;
    if (haptic) app.haptic("light");
    // Stop momentum: WebKit drops it when overflow is toggled.
    sc.style.overflowY = "hidden";
    follow.current = true;
    anchor.current = null;
    drift.current = 0;
    const w = tailWin();
    winRef.current = w;
    setWin(w);
    requestAnimationFrame(() => {
      sc.style.overflowY = "";
      applyPad();
      setScrollTop(sc.scrollHeight);
      setJump(false);
      saveAnchor();
    });
  };

  /** Scroll a message to the top of the viewport and pause following (Find in chat, PAR-331). */
  const reveal = (key: string) => {
    const idx = indexByKey.get(key);
    if (idx === undefined) return false;
    follow.current = false;
    drift.current = 0;
    const w = windowAround(idx);
    winRef.current = w;
    anchor.current = { key, offset: 8 };
    setWin(w);
    forceRender((n) => n + 1);
    requestAnimationFrame(() => {
      const el = keyEl(key);
      const sc = scroller.current;
      if (!el || !sc) return;
      setScrollTop(sc.scrollTop + el.getBoundingClientRect().top - sc.getBoundingClientRect().top - 8);
      captureAnchor();
      saveAnchor();
      el.classList.add("flash");
      setTimeout(() => el.classList.remove("flash"), 1200);
    });
    return true;
  };
  const revealRef = useRef(reveal);
  revealRef.current = reveal;
  const rowsRef = useRef(days.rows);
  rowsRef.current = days.rows;
  /** Rows a fold opens: its turn's messages, its gutter group, its run, the notifications merged into it. */
  const foldMembers = (fold: string): Msg[] => rowsRef.current
    .filter((r) => r.gutter?.group === fold || r.fold?.turn === fold || r.run?.run === fold || r.merged?.turn === fold)
    .map((r) => r.msg);
  const jumpRef = useRef(jumpToLatest);
  jumpRef.current = jumpToLatest;
  useEffect(() => previewing ? undefined : registerTranscriptControl(store.convId, {
    reveal: (k) => revealRef.current(k),
    toLatest: () => { if (!follow.current) jumpRef.current(false); },
    pinFold: (fold, top) => { foldPin.current = { fold, top }; },
    foldMembers,
  }), [store.convId]);

  useEffect(() => { void loadDisclosures(app.persist); closeFoldsOnShowAll(app.settings); }, []);

  // Starting a text selection pauses tail-follow (PAR-141).
  useEffect(() => {
    const onSel = () => {
      const sel = getSelection();
      const sc = scroller.current;
      if (!sel || sel.isCollapsed || !sc || !sel.anchorNode || !sc.contains(sel.anchorNode)) return;
      if (follow.current) { follow.current = false; captureAnchor(); }
    };
    document.addEventListener("selectionchange", onSel);
    return () => document.removeEventListener("selectionchange", onSel);
  }, []);

  // Tool outputs within ±1 viewport are prefetched (PAR-101).
  const io = useRef<IntersectionObserver | null>(null);
  const observed = useRef(new Set<Element>());
  const pendingIds = useRef(new Set<string>());
  const flushTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const observeToolOutputs = () => {
    const sc = scroller.current;
    const box = vrows.current;
    if (!sc || !box || typeof IntersectionObserver === "undefined") return;
    io.current ??= new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        const id = (e.target as HTMLElement).dataset.toolId;
        io.current!.unobserve(e.target);
        observed.current.delete(e.target);
        if (id) pendingIds.current.add(id);
      }
      if (pendingIds.current.size && !flushTimer.current) {
        flushTimer.current = setTimeout(() => {
          flushTimer.current = null;
          const ids = [...pendingIds.current];
          pendingIds.current.clear();
          app.loadToolOutputs(store.convId, ids);
        }, 120);
      }
    }, { root: sc, rootMargin: "100% 0px 100% 0px" });
    for (const el of observed.current) if (!el.isConnected || !(el as HTMLElement).dataset.toolId) { io.current.unobserve(el); observed.current.delete(el); }
    for (const el of box.querySelectorAll("[data-tool-id]")) {
      if (observed.current.has(el)) continue;
      observed.current.add(el);
      io.current.observe(el);
    }
  };
  useEffect(() => () => { io.current?.disconnect(); if (flushTimer.current) clearTimeout(flushTimer.current); if (idleTimer.current) clearTimeout(idleTimer.current); if (saveTimer.current) clearTimeout(saveTimer.current); }, []);

  // Dragging the transcript down into the keyboard dismisses it (PAR-172).
  const dragY = useRef<number | null>(null);
  const onTouchStart = (e: TouchEvent) => { dragY.current = e.touches[0]?.clientY ?? null; };
  const onTouchMove = (e: TouchEvent) => {
    const y = e.touches[0]?.clientY;
    const kb = app.ui.keyboard.peek();
    if (y === undefined || dragY.current === null || !kb.visible || !(document.activeElement instanceof HTMLTextAreaElement)) return;
    if (y > dragY.current + 24 && y > innerHeight - kb.height - 24) (document.activeElement as HTMLElement).blur();
  };

  // WebKit takes the focus off the composer before the click arrives, so what the tap is for is read as the finger lands.
  const typing = useRef(false);
  const onPointerDown = () => { typing.current = document.activeElement instanceof HTMLTextAreaElement; };
  const onClickCapture = (e: MouseEvent) => { if (typing.current && onlyDismisses(e.target as HTMLElement)) e.stopPropagation(); typing.current = false; };

  const loading = store.loading.value;
  const visibleRows = rows.slice(lo, hi);
  const rowView = (r: Row) => <MessageRow key={r.msg.key} msg={r.msg} store={store} meta={r.meta} fold={r.fold} run={r.run} merged={r.merged} gutter={r.gutter} note={r.note} chat={chat} hidden={r.chatHidden} reaction={r.reaction ?? null} group={groupPlace(groups?.get(r.msg.key))} />;
  // Scrolled up with messages to him below: `↓ 1 new message` at the bottom edge (F2), else the plain jump button.
  const newCue = chat && jump && unseenOwner > 0 ? `↓ ${unseenOwner} new message${unseenOwner === 1 ? "" : "s"}` : null;
  return (
    <>
      <div
        class={`transcript${placed ? " placed" : ""}${chat ? " chat" : ""}${more ? " bottom" : ""}${swipeable ? " swipe-reply" : ""}`}
        ref={scroller}
        onScroll={onScroll}
        onPointerDownCapture={onPointerDown}
        onClickCapture={onClickCapture}
        onClick={(e) => onTranscriptClick(e, app, store)}
        onCopy={(e) => onTranscriptCopy(e as ClipboardEvent)}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        aria-hidden={!placed}
        aria-label="Conversation transcript"
      >
        <div class="transcript-content" ref={content}>
          <div class="history-edge" data-key="__edge">
            {lo === 0 && !more && loaded && rows.length ? <span class="meta edge-label">Beginning of conversation</span> : null}
          </div>
          <div class="vrows" ref={vrows}>
            {/* One keyed list: the live tail keeps its element when it completes into a history row. */}
            {visibleRows.map(rowView)
              // The chat shows his messages sent while a turn runs as delivered, above the turn's working row.
              // His messages sent today after a day that ended the chat get today's day row (F3).
              .concat(atEnd && todayRow ? [<ChatDayRow key="__today" rowKey="__today" label={chatDayLabel(Date.now())} />] : [])
              // The agent's sends made after his queued messages wait below them, by time (chat-order.ts).
              .concat(atEnd && chat ? chatTail.map((item) => ("row" in item ? rowView(item.row) : <QueuedRow key={`q:${item.queued.id}`} q={item.queued} delivered group={groupPlace(groups?.get(`q:${item.queued.id}`))} />)) : [])
              .concat(atEnd && showPending ? [<MessageRow key={pendingRow?.done ?? pending!.key} msg={pendingMsg!} store={store} meta={pendingMeta} live fold={liveFold} chat={chat} />] : [])}
            {atEnd && !chat && orderQueued(collapse ? queued.filter((q) => ownQueued(q, ownSubagent)) : queued).map((q) => <QueuedRow key={`q:${q.id}`} q={q} />)}
          </div>
          {!atEnd && <div class="vspacer" data-key="__below" style={{ height: `${Math.round(estBelow)}px` }} />}
          <TranscriptStatus store={store} empty={!days.rows.length && !pending} loaded={loaded} />
        </div>
      </div>
      {beyond && placed && (
        <div class="older-status">
          {olderError ? (
            <button class="btn secondary" onClick={() => app.loadOlder(store.convId)}>Earlier history timed out. Retry loading.</button>
          ) : <span class="edge-loading meta"><span class="spinner" /> Loading earlier…</span>}
        </div>
      )}
      <button class={`jump-latest${jump && !newCue && !(loading && !loaded) && !loadingOlder ? " shown" : ""}`} aria-label="Jump to latest message" aria-hidden={!jump || !!newCue} onClick={() => jumpToLatest()} tabIndex={jump && !newCue ? 0 : -1}>
        <IconArrowDown />
      </button>
      {newCue && <button class="new-messages" onClick={() => jumpToLatest()} aria-label={`${newCue.slice(2)}, jump to it`}>{newCue}</button>}
    </>
  );
}

/** The chat's newest reply: the last shown assistant row carrying its metadata row. */
function latestChatReply(rows: readonly Row[]): Row | null {
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]!;
    // A message sent to him counts too: in the chat that talks through tools it is the reply.
    if (((r.msg.kind === "assistant" && r.meta) || isSentMessage(r.msg)) && rowShows(r)) return r;
  }
  return null;
}

/** Key of the chat's newest reply's first shown row (after his last message). */
function replyStart(rows: readonly Row[]): string | null {
  let i = rows.length - 1;
  while (i >= 0 && !(rows[i]!.msg.kind === "user" && rowShows(rows[i]!))) i -= 1;
  for (let j = i + 1; j < rows.length; j++) if ((rows[j]!.msg.kind === "assistant" || isSentMessage(rows[j]!.msg)) && rowShows(rows[j]!)) return rows[j]!.msg.key;
  return null;
}

/** Key of the first row of the latest final response (the assistant run after the last user message). */
function latestResponseStart(rows: readonly Row[]): string | null {
  let i = rows.length - 1;
  while (i >= 0 && rows[i]!.msg.kind !== "user") i -= 1;
  for (let j = i + 1; j < rows.length; j++) if (rows[j]!.msg.kind === "assistant") return rows[j]!.msg.key;
  return null;
}

function TranscriptStatus({ store, empty, loaded }: { store: TranscriptStore; empty: boolean; loaded: boolean }) {
  const app = useApp();
  const error = store.loadError.value;
  if (error) {
    return (
      <div class="transcript-status" data-key="__status" role="alert">
        <span class="error-text">{error}</span>
        <button class="btn secondary" onClick={() => app.requestLoad(store.convId)}>Retry</button>
      </div>
    );
  }
  if (empty && !loaded) return <div class="transcript-status" role="status" data-key="__status"><span class="spinner" /><span class="meta">Loading conversation…</span></div>;
  if (empty && loaded) return <div class="transcript-status" data-key="__status"><span class="meta">No messages</span></div>;
  return <div class="transcript-end" data-key="__end" />;
}

function cssEscape(s: string): string {
  return typeof CSS !== "undefined" && CSS.escape ? CSS.escape(s) : s.replace(/["\\]/g, "\\$&");
}

export type { PendingAI };
