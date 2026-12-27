/**
 * Ops features owned by the App (§14 accounts/usage, §15 goals/Chrono/tasks/
 * BTW/system prompt, §16 notifications, §20 diagnostics). The App calls:
 *   `observe(e, prevSummary)` for every daemon event before routing it
 *   (true = consumed), `start()` after first render, `onConnected(ctx)` on
 *   every handshake, `onAppState(s)`, and `routeTap()` for notification taps.
 */
import { signal, type Signal } from "@preact/signals";
import type { ConnectedContext } from "../../daemon/client";
import type {

  ChronoResultEvent,
  ChronoScheduleSummary,
  ConversationSummary,
  Event,
  GoalAction,
  GoalUpdatedEvent,
  SystemPromptEvent,
  TasksListEvent,
  TaskStoppedEvent,
} from "../../daemon/types";
import type { ActiveTaskInfo } from "../../daemon/protocol/messages";
import { uuid } from "../../util/id";
import type { App } from "../app";
import { BtwStore } from "./btw";
import type { ChronoRequest } from "./chrono";
import { DiagnosticsStore } from "./diagnostics";
import { CompletionNotifier } from "./notify";
import { AccountsStore, UsageStore } from "./stores";
import { usageResetMessage } from "./usage-view";

export interface ChronoState {
  schedules: readonly ChronoScheduleSummary[];
  loading: boolean;
  error: string | null;
  /** When the list was last answered. */
  at: number;
}

export interface TasksState {
  tasks: readonly ActiveTaskInfo[];
  loading: boolean;
  error: string | null;
  at: number;
}

export class Ops {
  readonly usage: UsageStore;
  readonly accounts: AccountsStore;
  readonly btw: BtwStore;
  readonly notify: CompletionNotifier;
  readonly diagnostics: DiagnosticsStore;
  /** Latest effective system prompt per conversation (read-only display). */
  readonly systemPrompt = signal<{ convId: string; text: string; at: number } | null>(null);
  /** Last `goal_updated.message` per conversation (muted notice). */
  readonly goalMessage = signal<{ convId: string; text: string; at: number } | null>(null);
  private readonly chrono = new Map<string, Signal<ChronoState>>();
  private readonly tasks = new Map<string, Signal<TasksState>>();
  /** Task ids this phone asked to stop (shown as "stopping…" until the list drops them). */
  readonly stopping = signal<ReadonlySet<string>>(new Set());

  constructor(private readonly app: App) {
    this.usage = new UsageStore(app);
    this.accounts = new AccountsStore(app);
    this.notify = new CompletionNotifier(app);
    this.diagnostics = new DiagnosticsStore(app.bridge, app.persist, app.client.ssh);
    this.btw = new BtwStore({
      send: (cmd, canWrite) => app.client.send(cmd, canWrite),
      uuid: () => uuid().toLowerCase(),
      refused: (convId, message) => {
        if (app.ui.openConvId.peek() === convId) app.ui.toast(message, "warning");
      },
      model: (convId) => {
        const s = app.sidebar.conversations.peek().get(convId);
        return { provider: s?.provider ?? "anthropic", model: s?.model ?? "" };
      },
    });
  }

  start(): void {
    const h = this.app.hello;
    void this.usage.hydrate();
    void this.diagnostics.start({ version: h.bundle.version, source: h.bundle.source, shellBuild: h.shell.build, ...(h.launch.rolledBackFrom ? { rolledBackFrom: h.launch.rolledBackFrom } : {}) });
    this.notify.start();
  }

  dispose(): void {
    this.notify.dispose();
    this.diagnostics.dispose();
  }

  onConnected(ctx: ConnectedContext): void {
    this.btw.replayUnresolved((cmd) => ctx.send(cmd));
    if (!ctx.first) queueMicrotask(() => this.accounts.onReconnected());
  }

  onAppState(state: "active" | "inactive" | "background"): void {
    this.accounts.onAppState(state);
    if (state === "active") void this.notify.refreshAuthorization();
  }

  routeTap(data: unknown, threadId?: string): void {
    this.notify.routeTap(data, threadId);
  }

  /** Every daemon event, before the App routes it. True = consumed (the App skips it). */
  observe(e: Event, prev: ConversationSummary | undefined): boolean {
    if (this.notify.observe(e, prev)) return true;
    // App applies a loaded aside only after accepting the page's request id.
    if (e.type !== "conversation_loaded" && this.btw.apply(e)) return true;
    if (this.accounts.apply(e)) return true;
    switch (e.type) {
      case "usage_update":
        this.usage.apply(e);
        return false;
      case "goal_updated":
        if (e.message) {
          this.goalMessage.value = { convId: e.convId, text: e.message, at: Date.now() };
          // A toast for the open chat; open goal/activity sheets show it inline instead.
          if (e.convId === this.app.ui.openConvId.peek() && this.app.appState.peek() === "active" && !this.app.ui.sheetOpen.peek()) this.app.ui.toast(e.message, "info", 4500);
        }
        return false;
      case "chrono_result":
        this.chronoState(e.convId).value = { schedules: e.schedules, loading: false, error: null, at: Date.now() };
        return true;
      case "tasks_list":
      case "task_stopped":
      case "system_prompt":
        return true; // answered through request()
      case "usage_reset_result":
        if (!e.reqId) this.app.ui.toast(usageResetMessage(e.outcome, e.remainingResets));
        return true;
      default:
        return false;
    }
  }

