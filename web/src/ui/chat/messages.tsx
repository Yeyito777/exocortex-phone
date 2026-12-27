/** Message rows: user bubble, assistant blocks + metadata line, system notices, queued shadows. */
import { useComputed } from "@preact/signals";
import { memo } from "preact/compat";
import { useEffect } from "preact/hooks";
import type { App } from "../../state/app";
import { elidedRef, elidedRefs } from "../../state/transcript/elided";
import type { Block, MessageMetadata, ToolResultBlock, ImageRef } from "../../daemon/types";
import { LEGACY_CALL_STATUS_KIND, MODEL_ONLY_NOTICE_KINDS, CONTEXT_COMPACTION_FINISHED_KIND } from "../../daemon/types";
import type { AssistantMsg, InstructionsMsg, Msg, PendingAI, SystemMsg, UserMsg } from "../../state/transcript/model";
import type { TranscriptStore } from "../../state/transcripts";
import { noticeColor } from "../../theme/themes";
import { useApp } from "../context";
import { formatDuration } from "../format";
import { openReader, shareText } from "../reader";
import { IconChevronRight, IconCopy, IconDoc, IconInfo, IconReply, IconShare } from "../icons";
import { takesReply } from "../../state/chat-reply";
import { BlockView, ImageStrip, type BlockContext } from "./blocks";
import { disclosureSet, isExpanded, toggleExpanded } from "./expansion";
import { transcriptControl } from "./control";
import { formatBytes, splitUserText } from "./fileenvelope";
import { trimTrailingNewlines } from "./newlines";
import { Markdown } from "./Markdown";
import { metadataLabel, metadataParts, metadataText, metadataWhen } from "./metadata";
import { openMessageActions, registerMessageAction, type MessageActionContext } from "./message-actions";
import { msgPlainText } from "./plaintext";
import { useLocalDay, useSecondTick } from "../time";
import { agentMessageFrom, AUTOMATION_LABELS, isAgentMessage, notificationBubble, notificationLabel, notificationPreview, ownerRelay, userBubble, type AssistantFold, type GutterEntry, type MergedFold, type LiveFold, type RunFold, type UserBubble } from "./fold";
import { userMessageActions } from "../turns/RewindSheet";
import { isSentMessage } from "./fold";
import { groupClass, type RowGroup } from "./groups";
import { AgentFromRow, AgentMessageRow, ChatDayRow, ChatMetaLine, ChatNoticeRow, ChatWorkingRow, chatTurnSleepsInline, FailedSendRow, QuoteRow, SentRow, useAgentName } from "./sent";
import { isTerminalNotice } from "./metadata";

/** Assistant messages show at most this many blocks before "Open all N blocks" (PAR-134). */
export const MAX_BLOCKS_PER_MESSAGE = 128;

/** Model-only notices are never shown (PAR-107). */
export function isHiddenMsg(m: Msg): boolean {
  if (m.kind === "system") return !!m.metadata?.kind && MODEL_ONLY_NOTICE_KINDS.includes(m.metadata.kind);
  if (m.kind === "instructions") return !m.text.trim();
  return false;
}

export { AUTOMATION_LABELS };

function plainEnv(ctx: MessageActionContext) {
  return { tools: ctx.app.daemon.tools.peek(), styles: ctx.app.daemon.externalStyles.peek(), outputs: ctx.store.toolOutputs.peek(), withOutputs: true };
}

/** The message's text with its work, which folded history may have left out (fetched first). */
function fullText(m: Msg, ctx: MessageActionContext, run: (text: string) => void): void {
  void ctx.app.elided.fillMessage(ctx.convId, m).then((full) => run(msgPlainText(full, plainEnv(ctx))));
}

