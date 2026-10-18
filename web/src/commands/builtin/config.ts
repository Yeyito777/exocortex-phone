/**
 * /model, /default-model, /effort, /fast, /ultrafast (PAR-214..217, 280).
 * Existing chats change on the daemon (set_model → set_effort →
 * set_fast_mode); a draft only edits its sparse overrides (nothing goes on the
 * wire until the first send).
 */
import type { ConversationDefaults } from "../../daemon/protocol/config";
import type { App } from "../../state/app";
import {
  EFFORT_LEVELS,
  defaultEffort,
  isSelectableModel,
  modelInfo,
  modelSelectionError,
  normalizeEffort,
  providerIds,
  providerInfo,
  supportedEfforts,
  supportsSpeed,
  type EffortLevel,
  type FastMode,
  type ModelId,
  type ProviderId,
} from "../../state/models";
import { formatDefaults } from "../../state/generation";
import { defaultSpeedItems, effortItemsFor, modelArgs, modelItems, providerItems } from "../args";
import { SPEED_ARGS, speedFor } from "../inline";
import { registerCommand, type CommandContext, type CompletionItem } from "../registry";

const words = (text: string) => text.trim().split(/\s+/).filter(Boolean);

function current(app: App, ctx: CommandContext) {
  return app.generation.complete(ctx.convId, ctx.draftId);
}

function formatProviderModels(app: App, provider: ProviderId): string {
  const p = providerInfo(app.daemon.providers.value, provider);
  const models = p?.models.map((m) => m.id) ?? [];
  if (!models.length) return `${provider}: (waiting for daemon)`;
  return `${provider}: ${models.join(", ")}${p?.allowsCustomModels ? " (custom ids allowed)" : ""}`;
}

function contextWarning(app: App, convId: string | null, provider: ProviderId, model: ModelId): string | null {
  const tokens = convId ? app.transcripts.peek(convId)?.current.contextTokens ?? null : null;
  const max = modelInfo(app.daemon.providers.value, provider, model)?.maxContext ?? null;
  if (tokens == null || max == null || max <= 0 || tokens <= max) return null;
  return `Warning: last known context (${tokens.toLocaleString("en-US")} tokens) exceeds ${provider}/${model}'s max context (${max.toLocaleString("en-US")}). The next turn may fail unless you trim the conversation (for example: /trim thinking 20, /trim toolresults 20, or /trim messages 5) or start a new one.`;
}

/** Select provider/model for the chat or draft, with the TUI's notices. */
export async function selectModel(app: App, ctx: CommandContext, provider: ProviderId, model: ModelId): Promise<void> {
  const providers = app.daemon.providers.value;
  const err = modelSelectionError(providers, provider, model);
  if (err) ctx.fail(err);
  const before = current(app, ctx);
  const effort = normalizeEffort(providers, provider, model, before.effort);
  const fastMode: FastMode = before.fastMode && supportsSpeed(providers, provider, model, before.fastMode) ? before.fastMode : false;
  if (ctx.convId) {
    if (app.isStreaming(ctx.convId)) ctx.fail("Cannot switch provider/model while this conversation is streaming.");
    await app.generation.applyToConversation(ctx.convId, { provider, model });
  } else {
    const o = app.generation.draftConfig(ctx.draftId);
    const next = { ...o, provider, model };
    if (o.effort && !supportedEfforts(providers, provider, model).some((e) => e.effort === o.effort)) delete next.effort;
    if (o.fastMode && !supportsSpeed(providers, provider, model, o.fastMode)) delete next.fastMode;
    app.generation.setDraftConfig(ctx.draftId, next);
  }
  ctx.notice(`Model set to ${provider}/${model}${effort !== before.effort ? ` (effort ${effort})` : ""}${before.fastMode && !fastMode ? " (fast off)" : ""}`);
  if (modelInfo(providers, provider, model)?.supportsTools === false) {
    ctx.notice("This endpoint is chat-only: tools and external actions are unavailable.", { level: "warning" });
  }
  const warning = contextWarning(app, ctx.convId, provider, model);
  if (warning) ctx.notice(warning, { level: "warning" });
}

