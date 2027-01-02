/**
 * Folded turns and notifications (TUI: tui/src/turncollapse.ts).
 *
 * By default a finished turn shows the prompt, the final reply and its footer;
 * thinking, tool calls and interim text fold behind one tappable "N tool calls"
 * row. Notifications (subagent completions, wakes, external messages…, and in a
 * top-level conversation its own subagents' messages) fold too; shown, they are
 * an automated bubble with `⚙ <reason> · from <source>` below it. The live turn
 * shows only its newest step under a working row.
 * "Show all work" (chat menu / settings) is the TUI's Ctrl+O; a tap opens one.
 *
 * Turn openings are disclosure keys (`turn:<first message key>`), so they
 * survive streaming, completion and reloads like every other disclosure.
 */
import { AGENT_MESSAGE_KIND, isAutomatedUserPrompt, isInformationalNotice, isOwnerPrompt, ownerAwaitsReply, ownerRelayedText, REACTION_KIND, SENT_MESSAGE_KIND, splitAgentMessageHeader, type Block, type MessageMetadata, type OwnerReplyMark, type UserMessageAutomation } from "../../daemon/types";
import type { AssistantMsg, Msg, UserMsg } from "../../state/transcript/model";

export const AUTOMATION_LABELS: Record<UserMessageAutomation["kind"], string> = {
  external_notification: "Notification",
  background_task_completion: "Background completion",
  chrono_wake: "Chrono",
  chrono_hard_wake: "Chrono hard wake",
  exo_send: "Exo delegation",
  subagent_completion: "Subagent completion",
  goal_continuation: "Goal continuation",
  daemon_restart: "Daemon restart",
};

export interface OwnerRelay {
  /** The owner's own words, shown in their bubble. */
  text: string;
  /** Where it came from, its parts set apart with `|`: `Discord/paramount | DM`, `WhatsApp | Mom`. */
  source: string;
  /** His message answers a quoted one in that chat (`↳ [reply-to:…]`). */
  replyTo: boolean;
}

/**
 * His relayed words as his bubble shows them (TUI relayBubbleText): without the
 * WhatsApp `/ai` he typed to address the agent. Where it came from (TUI
 * relayProvenance): the app and, from a chat with others in it, that chat (the
 * notification's second line, `Mom [chat:…]`) rather than the notification
 * source's name; else the source's parts, all set apart with `|` like the
 * metadata rows (F20, F30).
 */
