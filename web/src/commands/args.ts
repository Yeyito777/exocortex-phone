/** Argument choices shared by commands and inline modifiers (TUI commands/shared.ts). */
import { defaultEffort, supportedEfforts, supportsSpeed, type ModelId, type ProviderId, type Providers } from "../state/models";
import type { CompletionItem } from "./macros";

export function providerItems(providers: Providers, suffix = " models"): CompletionItem[] {
  return providers.map((p) => ({ name: p.id, desc: `${p.label ?? p.id}${suffix}` }));
}

export function modelItems(providers: Providers, provider: ProviderId): CompletionItem[] {
  const p = providers.find((x) => x.id === provider);
  return (p?.models ?? []).map((m) => ({
    name: m.id,
    desc: `${m.label}${m.id === p?.defaultModel ? " (default)" : ""}${m.supportsTools === false ? " · chat only, no tools" : ""}`,
  }));
}

/** `/model` → providers, `/model <p>` → that provider's models. */
export function modelArgs(providers: Providers, root: string): Record<string, CompletionItem[]> {
  const out: Record<string, CompletionItem[]> = { [root]: providerItems(providers) };
  for (const p of providers) out[`${root} ${p.id}`] = modelItems(providers, p.id);
  return out;
}

export function effortItemsFor(providers: Providers, provider: ProviderId | undefined, model: ModelId | undefined): CompletionItem[] {
  const def = provider && model ? defaultEffort(providers, provider, model) : undefined;
  return supportedEfforts(providers, provider, model).map((e) => ({
    name: e.effort,
    desc: e.effort === def ? `${e.description} (default)` : e.description,
  }));
}

/** Speed choices for `/default-model … <effort>`. */
export function defaultSpeedItems(providers: Providers, provider: ProviderId, model: ModelId): CompletionItem[] {
  if (!supportsSpeed(providers, provider, model, true)) return [{ name: "na", desc: "Fast mode is not available for this provider" }];
  return [
    { name: "fast", desc: "Enable fast mode for new conversations" },
    { name: "off", desc: "Disable fast mode for new conversations" },
    ...(supportsSpeed(providers, provider, model, "ultrafast") ? [{ name: "ultrafast", desc: "Use Ultrafast for new conversations" }] : []),
  ];
}
