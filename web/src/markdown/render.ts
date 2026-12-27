/**
 * Markdown → HTML for transcript text (GFM: tables, task lists, strikethrough,
 * fenced code; TeX math via $…$, $$…$$, \(…\), \[…\]).
 *
 * Output is split per top-level block so a streaming message only re-renders
 * its last block; finished blocks are cached by their source text.
 * Raw HTML in the source is always escaped. Web links render as
 * `<a data-href>` (opened through the bridge), local file links as
 * `<a data-file>` (resolved with `resolve_file_link`).
 *
 * Interactive pieces are plain attributes handled by the transcript's click
 * delegate: code blocks `[data-code-action=wrap|open|copy][data-src]`, display
 * math `[data-math-action=copy]`, oversized content `[data-md-action=…]`. Full
 * sources travel with their rendered piece so cache eviction cannot truncate a copy.
 *
 * Size caps (PAR-134): 128 top-level pieces per text, a piece over 24,000
 * characters previews 8,000, table cells cap at 2,000 characters, code blocks
 * preview 8,000 characters (Open/Copy use the complete source).
 */
import { Marked, type Tokens, type TokenizerAndRendererExtension } from "marked";
import { getHljs, getKatex, libsVersion, loadHighlight, loadKatex } from "./lazy";
import { linearBlockTokenizer } from "./linear";

interface Piece {
  html: string;
  /** data-src is local to this piece, including fences nested in lists. */
  sources?: string[];
}

