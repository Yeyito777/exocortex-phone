import { describe, expect, test } from "bun:test";
import { loadHighlight, loadKatex } from "../src/markdown/lazy";
import { Lexer, Marked } from "marked";
import { linearBlockRules, linearBlockTokenizer } from "../src/markdown/linear";
import { renderMarkdown, renderMarkdownHtml } from "../src/markdown/render";

describe("markdown", () => {
  test("escapes raw HTML and unsafe links", () => {
    const html = renderMarkdownHtml(`<script>alert(1)</script>\n\n[x](javascript:alert(1)) [ok](https://a.b)`);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("javascript:");
    expect(html).toContain('data-href="https://a.b"');
  });

  test("GFM tables are wrapped for horizontal scrolling", () => {
    const html = renderMarkdownHtml("| a | b |\n|---|:-:|\n| 1 | 2 |\n");
    expect(html).toContain('class="table-scroll" role="group" aria-label="Markdown table"');
    expect(html).toContain('style="text-align:center"');
    // PAR-138: 160pt columns for two columns, "Open full response".
    expect(html).toContain('<col style="width:160px">');
    expect(html).toContain('data-md-action="open-response"');
  });

  test("blocks have stable keys; only changed tail block changes while streaming", () => {
    const a = renderMarkdown("# Title\n\nFirst para.\n\nSecond");
    const b = renderMarkdown("# Title\n\nFirst para.\n\nSecond para grows");
    expect(a.length).toBe(3);
    expect(b[0]!.key).toBe(a[0]!.key);
    expect(b[1]!.key).toBe(a[1]!.key);
    expect(b[2]!.key).not.toBe(a[2]!.key);
  });

  test("math: inline/display with KaTeX once loaded; currency is not math", async () => {
    await loadKatex().catch(() => {});
    const html = renderMarkdownHtml("Euler $e^{i\\pi}+1=0$ costs $5 and $10.\n\n$$\\int_0^1 x\\,dx$$\n");
    expect(html).toContain("katex");
    expect(html).toContain("math-display");
    expect(html).toContain("$5 and $10");
  });

  test("code blocks highlight and expose a copy button", async () => {
    await loadHighlight();
    const html = renderMarkdownHtml("```ts\nconst x: number = 1;\n```");
    expect(html).toContain("hljs-keyword");
    expect(html).toContain('data-code-action="copy"');
    expect(html).toContain('data-code-action="wrap"');
    expect(html).toContain('data-code-action="open"');
    expect(html).toContain('class="code-lang">ts<');
  });

  test("unclosed fence while streaming still renders as code", () => {
    const html = renderMarkdownHtml("```python\nprint('hi')");
    expect(html).toContain("<pre><code>");
  });
});

describe("markdown parity (PAR-134–140)", () => {
  test("code without a language is labelled CODE; long code previews 8000 chars but Copy/Open get the full source", () => {
    const big = "x".repeat(9000);
    const block = renderMarkdown("```\n" + big + "\n```")[0]!;
    const html = block.html;
    expect(html).toContain('class="code-lang">code<');
    expect(html).toContain("Preview · OPEN/COPY includes the complete code.");
    const id = /data-src="([^"]+)"/.exec(html)![1]!;
    expect(block.sources?.[Number(id)]).toBe(big);
    expect(html.length).toBeLessThan(9000);
  });

  test("opening cached code after a long stream still has its complete source", () => {
    const big = "original".repeat(1100);
    const code = "```\n" + big + "\n```";
    renderMarkdown(code);
    for (let i = 0; i < 405; i++) renderMarkdown("```\n" + "x".repeat(i + 1), true);
    const block = renderMarkdown(code)[0]!;
    const id = /data-src="([^"]+)"/.exec(block.html)![1]!;
    expect(block.sources?.[Number(id)]?.length).toBe(big.length);
  });

  test("task lists render ☑/☐ with accessibility labels", () => {
    const html = renderMarkdownHtml("- [x] done\n- [ ] todo\n");
    expect(html).toContain('aria-label="Completed task">☑');
    expect(html).toContain('aria-label="Incomplete task">☐');
  });

  test("local file links become data-file links; web links data-href; other schemes stay text", () => {
    const html = renderMarkdownHtml("[a](./src/x.ts) [b](/etc/hosts) [c](~/notes.md) [d](file:///tmp/y) [e](https://e.dev) [f](ftp://no)");
    expect(html).toContain('data-file="./src/x.ts"');
    expect(html).toContain('data-file="/etc/hosts"');
    expect(html).toContain('data-file="~/notes.md"');
    expect(html).toContain('data-file="file:///tmp/y"');
    expect(html).toContain('data-href="https://e.dev"');
    expect(html).not.toContain("ftp://");
  });

  test("display math has Copy LaTeX and an equation label; currency stays text", async () => {
    await loadKatex().catch(() => {});
    const html = renderMarkdownHtml("Pay $5 and $10 today.\n\n$$a^2+b^2=c^2$$\n");
    expect(html).toContain('data-math-action="copy" data-tex="a^2+b^2=c^2"');
    expect(html).toContain('aria-label="Equation: a^2+b^2=c^2"');
    expect(html).toContain("$5 and $10");
  });

  test("a paragraph over 24,000 characters previews 8,000 with a Read full paragraph button", () => {
    const para = "word ".repeat(6000);
    const out = renderMarkdown(para);
    expect(out.length).toBe(1);
    expect(out[0]!.html).toContain("Read full paragraph (30,000 characters)");
    const id = /data-src="([^"]+)"/.exec(out[0]!.html)![1]!;
    expect(out[0]!.sources?.[Number(id)]?.length).toBe(30000);
  });

  test("more than 128 top-level pieces end in an Open all button", () => {
    const text = Array.from({ length: 140 }, (_, i) => `para ${i}`).join("\n\n");
    const out = renderMarkdown(text);
    expect(out.length).toBe(129);
    expect(out[128]!.html).toContain("Open all 140 pieces");
  });

  test("tables cap at 12 columns and 2000-character cells", () => {
    const head = `| ${Array.from({ length: 14 }, (_, i) => `h${i}`).join(" | ")} |`;
    const sep = `|${" --- |".repeat(14)}`;
    const row = `| ${"y".repeat(2500)} |${" z |".repeat(13)}`;
    const html = renderMarkdownHtml(`${head}\n${sep}\n${row}\n`);
    expect((html.match(/<th>/g) ?? []).length).toBe(12);
    expect(html).toContain("Showing 12 of 14 columns");
    expect(html).toContain(`${"y".repeat(2000)}…`);
    expect(html).not.toContain("y".repeat(2001));
  });
});

