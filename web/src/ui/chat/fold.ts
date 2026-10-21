/**
 * Folded turns and notifications (TUI: tui/src/turncollapse.ts).
 *
 * By default a finished turn shows the prompt, the final reply and its footer;
 * thinking, tool calls and interim text fold behind one tappable "N tool calls"
 * row. Notifications (subagent completions, wakes, messages from other
 * conversations…) are a one-line row on the assistant's side instead of the
 * user's bubble. The live turn shows only its newest step under a working row.
 * "Show all work" (chat menu / settings) is the TUI's Ctrl+O; a tap opens one.
 *
 * Turn openings are disclosure keys (`turn:<first message key>`), so they
 * survive streaming, completion and reloads like every other disclosure.
 */
import { isAutomatedUserPrompt, ownerRelayedText, type Block, type UserMessageAutomation } from "../../daemon/types";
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
  /** Where it came from, e.g. `Discord/paramount · DM`. */
  source: string;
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
  const relay = text === null ? null : { text, source: notificationPreview(m.text.split("\n", 1)[0] ?? "") };
  relays.set(m, relay);
  return relay;
}

/** Label of a user-role message the user did not type, or null for their own. */
export function notificationLabel(m: UserMsg): string | null {
  const automation = m.automation ?? m.metadata?.automation;
  if (!isAutomatedUserPrompt(m.text, automation ? { automation } : null) || ownerRelay(m)) return null;
  return automation ? AUTOMATION_LABELS[automation.kind] ?? "Notification" : "Notification";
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
}

export interface LiveFold {
  hidden: ReadonlySet<number> | null;
  summary: string | null;
  turn: string;
  open: boolean;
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

export interface FoldPlan {
  byKey: Map<string, AssistantFold>;
  live: LiveFold | null;
  /** Messages in runs of background turns, by key. A closed run hides every member but its header. */
  runs: Map<string, RunFold>;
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

export const turnKey = (head: Msg): string => `turn:${head.key}`;

/**
 * Plan every assistant row of `msgs` (plus the live tail's blocks when a turn
 * is streaming). Pure; `isOpen(turnKey)` reads the disclosure store.
 */
export function planFold(msgs: readonly Msg[], liveBlocks: readonly Block[] | null, isOpen: (turn: string) => boolean): FoldPlan {
  const byKey = new Map<string, AssistantFold>();
  let live: LiveFold | null = null;
  const finished: Array<[number, number]> = [];
  let start = 0;
  for (let i = 0; i <= msgs.length; i++) {
    if (i < msgs.length && (i === 0 || msgs[i]!.kind !== "user")) continue;
    const inProgress = i === msgs.length && liveBlocks !== null;
    const head = msgs[start];
    if (head || inProgress) {
      const turn = head ? turnKey(head) : "turn:live";
      const open = isOpen(turn);
      const assistants: { msg: AssistantMsg }[] = [];
      for (let j = start; j < i; j++) if (msgs[j]!.kind === "assistant") assistants.push({ msg: msgs[j] as AssistantMsg });
      const liveLatest = inProgress ? latestStep(liveBlocks!) : -1;
      let reveal: { msg: AssistantMsg; block: number } | null = null;
      if (inProgress && liveLatest < 0) {
        for (let j = assistants.length - 1; j >= 0 && !reveal; j--) {
          const b = latestStep(assistants[j]!.msg.blocks);
          if (b >= 0) reveal = { msg: assistants[j]!.msg, block: b };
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
          const work = inProgress
            ? !(reveal && reveal.msg === msg && reveal.block === bi)
            : at < lastToolAt || (at === lastToolAt && bi <= lastTool!.block) || b.type === "thinking";
          if (!work) return;
          hidden.add(bi);
          if (b.type === "tool_call") toolCalls++;
          else if (hasText(b)) texts++;
        });
        if (!host && hidden.size) host = msg;
        hiddenOf.set(msg, hidden);
      });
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
      const summary = workSummary(toolCalls, texts);
      for (const { msg } of assistants) {
        byKey.set(msg.key, {
          hidden: open ? null : hiddenOf.get(msg)!,
          // A live turn's summary sits on its working row.
          summary: !inProgress && msg === host ? summary : null,
          turn,
          open,
        });
      }
      if (inProgress) live = { hidden: open ? null : liveHidden, summary, turn, open };
      else if (head) finished.push([start, i]);
    }
    start = i;
  }
  return { byKey, live, runs: planRuns(msgs, finished, byKey, isOpen) };
}

interface TurnShape { from: number; to: number; label: string; preview: string; reply: boolean; blocking: boolean; toolCalls: number }

function turnShape(msgs: readonly Msg[], from: number, to: number): TurnShape | null {
  const head = msgs[from]!;
  const label = head.kind === "user" && !head.metadata?.system ? notificationLabel(head) : null;
  if (!label || head.kind !== "user") return null;
  let reply = false, blocking = false, toolCalls = 0;
  for (let j = from + 1; j < to; j++) {
    const m = msgs[j]!;
    if (m.kind !== "assistant") { blocking = true; continue; }
    for (const b of m.blocks) {
      if (b.type === "tool_call") { toolCalls++; reply = false; }
      else if (b.type === "tool_result") { if (b.images?.length) blocking = true; reply = false; }
      else if (hasText(b)) reply = true;
    }
  }
  return { from, to, label, preview: notificationPreview(head.text), reply, blocking, toolCalls };
}

function planRuns(msgs: readonly Msg[], turns: ReadonlyArray<[number, number]>, byKey: Map<string, AssistantFold>, isOpen: (key: string) => boolean): Map<string, RunFold> {
  const runs = new Map<string, RunFold>();
  let run: TurnShape[] = [];
  const flush = (closer: TurnShape | null) => {
    if (run.length) applyRun(msgs, run, closer, byKey, isOpen, runs);
    run = [];
  };
  for (const [from, to] of turns) {
    const shape = turnShape(msgs, from, to);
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
  const single = members.length === 1;
  const header = single ? `${first.label}${work}` : `${members.length} background turns${work}`;
  runs.set(msgs[first.from]!.key, { run: key, open, header, label: single ? first.label : null, preview: single ? first.preview : null });
  if (open) return;
  for (const member of silent) {
    for (let j = member.from; j < member.to; j++) {
      if (j !== first.from) runs.set(msgs[j]!.key, { run: key, open, header: null, label: null, preview: null });
    }
  }
  if (!closer) return;
  runs.set(msgs[closer.from]!.key, { run: key, open, header: null, label: null, preview: null });
  for (let j = closer.from + 1; j < closer.to; j++) {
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
  if (a.hidden === b.hidden) return true;
  if (!a.hidden || !b.hidden || a.hidden.size !== b.hidden.size) return false;
  for (const i of a.hidden) if (!b.hidden.has(i)) return false;
  return true;
}