// Built-in message actions (others register more, e.g. Edit / rewind).
// His replies (Exocortex docs/owner-chat.md): a message he typed or one the agent sent him, in a chat.
registerMessageAction({
  id: "reply", label: "Reply", order: 5, icon: <IconReply />,
  when: (m, ctx) => !!ctx.app.sidebar.conversations.peek().get(ctx.convId)?.ownerChat && takesReply(m),
  run: (m, ctx) => { ctx.app.replyTo(ctx.convId, m); },
});
registerMessageAction({ id: "copy", label: "Copy message", order: 10, icon: <IconCopy />, run: (m, ctx) => fullText(m, ctx, (text) => ctx.app.copy(text)) });
registerMessageAction({ id: "share", label: "Share", order: 30, icon: <IconShare />, when: (m) => m.kind !== "instructions", run: (m, ctx) => fullText(m, ctx, (text) => shareText(ctx.app, text)) });
registerMessageAction({
  id: "read", label: "Read in full", order: 40, icon: <IconDoc />,
  run: (m, ctx) => fullText(m, ctx, (text) => openReader({ title: m.kind === "assistant" ? "Response" : m.kind === "user" ? "Message" : "System notice", text })),
});

/**
 * `note`: a user message's notification label (fold.ts notificationLabel with the
 * conversation's own subagents), when the transcript worked it out; else it is
 * read from the message alone.
 */
export const MessageRow = memo(function MessageRow({ msg, store, meta, live, fold, run, merged, gutter, note, chat = false, hidden = false, reaction = null, group = null }: { msg: Msg; store: TranscriptStore; meta: MessageMetadata | null; live?: boolean; fold?: AssistantFold | LiveFold | null; run?: RunFold | null; merged?: MergedFold | null; gutter?: GutterEntry | null; note?: string | null; chat?: boolean; hidden?: boolean; reaction?: string | null; group?: RowGroup }) {
  // The chat view (owner chat): quiet work leaves no row at all.
  if (hidden) return <div data-key={msg.key} class="row-hidden" />;
  // A refused chat send, where he sent it (F8).
  if (msg.kind === "user" && msg.failed) return <FailedSendRow failed={{ ...msg.failed, at: msg.metadata?.startedAt ?? 0, text: msg.text, ...(msg.images ? { images: msg.images } : {}), ...(msg.metadata?.replyTo ? { replyTo: msg.metadata.replyTo } : {}) }} sending={msg.failed.sending === true} />;
  // The chat view's day row (F3).
  if (msg.kind === "system" && msg.day) return <ChatDayRow rowKey={msg.key} label={msg.text} />;
  // A message the agent sent the owner shows in every view, folded or not.
  if (isSentMessage(msg)) return <SentRow msg={msg as SystemMsg} store={store} chat={chat} group={group} />;
  // So does one it sent another conversation (exo message), muted with where it went.
  if (isAgentMessage(msg)) return <AgentMessageRow msg={msg as SystemMsg} store={store} chat={chat} />;
  // Gutter style (PAR-407): folded work and notifications leave no row, only a thin mark at the left edge.
  if (gutter && !gutter.open && gutter.role === "hidden") return <div data-key={msg.key} class="row-hidden" />;
  if (gutter && !gutter.open && gutter.role === "line") return <div data-key={msg.key} data-fold={gutter.group} class="gutter-line">{gutter.mark && <GutterMark gutter={gutter} store={store} />}</div>;
  const row = messageRow(msg, store, meta, live, fold, run, merged, note, chat, reaction, group);
  return gutter?.mark ? <div data-key={msg.key} data-fold={gutter.group} class="gutter-host">{row}<GutterMark gutter={gutter} store={store} /></div> : row;
});

function GutterMark({ gutter, store }: { gutter: GutterEntry; store: TranscriptStore }) {
  const app = useApp();
  return (
    <button class={`gutter-mark${gutter.open ? " open" : ""}`} aria-expanded={gutter.open} aria-label={gutter.open ? "Hide the work shown here" : "Show the work folded here"}
      onClick={(e) => { e.stopPropagation(); app.haptic("selection"); toggleFold(e, app, store, gutter.group); }} />
  );
}

/** Folds waiting for their work to come in before they open (`conv\u0000fold`): one tap is enough. */
const fetchingFolds = new Set<string>();

/**
 * Open or close a fold. Its toggle keeps the tapped spot on screen, wherever
 * it lands (an opened group's first row, a turn's first notification), so what
 * opened reads below it in order (TUI: toggleHistoryItemPreservingViewport).
 * Work its folded page left out comes first, so it opens whole (the TUI's
 * Ctrl+O waits the same way); the newest screen's is usually in already.
 */
