/**
 * Hot-update UX (docs/UPDATES.md). The shell stages bundles; we decide when to
 * reload: immediately when idle, otherwise via the "Update ready" chip.
 * `applyImmediately` releases apply as soon as it is safe (not mid-typing,
 * gesture or recording). Everything persists first so the reload is seamless.
 */
import { computed, effect, signal } from "@preact/signals";
import type { Bridge, UpdateStatus } from "../bridge/types";

export interface UpdatesDeps {
  /** True when nothing would be lost or interrupted by a reload right now. */
  isIdle(): boolean;
  /** Like isIdle but tolerant of a focused composer (drafts are persisted). */
  isSafe(): boolean;
  /** Persist everything (drafts, ui, caches) before reloading. */
  flush(): Promise<void>;
  /** Recheck after the await, including manual reloads and rollbacks. */
  checkSaved(automatic: boolean): void;
}

export class UpdatesStore {
  readonly status = signal<UpdateStatus | null>(null);
  readonly staged = signal<{ version: string; notes?: string; applyImmediately?: boolean } | null>(null);
  readonly busy = signal<"checking" | "applying" | "rolling-back" | null>(null);
  readonly error = signal<string | null>(null);
  // The global chip and Settings share one operation. A tap can still
  // arrive before the buttons repaint, so the actions also check busy.
  readonly chipVisible = computed(() => !!this.staged.value && !this.busy.value);
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly bridge: Bridge, private readonly deps: UpdatesDeps) {}

  start(): void {
    this.bridge.on("updates.state", (e) => {
      const { type: _t, ...status } = e;
      this.status.value = status;
      this.reportError(status);
      if (status.staged) this.staged.value = status.staged;
      else if (status.state !== "staged") this.staged.value = null;
    });
    this.bridge.on("updates.staged", (e) => {
      this.staged.value = { version: e.version, ...(e.notes ? { notes: e.notes } : {}), ...(e.applyImmediately ? { applyImmediately: true } : {}) };
      this.maybeApply();
    });
    void this.refresh();
    // Re-evaluate whenever idleness may have changed.
    this.timer = setInterval(() => this.maybeApply(), 1500);
    effect(() => {
      if (this.staged.value) queueMicrotask(() => this.maybeApply());
    });
  }

  private reportedErrors = new Set<string>();

  /**
   * The shell retries a failed check or download by itself but never reports
   * it: put each distinct error in the update server's log once per boot, so a
   * release that does not land can be explained without the phone in hand.
   */
  private reportError(status: UpdateStatus): void {
    if (status.state !== "error" || !status.lastError || this.reportedErrors.has(status.lastError) || this.reportedErrors.size >= 5) return;
    this.reportedErrors.add(status.lastError);
    this.bridge.send("shell.log", { level: "warn", message: `update check failed: ${status.lastError}`, data: { current: status.current.version, staged: status.staged?.version ?? null } });
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async refresh(): Promise<void> {
    if (!this.bridge.has("updates.status")) return;
    try {
      const s = await this.bridge.call("updates.status");
      this.status.value = s;
      if (s.staged && s.staged.version !== s.current.version) this.staged.value = s.staged;
    } catch {
      // older shells / dev
    }
  }

  async check(): Promise<void> {
    if (this.busy.peek()) return;
    this.busy.value = "checking";
    this.error.value = null;
    try {
      const s = await this.bridge.call("updates.check");
      this.status.value = s;
      if (s.staged) this.staged.value = s.staged;
    } catch (err) {
      this.error.value = String(err instanceof Error ? err.message : err);
    } finally {
      this.busy.value = null;
    }
  }

  /** Auto-apply policy. */
  private canAutoApply(): boolean {
    const staged = this.staged.value;
    return !!staged && (this.deps.isIdle() || (!!staged.applyImmediately && this.deps.isSafe()));
  }

  maybeApply(): void {
    if (!this.busy.value && this.canAutoApply()) void this.apply(true);
  }

  async apply(automatic = false): Promise<void> {
    if (this.busy.peek()) return;
    this.busy.value = "applying";
    this.error.value = null;
    try {
      await this.deps.flush();
      // A recording or held send can start while storage writes are in flight.
      if (automatic && !this.canAutoApply()) {
        this.busy.value = null;
        return;
      }
      this.deps.checkSaved(automatic);
      await this.bridge.call("updates.apply");
    } catch (err) {
      this.error.value = String(err instanceof Error ? err.message : err);
      this.busy.value = null;
    }
  }

  async rollback(): Promise<void> {
    if (this.busy.peek()) return;
    this.busy.value = "rolling-back";
    this.error.value = null;
    try {
      await this.deps.flush();
      this.deps.checkSaved(false);
      await this.bridge.call("updates.rollback");
    } catch (err) {
      this.error.value = String(err instanceof Error ? err.message : err);
      this.busy.value = null;
    }
  }
}
