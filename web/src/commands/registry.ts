/**
 * Slash commands typed at the start of the composer (`/name args`). Add one
 * with `registerCommand({ name, description, run })` from any module imported
 * at startup (built-ins live in ./builtin/). `run` gets the App and a
 * `CommandContext` (notices, guards); throw (or `ctx.fail`) to show the error
 * in the composer and restore the draft. Commands only run from an explicit
 * Run tap: completion inserts text and never executes (PAR-199).
 */
import type { App } from "../state/app";
import type { CompletionItem } from "./macros";

export type { CompletionItem };

export interface CommandContext {
  /** "/name" as typed. */
  name: string;
  /** Whitespace-split arguments. */
  argv: string[];
  convId: string | null;
  draftId: string;
  /** Show a local, selectable result notice; long ones also open the full reader. */
  notice(text: string, opts?: { level?: "info" | "warning" | "error"; reader?: boolean; title?: string }): void;
  /** Abort with a message for the composer error label. */
  fail(message: string): never;
  /** "Usage: /name" unless there are no arguments. */
  noArgs(): void;
  /** The open conversation, or "/name needs an existing conversation." */
  requireConversation(): string;
  /** "Stop generation before using /name." while the chat streams. */
  requireIdle(): void;
}

export interface SlashCommand {
  /** Without the leading slash. */
  name: string;
  description: string;
  /** Short argument hint, e.g. "<title>" (shown in suggestions). */
  args?: string;
  /** Full usage, e.g. "/rename [title]" (hint footer, /help). */
  usage?: string;
  /**
   * What each argument position completes, named in the picker header
   * ("provider", "model"); a function gets the argument words typed so far.
   * Without it, plain `<name>`/`[name]` tokens of `usage` are used.
   */
  argNames?: readonly string[] | ((words: readonly string[]) => string | undefined);
  /** First-level argument choices. */
  choices?: CompletionItem[];
  /** Nested argument choices keyed by "/name arg …" (may include "/name"). */
  getArgs?(app: App): Record<string, CompletionItem[]>;
  /** Available only with an open conversation. */
  needsConversation?: boolean;
  /** True when this text is a prompt modifier (e.g. "/fast hello") rather than this command. */
  isModifier?(text: string): boolean;
  /** Lower ranks lead the picker (common configuration/navigation first). */
  rank?: number;
  run(app: App, args: string, ctx: CommandContext): void | Promise<void>;
}

const COMMANDS: SlashCommand[] = [];
const fallbacks = new Set<string>();

/**
 * Register (or replace) a command. `fallback` registrations never replace an
 * existing command, and are replaced by any later non-fallback one, so a
 * feature module can own a command regardless of import order.
 */
export function registerCommand(cmd: SlashCommand, opts: { fallback?: boolean } = {}): void {
  const i = COMMANDS.findIndex((c) => c.name === cmd.name);
  if (i >= 0) {
    if (opts.fallback) return;
    const prev = COMMANDS[i]!;
    // A feature module taking over a built-in keeps its completion metadata unless it brings its
    // own; its own argument handling (no inherited isModifier) takes precedence.
    COMMANDS[i] = fallbacks.has(cmd.name)
      ? {
        ...cmd,
        usage: cmd.usage ?? prev.usage,
        argNames: cmd.argNames ?? prev.argNames,
        choices: cmd.choices ?? prev.choices,
        getArgs: cmd.getArgs ?? prev.getArgs,
        rank: cmd.rank ?? prev.rank,
      }
      : cmd;
    fallbacks.delete(cmd.name);
    return;
  }
  COMMANDS.push(cmd);
  if (opts.fallback) fallbacks.add(cmd.name);
}

export function listCommands(): readonly SlashCommand[] {
  return COMMANDS;
}

export function getCommand(name: string): SlashCommand | undefined {
  const n = name.startsWith("/") ? name.slice(1) : name;
  return COMMANDS.find((c) => c.name === n);
}

/** The argument completed after `words` (the complete argument words already typed), if it has a name. */
export function argumentName(cmd: SlashCommand, words: readonly string[]): string | undefined {
  const names = cmd.argNames;
  if (typeof names === "function") return names(words);
  if (names) return names[words.length];
  const tokens = cmd.usage?.split(" · ")[0]!.trim().split(/\s+/).slice(1) ?? [];
  return /^[<[]([\w-]+)[\]>]$/.exec(tokens[words.length] ?? "")?.[1];
}

/** Commands sorted for the picker: by rank, then registration order. */
export function rankedCommands(): SlashCommand[] {
  return COMMANDS.map((c, i) => ({ c, i })).sort((a, b) => (a.c.rank ?? 100) - (b.c.rank ?? 100) || a.i - b.i).map((x) => x.c);
}

/** Match `/name args` against registered commands (exact name). */
export function findCommand(text: string): { command: SlashCommand; args: string } | null {
  const m = /^\/([a-z][\w-]*)(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!m) return null;
  const command = getCommand(m[1]!.toLowerCase());
  return command ? { command, args: m[2] ?? "" } : null;
}

/** Nested argument registry for one command (or all), keyed "/name …". */
export function commandArgs(app: App, name?: string): Record<string, CompletionItem[]> {
  const out: Record<string, CompletionItem[]> = {};
  for (const c of COMMANDS) {
    if (name && `/${c.name}` !== name) continue;
    if (c.choices?.length) out[`/${c.name}`] = c.choices;
    if (c.getArgs) Object.assign(out, c.getArgs(app));
  }
  return out;
}

