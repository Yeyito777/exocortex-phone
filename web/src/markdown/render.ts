/**
 * Markdown → HTML for transcript text (GFM: tables, task lists, strikethrough,
 * fenced code; TeX math via $…$, $$…$$, \(…\), \[…\]).
 *
 * Output is split per top-level block so a streaming message only re-renders
 * its last block; finished blocks are cached by their source text.
 * Raw HTML in the source is always escaped. Links render as
 * `<a data-href>` and are opened by the UI through the bridge.
 */
import { Marked, type Tokens, type TokenizerAndRendererExtension } from "marked";
import { getHljs, getKatex, libsVersion, loadHighlight, loadKatex } from "./lazy";

export interface RenderedBlock {
  /** Stable for unchanged source: `${index}:${hash}`. */
  key: string;
  html: string;
}

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ESC[c]!);
}

function safeHref(href: string): string | null {
  const h = href.trim();
  if (/^(https?:|mailto:|tel:|exocortex:)/i.test(h)) return h;
  if (/^www\./i.test(h)) return `https://${h}`;
  return null;
}

let needsKatex = false;
let needsHljs = false;
/** Set while rendering a still-growing block: skip syntax highlighting (done once it settles). */
let plainCode = false;

function renderMath(tex: string, display: boolean): string {
  const k = getKatex();
  if (!k) {
    needsKatex = true;
    return `<span class="math-pending${display ? " display" : ""}">${escapeHtml(display ? `$$${tex}$$` : `$${tex}$`)}</span>`;
  }
  try {
    const html = k.renderToString(tex, { displayMode: display, throwOnError: false, output: "html", strict: "ignore", trust: false });
    return display ? `<div class="math-display">${html}</div>` : html;
  } catch {
    return `<code>${escapeHtml(tex)}</code>`;
  }
}

