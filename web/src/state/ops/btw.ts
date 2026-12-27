/**
 * BTW side conversations (tui/src/btw/*): a read-only aside owned by one
 * conversation until closed. State per conversation comes from
 * `conversation_loaded.btw` / `btw_snapshot` and streamed `btw_*` events
 * (applied by sessionId + turnId; other sessions are stale and ignored).
 * Starts, follow-ups and closes the daemon has not confirmed are re-sent after
 * a reconnect until `btw_mutation_settled` (btw/replay.ts).
 */
import { signal, type Signal } from "@preact/signals";
import type { ConversationBtwTurn } from "../../daemon/protocol/messages";
import type { Block, Command, ConversationBtw, Event, ProviderId } from "../../daemon/types";

export interface BtwTurn extends Omit<ConversationBtwTurn, "blocks"> {
  blocks: Block[];
}

export interface BtwPanel {
  sessionId: string;
  convId: string;
  provider: ProviderId | string;
  model: string;
  phase: "starting" | "running" | "complete" | "error";
  turns: BtwTurn[];
}

export type BtwEvent = Extract<Event, { type: `btw_${string}` }>;

export const BTW_BUSY = "Wait for the current /btw answer before asking a follow-up.";
const BTW_OFFLINE = "Reconnect before asking an aside.";
export const BTW_EMPTY = "No answer was produced.";

function turnFrom(t: ConversationBtwTurn): BtwTurn {
  return { ...t, blocks: structuredClone(t.blocks ?? (t.text ? [{ type: "text" as const, text: t.text }] : [])) };
}

/** Project the durable daemon state (or null) into a panel. */
export function projectBtw(convId: string, btw: ConversationBtw | null | undefined): BtwPanel | null {
  if (!btw) return null;
  const turns = btw.turns?.length
    ? btw.turns.map(turnFrom)
    : [turnFrom({ id: btw.sessionId, query: btw.query, startedAt: btw.startedAt, endedAt: btw.endedAt, phase: btw.phase, ...(btw.blocks ? { blocks: btw.blocks } : {}), text: btw.text, status: btw.status })];
  return { sessionId: btw.sessionId, convId, provider: btw.provider, model: btw.model, phase: btw.phase, turns };
}

function newTurn(id: string, query: string, startedAt: number, status: string): BtwTurn {
  return { id, query, startedAt, endedAt: null, phase: "running", blocks: [], text: "", status };
}

export function startingPanel(convId: string, sessionId: string, query: string, startedAt: number, provider: string, model: string): BtwPanel {
  return { sessionId, convId, provider, model, phase: "starting", turns: [newTurn(sessionId, query, startedAt, "Starting…")] };
}

export function appendFollowup(panel: BtwPanel, turnId: string, query: string, startedAt: number): BtwPanel {
  return { ...panel, phase: "starting", turns: [...panel.turns, newTurn(turnId, query, startedAt, "Starting…")] };
}

/** Busy while the last turn is still being answered. */
export function btwBusy(panel: BtwPanel | null): boolean {
  return !!panel && (panel.phase === "starting" || panel.phase === "running");
}

/** Replace one turn (by id) and keep the panel phase in sync with the latest turn. */
function withTurn(panel: BtwPanel, id: string, f: (t: BtwTurn) => BtwTurn): BtwPanel {
  const i = panel.turns.findIndex((t) => t.id === id);
  if (i < 0) return panel;
  const turns = panel.turns.slice();
  turns[i] = f(turns[i]!);
  const last = turns[turns.length - 1]!;
  return { ...panel, turns, phase: i === turns.length - 1 ? last.phase : panel.phase };
}

function appendText(t: BtwTurn, type: "text" | "thinking", text: string): BtwTurn {
  const blocks = t.blocks.slice();
  const last = blocks[blocks.length - 1];
  if (last && last.type === type) blocks[blocks.length - 1] = { ...last, text: (last as { text: string }).text + text } as Block;
  else blocks.push({ type, text } as Block);
  return { ...t, blocks, ...(type === "text" ? { text: t.text + text } : {}) };
}

/**
 * Pure reducer for one conversation's panel. Returns the same object when the
 * event does not apply (stale session, unknown turn).
 */