export async function selectEffort(app: App, ctx: CommandContext, effort: EffortLevel): Promise<void> {
  if (ctx.convId) await app.generation.applyToConversation(ctx.convId, { effort });
  else app.generation.patchDraftConfig(ctx.draftId, { effort });
}

export async function selectSpeed(app: App, ctx: CommandContext, fastMode: FastMode): Promise<void> {
  if (ctx.convId) await app.generation.applyToConversation(ctx.convId, { fastMode });
  else app.generation.patchDraftConfig(ctx.draftId, { fastMode });
}

registerCommand({
  name: "model",
  description: "Set or show the current provider/model",
  usage: "/model <provider> <model>",
  argNames: ["provider", "model"],
  rank: 10,
  getArgs: (app) => modelArgs(app.daemon.providers.value, "/model"),
  // "/model p m <prose>" is an inline modifier on a message.
  isModifier: (text) => words(text).length > 3,
  async run(app, _args, ctx) {
    const providers = app.daemon.providers.value;
    const ids = providerIds(providers);
    const [p, m] = ctx.argv;
    const cur = current(app, ctx);
    if (!p) {
      ctx.notice(`Current: ${cur.provider}/${cur.model}\nAvailable:\n${ids.map((id) => formatProviderModels(app, id)).join("\n")}\nUsage: /model <provider> <model>`, { reader: true, title: "Models" });
      return;
    }
    if (!ids.includes(p as ProviderId)) ctx.fail(`Unknown provider: ${p}. Available: ${ids.join(", ")}`);
    const provider = p as ProviderId;
    if (!m) {
      const model = provider === cur.provider ? cur.model : providerInfo(providers, provider)?.defaultModel ?? "(unknown)";
      const efforts = effortItemsFor(providers, provider, model).map((e) => e.name);
      ctx.notice(`Current: ${model}\nAvailable: ${providerInfo(providers, provider)?.models.map((x) => x.id).join(", ") || "(waiting for daemon)"}\nEffort: ${efforts.join(", ") || "not supported"}${providerInfo(providers, provider)?.allowsCustomModels ? "\nThis provider also accepts custom model ids." : ""}`);
      return;
    }
    await selectModel(app, ctx, provider, m);
  },
});

registerCommand({
  name: "effort",
  description: "Set or show reasoning effort level",
  usage: "/effort <level>",
  rank: 12,
  getArgs: (app) => {
    // Completion follows the open chat/draft's model.
    const ui = app.ui;
    const convId = ui.openConvId.value;
    const g = app.generation.complete(convId, app.currentDraftId());
    return { "/effort": effortItemsFor(app.daemon.providers.value, g.provider, g.model) };
  },
  isModifier: (text) => words(text).length > 2,
  async run(app, _args, ctx) {
    const providers = app.daemon.providers.value;
    const cur = current(app, ctx);
    const supported = supportedEfforts(providers, cur.provider, cur.model);
    const arg = ctx.argv[0];
    if (arg && supported.some((e) => e.effort === arg)) {
      await selectEffort(app, ctx, arg as EffortLevel);
      ctx.notice(`Effort set to ${arg}`);
      return;
    }
    const def = defaultEffort(providers, cur.provider, cur.model);
    const choices = supported.map((e) => {
      const tags = [e.effort === cur.effort ? "current" : "", e.effort === def ? "default" : ""].filter(Boolean).join(", ");
      return tags ? `${e.effort} (${tags})` : e.effort;
    }).join(", ");
    ctx.notice(`Current: ${cur.effort}. Available: ${choices}\n${supported.map((e) => `${e.effort}: ${e.description}`).join("\n")}`);
  },
});

