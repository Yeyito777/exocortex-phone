/**
 * Prompt syntax (PAR-198..210, 235): what the caret is completing, literal
 * `//` escapes, command invocations, and the spans to highlight. Pure
 * functions over a `SlashEnv` (src/commands/env.ts builds one from the App).
 */
import type { CompletionItem, MacroCatalog } from "./macros";
import { INLINE_COMMANDS } from "./inline";
import { argumentName, getCommand } from "./registry";
import { findSlashShorthands, searchSlash, type ArgRegistry, type SlashCompletion } from "./slashsearch";

export interface SlashEnv {
  /** Registered commands available here, picker order. */
  commandRoots: readonly CompletionItem[];
  macros: MacroCatalog;
  /** Command argument registry below one root ("/model" → {"/model": …, "/model openai": …}). */
  commandArgs(root: string): ArgRegistry;
  /** Inline-modifier argument registry below one root (/model, /effort, /fast, /ultrafast, /queue). */
  inlineArgs(root: string): ArgRegistry;
  /** Providers that accept custom model ids. */
  customModelProviders: ReadonlySet<string>;
  /** End offset of a /queue target spelled after `commandEnd`, or null. */
  queueTargetEnd(text: string, commandEnd: number): number | null;
}

export interface CompletionContext {
  /** UTF-16 range replaced by a completion (token start → end of the word at the caret). */
  start: number;
  end: number;
  /** Text from the token start to the caret. */
  query: string;
  /** The token starts the prompt: commands are offered too. */
  leading: boolean;
  kind: "slash" | "path";
}

// ── escapes & invocations ───────────────────────────────────────────

/** A leading `//` sends one literal slash and skips macro expansion (PAR-203). */
export function unescapeLiteral(text: string): string | null {
  const i = text.search(/\S/);
  if (i < 0 || !text.startsWith("//", i)) return null;
  return text.slice(0, i) + text.slice(i + 1);
}

/**
 * The command a prompt invokes: a leading "/name" that is not `//`, not a
 * macro, and not a path (a second "/" or a "." in the name). Unknown names
 * are still returned so they can be rejected rather than sent (PAR-204).
 */
export function invocation(text: string, macros: MacroCatalog): { name: string; args: string } | null {
  const t = text.trim();
  if (!t.startsWith("/") || t.startsWith("//")) return null;
  const name = /^\S+/.exec(t)![0];
  if (name.length < 2 || name.slice(1).includes("/") || name.includes(".")) return null;
  if (macros.items.some((m) => m.name === name)) return null;
  return { name, args: t.slice(name.length).trim() };
}

// ── completion context ──────────────────────────────────────────────

/** Path-like token at the caret: `~`, `~/…`, `./…`, `../…` or `/a/…` (PAR-235). */
export function pathToken(token: string): boolean {
  return token === "~" || token.startsWith("~/") || token.startsWith("./") || token.startsWith("../")
    || (token.startsWith("/") && !token.startsWith("//") && token.indexOf("/", 1) > 0);
}

/**
 * What a collapsed caret is completing. Selections, `//` escapes, URLs and
 * paths are not slash completions; the replaced range extends through the
 * word under the caret so mid-token edits never duplicate a suffix.
 */
export function completionContext(text: string, caret: number = text.length, selectionEnd: number = caret): CompletionContext | null {
  if (selectionEnd !== caret || caret < 0 || caret > text.length) return null;
  const prefix = text.slice(0, caret);
  // Every completion contains a slash except a standalone ~.
  if (!prefix.includes("/") && !prefix.endsWith("~")) return null;
  let end = caret;
  if (caret > 0 && !/\s/.test(prefix[caret - 1]!)) while (end < text.length && !/\s/.test(text[end]!)) end++;
  // Path token: the whitespace-delimited word ending at the caret.
  // Search from the caret. A forward suffix regex retries from every offset in
  // a long pasted word followed by whitespace, blocking every subsequent key.
  let wordStart = caret;
  while (wordStart > 0 && !/\s/.test(prefix[wordStart - 1]!)) wordStart--;
  const word = prefix.slice(wordStart);
  if (pathToken(word)) {
    return { start: wordStart, end, query: word, leading: !/\S/.test(text.slice(0, wordStart)), kind: "path" };
  }
  // The nearest slash word on the current line (TUI `extractSlashToken`).
  const lineStart = Math.max(prefix.lastIndexOf("\n"), prefix.lastIndexOf("\t")) + 1;
  let start = prefix.lastIndexOf("/");
  while (start >= lineStart && start > 0 && !/\s/.test(prefix[start - 1]!)) start = prefix.lastIndexOf("/", start - 1);
  if (start < lineStart) return null;
  const query = prefix.slice(start);
  const base = /^\S*/.exec(query)![0];
  if (base.startsWith("//") || base.slice(1).includes("/") || base.includes(".")) return null;
  return { start, end, query, leading: !/\S/.test(text.slice(0, start)), kind: "slash" };
}

// ── suggestions ─────────────────────────────────────────────────────

/** Prompt-start search: commands then macros (TUI `commandCompletions`). */
export function leadingSuggestions(env: SlashEnv, query: string): SlashCompletion[] {
  const roots = [...env.commandRoots, ...env.macros.items];
  return searchSlash(query, roots, (root) => ({ ...env.macros.args, ...env.commandArgs(root) }));
}

/** Mid-message search: macros and inline modifiers (TUI `inlineSlashCompletions`). */
export function inlineSuggestions(env: SlashEnv, query: string): SlashCompletion[] {
  return searchSlash(query, [...env.macros.items, ...INLINE_COMMANDS], (root) => ({ ...env.macros.args, ...env.inlineArgs(root) }));
}