function toggleFold(e: Event, app: App, store: TranscriptStore, key: string): void {
  const button = e.currentTarget as HTMLElement | null;
  const row = button?.closest<HTMLElement>(".vrows > [data-key]") ?? null;
  const toggle = () => {
    const top = row?.isConnected ? row.getBoundingClientRect().top : undefined;
    toggleExpanded(store.convId, key);
    if (top !== undefined) transcriptControl(store.convId)?.pinFold(key, top);
  };
  const opening = !disclosureSet(store.convId).peek().has(key);
  const members = opening ? transcriptControl(store.convId)?.foldMembers(key) ?? [] : [];
  // What the opened rows render: a message shows its last MAX_BLOCKS_PER_MESSAGE blocks.
  const refs = elidedRefs(members.map((m) => (m.kind === "assistant" && m.blocks.length > MAX_BLOCKS_PER_MESSAGE ? { ...m, blocks: m.blocks.slice(-MAX_BLOCKS_PER_MESSAGE) } : m)), store.elidedUnavailable);
  if (!refs.length) { toggle(); return; }
  const id = `${store.convId}\u0000${key}`;
  if (fetchingFolds.has(id)) return;
  fetchingFolds.add(id);
  button?.classList.add("fetching");
  void app.elided.fillRefs(store.convId, refs).finally(() => {
    fetchingFolds.delete(id);
    button?.classList.remove("fetching");
    if (!disclosureSet(store.convId).peek().has(key)) toggle();
  });
}

function messageRow(msg: Msg, store: TranscriptStore, meta: MessageMetadata | null, live: boolean | undefined, fold: AssistantFold | LiveFold | null | undefined, run: RunFold | null | undefined, merged: MergedFold | null | undefined, note: string | null | undefined, chat: boolean, reaction: string | null, group: RowGroup) {
  // A closed run of background turns: one row on its first message, the rest hidden.
  if (run && !run.open) return run.header === null ? <div data-key={msg.key} class="row-hidden" /> : <RunRow run={run} store={store} rowKey={msg.key} />;
  // A notification folded into its turn's work row shows only while that turn is open.
  if (merged && !merged.open && !(run?.open && run.header !== null)) return <div data-key={msg.key} class="row-hidden" />;
  switch (msg.kind) {
    case "user": {
      if (msg.metadata?.system) return <SystemRow msg={{ kind: "system", key: msg.key, text: msg.text }} store={store} />;
      const label = note !== undefined ? note : notificationLabel(msg, undefined, chat);
      // Another agent's message (its header) reads as from that agent outside the chat.
      if (!label && !chat && agentMessageFrom(msg, () => undefined)) return <AgentFromRow msg={msg} />;
      return label ? <NotificationRow msg={msg} store={store} label={label} run={run ?? null} {...(merged ? { merged } : {})} /> : <UserRow msg={msg} store={store} reaction={reaction} group={group} />;
    }
    case "assistant":
      return <AssistantRow msg={msg} store={store} meta={meta} fold={fold ?? null} chat={chat} group={group} {...(live ? { live } : {})} />;
    case "system":
      return chat && isTerminalNotice(msg) ? <ChatNoticeRow msg={msg} at={noticeTime(store, msg)} /> : <SystemRow msg={msg} store={store} />;
    case "instructions":
      return <InstructionsRow msg={msg} store={store} />;
  }
}

/**
 * When an error ended its turn: its own time when history has one, else when
 * this client got it live, else the newest time before it (history stores
 * errors with no time).
 */
function noticeTime(store: TranscriptStore, msg: SystemMsg): number | null {
  // The daemon stores the turn's times on the ✗ entry (TUI a3f24f0e: its end, else its start).
  if (msg.metadata?.endedAt || msg.metadata?.startedAt) return msg.metadata.endedAt || msg.metadata.startedAt;
  if (msg.at) return msg.at;
  const s = store.preview.peek() ?? store.state.peek()!;
  const all = s.tail.length ? [...s.messages, ...s.tail] : s.messages;
  for (let i = all.indexOf(msg) - 1; i >= 0; i--) {
    const m = all[i]!;
    const t = m.kind === "assistant" ? m.metadata?.endedAt ?? m.metadata?.startedAt : m.kind === "user" || m.kind === "system" ? m.metadata?.startedAt : undefined;
    if (t) return t;
  }
  return null;
}