function relayParts(full: string, words: string): OwnerRelay {
  const lines = full.split("\n");
  const trigger = lines.findIndex((l) => l.startsWith("→ "));
  const [app, kind, ...rest] = notificationPreview(lines[0] ?? "").split(" · ");
  const chat = /^[^\n]*\n([^\n[]+?)[ \t]*\[(?:chat|ch):[^\]\n]*\][ \t]*(?:\n|$)/.exec(full)?.[1]?.trim();
  const parts = chat && kind && !/\bDM$/.test(kind) ? [app, chat] : [app, kind, ...rest];
  const bare = words.replace(/^\/ai(?:\s+|$)/i, "");
  return {
    text: bare.trim() ? bare : words,
    source: parts.filter(Boolean).join(" | "),
    replyTo: trigger >= 0 && /↳ \[reply-to:/.test(lines[trigger]!),
  };
}

const relays = new WeakMap<object, OwnerRelay | null>();

/**
 * A notification relaying the owner's own message (their Discord DM, a
 * WhatsApp /ai command) reads as their message (shared `ownerRelayedText`:
 * the TOOL_STANDARD `→ Name <id> [owner] …:` trigger line).
 */
export function ownerRelay(m: UserMsg): OwnerRelay | null {
  if (relays.has(m)) return relays.get(m)!;
  const automation = m.automation ?? m.metadata?.automation;
  const text = ownerRelayedText(m.text, automation ? { automation } : null);
  const relay = text === null ? null : relayParts(m.text, text);
  relays.set(m, relay);
  return relay;
}

export interface UserBubble {
  /** Drawn in the automated colour: not the owner's own words. */
  automated: boolean;
  /** The line under it: why it is there, or where the owner's relayed words came from. */
  label: string | null;
}

/** His own words, typed or relayed from his Discord/WhatsApp (TUI ownerWords). */
export function ownerWords(text: string, automation: UserMessageAutomation | undefined): boolean {
  return !automation || ownerRelayedText(text, { automation }) !== null;
}

/**
 * How a user-role message's bubble reads (TUI: ownerWords, parentPromptLabel).
 * Only the owner's own words, typed or relayed from their Discord/WhatsApp, get
 * their bubble's colour. Another conversation's prompt (a parent's delegation,
 * a child's `exo queue` report) is automated, `⚙ Exo delegation · from <title>`
 * below it, by the sender's title, else its id.
 */
export function userBubble(m: UserMsg, conversationTitle: (id: string) => string | null | undefined): UserBubble {
  const relay = ownerRelay(m);
  if (relay) return { automated: false, label: `via ${relay.source}` };
  const automation = m.automation ?? m.metadata?.automation;
  if (!automation) return { automated: false, label: null };
  const name = AUTOMATION_LABELS[automation.kind] ?? automation.kind;
  if (automation.kind !== "exo_send") return { automated: true, label: `⚙ ${name}` };
  const sender = automation.sourceId ? conversationTitle(automation.sourceId) || automation.sourceId : "another conversation";
  return { automated: true, label: `⚙ ${name} · from ${sender}` };
}

/**
 * Whether a conversation is one of the open conversation's subagents. Given
 * only for a top-level conversation (TUI: PlanHistoryInput.isOwnSubagent).
 */
export type OwnSubagent = (id: string) => boolean;

/**
 * Label of a user-role message the user did not type, or null for their own.
 * In a top-level conversation (`ownSubagent` given) its own subagents' messages
 * (an `exo message` up, an `exo queue` report) are notifications too, except,
 * outside the chat (`chat` false), an agent's message with its header: that
 * reads as from the agent (agentMessageFrom).
 */
export function notificationLabel(m: UserMsg, ownSubagent?: OwnSubagent, chat = false): string | null {
  const automation = m.automation ?? m.metadata?.automation;
  if (!isAutomatedUserPrompt(m.text, automation ? { automation } : null) || ownerRelay(m)) return null;
  // A parent conversation's delegation or follow-up is this conversation's prompt.
  if (automation?.kind === "exo_send") {
    if (!chat && splitAgentMessageHeader(m.text).header) return null;
    return automation.sourceId && ownSubagent?.(automation.sourceId) ? AUTOMATION_LABELS.exo_send : null;
  }
  return automation ? AUTOMATION_LABELS[automation.kind] ?? "Notification" : "Notification";
}

/** The header Exocortex puts on an external notification: `[notification] Tool/account · kind`. */
const EXTERNAL_NOTIFICATION_HEADER = /^\[notification\][ \t]+\S[^\n]*/;

/**
 * A notification shown in full: the automated bubble, with why it is there below
 * (TUI: notificationSource/notificationProvenance). The sender is the subagent a
 * completion or message comes from, or the channel of an external notification.
 */
export function notificationBubble(text: string, automation: UserMessageAutomation | undefined, label: string, conversationTitle: (id: string) => string | null | undefined): UserBubble {
  let source: string | null = null;
  if (automation?.kind === "exo_send") {
    source = automation.sourceId ? conversationTitle(automation.sourceId) || automation.sourceId : "another conversation";
  } else if (automation?.kind === "subagent_completion" && automation.sourceId) {
    source = conversationTitle(automation.sourceId) || automation.sourceId;
  } else if (automation?.kind === "external_notification") {
    const header = EXTERNAL_NOTIFICATION_HEADER.exec(text);
    source = header ? notificationPreview(header[0]) || null : null;
  }
  return { automated: true, label: `⚙ ${label}${source ? ` · from ${source}` : ""}` };
}

/** One plain line of text another conversation wrote (a title, a task). */
function plainLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * A message another agent sent with `exo message` (a subagent's report, or a
 * reply to a message this conversation sent), outside the chat: it reads as
 * from that agent, `← <its title> | woken by: <…>` (or `| reply`) above its
 * body, the header the model reads stripped (TUI turncollapse.ts
 * agentMessagePlan; Exocortex docs/delegation-models.md "Display"). Null for
 * any other prompt. The chat leaves it out with all automated input.
 */
export function agentMessageFrom(m: UserMsg, conversationTitle: (id: string) => string | null | undefined): { provenance: string; body: string } | null {
  const automation = m.automation ?? m.metadata?.automation;
  if (automation?.kind !== "exo_send") return null;
  const { header, body } = splitAgentMessageHeader(m.text);
  if (!header) return null;
  const sender = automation.sourceId ?? header.from;
  const title = plainLine(conversationTitle(sender) || header.title || header.from);
  const why = header.relation === "reply" ? "reply" : header.wokenBy ? `woken by: ${plainLine(header.wokenBy)}` : null;
  return { provenance: `← ${title}${why ? ` | ${why}` : ""}`, body };
}

/**
 * The open conversation's own subagents, when it is top-level (its summary
 * names no parent); null for a subagent's conversation or one not listed yet.
 */
export function ownSubagentIds(convId: string, conversations: ReadonlyMap<string, { id: string; parentConversationId?: string }>): ReadonlySet<string> | null {
  const own = conversations.get(convId);
  if (!own || own.parentConversationId) return null;
  const ids = new Set<string>();
  for (const conv of conversations.values()) if (conv.parentConversationId === convId) ids.add(conv.id);
  return ids;
}

const PREVIEW_NOISE = /\s*(?:↳\s*)?(?:\[(?:ch|dm|msg|thread|chat|guild|reply-to):[^\]]*\]|<@!?\d+>)/g;
const PREVIEW_ENVELOPE = /^\[(?:notification|chrono (?:hard )?wake:[^\]]*|external notification[^\]]*)\]\s*/;
const PREVIEW_AGENT_TAIL = /\n\s*\n(?:Action|Filter output):[\s\S]*$/;

/** The first meaningful words of a notification, on one line. */
export function notificationPreview(text: string): string {
  return text
    .replace(PREVIEW_AGENT_TAIL, "")
    .replace(PREVIEW_ENVELOPE, "")
    .replace(PREVIEW_NOISE, "")
    .replace(/\s+/g, " ")
    .trim();
}

export interface AssistantFold {
  /** Display block indices (msg.blocks indices) folded away; null shows every block. */
  hidden: ReadonlySet<number> | null;
  /** "5 tool calls, 1 message" above this message's blocks, or null. */
  summary: string | null;
  /** Disclosure key of the turn. */
  turn: string;
  open: boolean;
  /** A folded turn with no reply drops its footer (model, tok/s, time). */
  metaHidden?: boolean;
}

export interface LiveFold {
  hidden: ReadonlySet<number> | null;
  summary: string | null;
  turn: string;
  open: boolean;
  /**
   * The newest step when it is already committed (opened mid-turn, or a new
   * round not streaming yet): it renders under the working row, not in the
   * committed rows above it, so the row never sits below the latest command.
   */
  revealed?: { msg: AssistantMsg; block: number } | null;
  /**
   * The chat view's live turn: "owner" answers him (only a `Working · 12s`
   * row shows), "quiet" answers nothing of his (nothing shows). Absent
   * outside the chat view.
   */
  chat?: "owner" | "quiet";
  /**
   * A quiet turn his queued message waits on: the Working row shows anyway, its
   * clock from his oldest queued message (TUI 4b634f33); the work stays hidden.
   */
  since?: number;
}

