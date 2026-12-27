/**
 * Model / effort / speed (§13).
 *
 * - Existing chats: the selection lives on the daemon (sidebar summary, else the
 *   loaded transcript); changes go out as `set_model` → `set_effort` →
 *   `set_fast_mode`, each confirmed by its `ack` (PAR-214..217, 276).
 * - Drafts (new chats): only explicit overrides are kept, sparsely, persisted
 *   under `draftcfg/<draftId>` (`schemaVersion: 2`); a blank draft sends
 *   nothing so the daemon's defaults apply (PAR-277, 280).
 * - Daemon defaults are display-only, connection-scoped data
 *   (`daemon.defaults`). `set/reset_conversation_defaults` are confirmed only
 *   by a `conversation_defaults` carrying our reqId and are never queued while
 *   disconnected (PAR-278).
 */
import { computed, signal } from "@preact/signals";
import type { DaemonClient } from "../daemon/client";
import type { ConversationDefaults } from "../daemon/protocol/config";
import type { ConversationDefaultsEvent, ConversationSummary } from "../daemon/types";
import type { DaemonInfoStore } from "./daemon-info";
import { keySegment, ProtectedFiles, type Persist } from "./persist";
import {
  defaultEffort,
  modelInfo,
  normalizeEffort,
  supportsSpeed,
  type EffortLevel,
  type FastMode,
  type Generation,
  type ModelId,
  type ProviderId,
} from "./models";

/** Sparse per-draft overrides. Absent fields inherit the daemon's defaults. */
export interface DraftConfig {
  provider?: ProviderId;
  model?: ModelId;
  effort?: EffortLevel;
  fastMode?: FastMode;
  delegation?: boolean;
  legacy?: boolean;
}

/** What a chat or draft runs with, and where each value came from. */
export interface ResolvedGeneration {
  provider?: ProviderId;
  model?: ModelId;
  effort?: EffortLevel;
  fastMode: FastMode;
  /** True when nothing is overridden (a draft that inherits daemon defaults). */
  inherited: boolean;
  /** No model known yet (defaults not received and no override). */
  unknown: boolean;
}

const SAVE_DELAY_MS = 500;

/** Storage segment for a draft id (`draft:<folder|root>` → `draft.<folder|root>`, as in drafts.ts). */
function storageId(id: string): string {
  return keySegment(id.replace(/^draft:/, "draft."));
}
function idFromStorage(segment: string): string {
  return segment.replace(/^draft\./, "draft:");
}
const KEYS: (keyof DraftConfig)[] = ["provider", "model", "effort", "fastMode", "delegation", "legacy"];

export function isEmptyConfig(c: DraftConfig | undefined): boolean {
  return !c || KEYS.every((k) => c[k] === undefined);
}

/** Parse a stored draft config; legacy forced Astra/High/Standard migrates to inherit. */
export function parseDraftConfig(raw: unknown): DraftConfig {
  if (!raw || typeof raw !== "object") return {};
  const r = raw as Record<string, unknown>;
  const out: DraftConfig = {};
  if (typeof r.provider === "string" && r.provider) out.provider = r.provider as ProviderId;
  if (typeof r.model === "string" && r.model) out.model = r.model;
  if (typeof r.effort === "string" && r.effort) out.effort = r.effort as EffortLevel;
  if (typeof r.fastMode === "boolean" || r.fastMode === "ultrafast") out.fastMode = r.fastMode as FastMode;
  if (r.delegation === true) out.delegation = true;
  if (r.legacy === true) out.legacy = true;
  if (r.schemaVersion === undefined && out.provider === "openai" && out.model === "gpt-6-astra" && out.effort === "high"
    && !out.fastMode && !out.delegation && !out.legacy) return {};
  return out;
}

export class GenerationStore {
  private readonly files = new ProtectedFiles("draftcfg/");
  readonly loadState = this.files.state;
  // A patch inherits unedited fields from disk. A replacement (including a
  // reset to defaults) supersedes every stored field, even if it is empty.
  private readonly beforeLoad = new Map<string, DraftConfig | null>();