describe("markdown performance", () => {
  test("single newlines become <br> and long line runs scale linearly", () => {
    expect(renderMarkdownHtml("a\nb")).toContain("a<br>b");
    const lines = (n: number, salt: number) => Array.from({ length: n }, (_, i) => String(i + salt)).join("\n");
    const time = (n: number) => {
      let best = Infinity;
      for (let r = 0; r < 5; r++) {
        const src = lines(n, r * 7919 + n);
        const t0 = performance.now();
        renderMarkdown(src, true);
        best = Math.min(best, performance.now() - t0);
      }
      return best;
    };
    time(300);
    // 1,500 lines ≈ 7.5k characters, 6,000 ≈ 34k. Quadratic (marked's `breaks`) would be ~16×; the
    // JavaScriptCore regex JIT cliff (marked's lheading rule, see markdown/linear.ts) was ~70× on bun 1.4.
    const ratio = time(6000) / Math.max(0.5, time(1500));
    expect(ratio).toBeLessThan(10);
  });
});

describe("linear block rules (markdown/linear.ts)", () => {
  type Rules = Parameters<typeof linearBlockRules>[0];
  const rules = (Lexer as unknown as { rules: { block: { gfm: Rules; normal: Rules } } }).rules.block;
  const LINES = [
    "text", "more words here", "Title", "===", "---", "--", "= =", "  ==  ", "    ---", "***", "___", "- item", "* item", "+ x", "1. one", "2) two",
    "> quote", "# h1", "###### h6", "#nospace", "```", "```ts", "~~~", "| a | b |", "|---|:-:|", "a | b", "--- | ---", "<div>", "</div>", "<!-- c -->",
    "<span>", "    code", "\tcode", "", "", "", "   ", "\t", "[x]: /url", "a\rb", "x\u2028y", "$$", "$$x$$", "\\[", "**bold", "_em_", "1234", "  - nested",
  ];
  let seed = 12345;
  const rnd = (n: number) => { // mulberry32
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (((t ^ (t >>> 14)) >>> 0) / 4294967296 * n) | 0;
  };
  const doc = (crlf: boolean) => {
    const n = 1 + rnd(14);
    return Array.from({ length: n }, () => LINES[rnd(LINES.length)]!).join(crlf && rnd(5) === 0 ? "\r\n" : "\n") + (rnd(3) === 0 ? "\n" : "");
  };

  test("marked's rule sources are recognised and match the original regexes exactly", () => {
    for (const block of [rules.gfm, rules.normal]) {
      const linear = linearBlockRules(block);
      expect(linear.lheading).not.toBe(block.lheading);
      expect(linear.paragraph).not.toBe(block.paragraph);
      for (let i = 0; i < 20_000; i++) {
        const src = doc(false);
        for (const rule of ["lheading", "paragraph"] as const) {
          const a = block[rule].exec(src);
          const b = linear[rule].exec(src);
          const same = a === null ? b === null : b !== null && a[0] === b[0] && a[1] === b[1] && (rule === "paragraph" || a[2] === b[2]);
          if (!same) throw new Error(`${rule} mismatch for ${JSON.stringify(src)}: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
        }
      }
    }
  });

  test("lexed tokens are identical to marked's own rules", () => {
    for (const gfm of [true, false]) {
      const plain = new Marked({ gfm });
      const linear = new Marked({ gfm, tokenizer: linearBlockTokenizer });
      for (let i = 0; i < 2500; i++) {
        const src = doc(true);
        const a = JSON.stringify(plain.lexer(src));
        const b = JSON.stringify(linear.lexer(src));
        if (a !== b) throw new Error(`token mismatch (gfm=${gfm}) for ${JSON.stringify(src)}`);
      }
      const long = Array.from({ length: 3000 }, (_, i) => String(i)).join("\n");
      for (const src of [long, `${long}\n===\n\nafter`, `${long}\n---`, `${long}\n\n---\n`, `${long}\n> q\n===`]) {
        expect(JSON.stringify(linear.lexer(src))).toBe(JSON.stringify(plain.lexer(src)));
      }
    }
  });
});

describe("incremental streaming lexing", () => {
  test("rendering a growing text in steps equals rendering it whole", () => {
    const full = "# Title\n\nPara one with **bold**.\n\n- a\n- b\n\n```ts\nconst x = 1;\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nHeading\n===\n\nEnd $x^2$ text.";
    let last: string[] = [];
    for (let i = 1; i <= full.length; i += 7) last = renderMarkdown(full.slice(0, i), true).map((b) => b.html);
    last = renderMarkdown(full, true).map((b) => b.html);
    expect(last).toEqual(renderMarkdown(full).map((b) => b.html));
  });
});