/**
 * A message in a run of background turns: consecutive notification-triggered
 * turns that end without a reply fold into one row on the run's first message
 * (TUI: turncollapse.ts planRuns). A notification-triggered turn with a reply
 * right after joins the run; its reply and footer stay visible.
 */
export interface RunFold {
  /** Disclosure key of the run (`run:<first message key>`). */
  run: string;
  open: boolean;
  /** The run's row text, on its first message only. */
  header: string | null;
  /** The notification label when the run is a single turn (styled like a notification row). */
  label: string | null;
  /** Its preview, for a single-turn run. */
  preview: string | null;
}

/**
 * Gutter style (default): a message folded into a group stays out of sight;
 * the group's thin left-edge marker sits on the next reply (`host`) or, with
 * no reply to carry it, on a zero-height row of its own (`line`).
 */
export interface GutterEntry {
  /** Disclosure key of the fold group (`group:<first message key>`). */
  group: string;
  open: boolean;
  role: "hidden" | "host" | "line";
  /** Draw the marker (Settings → fold marks); off, it only lets Find in chat open the group. */
  mark: boolean;
}

export type FoldStyle = "gutter" | "rows";

/**
 * A notification folded into its turn's work row: no row of its own; shown in
 * full while that turn (`turn`) is open.
 */
export interface MergedFold {
  turn: string;
  open: boolean;
  /** The opened turn's row (`5 tool calls`), on its first notification: it leads what it opened. */
  lead?: string;
}

export interface FoldPlan {
  byKey: Map<string, AssistantFold>;
  live: LiveFold | null;
  /** Gutter style: messages in fold groups, by key. */
  gutter: Map<string, GutterEntry>;
  /**
   * Notifications folded into their turn's work row, by key: no row of their
   * own; shown in full while that turn (`turn`) is open.
   */
  merged: Map<string, MergedFold>;
  /** Messages in runs of background turns, by key. A closed run hides every member but its header. */
  runs: Map<string, RunFold>;
  /** The chat view: messages of quiet work, which leave no row at all (planChat). */
  chatHidden: ReadonlySet<string>;
}

/** The chat view's options for planFold. */
export interface ChatPlan {
  /** The loaded messages start the transcript (no older page): the live turn's scan may end there. */
  startsTranscript: boolean;
}

function hasText(b: Block): boolean {
  return b.type === "text" && b.text.trim().length > 0;
}

function isTool(b: Block): boolean {
  return b.type === "tool_call" || b.type === "tool_result";
}

export function workSummary(toolCalls: number, texts: number): string | null {
  const parts: string[] = [];
  if (toolCalls) parts.push(`${toolCalls} tool call${toolCalls === 1 ? "" : "s"}`);
  if (texts) parts.push(`${texts} message${texts === 1 ? "" : "s"}`);
  return parts.length ? parts.join(", ") : null;
}

/** The step a live turn is on: streaming text, else its newest tool call; -1 when neither. */
function latestStep(blocks: readonly Block[]): number {
  const last = blocks.length - 1;
  if (last >= 0 && hasText(blocks[last]!)) return last;
  for (let i = last; i >= 0; i--) if (blocks[i]!.type === "tool_call") return i;
  return -1;
}

/**
 * All live-block inputs to planFolded. A chunk extending the same visible
 * step leaves the history plan intact. Replacements (streaming_sync) can
 * change the step and counts without changing the number of blocks.
 */
export function liveFoldShape(blocks: readonly Block[]): string {
  const step = latestStep(blocks);
  let calls = 0, texts = 0;
  for (let i = 0; i < blocks.length; i++) {
    if (i === step) continue;
    const block = blocks[i]!;
    if (block.type === "tool_call") calls++;
    else if (hasText(block)) texts++;
  }
  return `${blocks.length}:${step}:${calls}:${texts}`;
}

export const turnKey = (head: Msg): string => `turn:${head.key}`;

/** An informational transcript notice (TUI: isInformationalNotice): it folds with its turn's work. */
export function isNotice(m: Msg): boolean {
  return m.kind === "system" && isInformationalNotice(m);
}

/**
 * Plan every assistant row of `msgs` (plus the live tail's blocks when a turn
 * is streaming). Pure; `isOpen(turnKey)` reads the disclosure store.
 * `runStartedAt` is the live run's start (the pending message's `startedAt`):
 * messages delivered into the run don't start a new turn for the working row.
 */
export function planFold(msgs: readonly Msg[], liveBlocks: readonly Block[] | null, isOpen: (turn: string) => boolean, style: FoldStyle = "gutter", marks = true, runStartedAt?: number, ownSubagent?: OwnSubagent, chat?: ChatPlan): FoldPlan {
  const plan = planFolded(msgs, liveBlocks, isOpen, style, marks, runStartedAt, ownSubagent, !!chat);
  if (!chat) return plan;
  const { hidden, live } = planChat(msgs, liveBlocks !== null, chat.startsTranscript, runStartedAt);
  // Like a messaging app's typing row: the live turn's work and streaming text stay out until the reply is in.
  return { ...plan, chatHidden: hidden, live: plan.live && live ? { ...plan.live, chat: live, hidden: new Set(liveBlocks!.map((_, i) => i)), revealed: null, open: false } : plan.live };
}

const NO_KEYS: ReadonlySet<string> = new Set();

