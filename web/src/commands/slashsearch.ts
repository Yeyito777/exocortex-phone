/**
 * Fuzzy slash search (PAR-201/236), a port of the TUI's `slashsearch.ts`.
 *
 * Words are case-insensitive substrings matched anywhere in a command or
 * argument name, and later words search nested arguments, so "/model opus"
 * finds "/model anthropic claude-opus-5-5". Shallower paths rank first, then
 * better matches. Submission expands a typed shorthand to the first result.
 */
import type { CompletionItem } from "./macros";

export interface MatchRange { start: number; end: number }

/** A ranked completion; `insertText` spells out the full slash input. */
export interface SlashCompletion extends CompletionItem {
  matchRanges?: readonly MatchRange[];
}

export interface SlashShorthand { start: number; end: number; replacement: string }

export type ArgRegistry = Record<string, CompletionItem[]>;
/** Nested argument lists below a slash root, keyed by "/root arg …". */
export type ArgRegistryFor = (rootName: string) => ArgRegistry;

interface SlashQuery { words: string[]; trailingSpace: boolean }
interface PathMatch { score: number; ranges: MatchRange[] }
interface Ranked { completion: SlashCompletion; depth: number; score: number }

export function completionInsertText(item: CompletionItem): string {
  return item.insertText ?? item.name;
}

function parseQuery(text: string): SlashQuery {
  return { words: text.toLowerCase().split(/\s+/).filter(Boolean), trailingSpace: /\s$/.test(text) };
}

function segmentForms(item: CompletionItem, isRoot: boolean): string[] {
  const norm = (f: string) => (isRoot ? f.slice(1) : f).toLowerCase();
  if (!item.insertText && !item.aliases?.length) return [norm(item.name)];
  return [item.name, ...(item.insertText ? [item.insertText] : []), ...(item.aliases ?? [])].map(norm);
}

function quality(text: string, at: number, end: number, segStart: number, segEnd: number): number {
  if (at === segStart) return end === segEnd ? 0 : 1;
  return /[\p{L}\p{N}]/u.test(text[at - 1]!) ? 3 : 2;
}

function matchCompletionPath(segments: readonly string[], query: SlashQuery, firstWordSegment?: number): PathMatch | null {
  const { words, trailingSpace } = query;
  if (!words.length) return null;
  const text = segments.join(" ");
  const starts: number[] = [];
  let offset = 0;
  for (const s of segments) { starts.push(offset); offset += s.length + 1; }
  const segmentAt = (i: number) => { let s = 0; while (s + 1 < starts.length && starts[s + 1]! <= i) s++; return s; };
  const last = segments.length - 1;
  const ranges: MatchRange[] = [];
  const search = (wi: number, prevEnd: number, prevSeg: number): number | null => {
    const word = words[wi]!;
    for (let at = text.indexOf(word, prevEnd); at >= 0; at = text.indexOf(word, at + 1)) {
      const seg = segmentAt(at);
      if (wi === 0) {
        if (firstWordSegment !== undefined && seg !== firstWordSegment) continue;
      } else if (seg <= prevSeg && !(at === prevEnd + 1 && text[prevEnd] === " ")) continue;
      const end = at + word.length;
      const q = quality(text, at, end, starts[seg]!, starts[seg]! + segments[seg]!.length);
      if (wi === words.length - 1) {
        const lands = trailingSpace ? text[end] === " " && end + 1 < text.length && segmentAt(end + 1) === last : seg === last;
        if (!lands) continue;
        ranges[wi] = { start: at, end };
        return q;
      }
      const rest = search(wi + 1, end, seg);
      if (rest !== null) { ranges[wi] = { start: at, end }; return q + rest; }
    }
    return null;
  };
  const score = search(0, 0, 0);
  return score === null ? null : { score, ranges };
}

function matchPath(path: readonly CompletionItem[], query: SlashQuery, includesRoot: boolean): PathMatch | null {
  const lastWord = query.words[query.words.length - 1]!;
  const lastForms = segmentForms(path[path.length - 1]!, includesRoot && path.length === 1);
  if (!query.trailingSpace && !lastForms.some((f) => f.includes(lastWord))) return null;
  const parents = path.slice(0, -1).map((item, i) => segmentForms(item, includesRoot && i === 0)[0]!);
  let best: PathMatch | null = null;
  let nameRanges: MatchRange[] = [];
  for (let i = 0; i < lastForms.length; i++) {
    if (!query.trailingSpace && !lastForms[i]!.includes(lastWord)) continue;
    const m = matchCompletionPath([...parents, lastForms[i]!], query, includesRoot ? 0 : undefined);
    if (!m) continue;
    if (i === 0) nameRanges = m.ranges;
    if (!best || m.score < best.score) best = m;
  }
  return best && { score: best.score, ranges: nameRanges };
}

function* completionPaths(registry: ArgRegistry, key: string, parents: readonly CompletionItem[], depth = 0): Generator<CompletionItem[]> {
  if (depth > 8) return;
  for (const item of registry[key] ?? []) {
    const path = [...parents, item];
    yield path;
    yield* completionPaths(registry, `${key} ${item.name}`, path, depth + 1);
  }
}

function pathCompletion(path: readonly CompletionItem[], typedPrefix = "", textRanges: readonly MatchRange[] = []): SlashCompletion {
  const last = path[path.length - 1]!;
  const name = path.map((i) => i.name).join(" ");
  const offset = name.startsWith("/") ? 1 : 0;
  const matchRanges = textRanges.length && name.toLowerCase().length === name.length
    ? textRanges.map((r) => ({ start: r.start + offset, end: r.end + offset })) : [];
  const hl = matchRanges.length ? { matchRanges } : {};
  if (path.length === 1 && !typedPrefix) return { ...last, ...hl };
  return { name, desc: last.desc, insertText: typedPrefix + path.map(completionInsertText).join(" "), ...hl };
}