/** `data-fold`: the folds whose toggle a row carries (space-separated). */
function foldKeys(...keys: Array<string | null>): string | undefined {
  return keys.filter(Boolean).join(" ") || undefined;
}

/** A tap on a message (not on its links/controls) opens its actions; the first tap only dismisses the keyboard. */
function onMessageTap(e: MouseEvent, msg: Msg, ctx: MessageActionContext): void {
  if (shouldIgnoreTap(e)) return;
  e.stopPropagation();
  openMessageActions(msg, ctx, undefined, msg.kind === "user" ? userMessageActions(ctx.app, ctx.convId, msg) : []);
}

function shouldIgnoreTap(e: MouseEvent): boolean {
  const t = e.target as HTMLElement;
  if (t.closest("a, button, [data-href], [data-file], .thumb")) return true;
  if (document.activeElement instanceof HTMLTextAreaElement || document.activeElement instanceof HTMLInputElement) return true;
  const sel = getSelection();
  return !!sel && !sel.isCollapsed;
}

/** A conversation's title by id, for the line under a message another conversation sent. */
function useConversationTitle(): (id: string) => string | undefined {
  const app = useApp();
  return (id) => app.sidebar.conversations.value.get(id)?.title?.split("\n")[0];
}

function UserRow({ msg, store, reaction, group = null }: { msg: UserMsg; store: TranscriptStore; reaction: string | null; group?: RowGroup }) {
  // Only the owner's own words get their bubble; another conversation's prompt is automated, labelled with its sender.
  const bubble = userBubble(msg, useConversationTitle());
  const agent = useAgentName(store.convId);
  return (
    <div class={`row-user${msg.optimistic ? " optimistic" : ""}${bubble.automated ? " automated" : ""}${groupClass(group)}`} data-key={msg.key}>
      {msg.metadata?.replyTo && <QuoteRow quote={msg.metadata.replyTo} agent={agent} mine />}
      <BubbleBody msg={msg} store={store} bubble={bubble} />
      {/* The agent's reaction (react_to_message): a chip under his bubble at its right edge, never a row of its own. */}
      {reaction && <div class="reaction-chip" role="note" aria-label={`Reacted ${reaction}`}>{reaction}</div>}
    </div>
  );
}

/** A user-role message's bubble, its images, and the line under it (why it is there, or where the owner's words came from). */
function BubbleBody({ msg, store, bubble }: { msg: UserMsg; store: TranscriptStore; bubble: UserBubble }) {
  const app = useApp();
  // The owner's own relayed Discord/WhatsApp message reads as theirs.
  const relay = ownerRelay(msg);
  const parts = splitUserText(relay?.text ?? msg.text);
  const automated = bubble.automated;
  const ctx = { app, store, convId: store.convId };
  const images = msg.images ?? [];
  const viewable = images.filter((i) => i.base64 || i.imageId);
  return (
    <>
      {relay?.replyTo && <div class="relay-quote meta">↳ in reply to a message</div>}
      <div class="bubble selectable" onClick={(e) => onMessageTap(e, msg, ctx)} role="article" aria-label={automated ? `Automated message, ${bubble.label?.replace(/^⚙ /, "")}` : "Your message"}>
        {parts.map((p, i) => p.kind === "text"
          ? <div class="bubble-text" key={i}>{p.text}</div>
          : <FileChip key={i} name={p.name} size={p.sizeBytes} truncated={p.truncated} body={p.body} />)}
        {!parts.length && !images.length && <div class="bubble-text muted">(empty message)</div>}
      </div>
      {viewable.length > 0 && <ImageStrip images={viewable} convId={store.convId} square />}
      {images.length > viewable.length && <div class="image-count meta">{images.length - viewable.length} image attachment{images.length - viewable.length === 1 ? "" : "s"}</div>}
      {bubble.label && <div class="automation-label meta">{bubble.label}</div>}
    </>
  );
}

/**
 * A run of background turns (PAR-406): `3 BACKGROUND TURNS · 9 TOOL CALLS`, or
 * one turn's label and preview. Tapping opens the run into its turns.
 */