function planFolded(msgs: readonly Msg[], liveBlocks: readonly Block[] | null, isOpen: (turn: string) => boolean, style: FoldStyle, marks: boolean, runStartedAt: number | undefined, ownSubagent: OwnSubagent | undefined, chat: boolean): FoldPlan {
  const byKey = new Map<string, AssistantFold>();
  const merged = new Map<string, MergedFold>();
  let live: LiveFold | null = null;
  // Where the running turn's work starts (its prompt, or earlier: messages delivered into it).
  let liveRunFrom = msgs.length;
  const finished: Array<[number, number]> = [];
  let start = 0;
  // Notifications delivered while another turn ran have no answer of their own
  // (the next message is another prompt): they join the next turn's work row.
  let orphanStart = -1;
  const orphans: string[] = [];
  const hiddenBy = new Map<AssistantMsg, Set<number>>();
  for (let i = 0; i <= msgs.length; i++) {
    if (i < msgs.length && (i === 0 || msgs[i]!.kind !== "user")) continue;
    const inProgress = i === msgs.length && liveBlocks !== null;
    const head = msgs[start];
    const headLabel = head?.kind === "user" && !head.metadata?.system ? notificationLabel(head, ownSubagent, chat) : null;
    if (!inProgress && i < msgs.length && i - start === 1 && headLabel) {
      if (orphanStart < 0) orphanStart = start;
      orphans.push(headLabel);
      start = i;
      continue;
    }
    if (head || inProgress) {
      const turn = head ? turnKey(head) : "turn:live";
      const open = isOpen(turn);
      const assistants: { msg: AssistantMsg }[] = [];
      for (let j = start; j < i; j++) if (msgs[j]!.kind === "assistant") assistants.push({ msg: msgs[j] as AssistantMsg });
      const liveLatest = inProgress ? latestStep(liveBlocks!) : -1;
      // Earlier turns of the same run, before messages delivered into it (TUI: liveRunStart).
      const runFrom = inProgress ? liveRunStart(msgs, start, runStartedAt) : start;
      if (inProgress) liveRunFrom = runFrom;
      const runBefore: AssistantMsg[] = [];
      for (let j = runFrom; j < start; j++) if (msgs[j]!.kind === "assistant") runBefore.push(msgs[j] as AssistantMsg);
      let reveal: { msg: AssistantMsg; block: number } | null = null;
      if (inProgress && liveLatest < 0) {
        for (let j = assistants.length - 1; j >= 0 && !reveal; j--) {
          const b = latestStep(assistants[j]!.msg.blocks);
          if (b >= 0) reveal = { msg: assistants[j]!.msg, block: b };
        }
        // From before a delivered message only a command stays: text there is a reply, already in view.
        for (let j = runBefore.length - 1; j >= 0 && !reveal; j--) {
          const b = latestStep(runBefore[j]!.blocks);
          if (b < 0) continue;
          if (runBefore[j]!.blocks[b]!.type === "tool_call" && !byKey.get(runBefore[j]!.key)?.open) reveal = { msg: runBefore[j]!, block: b };
          break;
        }
      }
      // The final reply is the text after the last tool block.
      let lastTool: { msg: AssistantMsg; block: number } | null = null;
      for (let j = assistants.length - 1; j >= 0 && !lastTool; j--) {
        const blocks = assistants[j]!.msg.blocks;
        for (let b = blocks.length - 1; b >= 0; b--) if (isTool(blocks[b]!)) { lastTool = { msg: assistants[j]!.msg, block: b }; break; }
      }
      const lastToolAt = lastTool ? assistants.findIndex((a) => a.msg === lastTool!.msg) : -1;
      let toolCalls = 0, texts = 0, host: AssistantMsg | null = null;
      const hiddenOf = new Map<AssistantMsg, Set<number>>();
      assistants.forEach(({ msg }, at) => {
        const hidden = new Set<number>();
        msg.blocks.forEach((b, bi) => {
          // A live turn's committed steps all fold; the newest renders under its working row.
          const isReveal = !!reveal && reveal.msg === msg && reveal.block === bi;
          const work = inProgress || at < lastToolAt || (at === lastToolAt && bi <= lastTool!.block) || b.type === "thinking";
          if (!work) return;
          hidden.add(bi);
          if (isReveal) return;
          if (b.type === "tool_call") toolCalls++;
          else if (hasText(b)) texts++;
        });
        if (!host && hidden.size) host = msg;
        hiddenOf.set(msg, hidden);
        hiddenBy.set(msg, hidden);
      });
      // The whole run's folded work counts: a message delivered into it does not reset the count.
      for (const msg of runBefore) {
        msg.blocks.forEach((b, bi) => {
          if (!hiddenBy.get(msg)?.has(bi) || (reveal?.msg === msg && reveal.block === bi)) return;
          if (b.type === "tool_call") toolCalls++;
          else if (hasText(b)) texts++;
        });
        // Their count moved to the working row.
        const earlier = byKey.get(msg.key);
        if (earlier?.summary && !earlier.open) byKey.set(msg.key, { ...earlier, summary: null });
      }
      let liveHidden: Set<number> | null = null;
      if (inProgress) {
        liveHidden = new Set();
        liveBlocks!.forEach((b, bi) => {
          if (bi === liveLatest) return;
          liveHidden!.add(bi);
          if (b.type === "tool_call") toolCalls++;
          else if (hasText(b)) texts++;
        });
      }
      // The notification that started the turn (and any delivered before it) lead its work row.
      const answered = assistants.length > 0 || inProgress;
      const ownMerged = !!headLabel && answered;
      const absorbed = orphans.length > 0 && answered;
      const rowLabel = combineLabels([...(absorbed ? orphans : []), ...(ownMerged ? [headLabel!] : [])]);
      if (rowLabel && !host) host = assistants[0]?.msg ?? null;
      const reply = assistants.some(({ msg }) => msg.blocks.some((b, bi) => hasText(b) && !hiddenOf.get(msg)!.has(bi)));
      const summary = [rowLabel, workSummary(toolCalls, texts)].filter(Boolean).join(" · ") || null;
      // Opened, the row leads what it opened: above the turn's first notification, never below them.
      const lead = open && !inProgress && rowLabel && summary ? summary : null;
      const leadAt = absorbed ? orphanStart : start;
      if (ownMerged) merged.set(head!.key, { turn, open, ...(lead && leadAt === start ? { lead } : {}) });
      // Informational notices (a daemon restart, a retry…) fold with the turn's work.
      for (let j = start; j < i; j++) if (isNotice(msgs[j]!)) merged.set(msgs[j]!.key, { turn, open });
      if (absorbed) for (let j = orphanStart; j < start; j++) merged.set(msgs[j]!.key, { turn, open, ...(lead && j === leadAt ? { lead } : {}) });
      for (const { msg } of assistants) {
        byKey.set(msg.key, {
          hidden: open ? null : hiddenOf.get(msg)!,
          // A live turn's summary sits on its working row.
          summary: !inProgress && !lead && msg === host ? summary : null,
          turn,
          open,
          // A folded turn with nothing to read drops its footer.
          ...(!open && !inProgress && !reply ? { metaHidden: true } : {}),
        });
      }
      if (inProgress) live = { hidden: open ? null : liveHidden, summary, turn, open, revealed: open ? null : reveal };
      else if (head) finished.push([absorbed ? orphanStart : start, i]);
    }
    orphanStart = -1;
    orphans.length = 0;
    start = i;
  }
  if (style === "rows") return { byKey, live, merged, runs: planRuns(msgs, finished, byKey, isOpen, ownSubagent, chat), gutter: new Map(), chatHidden: NO_KEYS };
  const liveFrom = liveBlocks === null ? msgs.length : liveTurnStart(msgs);
  const run = live ? { from: liveRunFrom, turn: live.turn } : null;
  return { byKey, live, merged, runs: new Map(), gutter: planGutter(msgs, liveFrom, byKey, merged, isOpen, marks, ownSubagent, run, chat), chatHidden: NO_KEYS };
}

