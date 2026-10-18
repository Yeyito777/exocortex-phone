/** A transcript with every block/message kind the daemon produces (for UI e2e and screenshots). */
const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");

export function richEntries(): unknown[] {
  let t = 1_791_000_000_000;
  const m = (dt: number, extra: Record<string, unknown> = {}) => { t += dt; return { startedAt: t, endedAt: t + 42_000, model: "claude-opus-5-5", tokens: 1234, generationThroughput: { provider: "anthropic", model: "claude-opus-5-5", rates: [61.2, 88.4] }, ...extra }; };
  const um = (dt: number, extra: Record<string, unknown> = {}) => { t += dt; return { startedAt: t, endedAt: t, model: "claude-opus-5-5", tokens: 0, ...extra }; };
  const sub = "Fix the overlay crop in the TUI.\n\nRepo: /home/yeyito/Workspace/exocortex\n" + Array.from({ length: 14 }, (_, i) => `Step ${i + 1}: do the thing number ${i + 1}.`).join("\n") + "\nReport back.";
  return [
    { type: "system_instructions", text: "You are Exocortex.\nBe concise. Prefer tools over guessing." },
    { type: "user", text: `Can you summarise this report and check the build?\n\n<exocortex_file name_base64="${b64("Quarterly report.pdf")}" size_bytes="482113" truncated="true">\n[Attached file: Quarterly report.pdf]\nRevenue grew 12%.\nCosts fell.\n[Content truncated by the phone client.]\n</exocortex_file>`, metadata: um(1000) },
    { type: "ai", metadata: m(2000), blocks: [
      { type: "thinking", text: "The user wants a summary and a build check.\n\nI'll run the tests first." },
      { type: "tool_call", toolCallId: "c1", toolName: "bash", input: { command: "cd web && timeout 120 bun test 2>&1 | tail -3" }, summary: "cd web && timeout 120 bun test 2>&1 | tail -3" },
      { type: "tool_result", toolCallId: "c1", toolName: "bash", output: " 104 pass\n 0 fail\nRan 104 tests across 9 files. [1.84s]\n", isError: false },
      { type: "tool_call", toolCallId: "c2", toolName: "bash", input: { command: "gmail search newer_than:1d --timeout_seconds 60" }, summary: "gmail search newer_than:1d --timeout_seconds 60" },
      { type: "tool_result", toolCallId: "c2", toolName: "bash", output: "error: not authorised\n", isError: true },
      { type: "tool_call", toolCallId: "c3", toolName: "mcp__claude_ai_Claude_Docs__search", input: { query: "prompt caching" }, summary: "search prompt caching" },
      { type: "tool_result", toolCallId: "c3", toolName: "mcp__claude_ai_Claude_Docs__search", output: "3 results", isError: false },
      { type: "tool_call", toolCallId: "c4", toolName: "exo", input: { subagent: sub }, summary: `subagent: ${sub.slice(0, 80)}` },
      { type: "tool_result", toolCallId: "c4", toolName: "exo", output: JSON.stringify({ conversation_id: "child-1", status: "running" }, null, 2), isError: false },
      { type: "text", text: [
        "## Summary", "", "The report says revenue **grew 12%** and costs *fell*; see [the dashboard](https://example.com/q3) and [notes](./docs/q3-notes.md).", "",
        "- [x] Tests pass (104)", "- [ ] Gmail needs re-auth", "  - nested detail", "", "> Costs are seasonal.", "",
        "Inline math $E = mc^2$ and money: $5 and $10.", "", "$$\\int_0^1 x^2\\,dx = \\frac{1}{3}$$", "",
        "```ts", "export function grow(rate: number): number {", "  // compound", "  return 1 + rate / 100; // a long trailing comment that needs horizontal scrolling on a phone", "}", "```", "",
        "| Metric | Q2 | Q3 |", "|:--|--:|--:|", "| Revenue | 100 | 112 |", "| Costs | 80 | 76 |", "", "---", "", "Done.",
      ].join("\n") },
    ] },
    { type: "system", text: "Claude account switched from \"main\" to \"max2\": the main account hit its usage limit. The conversation continues on max2 with the same model.", color: "warning", metadata: { startedAt: t + 1, endedAt: t + 1, model: "", tokens: 0, system: true, kind: "provider_notice" } },
    { type: "system", text: "client host: macbook", metadata: { startedAt: t + 2, endedAt: t + 2, model: "", tokens: 0, system: true, kind: "client_host" } },
    { type: "system", text: "--- Compaction finished ---", metadata: { startedAt: t + 3, endedAt: t + 3, model: "", tokens: 0, system: true, kind: "context_compaction_finished" } },
    { type: "user", text: "Chrono wake: check the deploy.", metadata: um(60_000, { automation: { kind: "chrono_wake" } }) },
    { type: "ai", metadata: m(1000), blocks: [{ type: "text", text: "[Context: deploy is green]" }, { type: "text", text: "Deploy is **green**. Nothing to do." }] },
    { type: "system", text: "✗ Request aborted by the user.", color: "error" },
  ];
}
