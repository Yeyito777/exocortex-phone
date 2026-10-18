/**
 * Linear-time replacements for marked's `lheading` and `paragraph` block rules.
 *
 * Both rules walk a paragraph one character (lheading: `(?:.|\n(?!…))+?`) or
 * one line (paragraph: `(?:\n(?!…)[^\n]+)*`) at a time. JavaScriptCore's regex
 * JIT gives up on such loops past a few thousand iterations and the
 * interpreter is ~20× slower: on bun 1.4 lexing one 8,500-character paragraph
 * of short lines took 29 ms against 2 ms at 7,500, and every top-level block
 * tries `lheading` first. Here the same subpatterns run per line (each regex
 * execution scans one line), so lexing stays linear.
 *
 * The results are exactly the original regexes' matches:
 * - paragraph `^([^\n]+(?:\n(?!INT)[^\n]+)*)`: greedy and never backtracks, so
 *   the match is the longest run of non-empty lines whose separating `\n`
 *   passes `(?!INT)`.
 * - lheading `^(?!START)((?:.|\n(?!INT))+?)\n {0,3}(=+|-+) *(?:\n+|$)`: the lazy
 *   group consumes one character per step and stops at the first invalid one,
 *   so the only candidate end is the first underline in the source; it matches
 *   iff every character before it is valid (`.` excludes `\r`, U+2028/2029;
 *   each `\n` passes `(?!INT)`).
 * The subpatterns are taken from marked's own rule sources; if a marked
 * upgrade changes their shape, `linearRulesActive` turns false and the
 * original rules stay in use (test/markdown.test.ts checks both the flag and
 * token-for-token equality).
 */
import type { TokenizerObject } from "marked";

type ExecLike = { exec(src: string): RegExpExecArray | null };
type BlockRules = Record<string, unknown> & { lheading: RegExp; paragraph: RegExp };

const LHEADING = /^\^\(\?!(.*?)\)\(\(\?:\.\|\\n\(\?!(.*)\)\)\+\?\)\\n \{0,3\}\(=\+\|-\+\) \*\(\?:\\n\+\|\$\)$/s;
const PARAGRAPH = /^\^\(\[\^\\n\]\+\(\?:\\n\(\?!(.*)\)\[\^\\n\]\+\)\*\)$/s;
const UNDERLINE = /\n {0,3}(=+|-+) *(?:\n+|$)/g;
const NOT_DOT = /[\r\u2028\u2029]/;

function compiles(source: string, flags: string): boolean {
  try { new RegExp(source, flags); return true; } catch { return false; }
}

function result(src: string, groups: string[]): RegExpExecArray {
  const arr = groups as unknown as RegExpExecArray;
  arr.index = 0;
  arr.input = src;
  return arr;
}

/** `\n` at `at` followed by a line the original lookahead accepts. */
function lineContinues(re: RegExp, src: string, at: number): boolean {
  re.lastIndex = at;
  return re.test(src);
}

function linearParagraph(rule: RegExp): ExecLike | null {
  const m = PARAGRAPH.exec(rule.source);
  const flags = rule.flags.replace(/[gy]/g, "");
  if (!m || flags.includes("s") || flags.includes("m") || !compiles(m[1]!, flags)) return null;
  const next = new RegExp(`\\n(?!${m[1]})[^\\n]`, `${flags}y`);
  return {
    exec(src) {
      if (!src || src.charCodeAt(0) === 10) return null;
      let end = src.indexOf("\n");
      if (end < 0) end = src.length;
      while (end < src.length && lineContinues(next, src, end)) {
        const nl = src.indexOf("\n", end + 1);
        end = nl < 0 ? src.length : nl;
      }
      const text = src.slice(0, end);
      return result(src, [text, text]);
    },
  };
}

function linearLheading(rule: RegExp): ExecLike | null {
  const m = LHEADING.exec(rule.source);
  const flags = rule.flags.replace(/[gy]/g, "");
  if (!m || flags.includes("s") || flags.includes("m") || !compiles(m[1]!, flags) || !compiles(m[2]!, flags)) return null;
  const start = new RegExp(`^(?:${m[1]})`, flags);
  const next = new RegExp(`\\n(?!${m[2]})`, `${flags}y`);
  return {
    exec(src) {
      UNDERLINE.lastIndex = 0;
      const u = UNDERLINE.exec(src);
      if (!u) return null;
      // An empty first line can only arise from a source starting with "\n",
      // which the lexer's space rule never leaves behind; defer to the original.
      if (u.index === 0) return rule.exec(src);
      if (start.test(src)) return null;
      const content = src.slice(0, u.index);
      if (NOT_DOT.test(content)) return null;
      for (let nl = content.indexOf("\n"); nl >= 0; nl = content.indexOf("\n", nl + 1)) {
        if (!lineContinues(next, src, nl)) return null;
      }
      return result(src, [src.slice(0, u.index + u[0].length), content, u[1]!]);
    },
  };
}

const patched = new WeakMap<object, BlockRules>();
/** marked's block rules with the linear `lheading`/`paragraph` where recognised (cached). */
export function linearBlockRules(block: BlockRules): BlockRules {
  let p = patched.get(block);
  if (!p) {
    const lheading = linearLheading(block.lheading);
    const paragraph = linearParagraph(block.paragraph);
    p = { ...block, ...(lheading && { lheading }), ...(paragraph && { paragraph }) } as BlockRules;
    patched.set(block, p);
    patched.set(p, p);
  }
  return p;
}

/**
 * `marked.use({ tokenizer: linearBlockTokenizer })`. The lexer installs a fresh
 * rules object on its tokenizer for every `lex()`; the overrides swap in the
 * linear rules there and return `false`, so marked's own tokenizers build the
 * tokens from them.
 */
export const linearBlockTokenizer: TokenizerObject = {
  lheading() {
    const rules = this.rules as unknown as { block: BlockRules };
    rules.block = linearBlockRules(rules.block);
    return false;
  },
  paragraph() {
    const rules = this.rules as unknown as { block: BlockRules };
    rules.block = linearBlockRules(rules.block);
    return false;
  },
};