// ── Chat view (TUI: turncollapse.ts planChat) ───────────────────────

/** A sent message (send_user_message): every view shows it as the agent's message. */
export function isSentMessage(m: Msg): boolean {
  return m.kind === "system" && m.metadata?.kind === SENT_MESSAGE_KIND;
}

/**
 * A message the agent sent another conversation (`exo message`: its report to
 * its parent, a reply to one that asked it), in its own transcript: every view
 * shows it muted with `→ <receiver>`; the chat keeps it in quiet work. Not a
 * message to him: never unread, a ping, his reply, or something to reply or react to.
 */
export function isAgentMessage(m: Msg): boolean {
  return m.kind === "system" && m.metadata?.kind === AGENT_MESSAGE_KIND;
}

/** How the owner-reply scan reads a message (shared ownerAwaitsReply). */
function ownerReplyMark(m: Msg): OwnerReplyMark {
  if (m.kind === "assistant") return m.metadata?.ownerReply !== undefined ? "stamped" : null;
  if (m.kind !== "user") return null;
  const automation = m.automation ?? m.metadata?.automation;
  return isOwnerPrompt(m.text, automation ? { automation } : null) ? "owner" : null;
}

/**
 * Whether the live turn answers the owner: a message of his still waits.
 * `startsTranscript`: nothing older is left to load (else an unseen message of
 * his may wait, and the turn counts as his).
 */
export function liveTurnAwaitsOwner(msgs: readonly Msg[], startsTranscript: boolean): boolean {
  return ownerAwaitsReply(msgs, msgs.length, ownerReplyMark, startsTranscript);
}

/**
 * When his oldest message no turn has answered yet was sent (the
 * ownerAwaitsReply scan back from `end`), or null when none waits (TUI
 * ownerWaitingSince).
 */
export function ownerWaitingSince(msgs: readonly Msg[], end: number): number | null {
  let since: number | null = null;
  for (let i = Math.min(end, msgs.length) - 1; i >= 0; i--) {
    const m = msgs[i]!;
    const found = ownerReplyMark(m);
    if (found === "stamped") break;
    if (found === "owner" && m.kind === "user" && m.metadata?.startedAt !== undefined) since = m.metadata.startedAt;
  }
  return since;
}

/** Whether the turn `meta` began with the prompt just before it (not a replay or a resumed run). */
function hasOwnPrompt(msgs: readonly Msg[], before: number, meta: MessageMetadata): boolean {
  for (let i = before - 1; i >= 0; i--) {
    const m = msgs[i]!;
    if (m.kind === "user" && !m.metadata?.system) return m.metadata?.startedAt === meta.startedAt;
  }
  return false;
}

/**
 * Where the chat counts a turn's time from (TUI chatTurnMetadata, ee0e0af3):
 * how long he waited, from his oldest message it answers, or the turn's start
 * when that is later (it waited in the queue). A turn a daemon restart replayed
 * has no start of its own, so it counts from his message. A turn answering
 * nothing of his keeps its own start, or a replay its work timer.
 */
export function chatTurnMetadata(msgs: readonly Msg[], before: number, meta: MessageMetadata): MessageMetadata {
  const ownPrompt = hasOwnPrompt(msgs, before, meta);
  const since = ownerWaitingSince(msgs, before);
  if (since !== null) return { ...meta, startedAt: ownPrompt ? Math.max(since, meta.startedAt) : since };
  if (ownPrompt || meta.workTimerStartedAt === undefined || meta.workTimerStartedAt >= meta.startedAt) return meta;
  return { ...meta, startedAt: meta.workTimerStartedAt };
}

/** A message the chat keeps even inside quiet work: a sent message, an agent's message to another conversation, an error, the system instructions. */
function chatKeeps(m: Msg): boolean {
  if (m.kind === "instructions") return true;
  return m.kind === "system" && !isReaction(m) && (isSentMessage(m) || !isInformationalNotice(m));
}