function RunHead({ run, store }: { run: RunFold; store: TranscriptStore }) {
  const app = useApp();
  return (
    <button class={`turn-fold run-head${run.open ? " open" : ""}`} aria-expanded={run.open}
      aria-label={`${run.header}${run.preview ? `: ${run.preview.slice(0, 200)}` : ""}, ${run.open ? "shown" : "folded"}`}
      onClick={(e) => { app.haptic("selection"); toggleFold(e, app, store, run.run); }}>
      <span class="disc-chevron"><IconChevronRight /></span>
      <span class={`eyebrow turn-fold-label${run.label ? " notif-label" : ""}`}>{run.header}</span>
      {run.preview && <span class="disc-preview">{run.preview}</span>}
    </button>
  );
}

function RunRow({ run, store, rowKey }: { run: RunFold; store: TranscriptStore; rowKey: string }) {
  return <div class="row-run" data-key={rowKey} data-fold={run.run}><RunHead run={run} store={store} /></div>;
}

/**
 * A notification (subagent completion or message, wake, external message…) is
 * never drawn as the owner's bubble: folded, one tappable line on the
 * assistant's side; shown (Show all work, an opened fold, a tap), the automated
 * bubble with `⚙ <reason> · from <source>` below it (TUI: Ctrl+O).
 */
function NotificationRow({ msg, store, label, run, merged }: { msg: UserMsg; store: TranscriptStore; label: string; run: RunFold | null; merged?: MergedFold }) {
  const app = useApp();
  const title = useConversationTitle();
  const showAll = app.settings.value.value.showTurnWork;
  // Folded into its turn: shown (in full) only while that turn is open, which also closes it.
  const open = showAll || merged?.open === true || isExpanded(store.convId, msg.key, false);
  if (merged && !merged.open && !showAll) return <div class="row-notification" data-key={msg.key}>{run?.open && run.header !== null && <RunHead run={run} store={store} />}</div>;
  // Opened on its own (a tap on its line), its line stays to fold it again.
  const toggles = !showAll && !merged;
  return (
    <div class={`row-notification${open ? " open" : ""}`} data-key={msg.key} data-fold={foldKeys(run?.open && run.header !== null ? run.run : null, merged?.lead ? merged.turn : null)}>
      {run?.open && run.header !== null && <RunHead run={run} store={store} />}
      {merged?.lead && <TurnFoldRow fold={{ hidden: null, summary: merged.lead, turn: merged.turn, open: true }} store={store} working={false} />}
      {(!open || toggles) && (
        <button class="notif-head" aria-expanded={open}
          aria-label={open ? `Notification, ${label}` : `Notification, ${label}: ${notificationPreview(msg.text).slice(0, 200)}`}
          onClick={() => { app.haptic("selection"); toggleExpanded(store.convId, msg.key); }}>
          <span class="disc-chevron"><IconChevronRight /></span>
          <span class="eyebrow notif-label">{label}</span>
          {!open && <span class="disc-preview">{notificationPreview(msg.text)}</span>}
        </button>
      )}
      {open && <div class="row-user automated notif-bubble"><BubbleBody msg={msg} store={store} bubble={notificationBubble(msg.text, msg.automation ?? msg.metadata?.automation, label, title)} /></div>}
    </div>
  );
}

/** "5 tool calls, 1 message" above a turn's final reply; the live turn's says it is working. */
function TurnFoldRow({ fold, store, working }: { fold: AssistantFold | LiveFold; store: TranscriptStore; working: boolean }) {
  const app = useApp();
  const label = fold.summary ?? "";
  return (
    <button class={`turn-fold${fold.open ? " open" : ""}${working ? " working-row" : ""}`} aria-expanded={fold.open}
      aria-label={`${working ? "Working" : "Folded work"}${label ? `, ${label}` : ""}, ${fold.open ? "shown" : "hidden"}`}
      onClick={(e) => { app.haptic("selection"); toggleFold(e, app, store, fold.turn); }}>
      {working && <span class="spinner mini" />}
      {working && <span class="eyebrow shimmer">Working</span>}
      {label && <span class="disc-chevron"><IconChevronRight /></span>}
      {label && <span class="eyebrow turn-fold-label">{label}</span>}
    </button>
  );
}