export function reduceBtw(panel: BtwPanel | null, e: BtwEvent): BtwPanel | null {
  switch (e.type) {
    case "btw_started":
      return { sessionId: e.sessionId, convId: e.convId, provider: e.provider, model: e.model, phase: "running", turns: [newTurn(e.sessionId, e.query, e.startedAt, "Thinking…")] };
    case "btw_snapshot":
      return projectBtw(e.convId, e.btw);
    case "btw_closed":
      return panel?.sessionId === e.sessionId ? null : panel;
    case "btw_mutation_settled":
      return panel;
    default:
      break;
  }
  if (!panel || panel.sessionId !== e.sessionId) return panel;
  if (e.type === "btw_followup_started") {
    const existing = panel.turns.some((t) => t.id === e.turnId);
    const fresh = newTurn(e.turnId, e.query, e.startedAt, "Thinking…");
    if (!existing) return { ...panel, phase: "running", turns: [...panel.turns, fresh] };
    return withTurn(panel, e.turnId, () => fresh);
  }
  const id = e.turnId ?? e.sessionId;
  switch (e.type) {
    case "btw_block_start":
      return withTurn(panel, id, (t) => ({ ...t, phase: "running", blocks: [...t.blocks, { type: e.blockType, text: "" } as Block] }));
    case "btw_text_chunk":
      return withTurn(panel, id, (t) => ({ ...appendText(t, "text", e.text), phase: "running" }));
    case "btw_thinking_chunk":
      return withTurn(panel, id, (t) => ({ ...appendText(t, "thinking", e.text), phase: "running" }));
    case "btw_content":
      return withTurn(panel, id, (t) => ({ ...t, text: e.text, blocks: structuredClone(e.blocks ?? (e.text ? [{ type: "text" as const, text: e.text }] : [])) }));
    case "btw_tool_call":
      return withTurn(panel, id, (t) => ({ ...t, phase: "running", blocks: [...t.blocks, { type: "tool_call", toolCallId: e.toolCallId, toolName: e.toolName, input: e.input, summary: e.summary, ...(e.presentation ? { presentation: e.presentation } : {}) } as Block] }));
    case "btw_tool_result":
      return withTurn(panel, id, (t) => ({ ...t, blocks: [...t.blocks, { type: "tool_result", toolCallId: e.toolCallId, toolName: e.toolName, output: e.output, isError: e.isError } as Block] }));
    case "btw_status":
      return withTurn(panel, id, (t) => ({ ...t, status: e.status }));
    case "btw_finished":
      return withTurn(panel, id, (t) => ({ ...t, phase: "complete", status: "Complete", endedAt: e.endedAt }));
    case "btw_error":
      return withTurn(panel, id, (t) => ({ ...t, phase: "error", status: e.message, endedAt: e.endedAt }));
    default:
      return panel;
  }
}

/** Whether a turn has anything to show (else "No answer was produced." once it ends). */
export function turnHasAnswer(t: BtwTurn): boolean {
  return t.blocks.some((b) => (b.type === "text" || b.type === "thinking" ? !!(b as { text: string }).text.trim() : true)) || !!t.text.trim();
}

type BtwMutation = Extract<Command, { type: "btw_query" | "btw_followup" | "btw_close" }>;

type BtwQuestion = Exclude<BtwMutation, { type: "btw_close" }>;

function questionId(command: BtwQuestion): string {
  return command.type === "btw_query" ? command.sessionId : command.turnId;
}

/** Tracks ambiguous BTW writes until the daemon confirms durable state (TUI BtwMutationReplay). */
export class BtwMutationReplay {
  private readonly unresolved = new Map<string, BtwMutation>();

  get size(): number { return this.unresolved.size; }

  record(command: BtwMutation): void {
    // Questions are serialised (a follow-up only after the previous settles); a later close supersedes.
    this.unresolved.set(command.convId, command);
  }

  values(): BtwMutation[] { return [...this.unresolved.values()]; }

  forget(command: BtwMutation): boolean {
    return this.unresolved.get(command.convId) === command && this.unresolved.delete(command.convId);
  }

  pendingQuestion(convId: string) {
    const pending = this.unresolved.get(convId);
    return pending?.type === "btw_close" ? undefined : pending;
  }

  settle(event: Event): BtwMutation | undefined {
    const convId = (event as { convId?: unknown }).convId;
    if (typeof convId !== "string") return;
    const command = this.unresolved.get(convId);
    if (!command) return;
    const mutation = command.type === "btw_query" ? "start" : command.type === "btw_followup" ? "followup" : "close";
    if (event.type === "error" || event.type === "btw_mutation_settled") {
      // A daemon can report both a settlement and an error. A delayed
      // receipt from a previous attempt must not consume the next one.
      if (event.type === "error") {
        if (!event.reqId || event.reqId !== command.reqId || event.reason === "daemon_shutting_down") return;
      } else if (event.mutation !== mutation
        || (event.reqId && event.reqId !== command.reqId)
        || (command.sessionId && event.sessionId !== command.sessionId)
        || (command.type === "btw_followup" && event.turnId !== command.turnId)) return;
      this.unresolved.delete(convId);
      return command;
    }
    const e = event as { sessionId?: string; turnId?: string };
    // Terminal/session events also acknowledge starts and closes; snapshots alone never do.
    if (command.type === "btw_query") {
      if (e.sessionId === command.sessionId && event.type !== "btw_snapshot") this.unresolved.delete(convId);
    } else if (command.type === "btw_followup") {
      if (e.sessionId === command.sessionId && e.turnId === command.turnId) this.unresolved.delete(convId);
    } else if (event.type === "btw_closed" && (!command.sessionId || event.sessionId === command.sessionId)) {
      this.unresolved.delete(convId);
    }
  }
}

