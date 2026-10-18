/**
 * The text-size setting reaches every screen only if no stylesheet uses a
 * fixed font size: each must multiply by --text-scale, use a --fs-* token, or
 * be relative (em/%/inherit). Inputs keep ≥16px (no iOS focus zoom) with max().
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const SRC = join(import.meta.dir, "../src");
/** Fixed on purpose: the settings row's small/large "A" and the pre-app boot error. */
const EXEMPT = [".textsize-btn.small-a", ".textsize-btn.big-a", ".boot-error"];

function cssFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? cssFiles(p) : p.endsWith(".css") ? [p] : [];
  });
}

/** [selector, declaration value] for every font-size declaration. */
function fontSizes(css: string): [string, string][] {
  const out: [string, string][] = [];
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const m of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    for (const d of m[2]!.matchAll(/font-size\s*:\s*([^;]+)/g)) out.push([m[1]!.trim(), d[1]!.trim()]);
  }
  return out;
}

describe("text size", () => {
  test("every font size scales with --text-scale", () => {
    const fixed: string[] = [];
    for (const f of cssFiles(SRC)) {
      for (const [sel, value] of fontSizes(readFileSync(f, "utf8"))) {
        if (EXEMPT.some((e) => sel.includes(e))) continue;
        const scales = value.includes("var(--text-scale)") || /var\(--(fs-[a-z]+|composer-fs)\)/.test(value) || /^[\d.]+(em|%)$/.test(value) || value === "inherit";
        if (!scales) fixed.push(`${relative(SRC, f)}: ${sel} { font-size: ${value} }`);
      }
    }
    expect(fixed).toEqual([]);
  });

  test("16px inputs never drop below 16px", () => {
    const shrinking: string[] = [];
    for (const f of cssFiles(SRC)) {
      for (const [sel, value] of fontSizes(readFileSync(f, "utf8"))) {
        if (/calc\(16px \* var\(--text-scale\)\)/.test(value) && !value.startsWith("max(16px")) shrinking.push(`${relative(SRC, f)}: ${sel}`);
      }
    }
    expect(shrinking).toEqual([]);
  });
});