function FileChip({ name, size, truncated, body }: { name: string; size: number; truncated: boolean; body: string }) {
  return (
    <button class="file-chip" onClick={(e) => { e.stopPropagation(); openReader({ title: `${name} · extracted text`, text: body }); }}
      aria-label={`Attached file ${name}, ${formatBytes(size)}${truncated ? ", truncated" : ""}`}
      aria-describedby="file-chip-hint">
      <span class="file-icon"><IconDoc /></span>
      <span class="file-text">
        <span class="file-name">{name}</span>
        <span class="file-size meta">{formatBytes(size)}{truncated && <span class="warning-text"> · truncated</span>}</span>
      </span>
      <span class="sr-only" id="file-chip-hint">Opens the extracted text sent to the model, not the original file.</span>
    </button>
  );
}

function SystemRow({ msg, store }: { msg: SystemMsg; store: TranscriptStore }) {
  const app = useApp();
  const kind = msg.metadata?.kind;
  if (kind && MODEL_ONLY_NOTICE_KINDS.includes(kind)) return <div data-key={msg.key} class="row-hidden" />;
  if (kind === CONTEXT_COMPACTION_FINISHED_KIND) {
    return <div class="row-divider" data-key={msg.key} role="separator" aria-label="Compaction finished"><span>Compaction finished</span></div>;
  }
  const muted = kind === LEGACY_CALL_STATUS_KIND;
  const color = noticeColor(msg.color) ?? "var(--muted)";
  const open = isExpanded(store.convId, msg.key, false);
  const ctx = { app, store, convId: store.convId };
  return (
    <div class={`row-system${muted ? " muted" : ""}${open ? " open" : ""}`} data-key={msg.key} style={{ "--notice-color": color }}>
      <button class="sys-head" aria-expanded={open} onClick={() => { app.haptic("selection"); toggleExpanded(store.convId, msg.key); }}
        aria-label={open ? "System notice, expanded" : `System notice: ${msg.text.slice(0, 200)}`}>
        <span class="sys-icon"><IconInfo /></span>
        {open ? <span class="eyebrow sys-label">System notice</span> : <span class="sys-preview">{msg.text}</span>}
        <span class="disc-chevron"><IconChevronRight /></span>
      </button>
      {open && (
        <div class="sys-body">
          <div class="selectable"><Markdown text={msg.text} /></div>
          <div class="sys-actions">
            <button class="tool-action" onClick={() => app.copy(msg.text)}><IconCopy /> Copy</button>
            <button class="tool-action" onClick={() => openMessageActions(msg, ctx)}>More…</button>
          </div>
        </div>
      )}
    </div>
  );
}

function InstructionsRow({ msg, store }: { msg: InstructionsMsg; store: TranscriptStore }) {
  const app = useApp();
  if (!msg.text.trim()) return <div data-key={msg.key} class="row-hidden" />;
  const open = isExpanded(store.convId, msg.key, false);
  return (
    <div class={`row-instructions${open ? " open" : ""}`} data-key={msg.key}>
      <button class="instr-head" aria-expanded={open} onClick={() => { app.haptic("selection"); toggleExpanded(store.convId, msg.key); }}>
        <span class="disc-chevron"><IconChevronRight /></span>
        <span class="eyebrow instr-label">System Instructions</span>
        {!open && <span class="disc-preview">{msg.text.split("\n").find((l) => l.trim()) ?? ""}</span>}
      </button>
      {open && (
        <div class="instr-body">
          <div class="selectable instr-text">{msg.text}</div>
          <div class="sys-actions">
            <button class="tool-action" onClick={() => app.copy(msg.text)}><IconCopy /> Copy</button>
            <button class="tool-action" onClick={() => openReader({ title: "System Instructions", text: msg.text })}>Open</button>
          </div>
        </div>
      )}
    </div>
  );
}

function collectResults(blocks: readonly Block[]): { results: Map<string, ToolResultBlock>; calls: Set<string>; images: ImageRef[] } {
  const results = new Map<string, ToolResultBlock>();
  const calls = new Set<string>();
  const images: ImageRef[] = [];
  for (const b of blocks) {
    if (b.type === "tool_result") {
      results.set(b.toolCallId, b);
      if (b.images?.length) images.push(...b.images);
    } else if (b.type === "tool_call") calls.add(b.toolCallId);
  }
  return { results, calls, images };
}