/** The agent's reaction to one of his messages (react_to_message): a chip under that message, never a row. */
export function isReaction(m: Msg): boolean {
  return m.kind === "system" && m.metadata?.kind === REACTION_KIND;
}

/**
 * The agent's reactions to his messages, newest winning (a second reaction
 * replaces the first). By his message's chat id (`metadata.messageId`), and
 * by its time for his messages that came in live, whose echo has no id yet
 * (the reaction's target keeps his message's start).
 */
export interface ChatReactions { byId: ReadonlyMap<string, string>; byAt: ReadonlyMap<number, string> }

export function chatReactions(msgs: readonly Msg[]): ChatReactions | null {
  let byId: Map<string, string> | null = null;
  let byAt: Map<number, string> | null = null;
  for (const m of msgs) {
    const reaction = m.kind === "system" && isReaction(m) ? m.metadata?.reaction : undefined;
    if (!reaction?.target?.id || !reaction.emoji) continue;
    (byId ??= new Map()).set(reaction.target.id, reaction.emoji);
    if (Number.isFinite(reaction.target.at)) (byAt ??= new Map()).set(reaction.target.at, reaction.emoji);
  }
  return byId ? { byId, byAt: byAt ?? new Map() } : null;
}

/** The reaction under his message, if any. */
export function reactionFor(m: Msg, reactions: ChatReactions | null): string | null {
  if (!reactions || m.kind !== "user") return null;
  const id = m.metadata?.messageId;
  if (id) return reactions.byId.get(id) ?? null;
  const at = m.metadata?.startedAt;
  return at !== undefined && isOwnerPrompt(m.text, m.automation ? { automation: m.automation } : m.metadata) ? reactions.byAt.get(at) ?? null : null;
}

/**
 * Fold quiet work out of the chat: every turn whose final message the daemon
 * stamped ownerReply: false, with the unstamped turns just before it that no
 * message of the owner's started (an interrupted part of the same automated
 * run), and the live turn when it answers nothing of his. Sent messages and
 * errors stay. Clients follow the stamp; unstamped history shows as before.
 */
export function planChat(msgs: readonly Msg[], live: boolean, startsTranscript: boolean, runStartedAt?: number): { hidden: Set<string>; live: "owner" | "quiet" | null } {
  const hidden = new Set<string>();
  const hide = (from: number, to: number) => {
    for (let i = from; i < to; i++) if (!chatKeeps(msgs[i]!)) hidden.add(msgs[i]!.key);
  };
  const count = msgs.length;
  // Only his own words are his bubbles: an automated prompt (a wake, another
  // conversation's message, a restart's replay note) never shows, even when
  // the turn it starts ends as his reply (TUI 6530a953).
  // His relayed messages (Discord, WhatsApp) are answered where they came from:
  // they show only above an old reply to one, stamped his reply (below; TUI c94b2481).
  const relayed = (m: Msg) => m.kind === "user" && ownerRelay(m) !== null;
  for (const m of msgs) if (m.kind === "user" && ownerReplyMark(m) !== "owner" && !relayed(m)) hidden.add(m.key);
  const liveFrom = live ? liveTurnStart(msgs) : count;
  for (let i = liveFrom; i < count; i++) if (relayed(msgs[i]!)) hidden.add(msgs[i]!.key);
  let liveChat: "owner" | "quiet" | null = null;
  if (live) {
    const answers = liveTurnAwaitsOwner(msgs, startsTranscript);
    if (!answers) hide(liveFrom, count);
    liveChat = answers ? "owner" : "quiet";
  }
  // Turns, newest first: [from, to) from a user message to the next.
  let to = liveFrom;
  let quiet = false;
  // The newer turn carries this one's run on (his message joined it mid-run, or
  // a restart's replay resumed it): unanswered, its text was work, not a reply.
  let carriedOn = live ? continuesRun(msgs, liveFrom, count, runStartedAt) : false;
  while (to > 0) {
    let from = to - 1;
    while (from > 0 && msgs[from]!.kind !== "user") from--;
    let stamp: boolean | undefined;
    for (let i = to - 1; i >= from && stamp === undefined; i--) {
      const m = msgs[i]!;
      if (m.kind === "assistant" && m.metadata?.ownerReply !== undefined) stamp = m.metadata.ownerReply;
    }
    const ownerHead = ownerReplyMark(msgs[from]!) === "owner";
    if (relayed(msgs[from]!) && stamp !== true) hidden.add(msgs[from]!.key);
    // A quiet turn's unstamped predecessors without an owner's prompt belong to its run.
    quiet = stamp === false || (quiet && stamp === undefined && !ownerHead);
    // His own message always shows: a turn that answered it with a message or a reaction is quiet work (TUI 6716fe81).
    if (quiet) hide(ownerHead ? from + 1 : from, to);
    else if (carriedOn && stamp === undefined) hide(ownerHead ? from + 1 : from, to);
    if (ownerHead) quiet = false;
    carriedOn = continuesRun(msgs, from, to, undefined);
    to = from;
  }
  return { hidden, live: liveChat };
}

/**
 * Whether the turn [from, to) carries an earlier one's run on rather than
 * starting its own: its prompt was delivered into a run already going (the
 * run's work is stamped with a start before the prompt), or it is a restart's
 * replay. `runStartedAt`: the live run's start, when the turn is still going.
 */
function continuesRun(msgs: readonly Msg[], from: number, to: number, runStartedAt: number | undefined): boolean {
  const head = msgs[from];
  if (head?.kind !== "user") return false;
  if ((head.automation ?? head.metadata?.automation)?.kind === "daemon_restart") return true;
  const sentAt = head.metadata?.startedAt;
  if (sentAt === undefined || sentAt === null) return false;
  let runStart = runStartedAt;
  for (let i = from + 1; i < to && runStart === undefined; i++) {
    const m = msgs[i]!;
    if (m.kind === "assistant") runStart = m.metadata?.startedAt ?? undefined;
  }
  return runStart !== undefined && runStart < sentAt;
}