export function suggestionsFor(env: SlashEnv, ctx: CompletionContext): SlashCompletion[] {
  if (ctx.kind !== "slash") return [];
  return ctx.leading ? leadingSuggestions(env, ctx.query) : inlineSuggestions(env, ctx.query);
}

/**
 * The picker header: what the caret is completing ("Files", "Commands",
 * "Macros", or the argument's name, e.g. "Provider" after `/model `) and the
 * words already typed before it (`prefix`, shown once and dropped from rows).
 */
export function completionHeading(env: SlashEnv, ctx: CompletionContext, counts: { commands: number; macros: number }): { title: string; prefix: string } {
  if (ctx.kind === "path") return { title: "Files", prefix: "" };
  const parts = ctx.query.split(/\s+/);
  if (parts.length === 1) return { title: counts.macros > 0 && counts.commands === 0 ? "Macros" : "Commands", prefix: "" };
  const root = parts[0]!;
  const typed = parts.slice(1, -1);
  const command = env.macros.items.some((m) => m.name === root) ? undefined : getCommand(root);
  const name = command ? argumentName(command, typed) : undefined;
  return { title: name ? name[0]!.toUpperCase() + name.slice(1) : "Options", prefix: [root, ...typed].join(" ") };
}

/** Whether a suggestion belongs on the Commands tab (its root is a command, not a macro). */
export function isCommandSuggestion(env: SlashEnv, item: CompletionItem): boolean {
  const root = /^\S+/.exec(item.insertText ?? item.name)?.[0] ?? "";
  return !env.macros.items.some((m) => m.name === root);
}

/** Expand typed shorthands on submit ("/mod opus" → full command; inline modifier args). */
export function resolveShorthands(env: SlashEnv, text: string): string {
  const shorthands = findSlashShorthands(text, {
    prompt: (raw) => leadingSuggestions(env, raw),
    inlineRoots: new Set(INLINE_COMMANDS.map((c) => c.name).filter((n) => n !== "/queue")),
    inlineArgs: (root) => ({ ...env.macros.args, ...env.inlineArgs(root) }),
  });
  let out = text;
  for (const { start, end, replacement } of [...shorthands].reverse()) out = out.slice(0, start) + replacement + out.slice(end);
  return out;
}

// ── highlighting (PAR-210; TUI prompthighlight.ts) ──────────────────

export interface Span { start: number; end: number }

export function highlightSpans(env: SlashEnv, text: string): Span[] {
  if (!text.includes("/")) return [];
  const words = [...text.matchAll(/\S+/g)].map((m) => ({ word: m[0], start: m.index!, end: m.index! + m[0].length }));
  const commandNames = new Set(env.commandRoots.map((c) => c.name));
  const macroNames = new Set(env.macros.items.map((m) => m.name));
  const inlineNames = new Set(INLINE_COMMANDS.map((c) => c.name));
  const spans: Span[] = [];
  const argCache = new Map<string, Record<string, Set<string>>>();
  const validArgs = (root: string) => {
    let v = argCache.get(root);
    if (!v) {
      v = {};
      const add = (reg: ArgRegistry) => {
        for (const [k, list] of Object.entries(reg)) {
          const set = v![k] ?? (v![k] = new Set());
          for (const a of list) { set.add(a.name); if (a.insertText) set.add(a.insertText); for (const al of a.aliases ?? []) set.add(al); }
        }
      };
      add(env.commandArgs(root));
      add(env.inlineArgs(root));
      add(env.macros.args);
      argCache.set(root, v);
    }
    return v;
  };
  for (let wi = 0; wi < words.length; wi++) {
    const first = words[wi]!;
    if (!first.word.startsWith("/")) continue;
    const base = first.word;
    const isPrompt = wi === 0 && commandNames.has(base);
    if (!isPrompt && !macroNames.has(base) && !inlineNames.has(base)) continue;
    let end = first.end;
    if (base === "/queue") {
      spans.push({ start: first.start, end: env.queueTargetEnd(text, first.end) ?? end });
      continue;
    }
    let key = base;
    const v = validArgs(base);
    for (let i = wi + 1; i < words.length; i++) {
      const arg = base === "/fast" || base === "/ultrafast" ? words[i]!.word.toLowerCase() : words[i]!.word;
      if (v[key]?.has(arg)) { end = words[i]!.end; key = `${key} ${arg}`; }
      else if (key.startsWith("/model ") && env.customModelProviders.has(key.slice(7))) { end = words[i]!.end; break; }
      else break;
    }
    spans.push({ start: first.start, end });
  }
  // Shorthand arguments Run/Send would resolve are valid too.
  const shorthands = findSlashShorthands(text, {
    prompt: (raw) => leadingSuggestions(env, raw),
    inlineRoots: new Set(INLINE_COMMANDS.map((c) => c.name).filter((n) => n !== "/queue")),
    inlineArgs: (root) => ({ ...env.macros.args, ...env.inlineArgs(root) }),
  });
  for (const s of shorthands) spans.push({ start: s.start, end: s.end });
  // A queue title can itself contain a macro. The mirror appends every
  // range verbatim, so overlaps would paint duplicate text past the caret.
  const merged: Span[] = [];
  for (const span of spans.sort((a, b) => a.start - b.start)) {
    const last = merged.at(-1);
    if (last && span.start < last.end) last.end = Math.max(last.end, span.end);
    else merged.push(span);
  }
  return merged;
}