/** Merge consecutive thinking fragments for display (PAR-121). */
function displayBlocks(blocks: readonly Block[], hidden: ReadonlySet<number> | null | undefined): { block: Block; index: number }[] {
  const out: { block: Block; index: number }[] = [];
  blocks.forEach((b, index) => {
    if (hidden?.has(index)) return;
    const last = out[out.length - 1];
    if (b.type === "thinking" && last?.block.type === "thinking") {
      const prev = trimTrailingNewlines(last.block.text);
      out[out.length - 1] = { block: { type: "thinking", text: prev ? `${prev}\n\n${b.text.replace(/^\n+/, "")}` : b.text }, index: last.index };
    } else out.push({ block: b, index });
  });
  return out;
}

/**
 * Assistant message. The live tail renders through this same component (with
 * `live`), so completion updates the row in place instead of remounting it.
 */
function AssistantRow({ msg, store, meta, fold, live = false, chat = false, group = null }: { msg: AssistantMsg; store: TranscriptStore; meta: MessageMetadata | null; fold: AssistantFold | LiveFold | null; live?: boolean; chat?: boolean; group?: RowGroup }) {
  const app = useApp();
  const { results, calls, images } = collectResults(msg.blocks);
  const hidden = fold?.hidden;
  const all = displayBlocks(msg.blocks, hidden);
  // The end of a long turn is what matters: show its last 128 blocks, the rest in the reader.
  const capped = all.length > MAX_BLOCKS_PER_MESSAGE;
  const blocks = capped ? all.slice(all.length - MAX_BLOCKS_PER_MESSAGE) : all;
  const first = all.length - blocks.length;
  const base = msg.blockStart ?? 0;
  const liveStatus = useComputed(() => {
    const s = store.current;
    return s.retry ? "retry" : s.compactionStartedAt || s.connectionWait ? "waiting" : null;
  });
  const status = live ? liveStatus.value : null;
  const visible = all.some(({ block: b }) => (b.type !== "text" && b.type !== "thinking") || b.text.trim());
  const ctx: MessageActionContext = { app, store, convId: store.convId };
  // Shown work its folded page left out (a fold restored open, a page that came folded): fetch what renders.
  const from = blocks[0]?.index ?? msg.blocks.length;
  useEffect(() => {
    if (from >= msg.blocks.length || (chat && store.preview.peek())) return;
    const refs = msg.blocks.flatMap((b, i) => { const ref = i < from || hidden?.has(i) ? undefined : elidedRef(b); return ref ? [ref] : []; });
    if (refs.length) app.elided.want(store.convId, refs);
  }, [msg.blocks, hidden, from]);
  // The chat view's reply on its way: one working row (this turn's time), no streamed text, no tools.
  if (live && fold && "chat" in fold && fold.chat === "owner") {
    // Asleep in a long Chrono call inside the turn: no row, not even Working (F10, TUI 074afb89).
    if (chatTurnSleepsInline(app.sidebar.conversations.value.get(store.convId))) return <div data-key={msg.key} class="row-hidden" />;
    return (
      <div class="row-assistant live chat-live" data-key={msg.key}>
        {(!status || status === "retry") && <ChatWorkingRow startedAt={fold.since ?? msg.metadata?.startedAt ?? Date.now()} retrying={status === "retry"} />}
        {status !== "retry" && <LiveStatus store={store} />}
      </div>
    );
  }
  // Wholly folded (the live turn's earlier rounds): no row, so no gap where it was.
  if (!live && fold?.hidden && !all.length && !fold.summary && !images.length && (!meta || (fold as AssistantFold).metaHidden)) return <div data-key={msg.key} class="row-hidden" />;
  return (
    <div class={`row-assistant${live ? " live" : ""}${msg.suspended ? " suspended" : ""}${groupClass(group)}`} data-key={msg.key} data-fold={fold?.summary ? fold.turn : undefined}>
      {capped && (
        <button class="md-more" onClick={() => fullText(msg, ctx, (text) => openReader({ title: "Response", text }))}>
          {MAX_BLOCKS_PER_MESSAGE}-block preview · Open all {all.length} blocks
        </button>
      )}
      {fold && (live ? !status : !!fold.summary) && <TurnFoldRow fold={fold} store={store} working={live} />}
      {live && fold && "revealed" in fold && fold.revealed && <RevealedStep step={fold.revealed} store={store} />}
      {blocks.map(({ block, index }, i) => {
        const bctx: BlockContext = { app, store, convId: store.convId, key: `${msg.key}/${base + index}`, live, growing: live && first + i === all.length - 1, results, calls };
        return <BlockView key={base + index} block={block} ctx={bctx} />;
      })}
      {images.length > 0 && <ImageStrip images={images} convId={store.convId} />}
      {live && !fold && !visible && !status && <div class="working shimmer eyebrow">Working</div>}
      {live && <LiveStatus store={store} />}
      {/* In a message group only the last keeps its info line. */}
      {meta && !(fold as AssistantFold | null)?.metaHidden && !(chat && (group === "first" || group === "mid")) && (chat && !live
        ? <ChatMetaLine meta={meta} onTap={() => openMessageActions(msg, ctx)} />
        : <MetaLine meta={meta} live={live} onTap={() => openMessageActions(msg, ctx)} />)}
    </div>
  );
}