function rankPaths(paths: Iterable<readonly CompletionItem[]>, query: SlashQuery, includesRoot: boolean, typedPrefix?: string): Ranked[] {
  const ranked: Ranked[] = [];
  for (const path of paths) {
    const m = matchPath(path, query, includesRoot);
    if (m) ranked.push({ completion: pathCompletion(path, typedPrefix, m.ranges), depth: path.length, score: m.score });
  }
  return ranked.sort((a, b) => a.depth - b.depth || a.score - b.score);
}

function searchAnchoredArgs(raw: string, registry: ArgRegistry): Ranked[] | null {
  const keys = Object.keys(registry).sort((a, b) => b.length - a.length);
  for (const key of keys) {
    if (raw.slice(0, key.length).toLowerCase() !== key.toLowerCase() || !/\s/.test(raw[key.length] ?? "")) continue;
    const rest = raw.slice(key.length).trimStart();
    const typedPrefix = raw.slice(0, raw.length - rest.length);
    const query = parseQuery(rest);
    if (!query.words.length) return (registry[key] ?? []).map((item) => ({ completion: pathCompletion([item], typedPrefix), depth: 1, score: 0 }));
    return rankPaths(completionPaths(registry, key, []), query, false, typedPrefix);
  }
  return null;
}

function searchRoots(raw: string, roots: readonly CompletionItem[], argsFor: ArgRegistryFor): SlashCompletion[] {
  const body = raw.slice(1);
  if (body === "") return [...roots];
  if (/^\s/.test(body)) return [];
  const query = parseQuery(body);
  const rootWord = query.words[0]!;
  const searchArgs = query.words.length > 1 || query.trailingSpace;
  const paths: CompletionItem[][] = [];
  for (const root of roots) {
    if (!segmentForms(root, true)[0]!.includes(rootWord)) continue;
    paths.push([root]);
    if (searchArgs) paths.push(...completionPaths(argsFor(root.name), root.name, [root]));
  }
  return rankPaths(paths, query, true).map((r) => r.completion);
}

/** Ranked completions for a slash input (`raw` starts with "/"). */
export function searchSlash(raw: string, roots: readonly CompletionItem[], argsFor: ArgRegistryFor): SlashCompletion[] {
  if (!raw.startsWith("/")) return [];
  if (/\s/.test(raw)) {
    const anchored = searchAnchoredArgs(raw, argsFor(raw.split(/\s+/, 1)[0]!));
    if (anchored) return anchored.map((r) => r.completion);
  }
  return searchRoots(raw, roots, argsFor);
}

// ── Shorthand resolution ────────────────────────────────────────────

interface WordPos { word: string; start: number; end: number }

const wordsIn = (text: string): WordPos[] => [...text.matchAll(/\S+/g)].map((m) => ({ word: m[0], start: m.index!, end: m.index! + m[0].length }));
const normKey = (t: string) => t.toLowerCase().split(/\s+/).filter(Boolean).join(" ");

export interface ShorthandSources {
  /** Leading-position search (commands + macros). */
  prompt(raw: string): SlashCompletion[];
  /** Inline modifier roots (no /queue). */
  inlineRoots: ReadonlySet<string>;
  inlineArgs: ArgRegistryFor;
}

function inlineShorthand(text: string, words: readonly WordPos[], rootIndex: number, registry: ArgRegistry): SlashShorthand | null {
  const root = words[rootIndex]!;
  const parentKeys = new Set(Object.keys(registry).filter((k) => registry[k]!.length > 0).map(normKey));
  let shorthand: SlashShorthand | null = null;
  for (let j = rootIndex + 1; j < words.length; j++) {
    if (words[j]!.word.startsWith("/") || text.slice(words[j - 1]!.end, words[j]!.start).includes("\n")) break;
    const ranked = searchAnchoredArgs(text.slice(root.start, words[j]!.end), registry);
    if (!ranked?.length) break;
    const best = ranked.find(({ completion }) => !parentKeys.has(normKey(completionInsertText(completion))));
    if (best) shorthand = { start: root.start, end: words[j]!.end, replacement: completionInsertText(best.completion) };
  }
  return shorthand;
}

/**
 * Shorthands submission expands: a single-line "/…" prompt resolves to its
 * first suggestion ("/mod opus" → "/model anthropic claude-opus-5-5"); inline
 * modifiers resolve their arguments. Input matching nothing and /queue targets
 * are left alone.
 */
export function findSlashShorthands(text: string, src: ShorthandSources): SlashShorthand[] {
  if (!text.includes("/")) return [];
  const words = wordsIn(text);
  if (!words.length) return [];
  const first = words[0]!;
  if (first.word.startsWith("/")) {
    const line = text.slice(first.start).trimEnd();
    if (!line.includes("\n")) {
      const [best] = src.prompt(line);
      if (best) {
        const replacement = completionInsertText(best);
        if (/^\/queue\s/i.test(replacement)) return [];
        return [{ start: first.start, end: first.start + line.length, replacement }];
      }
    }
  }
  const out: SlashShorthand[] = [];
  for (let i = 0; i < words.length; i++) {
    if (!src.inlineRoots.has(words[i]!.word)) continue;
    const s = inlineShorthand(text, words, i, src.inlineArgs(words[i]!.word));
    if (!s) continue;
    out.push(s);
    while (i + 1 < words.length && words[i + 1]!.start < s.end) i++;
  }
  return out;
}

export function applyShorthands(text: string, shorthands: readonly SlashShorthand[]): string {
  let out = text;
  for (const { start, end, replacement } of [...shorthands].reverse()) out = out.slice(0, start) + replacement + out.slice(end);
  return out;
}