export interface RenderedBlock extends Piece {
  /** Stable for unchanged source: `${index}:${hash}`. */
  key: string;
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

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;
/**
 * Local file link target (shared/src/file-links.ts parseLocalFileLinkTarget):
 * relative, `/abs`, `~/…` or `file://` (localhost) paths; no other schemes,
 * network paths, queries or fragments.
 */
export function localFileTarget(target: string): string | null {
  if (!target || CONTROL.test(target) || target.startsWith("#") || target.startsWith("//")) return null;
  let path: string;
  try {
    if (/^file:/i.test(target)) {
      const url = new URL(target);
      if ((url.hostname && url.hostname !== "localhost") || url.search || url.hash) return null;
      path = decodeURIComponent(url.pathname);
    } else {
      if (/^[a-z][a-z\d+.-]*:/i.test(target)) return null;
      path = decodeURIComponent(target);
    }
  } catch {
    return null;
  }
  if (!path.trim() || CONTROL.test(path) || path.startsWith("//") || /^[a-z][a-z\d+.-]*:/i.test(path)) return null;
  return path;
}

// ── full sources of previews (code blocks, oversized pieces) ────────

export const CODE_PREVIEW_CHARS = 8000;
export const PIECE_PREVIEW_CHARS = 8000;
export const PIECE_MAX_CHARS = 24_000;
export const MAX_PIECES = 128;
export const TABLE_CELL_MAX_CHARS = 2000;
export const TABLE_MAX_COLUMNS = 12;

/** Collected during a single synchronous marked.parser call. */
let codeSources: string[] | undefined;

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
    const label = escapeHtml(`Equation: ${tex}`);
    const src = escapeHtml(tex);
    if (!display) return `<span class="math-inline" data-tex="${src}" role="img" aria-label="${label}">${html}</span>`;
    return `<div class="math-block"><div class="math-display" data-tex="${src}" data-display="1" role="img" aria-label="${label}">${html}</div>`
      + `<button class="math-copy" type="button" data-math-action="copy" data-tex="${src}">Copy LaTeX</button></div>`;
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
  // marked's lheading/paragraph regexes fall off JavaScriptCore's JIT on long paragraphs (linear.ts).
  tokenizer: linearBlockTokenizer,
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
      const preview = text.length > CODE_PREVIEW_CHARS ? text.slice(0, CODE_PREVIEW_CHARS) : text;
      let body: string;
      if (hl && language && hl.getLanguage(language)) {
        try { body = hl.highlight(preview, { language, ignoreIllegals: true }).value; } catch { body = escapeHtml(preview); }
      } else {
        if (language) needsHljs = true;
        body = escapeHtml(preview);
      }
      const src = (codeSources ??= []).push(text) - 1;
      const lab = escapeHtml(language || "code");
      const note = preview.length < text.length ? `<div class="code-note">Preview · OPEN/COPY includes the complete code.</div>` : "";
      return `<div class="code-block" data-src="${src}" data-lang="${lab}"><div class="code-head"><span class="code-lang">${lab}</span>`
        + `<button class="code-act" type="button" data-code-action="wrap" aria-pressed="false">Wrap</button>`
        + `<button class="code-act" type="button" data-code-action="open">Open</button>`
        + `<button class="code-act" type="button" data-code-action="copy" aria-label="Copy code">Copy</button></div>`
        + `<pre><code>${body}</code></pre>${note}</div>`;
    },
    checkbox({ checked }) {
      return checked
        ? `<span class="task done" role="img" aria-label="Completed task">☑</span> `
        : `<span class="task" role="img" aria-label="Incomplete task">☐</span> `;
    },
    link({ href, title, tokens }) {
      const inner = this.parser.parseInline(tokens);
      const safe = safeHref(href);
      if (!safe) {
        const file = localFileTarget(href.trim());
        return file ? `<a class="file-link" data-file="${escapeHtml(href.trim())}">${inner}</a>` : inner;
      }
      return `<a data-href="${escapeHtml(safe)}"${title ? ` title="${escapeHtml(title)}"` : ""}>${inner}</a>`;
    },
    image({ href, text }) {
      const safe = safeHref(href);
      return safe ? `<a data-href="${escapeHtml(safe)}">${escapeHtml(text || "image")}</a>` : escapeHtml(text);
    },
    table(token: Tokens.Table) {
      const cols = Math.min(token.header.length, TABLE_MAX_COLUMNS);
      const cell = (c: Tokens.TableCell, tag: "th" | "td", i: number) => {
        const align = token.align[i];
        const inner = c.text.length > TABLE_CELL_MAX_CHARS ? `${escapeHtml(c.text.slice(0, TABLE_CELL_MAX_CHARS))}…` : this.parser.parseInline(c.tokens);
        return `<${tag}${align ? ` style="text-align:${align}"` : ""}>${inner}</${tag}>`;
      };
      const width = cols <= 2 ? 160 : cols === 3 ? 136 : 124;
      const colgroup = `<colgroup>${`<col style="width:${width}px">`.repeat(cols)}</colgroup>`;
      const head = `<tr>${token.header.slice(0, cols).map((c, i) => cell(c, "th", i)).join("")}</tr>`;
      const rows = token.rows.map((r) => `<tr>${r.slice(0, cols).map((c, i) => cell(c, "td", i)).join("")}</tr>`).join("");
      const tall = token.rows.length > 10 ? " tall" : "";
      const more = token.header.length > cols ? `<div class="table-note">Showing ${cols} of ${token.header.length} columns</div>` : "";
      return `<div class="md-table"><div class="table-scroll${tall}" role="group" aria-label="Markdown table"><table style="width:${cols * width}px">${colgroup}<thead>${head}</thead><tbody>${rows}</tbody></table></div>`
        + `${more}<button class="table-open" type="button" data-md-action="open-response">Open full response</button></div>`;
    },
  },
});

// ── cache ───────────────────────────────────────────────────────────

const cache = new Map<string, Piece>();
// Bound large raw fences and syntax-highlighted HTML as well as the piece count.
const CACHE_CHARS = 2_000_000;
let cacheChars = 0;
function weight(raw: string, piece: Piece): number {
  return raw.length + piece.html.length + (piece.sources?.reduce((n, s) => n + s.length, 0) ?? 0);
}
const CACHE_MAX = 3000;
let cacheLibs = -1;

function hash(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36) + s.length.toString(36);
}

