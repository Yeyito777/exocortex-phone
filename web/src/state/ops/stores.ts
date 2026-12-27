/** Usage (per-provider receipt times + on-device cache) and the Accounts screen's watch lifecycle. */
import { batch, computed, signal } from "@preact/signals";
import type { AccountsEvent, AccountsSnapshot, Event, UsageData } from "../../daemon/types";
import type { App } from "../app";
import { ACCOUNTS_PROXIED_HINT, ACCOUNTS_UNAVAILABLE_HINT } from "./accounts-view";

export interface UsageEntry { usage: UsageData | null; receivedAt: number }

interface UsageCache { v: 1; providers: Record<string, UsageEntry> }

/**
 * `usage_update` with the time it arrived (for "LAST KNOWN" after 300 s),
 * persisted under `cache/usage` so a cold start shows the last known limits.
 */
export class UsageStore {
  readonly byProvider = signal<ReadonlyMap<string, UsageEntry>>(new Map());

  constructor(private readonly app: App) {}

  async hydrate(): Promise<void> {
    const c = await this.app.persist.getJSON<UsageCache>("cache/usage");
    if (c?.v !== 1 || !c.providers || this.byProvider.peek().size) return;
    this.byProvider.value = new Map(Object.entries(c.providers));
  }

  apply(e: Event): void {
    if (e.type !== "usage_update") return;
    const next = new Map(this.byProvider.peek());
    next.set(e.provider, { usage: e.usage, receivedAt: Date.now() });
    this.byProvider.value = next;
    this.app.persist.schedule("cache/usage", 2000, () => ({ v: 1, providers: Object.fromEntries(this.byProvider.peek()) } satisfies UsageCache));
  }

  get(provider: string): UsageData | null {
    return this.byProvider.value.get(provider)?.usage ?? null;
  }
}

/**
 * Accounts screen data (PAR-288): `accounts {watch: true, convId}` on open,
 * `{watch: false}` on close and when the app backgrounds; re-watched after a
 * reconnect and on foreground while open. Watch pushes arrive without reqId.
 */
export class AccountsStore {
  readonly snapshot = signal<AccountsSnapshot | null>(null);
  /** The screen is open (and wants pushes). */
  readonly open = signal(false);
  readonly loading = signal(false);
  readonly error = signal<string | null>(null);
  private watching = false;
  private unsubscribe?: () => void;
  private pendingReqId: string | null = null;
  private onUnavailable: ((hint: string) => void) | null = null;

  constructor(private readonly app: App) {}

  /** Open: shows the last snapshot immediately; `onUnavailable` runs when the daemon says there is only one account. */
  show(convId: string | null, onUnavailable: (hint: string) => void): void {
    this.hide();
    this.onUnavailable = onUnavailable;
    this.open.value = true;
    // Watch only the current ready channel. A request waiting for readiness
    // could outlive the sheet and subscribe again after its unwatch.
    this.unsubscribe = computed(() => this.app.client.status.value === "ready" && this.app.appState.value !== "background")
      .subscribe(active => active ? this.watch(convId) : this.unwatch());
  }

  hide(): void {
    if (!this.open.peek()) return;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.open.value = false;
    this.onUnavailable = null;
    this.unwatch();
  }

  private watch(convId: string | null): void {
    const reqId = this.app.client.newReqId("acct");
    this.pendingReqId = reqId;
    this.loading.value = !this.snapshot.peek();
    this.error.value = null;
    this.app.client.request<AccountsEvent>(
      { type: "accounts", reqId, watch: true, ...(convId ? { convId } : {}) },
      { accept: (e) => e.type === "accounts", waitForReady: false, beforeWrite: () => {
        if (this.pendingReqId !== reqId) throw Error("Accounts watch superseded.");
        this.watching = true;
      } },
    ).catch((err: unknown) => {
      if (this.pendingReqId !== reqId) return;
      this.pendingReqId = null;
      this.loading.value = false;
      this.error.value = err instanceof Error ? err.message : String(err);
    });
  }

  private unwatch(): void {
    this.pendingReqId = null;
    if (!this.watching) return;
    this.watching = false;
    this.app.client.send({ type: "accounts", watch: false });
  }

  apply(e: Event): boolean {
    if (e.type !== "accounts") return false;
    const answer = !!e.reqId && e.reqId === this.pendingReqId;
    batch(() => {
      this.snapshot.value = e.snapshot;
      if (answer) {
        this.pendingReqId = null;
        this.loading.value = false;
      }
    });
    if (answer && !e.snapshot.enabled && this.open.peek()) {
      const hint = e.snapshot.claude.proxied ? ACCOUNTS_PROXIED_HINT : ACCOUNTS_UNAVAILABLE_HINT;
      const cb = this.onUnavailable;
      this.hide();
      cb?.(hint);
    }
    return true;
  }

  /** One-shot snapshot without watching (decides whether the screen can open at all). */
  async probe(convId: string | null): Promise<AccountsSnapshot> {
    const e = await this.app.client.request<AccountsEvent>({ type: "accounts", ...(convId ? { convId } : {}) }, { accept: (ev) => ev.type === "accounts" });
    return e.snapshot;
  }
}
