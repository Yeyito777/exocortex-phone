/**
 * Model catalog helpers over `tools_available.providers` (PAR-275): lookups,
 * effort normalisation and speed-tier support, matching the TUI's
 * `commands/shared.ts` semantics. Pure functions of the provider list.
 */
import type { EffortLevel, FastMode, ModelId, ModelInfo, ProviderId, ProviderInfo, ReasoningEffortInfo } from "../daemon/protocol/messages";
import { DEFAULT_EFFORT, EFFORT_LEVELS, defaultEffortForModelId, normalizeEffortForModel } from "../daemon/protocol/messages";

export type { EffortLevel, FastMode, ModelId, ModelInfo, ProviderId, ProviderInfo };
export { EFFORT_LEVELS };

/** A complete generation selection (what a conversation runs with). */
export interface Generation {
  provider: ProviderId;
  model: ModelId;
  effort: EffortLevel;
  fastMode: FastMode;
}

export type Providers = readonly ProviderInfo[];

export function providerInfo(providers: Providers, id: string | undefined): ProviderInfo | null {
  return providers.find((p) => p.id === id) ?? null;
}

export function modelInfo(providers: Providers, provider: string | undefined, model: string | undefined): ModelInfo | null {
  return providerInfo(providers, provider)?.models.find((m) => m.id === model) ?? null;
}

export function providerIds(providers: Providers): ProviderId[] {
  return providers.map((p) => p.id);
}

export function allowsCustomModels(providers: Providers, provider: string): boolean {
  return providerInfo(providers, provider)?.allowsCustomModels ?? false;
}

/** The model is in the catalog, or the provider takes custom ids. */
export function isSelectableModel(providers: Providers, provider: string, model: string): boolean {
  const p = providerInfo(providers, provider);
  return !!p && (p.allowsCustomModels || p.models.some((m) => m.id === model));
}

/** Supported efforts; every level when the model is unknown (TUI fallback). */
export function supportedEfforts(providers: Providers, provider: string | undefined, model: string | undefined): ReasoningEffortInfo[] {
  return modelInfo(providers, provider, model)?.supportedEfforts ?? EFFORT_LEVELS.map((effort) => ({ effort, description: effort }));
}

export function defaultEffort(providers: Providers, provider: ProviderId, model: ModelId): EffortLevel {
  const info = modelInfo(providers, provider, model);
  return info ? normalizeEffortForModel(info, null) : defaultEffortForModelId(provider, model);
}

/** Keep a supported effort; otherwise the model's default (else its first effort). */
export function normalizeEffort(providers: Providers, provider: string | undefined, model: string | undefined, effort: EffortLevel | null | undefined): EffortLevel {
  const info = modelInfo(providers, provider, model);
  if (!info) return effort ?? DEFAULT_EFFORT;
  if (effort && info.supportedEfforts.some((e) => e.effort === effort)) return effort;
  if (info.supportedEfforts.some((e) => e.effort === info.defaultEffort)) return info.defaultEffort;
  return info.supportedEfforts[0]?.effort ?? info.defaultEffort ?? DEFAULT_EFFORT;
}

/** Whether `mode` is available: provider fast tier + model flag; ultrafast must be advertised. */
export function supportsSpeed(providers: Providers, provider: string | undefined, model: string | undefined, mode: FastMode = true): boolean {
  if (!mode) return true;
  const p = providerInfo(providers, provider);
  if (!p?.supportsFastMode) return false;
  const m = modelInfo(providers, provider, model);
  if (mode === "ultrafast") return m?.supportsUltrafastMode === true;
  return m?.supportsFastMode !== false;
}

export function speedLabel(mode: FastMode | undefined): string {
  return mode === "ultrafast" ? "Ultrafast" : mode ? "Fast" : "Standard";
}

/** Effort/speed after switching to `provider/model` from `prev` (the daemon does the same on set_model). */
export function selectModel(providers: Providers, prev: Partial<Generation>, provider: ProviderId, model: ModelId): Generation {
  const effort = normalizeEffort(providers, provider, model, prev.effort ?? null);
  const fastMode: FastMode = prev.fastMode && supportsSpeed(providers, provider, model, prev.fastMode) ? prev.fastMode : false;
  return { provider, model, effort, fastMode };
}

// ── Daybreak (PAR-283; shared/src/daybreak.ts) ─────────────────────

export const DAYBREAK_MODEL_ID = "gpt-6-sol-daybreak";
export const DAYBREAK_UNAVAILABLE = "gpt-6-sol-daybreak is only available when the connected account advertises Daybreak Blue for gpt-6-sol. Select gpt-6-sol to use standard access.";
export const DAYBREAK_RETIRED_MODEL = "Use /model openai gpt-6-sol-daybreak for Daybreak Blue.";

export function isDaybreakModelId(model: string): boolean {
  return model.startsWith("gpt-daybreak-") || model.endsWith("-daybreak");
}

/** Error text for a Daybreak id the account can't select, else null. */
export function daybreakError(providers: Providers, provider: string, model: string): string | null {
  if (!isDaybreakModelId(model)) return null;
  if (provider !== "openai" || model !== DAYBREAK_MODEL_ID) return DAYBREAK_RETIRED_MODEL;
  return modelInfo(providers, provider, model) ? null : DAYBREAK_UNAVAILABLE;
}

/** Validate `provider/model` against the catalog; returns an error message or null. */
export function modelSelectionError(providers: Providers, provider: string, model: string): string | null {
  const day = daybreakError(providers, provider, model);
  if (day) return day;
  const ids = providerIds(providers);
  const p = providerInfo(providers, provider);
  if (!p) return `Unknown provider: ${provider}. Available: ${ids.join(", ")}`;
  if (!p.allowsCustomModels && !p.models.some((m) => m.id === model)) {
    return `Unknown model for provider ${provider}: ${model}. Available: ${p.models.map((m) => m.id).join(", ")}`;
  }
  return null;
}