  get hasDeferredEdits(): boolean {
    return this.beforeLoad.size > 0;
  }

  readonly configs = signal<ReadonlyMap<string, DraftConfig>>(new Map());
  /** Bumped on every change of a draft's config (defaults replies must not reset newer edits). */
  private readonly revisions = new Map<string, number>();
  readonly defaultsBusy = signal(false);
  readonly defaults = computed(() => this.daemon.defaults.value);

  constructor(
    private readonly persist: Persist,
    private readonly daemon: DaemonInfoStore,
    private readonly client: DaemonClient,
    private readonly summaries: () => ReadonlyMap<string, ConversationSummary>,
    private readonly transcriptSelection: (convId: string) => Partial<Generation> | null,
  ) {}

  async load(): Promise<void> {
    const read = await this.files.read(this.persist);
    if (!read) return;
    const next = new Map(this.configs.value);
    for (const [key, value] of Object.entries(read.values)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        read.invalid(key);
        continue;
      }
      const id = idFromStorage(key.slice("draftcfg/".length));
      const patch = this.beforeLoad.get(id);
      if (patch === null) continue;
      const saved = parseDraftConfig(value);
      const cfg = patch ? this.cleanConfig({ ...saved, ...patch }) : saved;
      if (!isEmptyConfig(cfg)) next.set(id, cfg);
    }
    this.configs.value = next;
    read.finish();
    for (const id of this.beforeLoad.keys()) {
      if (!this.files.canSave(`draftcfg/${storageId(id)}`)) continue;
      this.save(id);
      this.beforeLoad.delete(id);
    }
  }

  // ── drafts ──────────────────────────────────────────────────────

  draftConfig(draftId: string): DraftConfig {
    return this.configs.value.get(draftId) ?? {};
  }

  revision(draftId: string): number {
    return this.revisions.get(draftId) ?? 0;
  }

  private cleanConfig(cfg: DraftConfig): DraftConfig {
    const clean: DraftConfig = {};
    for (const k of KEYS) {
      const v = cfg[k];
      if (v === undefined || ((k === "delegation" || k === "legacy") && !v)) continue;
      (clean as Record<string, unknown>)[k] = v;
    }
    return clean;
  }

  setDraftConfig(draftId: string, cfg: DraftConfig): void {
    this.editDraftConfig(draftId, cfg, false);
  }

  private editDraftConfig(draftId: string, cfg: DraftConfig, patch: boolean): void {
    const next = new Map(this.configs.value);
    const clean = this.cleanConfig(patch ? { ...this.draftConfig(draftId), ...cfg } : cfg);
    if (isEmptyConfig(clean)) next.delete(draftId); else next.set(draftId, clean);
    this.configs.value = next;
    this.revisions.set(draftId, this.revision(draftId) + 1);
    if (!this.files.canSave(`draftcfg/${storageId(draftId)}`)) {
      const previous = this.beforeLoad.get(draftId);
      this.beforeLoad.set(draftId, patch && previous !== null ? { ...previous, ...cfg } : null);
      return;
    }
    this.save(draftId);
  }

  private save(draftId: string): void {
    this.persist.schedule(`draftcfg/${storageId(draftId)}`, SAVE_DELAY_MS, () => {
      const c = this.configs.value.get(draftId);
      return c ? { schemaVersion: 2, ...c } : null;
    });
  }

  patchDraftConfig(draftId: string, patch: DraftConfig): void {
    this.editDraftConfig(draftId, patch, true);
  }

  /** "Use daemon defaults for this draft": drop the model selection, keep delegation/legacy. */
  inheritDefaults(draftId: string): void {
    this.patchDraftConfig(draftId, { provider: undefined, model: undefined, effort: undefined, fastMode: undefined });
  }

  /** Fields for `new_conversation` / global-idle new-chat queue: only explicit overrides. */
  wireOverrides(draftId: string): DraftConfig {
    return { ...this.draftConfig(draftId) };
  }

  // ── resolution ──────────────────────────────────────────────────

  /** The selection of an open conversation (sidebar summary first, then the loaded transcript). */
  forConversation(convId: string): ResolvedGeneration {
    const s = this.summaries().get(convId);
    // Do not subscribe a complete sidebar selection to each streamed chunk.
    const t = s?.provider && s.model && s.effort != null && s.fastMode != null ? undefined : this.transcriptSelection(convId);
    const provider = s?.provider ?? t?.provider;
    const model = s?.model || t?.model;
    return { provider, model, effort: s?.effort ?? t?.effort, fastMode: s?.fastMode ?? t?.fastMode ?? false, inherited: false, unknown: !model };
  }

  /**
   * A draft's effective selection: overrides over the daemon defaults. A
   * provider/model override never borrows another model's effort or speed;
   * those come from the catalog instead.
   */
  forDraft(draftId: string): ResolvedGeneration {
    const o = this.draftConfig(draftId);
    const d = this.daemon.defaults.value?.defaults;
    const providers = this.daemon.providers.value;
    const same = !!d && (!o.provider || o.provider === d.provider) && (!o.model || o.model === d.model);
    const provider = o.provider ?? d?.provider;
    const model = o.model ?? (same || !o.provider ? d?.model : providers.find((p) => p.id === o.provider)?.defaultModel);
    let effort = o.effort ?? (same ? d?.effort : undefined);
    if (!effort && provider && model) effort = modelInfo(providers, provider, model) ? normalizeEffort(providers, provider, model, null) : defaultEffort(providers, provider, model);
    const fastMode = o.fastMode ?? (same ? d?.fastMode ?? false : false);
    const inherited = o.provider === undefined && o.model === undefined && o.effort === undefined && o.fastMode === undefined;
    return { provider, model, effort, fastMode, inherited, unknown: !model };
  }

  resolve(convId: string | null, draftId: string): ResolvedGeneration {
    return convId ? this.forConversation(convId) : this.forDraft(draftId);
  }

  /** A complete selection for command validation (unknown fields fall back to the catalog). */
  complete(convId: string | null, draftId: string): Generation {
    const r = this.resolve(convId, draftId);
    const providers = this.daemon.providers.value;
    const provider = r.provider ?? providers[0]?.id ?? "anthropic";
    const model = r.model ?? providers.find((p) => p.id === provider)?.defaultModel ?? "";
    return { provider, model, effort: r.effort ?? defaultEffort(providers, provider, model), fastMode: r.fastMode };
  }

  // ── conversation changes ────────────────────────────────────────

  /**
   * Apply a selection to an existing chat: `set_model`, then `set_effort`,
   * then `set_fast_mode`, each only when it changes something. Rejections
   * (streaming, unknown model, unsupported effort) surface as errors.
   */
  async applyToConversation(convId: string, target: Partial<Generation> & { delegation?: boolean; legacy?: boolean }): Promise<void> {
    const cur = this.forConversation(convId);
    const providers = this.daemon.providers.value;
    const ack = { accept: (e: { type: string }) => e.type === "ack" };
    let provider = cur.provider;
    let model = cur.model;
    let effort = cur.effort;
    let fastMode = cur.fastMode;
    const modelChange = (target.provider !== undefined && target.provider !== provider) || (target.model !== undefined && target.model !== model)
      || target.delegation !== undefined || target.legacy !== undefined;
    if (modelChange && target.model) {
      await this.client.request({
        type: "set_model", convId, model: target.model,
        ...(target.provider ? { provider: target.provider } : {}),
        ...(target.delegation !== undefined ? { delegation: target.delegation } : {}),
        ...(target.legacy !== undefined ? { legacy: target.legacy } : {}),
      }, ack);
      provider = target.provider ?? provider;
      model = target.model;
      // The daemon normalises effort/speed for the new model the same way.
      effort = normalizeEffort(providers, provider, model, effort);
      if (fastMode && !supportsSpeed(providers, provider, model, fastMode)) fastMode = false;
      this.patchSummary(convId, { ...(provider ? { provider } : {}), model, ...(effort ? { effort } : {}), fastMode });
    }
    if (target.effort !== undefined && target.effort !== effort) {
      await this.client.request({ type: "set_effort", convId, effort: target.effort }, ack);
      this.patchSummary(convId, { effort: target.effort });
    }
    if (target.fastMode !== undefined && target.fastMode !== fastMode) {
      await this.client.request({ type: "set_fast_mode", convId, enabled: target.fastMode }, ack);
      this.patchSummary(convId, { fastMode: target.fastMode });
    }
  }

  /** Optimistic local patch until the daemon's `conversation_updated` arrives. */
  onSummaryPatch: ((convId: string, patch: Partial<ConversationSummary>) => void) | null = null;
  private patchSummary(convId: string, patch: Partial<ConversationSummary>): void {
    this.onSummaryPatch?.(convId, patch);
  }

  // ── daemon defaults ─────────────────────────────────────────────

  get canChangeDefaults(): boolean {
    return this.client.status.value === "ready" && !this.defaultsBusy.value;
  }

  /** Save `defaults` on the daemon. Resolves with its confirmation message. */
  setDefaults(defaults: ConversationDefaults, opts: { draftId?: string } = {}): Promise<string> {
    return this.mutateDefaults({ type: "set_conversation_defaults", defaults }, opts);
  }

  /** Reset the daemon's defaults to the product (app) default. */
  resetDefaults(opts: { draftId?: string } = {}): Promise<string> {
    return this.mutateDefaults({ type: "reset_conversation_defaults" }, opts);
  }

  private async mutateDefaults(
    cmd: { type: "set_conversation_defaults"; defaults: ConversationDefaults } | { type: "reset_conversation_defaults" },
    opts: { draftId?: string },
  ): Promise<string> {
    // Host settings are never queued or replayed: fail now when not connected.
    if (this.client.status.value !== "ready") throw new Error("Not connected to the daemon. Defaults were not changed.");
    if (this.defaultsBusy.value) throw new Error("A defaults change is already in progress.");
    const draftId = opts.draftId;
    const rev = draftId ? this.revision(draftId) : 0;
    this.defaultsBusy.value = true;
    try {
      const reqId = this.client.newReqId("defaults");
      const reply = await this.client.request<ConversationDefaultsEvent>({ ...cmd, reqId }, {
        waitForReady: false,
        // Only a conversation_defaults with our reqId confirms; acks and broadcasts never do.
        accept: (e) => e.type === "conversation_defaults" && (e as ConversationDefaultsEvent).reqId === reqId,
      });
      if (!reply.defaults || typeof reply.configured !== "boolean") throw new Error("The daemon sent an invalid defaults confirmation.");
      if (draftId && this.revision(draftId) === rev) this.clearMatchingOverrides(draftId, reply.defaults);
      return reply.message ?? (cmd.type === "set_conversation_defaults" ? "Default model saved" : "Default model reset to app default");
    } finally {
      this.defaultsBusy.value = false;
    }
  }

  /** After a confirmed save, overrides equal to the new defaults are redundant: inherit them. */
  private clearMatchingOverrides(draftId: string, d: ConversationDefaults): void {
    const o = this.draftConfig(draftId);
    if (isEmptyConfig(o)) return;
    const next: DraftConfig = { ...o };
    if (next.provider === d.provider) delete next.provider;
    if (next.model === d.model && next.provider === undefined) delete next.model;
    if (next.effort === d.effort && next.model === undefined) delete next.effort;
    if (next.fastMode === d.fastMode && next.model === undefined) delete next.fastMode;
    if (KEYS.some((k) => next[k] !== o[k])) this.setDraftConfig(draftId, next);
  }
}

export function formatDefaults(snapshot: { defaults: ConversationDefaults; configured: boolean }): string {
  const d = snapshot.defaults;
  return `${snapshot.configured ? "User default" : "App default"}:\nProvider: ${d.provider}\nModel: ${d.model}\nEffort: ${d.effort}\nSpeed: ${d.fastMode === "ultrafast" ? "Ultrafast" : d.fastMode ? "Fast" : "Standard"}`;
}
