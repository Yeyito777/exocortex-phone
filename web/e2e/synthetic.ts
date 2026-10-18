/**
 * Synthetic transcripts for performance/regression e2e checks (no daemon):
 * entries shaped like real history (markdown, code, tables, tools, thinking).
 * Runs inside the page (stringified), so it must be self-contained.
 */
export function syntheticEntries(n: number): unknown[] {
  const lorem = "The daemon keeps the queue durable while the phone reconnects; tail-follow stays pinned and the reader anchor never moves.";
  const out: unknown[] = [];
  let t = 1_790_000_000_000;
  for (let i = 0; i < n; i++) {
    t += 60_000;
    if (i % 2 === 0) {
      out.push({ type: "user", text: i % 10 === 0 ? `Question ${i}: ${lorem}\nSecond line of the question.` : `Message ${i}: please continue.`, metadata: { startedAt: t, endedAt: t, model: "claude-opus-5-5", tokens: 0 } });
    } else {
      const blocks: unknown[] = [];
      if (i % 3 === 0) blocks.push({ type: "thinking", text: `Thinking about step ${i}.\n\n${lorem}` });
      if (i % 4 === 1) {
        blocks.push({ type: "tool_call", toolCallId: `call-${i}`, toolName: "bash", input: { command: `cd /tmp && rg -n "anchor" src | head -${i % 40}` }, summary: `cd /tmp && rg -n "anchor" src | head -${i % 40}` });
        blocks.push({ type: "tool_result", toolCallId: `call-${i}`, toolName: "bash", output: "", isError: i % 20 === 1 });
      }
      let md = `### Step ${i}\n\n${lorem} **Bold ${i}** and \`code ${i}\`.\n\n- first point\n- second point with [a link](https://example.com/${i})\n`;
      if (i % 5 === 0) md += `\n\`\`\`ts\nexport function f${i}(x: number): number {\n  return x * ${i};\n}\n\`\`\`\n`;
      if (i % 7 === 0) md += `\n| a | b | c |\n|---|---|---|\n| ${i} | two | three |\n| x | y | z |\n`;
      blocks.push({ type: "text", text: md });
      out.push({ type: "ai", blocks, metadata: { startedAt: t, endedAt: t + 30_000, model: "claude-opus-5-5", tokens: 400 + i, generationThroughput: { provider: "anthropic", model: "claude-opus-5-5", rates: [80, 90] } } });
    }
  }
  return out;
}