/**
 * A message delivered into the running turn (a next-turn or steering prompt, a
 * notification): queued, and stamped after the run started. A prompt that
 * started its own run (a message-end handoff) carries the run's start.
 */
function deliveredMidRun(m: Msg, runStartedAt: number | undefined): boolean {
  return m.kind === "user" && runStartedAt !== undefined && !!m.metadata?.queueEntryId && (m.metadata.startedAt ?? 0) > runStartedAt;
}

/** Where the running turn's work starts: its live turn, reaching back past messages delivered into it. */
function liveRunStart(msgs: readonly Msg[], liveStart: number, runStartedAt: number | undefined): number {
  let at = liveStart;
  while (at > 0 && deliveredMidRun(msgs[at]!, runStartedAt)) {
    at--;
    while (at > 0 && msgs[at]!.kind !== "user") at--;
  }
  return at;
}

function liveTurnStart(msgs: readonly Msg[]): number {
  for (let i = msgs.length - 1; i > 0; i--) if (msgs[i]!.kind === "user") return i;
  return 0;
}

// ── Gutter style (TUI: turncollapse.ts planGutter) ──────────────────

interface Segment { from: number; to: number; head: "owner" | "note" | "none"; reply: boolean; folded: boolean; host: number }

function planGutter(
  msgs: readonly Msg[],
  liveFrom: number,
  byKey: Map<string, AssistantFold>,
  merged: Map<string, MergedFold>,
  isOpen: (key: string) => boolean,
  marks: boolean,
  ownSubagent?: OwnSubagent,
  /** The running turn: where its work starts (before messages delivered into it) and its working row's key. */
  liveRun: { from: number; turn: string } | null = null,
  chat = false,
): Map<string, GutterEntry> {
  const out = new Map<string, GutterEntry>();
  const isNote = (m: Msg) => m.kind === "user" && !m.metadata?.system && notificationLabel(m, ownSubagent, chat) !== null;
  const segment = (from: number, to: number): Segment => {
    const first = msgs[from]!;
    const head = first.kind !== "user" ? "none" : isNote(first) ? "note" : "owner";
    let reply = false, folded = head === "note", host = -1;
    for (let j = from; j < to; j++) {
      const m = msgs[j]!;
      if (isNotice(m)) folded = true;
      if (m.kind !== "assistant") continue;
      const hidden = byKey.get(m.key)?.hidden;
      let shows = false;
      m.blocks.forEach((b, i) => {
        // Attached images show under their message even when its tool calls fold: a message
        // delivered into the turn after them must not fold them away with the work before it.
        if (b.type === "tool_result" && b.images?.length) shows = true;
        if (hidden?.has(i)) { if (b.type === "tool_call" || hasText(b)) folded = true; }
        else if (hasText(b)) shows = true;
      });
      if (shows) { reply = true; if (host < 0) host = j; }
    }
    return { from, to, head, reply, folded, host };
  };
  /** Members as the opened group shows them (like Show all work), or out of sight. */
  const members = (list: readonly Segment[], group: string, open: boolean, keep: Segment | null) => {
    for (const seg of list) {
      for (let j = seg.from; j < seg.to; j++) {
        const m = msgs[j]!;
        if ((m.kind === "user" && isNote(m)) || isNotice(m)) {
          if (open) merged.set(m.key, { turn: group, open: true });
          out.set(m.key, { group, open, role: "hidden", mark: marks });
        } else if (m.kind === "assistant") {
          const fold = byKey.get(m.key);
          if (!fold) continue;
          if (open) byKey.set(m.key, { ...fold, hidden: null, summary: null, metaHidden: false });
          else if (seg === keep) byKey.set(m.key, { ...fold, summary: null });
          // Open, every member carries the marker (one line down the opened stretch; a tap closes it).
          if (open || seg !== keep) out.set(m.key, { group, open, role: "hidden", mark: marks });
        }
      }
    }
  };
  const anchored = (list: readonly Segment[]) => {
    if (!list.some((seg) => seg.folded)) {
      for (const seg of list) for (let j = seg.from; j < seg.to; j++) { const f = byKey.get(msgs[j]!.key); if (f?.summary) byKey.set(msgs[j]!.key, { ...f, summary: null }); }
      return;
    }
    const reply = list[list.length - 1]!;
    const group = `group:${msgs[list[0]!.from]!.key}`;
    const open = isOpen(group);
    members(list, group, open, reply);
    out.set(msgs[reply.host]!.key, { group, open, role: "host", mark: marks });
  };
  const unanchored = (all: readonly Segment[]) => {
    // The running turn's own work before a message delivered into it has no answer yet: it
    // is counted on the working row and opens with it, never a "nothing answered" line.
    const inRun = liveRun ? all.filter((seg) => seg.from >= liveRun.from) : [];
    if (inRun.some((seg) => seg.folded)) members(inRun, liveRun!.turn, isOpen(liveRun!.turn), null);
    const list = inRun.length ? all.filter((seg) => seg.from < liveRun!.from) : all;
    if (!list.some((seg) => seg.folded)) return;
    const group = `group:${msgs[list[0]!.from]!.key}`;
    const open = isOpen(group);
    // Nothing answered after them: they go without a trace, as in the TUI (Find in chat still opens them).
    members(list, group, open, null);
  };
  let stretch: Segment[] = [];
  let from = 0;
  for (let i = 1; i <= liveFrom; i++) {
    if (i < liveFrom && msgs[i]!.kind !== "user") continue;
    if (from >= i) continue;
    const seg = segment(from, i);
    from = i;
    if (seg.head === "owner") {
      unanchored(stretch);
      stretch = [];
      if (seg.reply) anchored([seg]);
      else if (seg.folded) stretch.push(seg);
      continue;
    }
    stretch.push(seg);
    if (seg.reply) { anchored(stretch); stretch = []; }
  }
  unanchored(stretch);
  return out;
}

