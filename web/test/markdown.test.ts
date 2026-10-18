import { describe, expect, test } from "bun:test";
import { loadHighlight, loadKatex } from "../src/markdown/lazy";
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
  test("code without a language is labelled CODE; long code previews 8000 chars but Copy/Open get the full source", async () => {
    const { fullSource } = await import("../src/markdown/render");
    const big = "x".repeat(9000);
    const html = renderMarkdownHtml("```\n" + big + "\n```");
    expect(html).toContain('class="code-lang">code<');
    expect(html).toContain("Preview · OPEN/COPY includes the complete code.");
    const id = /data-src="([^"]+)"/.exec(html)![1]!;
    expect(fullSource(id)).toBe(big);
    expect(html.length).toBeLessThan(9000);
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

  test("a paragraph over 24,000 characters previews 8,000 with a Read full paragraph button", async () => {
    const { fullSource } = await import("../src/markdown/render");
    const para = "word ".repeat(6000);
    const out = renderMarkdown(para);
    expect(out.length).toBe(1);
    expect(out[0]!.html).toContain("Read full paragraph (30,000 characters)");
    const id = /data-src="([^"]+)"/.exec(out[0]!.html)![1]!;
    expect(fullSource(id)!.length).toBe(30000);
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
      const runs: number[] = [];
      for (let r = 0; r < 3; r++) {
        const t0 = performance.now();
        renderMarkdown(lines(n, r * 7 + n), true);
        runs.push(performance.now() - t0);
      }
      return runs.sort((a, b) => a - b)[1]!;
    };
    time(300);
    // Quadratic (marked's `breaks`) would be ~16× for 4× the lines; allow generous noise.
    const ratio = time(2000) / Math.max(0.5, time(500));
    expect(ratio).toBeLessThan(9);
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
