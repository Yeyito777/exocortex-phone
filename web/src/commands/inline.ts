/**
 * Inline modifiers anywhere in a message (PAR-209), a port of the TUI's
 * `inlineeffort.ts`: `/model p m`, `/effort X`, `/fast [on|off]`,
 * `/ultrafast [on|off]` and `/queue [target]`. They are validated in order
 * against a simulated selection; one invalid modifier rejects the whole
 * message. Valid ones are stripped from the text.
 */
import type { QueueWaitTarget } from "../daemon/types";
import {
  modelSelectionError,
  normalizeEffort,
  supportedEfforts,
  supportsSpeed,
  type EffortLevel,
  type FastMode,
  type Generation,
  type Providers,
} from "../state/models";
import type { CompletionItem } from "./macros";
import { matchQueueTarget, type QueueTargetSource } from "./queuetargets";

export const INLINE_COMMANDS: CompletionItem[] = [
  { name: "/model", desc: "Select provider/model for this prompt" },
  { name: "/effort", desc: "Set reasoning effort level" },
  { name: "/fast", desc: "Toggle or set fast mode" },
  { name: "/ultrafast", desc: "Toggle or set ultrafast mode" },
  { name: "/queue", desc: "Send after a delay (5m, 2h30m) or global, conversation, or folder idle" },
];

export const SPEED_ARGS: CompletionItem[] = [
  { name: "on", desc: "Enable this speed tier for this conversation" },
  { name: "off", desc: "Return to standard speed" },
];

export interface InlineEnv {
  providers: Providers;
  /** Current selection of the conversation or draft. */
  generation: Generation;
  convId: string | null;
  streaming: boolean;
  queueTargets: QueueTargetSource;
}

export interface InlineResult {
  text: string;
  /** Final selection after all modifiers, when any changed it. */
  selection?: Generation;
  modelChanged: boolean;
  efforts: EffortLevel[];
  fastModes: FastMode[];
  queue?: QueueWaitTarget;
  error?: string;
  /** Notices to show for applied modifiers, in order. */
  notices: string[];
}

/** TUI `speedModeForArgument`: explicit on/off, otherwise toggle. */
export function speedFor(tier: true | "ultrafast", arg: string | undefined, current: FastMode): FastMode {
  if (arg === "off") return false;
  if (arg === "on") return tier;
  return current === tier ? false : tier;
}

function removeSpan(text: string, start: number, end: number): string {
  let s = start;
  let e = end;
  while (s > 0 && /[ \t]/.test(text[s - 1]!)) s--;
  while (e < text.length && /[ \t]/.test(text[e]!)) e++;
  const before = text.slice(0, s);
  const after = text.slice(e);
  if (!/\S/.test(before) || !/\S/.test(after)) return before + after;
  const bl = before[before.length - 1];
  const af = after[0];
  if (bl === "\n" && af === "\n") return before + after.slice(1);
  if (bl === "\n" || af === "\n") return before + after;
  return `${before} ${after}`;
}

export function parseInline(text: string, env: InlineEnv): InlineResult {
  const sim: Generation = { ...env.generation };
  const words = [...text.matchAll(/\S+/g)].map((m) => ({ word: m[0], start: m.index!, end: m.index! + m[0].length }));
  const spans: { start: number; end: number }[] = [];
  const efforts: EffortLevel[] = [];
  const fastModes: FastMode[] = [];
  const notices: string[] = [];
  let queue: QueueWaitTarget | undefined;
  let modelChanged = false;
  let changed = false;
  const reject = (error: string): InlineResult => ({ text, modelChanged: false, efforts: [], fastModes: [], error, notices: [] });

  for (let i = 0; i < words.length; i++) {
    const cmd = words[i]!;
    const arg = words[i + 1];
    if (cmd.word === "/model") {
      const modelArg = words[i + 2];
      if (i === 0 && words.length <= 2) continue; // standalone /model [provider] views
      if (!arg || !modelArg || arg.word.startsWith("/") || modelArg.word.startsWith("/")) return reject("Usage: /model <provider> <model>");
      const err = modelSelectionError(env.providers, arg.word, modelArg.word);
      if (err) return reject(err);
      if (env.convId && env.streaming) return reject("Cannot switch provider/model while this conversation is streaming.");
      const prevEffort = sim.effort;
      const prevFast = sim.fastMode;
      sim.provider = arg.word as Generation["provider"];
      sim.model = modelArg.word;
      sim.effort = normalizeEffort(env.providers, sim.provider, sim.model, sim.effort);
      if (!supportsSpeed(env.providers, sim.provider, sim.model, sim.fastMode)) sim.fastMode = false;
      notices.push(`Model set to ${sim.provider}/${sim.model}${sim.effort !== prevEffort ? ` (effort ${sim.effort})` : ""}${prevFast && !sim.fastMode ? " (fast off)" : ""}`);
      modelChanged = changed = true;
      spans.push({ start: cmd.start, end: modelArg.end });
      i += 2;
      continue;
    }
    if (cmd.word === "/effort" && arg && supportedEfforts(env.providers, sim.provider, sim.model).some((e) => e.effort === arg.word)) {
      sim.effort = arg.word as EffortLevel;
      efforts.push(sim.effort);
      notices.push(`Effort set to ${sim.effort}`);
      changed = true;
      spans.push({ start: cmd.start, end: arg.end });
      i++;
      continue;
    }
    if ((cmd.word === "/fast" && supportsSpeed(env.providers, sim.provider, sim.model, true)) || cmd.word === "/ultrafast") {
      const raw = arg?.word.toLowerCase();
      const explicit = raw === "on" || raw === "off";
      const tier = cmd.word === "/ultrafast" ? "ultrafast" : true;
      const enabled = speedFor(tier, explicit ? raw : undefined, sim.fastMode);
      if (enabled === "ultrafast" && !supportsSpeed(env.providers, sim.provider, sim.model, "ultrafast")) {
        return reject("Ultrafast is not advertised for this model/account.");
      }
      sim.fastMode = enabled;
      fastModes.push(enabled);
      notices.push(`${tier === "ultrafast" ? "Ultrafast" : "Fast"} mode ${enabled ? "enabled" : "disabled"}.`);
      changed = true;
      spans.push({ start: cmd.start, end: explicit && arg ? arg.end : cmd.end });
      if (explicit) i++;
      continue;
    }
    if (cmd.word === "/queue") {
      const target = matchQueueTarget(env.queueTargets, text, cmd.end);
      queue = target?.target ?? { type: "global" };
      const end = target?.end ?? cmd.end;
      spans.push({ start: cmd.start, end });
      while (i + 1 < words.length && words[i + 1]!.start < end) i++;
    }
  }
  if (!changed && !queue) return { text, modelChanged: false, efforts, fastModes, notices };
  let stripped = text;
  for (let i = spans.length - 1; i >= 0; i--) stripped = removeSpan(stripped, spans[i]!.start, spans[i]!.end);
  return {
    text: stripped,
    ...(changed ? { selection: sim } : {}),
    modelChanged,
    efforts,
    fastModes,
    ...(queue ? { queue } : {}),
    notices,
  };
}
