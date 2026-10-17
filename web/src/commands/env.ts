/**
 * The App-backed `SlashEnv` (syntax.ts) for one composer: registered commands,
 * the daemon's macro catalog, command/inline argument registries and /queue
 * targets. Memoised per conversation/draft and invalidated by the signals it
 * reads, so typing never rebuilds catalogs.
 */
import { computed, type ReadonlySignal } from "@preact/signals";
import type { App } from "../state/app";
import { effortItemsFor, modelArgs } from "./args";
import { INLINE_COMMANDS, SPEED_ARGS } from "./inline";
import { macroCatalog, type CompletionItem } from "./macros";
import { matchQueueTarget, queueTargetItems } from "./queuetargets";
import { commandArgs, rankedCommands } from "./registry";
import type { SlashEnv } from "./syntax";

export interface CommandScope {
  convId: string | null;
  draftId: string;
}

const envs = new WeakMap<App, Map<string, ReadonlySignal<SlashEnv>>>();

export function slashEnvSignal(app: App, scope: CommandScope): ReadonlySignal<SlashEnv> {
  let byScope = envs.get(app);
  if (!byScope) envs.set(app, (byScope = new Map()));
  const key = `${scope.convId ?? ""}|${scope.draftId}`;
  let s = byScope.get(key);
  if (!s) {
    s = computed(() => buildEnv(app, scope));
    byScope.set(key, s);
  }
  return s;
}

export function slashEnv(app: App, scope: CommandScope): SlashEnv {
  return slashEnvSignal(app, scope).value;
}

function buildEnv(app: App, scope: CommandScope): SlashEnv {
  const providers = app.daemon.providers.value;
  const macros = macroCatalog(app.daemon.macroEnvironment.value);
  const conversations = app.sidebar.conversations.value;
  const folders = app.sidebar.folders.value;
  const gen = app.generation.complete(scope.convId, scope.draftId);
  const hasConv = !!scope.convId;
  const roots: CompletionItem[] = rankedCommands()
    .filter((c) => !c.needsConversation || hasConv)
    .map((c) => ({ name: `/${c.name}`, desc: c.description }));
  const cmdCache = new Map<string, Record<string, CompletionItem[]>>();
  let queueItems: CompletionItem[] | null = null;
  const queueSrc = { conversations, folders };
  return {
    commandRoots: roots,
    macros,
    commandArgs(root) {
      let r = cmdCache.get(root);
      if (!r) cmdCache.set(root, (r = commandArgs(app, root)));
      return r;
    },
    inlineArgs(root) {
      switch (root) {
        case "/model": return modelArgs(providers, "/model");
        case "/effort": return { "/effort": effortItemsFor(providers, gen.provider, gen.model) };
        case "/fast": case "/ultrafast": return { [root]: SPEED_ARGS };
        case "/queue": return { "/queue": (queueItems ??= queueTargetItems(queueSrc)) };
        default: return {};
      }
    },
    customModelProviders: new Set(providers.filter((p) => p.allowsCustomModels).map((p) => p.id)),
    queueTargetEnd: (text, end) => matchQueueTarget(queueSrc, text, end)?.end ?? null,
  };
}

export { INLINE_COMMANDS };