  // ── goals ─────────────────────────────────────────────────────────

  /** set_goal; with no conversation, `set` creates one from `draftId` carrying the goal (PAR-222). */
  async setGoal(convId: string | null, action: GoalAction, objective?: string, maxTimeMs?: number, draftId = this.app.currentDraftId()): Promise<GoalUpdatedEvent | null> {
    const { app } = this;
    if (!convId) {
      if (action !== "set" || !objective?.trim()) throw new Error("Create or open a conversation before using /goal.");
      await app.createConversation(draftId, { goalObjective: objective.trim(), ...(maxTimeMs ? { goalMaxTimeMs: maxTimeMs } : {}) });
      return null;
    }
    app.haptic("light");
    return app.client.request<GoalUpdatedEvent>({
      type: "set_goal", convId, action,
      ...(objective?.trim() ? { objective: objective.trim() } : {}),
      ...(maxTimeMs ? { maxTimeMs } : {}),
    }, { accept: (e) => e.type === "goal_updated" });
  }

  // ── Chrono ────────────────────────────────────────────────────────

  chronoState(convId: string): Signal<ChronoState> {
    let s = this.chrono.get(convId);
    if (!s) this.chrono.set(convId, (s = signal<ChronoState>({ schedules: [], loading: false, error: null, at: 0 })));
    return s;
  }

  async chronoRequest(convId: string, request: ChronoRequest): Promise<ChronoResultEvent> {
    const s = this.chronoState(convId);
    s.value = { ...s.peek(), loading: true, error: null };
    try {
      // The Chrono grammar module is a lazy chunk (also used by /chrono and the sheet).
      const { chronoCommand } = await import("./chrono");
      return await this.app.client.request<ChronoResultEvent>(chronoCommand(convId, request), { accept: (e) => e.type === "chrono_result" });
    } catch (err) {
      s.value = { ...s.peek(), loading: false, error: err instanceof Error ? err.message : String(err) };
      throw err;
    }
  }

  // ── tasks ─────────────────────────────────────────────────────────

  tasksState(convId: string): Signal<TasksState> {
    let s = this.tasks.get(convId);
    if (!s) this.tasks.set(convId, (s = signal<TasksState>({ tasks: [], loading: false, error: null, at: 0 })));
    return s;
  }

  async listTasks(convId: string): Promise<void> {
    const s = this.tasksState(convId);
    s.value = { ...s.peek(), loading: true, error: null };
    try {
      const e = await this.app.client.request<TasksListEvent>({ type: "list_tasks", convId }, { accept: (ev) => ev.type === "tasks_list" });
      const tasks = e.tasks.filter((t) => t.ownerConversationId === convId);
      s.value = { tasks, loading: false, error: null, at: Date.now() };
      // A stopped task leaves the list: forget its "stopping…" mark.
      const stopping = this.stopping.peek();
      const gone = [...stopping].filter((id) => !e.tasks.some((t) => t.id === id));
      if (gone.length) this.stopping.value = new Set([...stopping].filter((id) => !gone.includes(id)));
    } catch (err) {
      s.value = { ...s.peek(), loading: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** stop_task for one exact task id (answered by task_stopped). */
  async stopTask(convId: string, taskId: string): Promise<void> {
    this.stopping.value = new Set([...this.stopping.peek(), taskId]);
    this.app.haptic("medium");
    try {
      await this.app.client.request<TaskStoppedEvent>({ type: "stop_task", convId, taskId }, { accept: (e) => e.type === "task_stopped" });
      void this.listTasks(convId);
    } catch (err) {
      const next = new Set(this.stopping.peek());
      next.delete(taskId);
      this.stopping.value = next;
      throw err;
    }
  }

  // ── system prompt (read-only) ────────────────────────────────────

  async loadSystemPrompt(convId: string | null): Promise<string> {
    const e = await this.app.client.request<SystemPromptEvent>({ type: "get_system_prompt", ...(convId ? { convId } : {}) }, { accept: (ev) => ev.type === "system_prompt" });
    this.systemPrompt.value = { convId: convId ?? "", text: e.systemPrompt, at: Date.now() };
    return e.systemPrompt;
  }
}
