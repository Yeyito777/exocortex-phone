/**
 * Lazily loaded heavy renderers. Both are optional: until loaded, math shows
 * as escaped TeX and code as plain monospace; `libsVersion` bumps when one
 * finishes loading so cached HTML is regenerated once.
 */
import { signal } from "@preact/signals";

type Katex = typeof import("katex").default;
type Hljs = typeof import("highlight.js/lib/core").default;

export const libsVersion = signal(0);
let katex: Katex | null = null;
let hljs: Hljs | null = null;
let katexLoading: Promise<void> | null = null;
let hljsLoading: Promise<void> | null = null;

export function getKatex(): Katex | null {
  return katex;
}
export function getHljs(): Hljs | null {
  return hljs;
}

export function loadKatex(): Promise<void> {
  katexLoading ??= Promise.all([import("katex"), import("katex/dist/katex.min.css")]).then(([m]) => {
    katex = m.default;
    libsVersion.value += 1;
  }, (err) => { katexLoading = null; throw err; });
  return katexLoading;
}

export function loadHighlight(): Promise<void> {
  hljsLoading ??= import("./highlight-langs").then((m) => {
    hljs = m.default;
    libsVersion.value += 1;
  }, (err) => { hljsLoading = null; throw err; });
  return hljsLoading;
}