export interface BtwDeps {
  scope(): string | undefined;
  send(cmd: Command, canWrite?: () => boolean): boolean;
  uuid(): string;
  refused(convId: string, message: string): void;
  model(convId: string): { provider: string; model: string };
}

/** Per-conversation BTW panels + mutation replay. */
export class BtwStore {
  private readonly panels = new Map<string, Signal<BtwPanel | null>>();
  private readonly drafts = new Map<string, Signal<string>>();
  private readonly scopes = new WeakMap<BtwMutation, string | undefined>();
  private readonly unwritten = new WeakSet<BtwMutation>();
  private readonly closing = new Map<string, { command: BtwMutation; panel: BtwPanel }>();
  readonly replay = new BtwMutationReplay();
  /** Bumps when any panel changes (cheap global subscription for chips). */
  readonly revision = signal(0);

  constructor(private readonly deps: BtwDeps) {}

  /** Only for this page's Ask aside fields. Never enters saved chat drafts. */
  draft(convId: string): Signal<string> {
    let s = this.drafts.get(convId);
    if (!s) this.drafts.set(convId, (s = signal("")));
    return s;
  }

  get hasPrivateWork(): boolean {
    if (this.replay.size) return true;
    for (const draft of this.drafts.values()) if (draft.peek()) return true;
    return false;
  }

  panel(convId: string): Signal<BtwPanel | null> {
    let s = this.panels.get(convId);
    if (!s) this.panels.set(convId, (s = signal(null)));
    return s;
  }

  peek(convId: string): BtwPanel | null {
    return this.panels.get(convId)?.peek() ?? null;
  }

  private set(convId: string, next: BtwPanel | null): void {
    const s = this.panel(convId);
    if (s.peek() === next) return;
    const closing = this.closing.get(convId);
    const last = closing && next?.turns.at(-1);
    if (closing && last && next?.sessionId === closing.panel.sessionId && !closing.panel.turns.some(t => t.id === last.id)) {
      // A new question arrived while the close was still waiting for its
      // first write. Older daemons only check the session, not the turn.
      this.closing.delete(convId);
      this.replay.forget(closing.command);
      this.deps.refused(convId, "This aside changed. Review it before ending it.");
    }
    s.value = next;
    this.revision.value += 1;
  }

  private restore(command: BtwMutation, message: string): void {
    const { convId } = command;
    if (command.type !== "btw_close") {
      const draft = this.draft(convId);
      draft.value = command.query + (draft.peek() ? "\n" + draft.peek() : "");
      // An error can also arrive on its own, without a fresh snapshot.
      const panel = this.peek(convId);
      if (panel?.sessionId === command.sessionId) {
        // A peer may already have appended its own question after ours.
        const turns = panel.turns.filter(t => t.id !== questionId(command));
        const last = turns.at(-1);
        if (turns.length !== panel.turns.length) this.set(convId, last ? { ...panel, turns, phase: last.phase } : null);
      }
    }
    this.deps.refused(convId, message);
  }

  /** Route a daemon event; true when it is a BTW event. */
  apply(e: Event): boolean {
    if (e.type === "conversation_loaded") {
      // Snapshot only when the load carries the field (older daemons omit it).
      if ("btw" in e) this.set(e.convId, projectBtw(e.convId, e.btw));
      return false;
    }
    if (e.type === "error" || e.type === "btw_mutation_settled") {
      const command = this.replay.settle(e);
      const refusal = e.type === "error" ? e.message : e.refusal;
      if (command && refusal) this.restore(command, refusal);
      return !!command || e.type === "btw_mutation_settled";
    }
    if (!e.type.startsWith("btw_")) return false;
    const ev = e as BtwEvent;
    this.replay.settle(e);
    const panel = this.peek(ev.convId);
    const closing = this.closing.get(ev.convId);
    if (!panel && closing && ev.type !== "btw_snapshot" && closing.panel.sessionId === ev.sessionId) {
      // Keep the hidden answer current in case a peer's next question
      // cancels our close. More text alone must not reopen the sheet.
      const next = reduceBtw(closing.panel, ev);
      if (next && next.turns.at(-1)?.id === closing.panel.turns.at(-1)?.id) closing.panel = next;
      else this.set(ev.convId, next);
    } else this.set(ev.convId, reduceBtw(panel, ev));
    return true;
  }