/** Same gutter entry: keeps memoised rows from re-rendering. */
export function sameGutter(a: GutterEntry | null | undefined, b: GutterEntry | null | undefined): boolean {
  return a === b || (!!a && !!b && a.group === b.group && a.open === b.open && a.role === b.role && a.mark === b.mark);
}

/** `Subagent completion`, `Chrono ×2`, or `3 notifications`. */
function combineLabels(labels: readonly string[]): string | null {
  if (!labels.length) return null;
  if (labels.every((l) => l === labels[0])) return labels.length === 1 ? labels[0]! : `${labels[0]} ×${labels.length}`;
  return `${labels.length} notifications`;
}

interface TurnShape { from: number; to: number; label: string; preview: string; reply: boolean; blocking: boolean; toolCalls: number }

function turnShape(msgs: readonly Msg[], from: number, to: number, ownSubagent?: OwnSubagent, chat = false): TurnShape | null {
  const head = msgs[from]!;
  const label = head.kind === "user" && !head.metadata?.system ? notificationLabel(head, ownSubagent, chat) : null;
  if (!label || head.kind !== "user") return null;
  let reply = false, blocking = false, toolCalls = 0;
  for (let j = from + 1; j < to; j++) {
    const m = msgs[j]!;
    // Notifications delivered while it ran join it; a prompt or a notice does not.
    if (m.kind !== "assistant") { if (!(m.kind === "user" && !m.metadata?.system && notificationLabel(m, ownSubagent, chat))) blocking = true; continue; }
    for (const b of m.blocks) {
      if (b.type === "tool_call") { toolCalls++; reply = false; }
      else if (b.type === "tool_result") { if (b.images?.length) blocking = true; reply = false; }
      else if (hasText(b)) reply = true;
    }
  }
  return { from, to, label, preview: notificationPreview(head.text), reply, blocking, toolCalls };
}

function planRuns(msgs: readonly Msg[], turns: ReadonlyArray<[number, number]>, byKey: Map<string, AssistantFold>, isOpen: (key: string) => boolean, ownSubagent?: OwnSubagent, chat = false): Map<string, RunFold> {
  const runs = new Map<string, RunFold>();
  let run: TurnShape[] = [];
  const flush = (closer: TurnShape | null) => {
    // One silent turn is already one row (its work row, without a footer).
    if (run.length + (closer ? 1 : 0) >= 2) applyRun(msgs, run, closer, byKey, isOpen, runs);
    run = [];
  };
  for (const [from, to] of turns) {
    const shape = turnShape(msgs, from, to, ownSubagent, chat);
    // A notification nothing answered (yet) is news, not background work: it stays a row of its own.
    if (!shape || shape.blocking || to - from === 1) flush(null);
    else if (shape.reply) flush(shape);
    else run.push(shape);
  }
  flush(null);
  return runs;
}

function applyRun(msgs: readonly Msg[], silent: readonly TurnShape[], closer: TurnShape | null, byKey: Map<string, AssistantFold>, isOpen: (key: string) => boolean, runs: Map<string, RunFold>): void {
  const first = silent[0]!;
  const key = `run:${msgs[first.from]!.key}`;
  const open = isOpen(key);
  const members = closer ? [...silent, closer] : silent;
  const toolCalls = members.reduce((n, m) => n + m.toolCalls, 0);
  const work = toolCalls ? ` · ${toolCalls} tool call${toolCalls === 1 ? "" : "s"}` : "";
  const header = `${members.length} background turns${work}`;
  runs.set(msgs[first.from]!.key, { run: key, open, header, label: null, preview: null });
  if (open) return;
  for (const member of silent) {
    for (let j = member.from; j < member.to; j++) {
      if (j !== first.from) runs.set(msgs[j]!.key, { run: key, open, header: null, label: null, preview: null });
    }
  }
  if (!closer) return;
  for (let j = closer.from; j < closer.to; j++) {
    // Its notifications (and any delivered before it) fold into the run's row.
    if (msgs[j]!.kind === "user") { runs.set(msgs[j]!.key, { run: key, open, header: null, label: null, preview: null }); continue; }
    const fold = byKey.get(msgs[j]!.key);
    // A turn the reader opened on its own stays open; otherwise its work row joins the run's.
    if (fold?.hidden) byKey.set(msgs[j]!.key, { ...fold, summary: null });
  }
}

/** Same run plan: keeps memoised rows from re-rendering. */
export function sameRun(a: RunFold | null | undefined, b: RunFold | null | undefined): boolean {
  return a === b || (!!a && !!b && a.run === b.run && a.open === b.open && a.header === b.header && a.label === b.label && a.preview === b.preview);
}

/** Same plan, same object: keeps memoised rows from re-rendering when nothing changed. */
export function sameFold(a: AssistantFold | LiveFold | null | undefined, b: AssistantFold | LiveFold | null | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.summary !== b.summary || a.turn !== b.turn || a.open !== b.open) return false;
  if (("metaHidden" in a ? !!a.metaHidden : false) !== ("metaHidden" in b ? !!b.metaHidden : false)) return false;
  if (("chat" in a ? a.chat : undefined) !== ("chat" in b ? b.chat : undefined)) return false;
  const ra = "revealed" in a ? a.revealed : null, rb = "revealed" in b ? b.revealed : null;
  if (ra?.msg !== rb?.msg || ra?.block !== rb?.block) return false;
  if (a.hidden === b.hidden) return true;
  if (!a.hidden || !b.hidden || a.hidden.size !== b.hidden.size) return false;
  for (const i of a.hidden) if (!b.hidden.has(i)) return false;
  return true;
}