/** The live turn's newest step, already committed: it shows under the working row (its key matches the committed row's). */
function RevealedStep({ step, store }: { step: { msg: AssistantMsg; block: number }; store: TranscriptStore }) {
  const app = useApp();
  const { results, calls } = collectResults(step.msg.blocks);
  const block = step.msg.blocks[step.block];
  useEffect(() => { const ref = block && elidedRef(block); if (ref) app.elided.want(store.convId, [ref]); }, [block]);
  if (!block) return null;
  const bctx: BlockContext = { app, store, convId: store.convId, key: `${step.msg.key}/${(step.msg.blockStart ?? 0) + step.block}`, live: true, growing: false, results, calls };
  return <BlockView block={block} ctx={bctx} />;
}

/** The live assistant tail (rendered from a rAF-throttled snapshot, see Transcript). */
export function pendingAsMsg(pending: PendingAI): AssistantMsg {
  return { kind: "assistant", key: pending.key, blocks: pending.blocks, metadata: pending.metadata };
}

function LiveStatus({ store }: { store: TranscriptStore }) {
  const s = {
    retry: useComputed(() => store.current.retry).value,
    compactionStartedAt: useComputed(() => store.current.compactionStartedAt).value,
    connectionWait: useComputed(() => store.current.connectionWait).value,
  };
  const active = !!(s.retry || s.compactionStartedAt || s.connectionWait);
  const now = useSecondTick(active);
  if (s.retry) {
    const wait = Math.max(0, Math.ceil(((s.retry.resetAt ?? s.retry.at) - now) / 1000));
    const when = s.retry.resetAt ? `retrying at ${new Date(s.retry.resetAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}` : `retrying in ${wait}s`;
    return <div class="live-status warning" role="status">⟳ {s.retry.message} — {when} ({s.retry.attempt}/{s.retry.maxAttempts})…</div>;
  }
  if (s.compactionStartedAt) return <div class="live-status" role="status"><span class="spinner" /> Compacting conversation context… {formatDuration(now - s.compactionStartedAt)}</div>;
  if (s.connectionWait) return <div class="live-status warning" role="status"><span class="spinner warn" /> {s.connectionWait.label ?? "Waiting for connection…"} {formatDuration(now - s.connectionWait.startedAt)}</div>;
  return null;
}

export function MetaLine({ meta, live, onTap }: { meta: MessageMetadata; live: boolean; onTap?: () => void }) {
  const app = useApp();
  const now = useSecondTick(live);
  useLocalDay(); // "today"/"yesterday" in the finish time roll over at local midnight
  const parts = metadataParts(meta, { now, showFinish: !live, showTokens: app.settings.value.value.showTokenCounts });
  return (
    <button class={`meta-line${live ? " live" : ""}`} aria-label={metadataLabel(parts)} aria-description="Double tap for message actions" title={metadataText(parts)} onClick={onTap}>
      <span class="meta-model">{parts.model}</span>
      <span class="meta-rest">{` | ${parts.rate} tok/s | ${metadataWhen(parts)}${parts.tokens !== null ? ` | ${parts.tokens} tokens` : ""}`}</span>
    </button>
  );
}