function speedCommand(name: "fast" | "ultrafast", tier: true | "ultrafast", rank: number) {
  const label = tier === "ultrafast" ? "Ultrafast" : "Fast";
  registerCommand({
    name,
    description: `Toggle or set ${label.toLowerCase()} mode`,
    usage: `/${name} [on|off]`,
    argNames: [`${label} mode`],
    rank,
    choices: SPEED_ARGS,
    // "/fast hello" is a modifier on a one-word prompt.
    isModifier: (text) => !new RegExp(`^/${name}(?:\\s+(?:on|off))?\\s*$`, "i").test(text.trim()),
    async run(app, _args, ctx) {
      const arg = ctx.argv[0]?.toLowerCase();
      if (ctx.argv.length > 1 || (arg && arg !== "on" && arg !== "off")) ctx.fail(`Usage: /${name} [on|off]`);
      const cur = current(app, ctx);
      const enabled = speedFor(tier, arg, cur.fastMode);
      if (enabled && !supportsSpeed(app.daemon.providers.value, cur.provider, cur.model, enabled)) {
        ctx.fail(tier === "ultrafast" ? "Ultrafast is not advertised for this model/account." : `Fast mode is only available for ${cur.provider} conversations that support it.`);
      }
      if (enabled === cur.fastMode) {
        ctx.notice(`${label} mode already ${enabled ? "on" : "off"}.`);
        return;
      }
      await selectSpeed(app, ctx, enabled);
      ctx.notice(`${label} mode ${enabled ? "enabled" : "disabled"}.`);
    },
  });
}
speedCommand("fast", true, 13);
speedCommand("ultrafast", "ultrafast", 14);

// ── /default-model (PAR-215, 278) ────────────────────────────────────

const DEFAULT_USAGE = [
  "Usage:",
  "  /default-model",
  "  /default-model current",
  "  /default-model reset",
  "  /default-model <provider> <model> <effort> <fast|ultrafast|off|na>",
].join("\n");

const DEEPSEEK_ALIASES: Record<string, string> = {
  pro: "deepseek-v4-pro", "v4-pro": "deepseek-v4-pro", "deepseek-v4-pro": "deepseek-v4-pro",
  flash: "deepseek-v4-flash", "v4-flash": "deepseek-v4-flash", "deepseek-v4-flash": "deepseek-v4-flash",
};
const PROVIDER_IDS = new Set(["openai", "anthropic", "deepseek", "opencode", "openrouter"]);

function parseSpeed(v: string): FastMode | null {
  switch (v.toLowerCase()) {
    case "ultrafast": return "ultrafast";
    case "fast": case "on": case "true": case "yes": return true;
    case "off": case "na": case "n/a": case "standard": case "normal": case "false": case "no": return false;
    default: return null;
  }
}

function normModel(provider: string, model: string): string {
  return provider === "deepseek" ? DEEPSEEK_ALIASES[model.trim().toLowerCase()] ?? model.trim() : model.trim();
}

/** Parse `<p> <m> | <p>/<m> | <bare model> [effort] [speed]` (TUI default-model.ts). */
export function parseDefaultSelection(app: App, args: string[], stateProvider: ProviderId): ConversationDefaults | { error: string } {
  const providers = app.daemon.providers.value;
  const first = args[0];
  if (!first) return { error: DEFAULT_USAGE };
  let provider: string;
  let model: string;
  let rest: string[];
  if (PROVIDER_IDS.has(first)) {
    if (!args[1]) return { error: DEFAULT_USAGE };
    provider = first; model = normModel(first, args[1]); rest = args.slice(2);
  } else if (first.includes("/")) {
    const [p, m] = [first.slice(0, first.indexOf("/")).toLowerCase(), first.slice(first.indexOf("/") + 1)];
    if (!PROVIDER_IDS.has(p) || !m) return { error: DEFAULT_USAGE };
    provider = p; model = normModel(p, m); rest = args.slice(1);
  } else {
    const l = first.toLowerCase();
    provider = l in DEEPSEEK_ALIASES || l.startsWith("deepseek-") ? "deepseek" : /^(gpt-|o1|o3|o4)/.test(l) ? "openai" : stateProvider;
    model = normModel(provider, first); rest = args.slice(1);
  }
  let effort: EffortLevel | undefined;
  let fastMode: FastMode = false;
  let sawFast = false;
  for (const raw of rest) {
    const a = raw.toLowerCase();
    if ((EFFORT_LEVELS as readonly string[]).includes(a)) {
      if (effort) return { error: `Effort specified twice: ${effort}, ${a}` };
      effort = a as EffortLevel;
      continue;
    }
    const s = parseSpeed(a);
    if (s !== null) {
      if (sawFast) return { error: "Fast mode specified twice." };
      sawFast = true; fastMode = s;
      continue;
    }
    return { error: `Unknown default-model option: ${raw}\n\n${DEFAULT_USAGE}` };
  }
  return validateDefaults(app, provider as ProviderId, model, effort, fastMode, providers);
}