const math: TokenizerAndRendererExtension[] = [
  {
    name: "mathBlock",
    level: "block",
    start: (src) => {
      const i = src.search(/\$\$|\\\[/);
      return i < 0 ? undefined : i;
    },
    tokenizer(src) {
      const m = /^\$\$([\s\S]+?)\$\$[^\S\n]*(?:\n|$)/.exec(src) ?? /^\\\[([\s\S]+?)\\\][^\S\n]*(?:\n|$)/.exec(src);
      if (m) return { type: "mathBlock", raw: m[0], text: m[1]!.trim() };
      return undefined;
    },
    renderer: (t) => renderMath((t as unknown as { text: string }).text, true),
  },
  {
    name: "mathInline",
    level: "inline",
    start: (src) => {
      const i = src.search(/\$|\\\(/);
      return i < 0 ? undefined : i;
    },
    tokenizer(src) {
      let m = /^\$\$([^\n]+?)\$\$/.exec(src);
      if (m) return { type: "mathInline", raw: m[0], text: m[1]!.trim(), display: true };
      m = /^\\\(([\s\S]+?)\\\)/.exec(src);
      if (m) return { type: "mathInline", raw: m[0], text: m[1]!, display: false };
      // $…$: no space after the opener, none before the closer, closer not followed by a digit.
      m = /^\$(?!\s)((?:\\.|[^\\$\n])+?)(?<!\s)\$(?!\d)/.exec(src);
      if (m) return { type: "mathInline", raw: m[0], text: m[1]!, display: false };
      return undefined;
    },
    renderer: (t) => renderMath((t as unknown as { text: string }).text, !!(t as unknown as { display?: boolean }).display),
  },
];

const marked = new Marked({
  gfm: true,
  // Single newlines render as line breaks (like the TUI), but via the `text`
  // renderer below: marked's own `breaks` option is quadratic in line count.
  breaks: false,
  extensions: math,
  renderer: {
    text(token) {
      if ("tokens" in token && token.tokens) return this.parser.parseInline(token.tokens);
      const html = "escaped" in token && token.escaped ? token.text : escapeHtml(token.text);
      return html.includes("\n") ? html.replace(/\n/g, "<br>") : html;
    },
    html({ text }) {
      return escapeHtml(text);
    },
    code({ text, lang }) {
      const language = (lang ?? "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
      const hl = plainCode ? null : getHljs();
      let body: string;
      if (hl && language && hl.getLanguage(language)) {
        try { body = hl.highlight(text, { language, ignoreIllegals: true }).value; } catch { body = escapeHtml(text); }
      } else {
        if (language) needsHljs = true;
        body = escapeHtml(text);
      }
      const label = language ? `<span class="code-lang">${escapeHtml(language)}</span>` : "";
      return `<div class="code-block"><div class="code-head">${label}<button class="code-copy" data-copy type="button">Copy</button></div><pre><code>${body}</code></pre></div>`;
    },
    link({ href, title, tokens }) {
      const inner = this.parser.parseInline(tokens);
      const safe = safeHref(href);
      if (!safe) return inner;
      return `<a data-href="${escapeHtml(safe)}"${title ? ` title="${escapeHtml(title)}"` : ""}>${inner}</a>`;
    },
    image({ href, text }) {
      const safe = safeHref(href);
      return safe ? `<a data-href="${escapeHtml(safe)}">${escapeHtml(text || "image")}</a>` : escapeHtml(text);
    },
    table(token: Tokens.Table) {
      const cell = (c: Tokens.TableCell, tag: "th" | "td", i: number) => {
        const align = token.align[i];
        return `<${tag}${align ? ` style="text-align:${align}"` : ""}>${this.parser.parseInline(c.tokens)}</${tag}>`;
      };
      const head = `<tr>${token.header.map((c, i) => cell(c, "th", i)).join("")}</tr>`;
      const rows = token.rows.map((r) => `<tr>${r.map((c, i) => cell(c, "td", i)).join("")}</tr>`).join("");
      return `<div class="table-scroll"><table><thead>${head}</thead><tbody>${rows}</tbody></table></div>`;
    },
  },
});

// ── cache ───────────────────────────────────────────────────────────

const cache = new Map<string, string>();
const CACHE_MAX = 3000;
let cacheLibs = -1;

function hash(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36) + s.length.toString(36);
}

function renderTokenHtml(raw: string, token: Tokens.Generic, links: Record<string, unknown>, growing: boolean): string {
  const libs = libsVersion.peek();
  if (cacheLibs !== libs) { cache.clear(); cacheLibs = libs; }
  const hit = cache.get(raw);
  if (hit !== undefined) return hit;
  const list = [token] as unknown as Parameters<typeof marked.parser>[0];
  (list as unknown as { links: unknown }).links = links;
  plainCode = growing && token.type === "code";
  let html: string;
  try { html = marked.parser(list); } finally { plainCode = false; }
  if (growing) return html; // a growing block's text changes every frame: do not pollute the cache
  cache.set(raw, html);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  return html;
}

/**
 * Render to top-level blocks. Kicks off lazy library loads when needed.
 * `streaming`: the last block is still growing (cheap render, not cached).
 */
export function renderMarkdown(text: string, streaming = false): RenderedBlock[] {
  needsKatex = false;
  needsHljs = false;
  const tokens = marked.lexer(text);
  let last = tokens.length - 1;
  while (last >= 0 && tokens[last]!.type === "space") last -= 1;
  const out: RenderedBlock[] = [];
  let i = 0;
  for (let t = 0; t < tokens.length; t++) {
    const token = tokens[t]!;
    if (token.type === "space") continue;
    const html = renderTokenHtml(token.raw, token as Tokens.Generic, tokens.links, streaming && t === last);
    out.push({ key: `${i}:${hash(token.raw)}`, html });
    i += 1;
  }
  if (!getKatex() && (needsKatex || out.some((b) => b.html.includes("math-pending")))) void loadKatex().catch(() => {});
  if (!getHljs() && (needsHljs || out.some((b) => b.html.includes('class="code-lang"')))) void loadHighlight().catch(() => {});
  return out;
}

/** Whole-document HTML (tests, exports). */
export function renderMarkdownHtml(text: string): string {
  return renderMarkdown(text).map((b) => b.html).join("");
}