  /**
   * Ask (start a panel, or follow up in the open one). Returns an error string
   * for the guard ("Wait for the current /btw answer…"), else null.
   */
  ask(convId: string, query: string, now = Date.now()): string | null {
    const q = query.trim();
    if (!q) return "Usage: /btw <query>";
    const panel = this.peek(convId);
    // A snapshot may replace our optimistic panel before the receipt.
    if (btwBusy(panel) || this.replay.pendingQuestion(convId)) return BTW_BUSY;
    if (panel) {
      const turnId = this.deps.uuid();
      if (!this.sendQuestion({
        type: "btw_followup", convId, sessionId: panel.sessionId, expectedTurnId: panel.turns.at(-1)?.id, turnId, query: q, startedAt: now,
      })) return BTW_OFFLINE;
      this.set(convId, appendFollowup(panel, turnId, q, now));
      return null;
    }
    const sessionId = this.deps.uuid();
    const m = this.deps.model(convId);
    if (!this.sendQuestion({ type: "btw_query", sessionId, convId, query: q, startedAt: now, requireAbsent: true })) return BTW_OFFLINE;
    this.set(convId, startingPanel(convId, sessionId, q, now, m.provider, m.model));
    return null;
  }

  /** Close optimistically; the replay layer keeps the close until settled. */
  close(convId: string, reviewed = this.peek(convId)): boolean {
    const panel = this.peek(convId);
    // Another client can start a new aside or add a follow-up under
    // confirmation. More output from the same question is still safe.
    if (!panel || panel.sessionId !== reviewed?.sessionId || panel.turns.at(-1)?.id !== reviewed.turns.at(-1)?.id) return false;
    const pending = this.replay.pendingQuestion(convId);
    if (pending && (pending.sessionId !== panel.sessionId || questionId(pending) !== panel.turns.at(-1)?.id)) return false;
    this.set(convId, null);
    let beforeClose = panel;
    if (pending && this.unwritten.has(pending)) {
      // The confirmed discard beat this question to the bridge. Only a
      // follow-up has a previous, already durable session to close.
      this.replay.forget(pending);
      if (pending.type === "btw_query") return true;
      beforeClose = { ...panel, turns: panel.turns.slice(0, -1) };
    }
    const command: BtwMutation = {
      type: "btw_close", reqId: `btw-${this.deps.uuid()}`, convId, sessionId: panel.sessionId, expectedTurnId: beforeClose.turns.at(-1)?.id,
    };
    this.scopes.set(command, this.deps.scope());
    this.replay.record(command);
    const sent = this.deps.send(command, () => this.closing.get(convId)?.command === command && this.closing.delete(convId));
    if (sent) this.closing.set(convId, { command, panel: beforeClose });
    return true;
  }

  private canAsk(request: BtwQuestion): boolean {
    this.unwritten.delete(request);
    if (this.replay.pendingQuestion(request.convId) !== request) return false;
    // A snapshot may replace the optimistic question. Allow the original
    // state or our own turn, but never follow up on a peer's replacement.
    const panel = this.peek(request.convId);
    if (request.type === "btw_query") {
      if (!panel || panel.sessionId === request.sessionId) return true;
    } else if (panel?.sessionId === request.sessionId) {
      const last = panel.turns.at(-1)?.id;
      if (last === request.turnId || (!btwBusy(panel) && last === request.expectedTurnId)) return true;
    }
    this.replay.forget(request);
    this.restore(request, "This aside changed before the question was sent.");
    return false;
  }

  private sendQuestion(cmd: BtwQuestion): boolean {
    // With no channel a question was definitely never handed off. Keep
    // the text where it was typed instead of sending on a later reconnect.
    const request = { ...cmd, reqId: `btw-${this.deps.uuid()}` };
    if (!this.deps.send(request, () => this.canAsk(request))) return false;
    this.unwritten.add(request);
    this.scopes.set(request, this.deps.scope());
    this.replay.record(request);
    return true;
  }

  /** Only ambiguous writes should be replayed after a disconnect. */
  dropUnwritten(): void {
    this.closing.clear();
    for (const cmd of this.replay.values()) {
      if (this.unwritten.has(cmd) && this.replay.forget(cmd)) this.restore(cmd, BTW_OFFLINE);
    }
  }

  /** Keep an ambiguous question or close for its original daemon. A
   * matching conversation id on another host cannot authorize replay. */
  replayUnresolved(send: (cmd: Command) => void): void {
    const scope = this.deps.scope();
    if (!scope) return;
    for (const cmd of this.replay.values()) if (this.scopes.get(cmd) === scope) send(cmd);
  }
}