function validateDefaults(app: App, provider: ProviderId, model: ModelId, effort: EffortLevel | undefined, fastMode: FastMode, providers = app.daemon.providers.value): ConversationDefaults | { error: string } {
  const ids = providerIds(providers);
  if (!ids.includes(provider)) return { error: `Unknown provider: ${provider}. Available: ${ids.join(", ")}` };
  const info = providerInfo(providers, provider);
  const known = info?.models.map((m) => m.id) ?? [];
  const day = modelSelectionError(providers, provider, model);
  if (day && model.endsWith("daybreak")) return { error: day };
  if (known.length && !isSelectableModel(providers, provider, model)) return { error: `Unknown model for provider ${provider}: ${model}. Available: ${known.join(", ")}` };
  const levels = supportedEfforts(providers, provider, model).map((e) => e.effort);
  if (effort && !levels.includes(effort)) return { error: `Invalid effort for ${provider}/${model}: ${effort}. Valid: ${levels.join(", ")}` };
  if (fastMode && !(info ? supportsSpeed(providers, provider, model, true) : provider === "openai")) {
    return { error: `Fast mode is only available for ${provider} conversations that support it.` };
  }
  if (fastMode === "ultrafast" && !supportsSpeed(providers, provider, model, "ultrafast")) return { error: "Ultrafast is not advertised for this model/account." };
  return { provider, model, effort: normalizeEffort(providers, provider, model, effort ?? defaultEffort(providers, provider, model)), fastMode };
}

registerCommand({
  name: "default-model",
  description: "Set or show defaults for new conversations",
  usage: "/default-model [current|reset|<provider> <model> <effort> <fast|ultrafast|off|na>]",
  argNames: ["defaults", "model", "effort", "speed"],
  rank: 11,
  getArgs: (app) => {
    const providers = app.daemon.providers.value;
    const reg: Record<string, CompletionItem[]> = {
      "/default-model": [
        { name: "current", desc: "Save the current selection on the daemon" },
        { name: "reset", desc: "Reset daemon defaults to the app default" },
        ...providerItems(providers, " (default models)"),
      ],
    };
    // Only the branch being typed is expanded (avoid provider × model × effort × speed).
    const draft = app.drafts.get(app.currentDraftId());
    const typed = words(draft);
    for (const p of providers) {
      reg[`/default-model ${p.id}`] = modelItems(providers, p.id);
      if (typed[0] !== "/default-model" || typed[1] !== p.id) continue;
      for (const m of p.models) {
        const key = `/default-model ${p.id} ${m.id}`;
        reg[key] = effortItemsFor(providers, p.id, m.id);
        if (typed[2] !== m.id) continue;
        for (const e of reg[key]!) reg[`${key} ${e.name}`] = defaultSpeedItems(providers, p.id, m.id);
      }
    }
    return reg;
  },
  async run(app, _args, ctx) {
    const args = ctx.argv;
    const cmd = args[0]?.toLowerCase();
    if (!cmd) {
      const snap = app.daemon.defaults.value;
      ctx.notice(snap ? `${formatDefaults(snap)}\n\n${DEFAULT_USAGE}` : "Waiting for conversation defaults from the connected daemon.");
      return;
    }
    if (["reset", "clear", "product", "default"].includes(cmd) && args.length === 1) {
      ctx.notice(await app.generation.resetDefaults({ draftId: ctx.draftId }));
      return;
    }
    let defaults: ConversationDefaults | { error: string };
    if (cmd === "current" && args.length === 1) {
      const cur = current(app, ctx);
      defaults = validateDefaults(app, cur.provider, cur.model, cur.effort, cur.fastMode);
    } else {
      defaults = parseDefaultSelection(app, args, current(app, ctx).provider);
    }
    if ("error" in defaults) ctx.fail(defaults.error);
    ctx.notice(await app.generation.setDefaults(defaults as ConversationDefaults, { draftId: ctx.draftId }));
  },
});
