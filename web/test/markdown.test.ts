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
    expect(html).toContain('<div class="table-scroll"><table>');
    expect(html).toContain('style="text-align:center"');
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
    expect(html).toContain("data-copy");
    expect(html).toContain('class="code-lang">ts<');
  });

  test("unclosed fence while streaming still renders as code", () => {
    const html = renderMarkdownHtml("```python\nprint('hi')");
    expect(html).toContain("<pre><code>");
  });
});

describe("markdown performance", () => {
  test("single newlines become <br> and long line runs stay linear", () => {
    expect(renderMarkdownHtml("a\nb")).toContain("a<br>b");
    const lines = (n: number) => Array.from({ length: n }, (_, i) => String(i + 1)).join("\n");
    renderMarkdown(lines(300));
    const t0 = performance.now();
    renderMarkdown(lines(2000), true);
    const ms = performance.now() - t0;
    expect(ms).toBeLessThan(120);
  });
});