function renderTokenHtml(raw: string, token: Tokens.Generic, links: Record<string, unknown>, growing: boolean): Piece {
  const libs = libsVersion.peek();
  if (cacheLibs !== libs) { cache.clear(); cacheChars = 0; cacheLibs = libs; }
  const hit = cache.get(raw);
  if (hit !== undefined) return hit;
  const list = [token] as unknown as Parameters<typeof marked.parser>[0];
  (list as unknown as { links: unknown }).links = links;
  plainCode = growing && token.type === "code";
  let piece: Piece;
  try {
    const html = marked.parser(list);
    piece = codeSources ? { html, sources: codeSources } : { html };
  } finally {
    plainCode = false;
    codeSources = undefined;
  }
  if (growing) return piece;
  const size = weight(raw, piece);
  if (size > CACHE_CHARS) return piece;
  cache.set(raw, piece);
  cacheChars += size;
  while (cache.size > CACHE_MAX || cacheChars > CACHE_CHARS) {
    const [key, old] = cache.entries().next().value!;
    cacheChars -= weight(key, old);
    cache.delete(key);
  }
  return piece;
}

/**
 * Render to top-level blocks. Kicks off lazy library loads when needed.
 * `streaming`: the last block is still growing (cheap render, not cached).
 */
/**
 * Streaming text only grows at its end: re-lex from the start of the previous
 * last block instead of the whole text (lexing a 50 KB answer every frame is
 * the dominant cost of a long stream). Everything before that block is
 * final in Markdown's block grammar.
 */
type LexResult = ReturnType<typeof marked.lexer>;
const streamLex: { text: string; tokens: LexResult }[] = [];
function lexStreaming(text: string, store = true): LexResult {
  const prev = streamLex.find((e) => text.startsWith(e.text) && e.text.length > 0);
  if (!prev && !store) return marked.lexer(text);
  let tokens: LexResult;
  if (prev) {
    let k = prev.tokens.length - 1;
    while (k >= 0 && prev.tokens[k]!.type === "space") k -= 1;
    let offset = 0;
    for (let i = 0; i < k; i++) offset += prev.tokens[i]!.raw.length;
    const tail = marked.lexer(text.slice(offset));
    tokens = [...prev.tokens.slice(0, Math.max(0, k)), ...tail] as LexResult;
    (tokens as unknown as { links: unknown }).links = { ...prev.tokens.links, ...tail.links };
    if (!store) return tokens;
    streamLex.splice(streamLex.indexOf(prev), 1);
  } else tokens = marked.lexer(text);
  streamLex.unshift({ text, tokens });
  if (streamLex.length > 4) streamLex.pop();
  return tokens;
}

export function renderMarkdown(text: string, streaming = false): RenderedBlock[] {
  needsKatex = false;
  needsHljs = false;
  // A just-completed stream reuses its lexed prefix too (the final render must not re-lex 50 KB).
  const tokens = lexStreaming(text, streaming);
  let last = tokens.length - 1;
  while (last >= 0 && tokens[last]!.type === "space") last -= 1;
  const out: RenderedBlock[] = [];
  let i = 0;
  let pieces = 0;
  for (let t = 0; t < tokens.length; t++) {
    const token = tokens[t]!;
    if (token.type === "space") continue;
    pieces += 1;
    if (pieces > MAX_PIECES) {
      const rest = tokens.slice(t).filter((x) => x.type !== "space").length;
      out.push({ key: `${i}:cap${rest}`, html: `<button class="md-more" type="button" data-md-action="open-response">${MAX_PIECES}-piece preview · Open all ${MAX_PIECES + rest} pieces</button>` });
      break;
    }
    let piece: Piece;
    if (token.raw.length > PIECE_MAX_CHARS && token.type !== "code") {
      const html = `<p class="md-preview">${escapeHtml(token.raw.slice(0, PIECE_PREVIEW_CHARS))}…</p>`
        + `<button class="md-more" type="button" data-md-action="full-piece" data-src="0">Read full paragraph (${token.raw.length.toLocaleString("en-US")} characters)</button>`;
      piece = { html, sources: [token.raw] };
    } else {
      piece = renderTokenHtml(token.raw, token as Tokens.Generic, tokens.links, streaming && t === last);
    }
    out.push({ key: `${i}:${hash(token.raw)}`, ...piece });
    i += 1;
  }
  if (!getKatex() && (needsKatex || out.some((b) => b.html.includes("math-pending")))) void loadKatex().catch(() => {});
  if (!getHljs() && needsHljs) void loadHighlight().catch(() => {});
  return out;
}

/** Whole-document HTML (tests, exports). */
export function renderMarkdownHtml(text: string): string {
  return renderMarkdown(text).map((b) => b.html).join("");
}
