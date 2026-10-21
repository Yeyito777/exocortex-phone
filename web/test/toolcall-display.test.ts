/** PAR-123/124/126/146/147: tool-call rows follow tui/src/blockrenderer.ts (cases ported from blockrenderer.test.ts). */
import { describe, expect, test } from "bun:test";
import type { ExternalToolStyle, ToolCallBlock, ToolDisplayInfo } from "../src/daemon/types";
import { collapseToolCall, toolCallDisplay } from "../src/ui/chat/tools/display";

const reg = (list: ToolDisplayInfo[]) => new Map(list.map((t) => [t.name, t]));
const BASH: ToolDisplayInfo = { name: "bash", label: "$", color: "#d19a66" };
const text = (b: ToolCallBlock, tools: ToolDisplayInfo[] = [BASH], ext: ExternalToolStyle[] = []) => toolCallDisplay(b, reg(tools), ext).lines.map((l) => l.text);

describe("tool-call presentation (TUI parity)", () => {
  test("bash is labelled $ in the registry colour", () => {
    const d = toolCallDisplay({ type: "tool_call", toolCallId: "1", toolName: "bash", input: { command: "ls -la" }, summary: "ls -la" }, reg([BASH]), []);
    expect(d.lines.map((l) => l.text)).toEqual(["$ ls -la"]);
    expect(d.label).toBe("$");
    expect(d.color).toBe("#d19a66");
  });

  test("an unknown tool falls back to the theme tool colour (null)", () => {
    const d = toolCallDisplay({ type: "tool_call", toolCallId: "1", toolName: "frobnicate", input: {}, summary: "x" }, reg([]), []);
    expect(d.color).toBeNull();
    expect(d.lines[0]!.text).toBe("frobnicate x");
  });

  test("MCP tools are labelled with their server", () => {
    const d = toolCallDisplay({ type: "tool_call", toolCallId: "1", toolName: "mcp__claude_ai_Claude_Docs__batch", input: {}, summary: "batch" }, reg([]), []);
    expect(d.label).toBe("Claude Docs");
  });

  test("a long subagent prompt collapses to 8 rows (+N more), the input is never truncated", () => {
    const steps = Array.from({ length: 10 }, (_, i) => `Step ${i + 1}.`);
    const prompt = ["Small TUI fix.", "", "Repo: /tmp/x", ...steps, "Report back."].join("\n");
    const block: ToolCallBlock = { type: "tool_call", toolCallId: "exo-1", toolName: "exo", input: { subagent: prompt, args: { model: "opus" } }, summary: `subagent: ${prompt.slice(0, 40)}` };
    const d = toolCallDisplay(block, reg([{ name: "exo", label: "Exocortex", color: "#1d9bf0" }]), []);
    expect(d.lines[0]!.text).toBe(`Exocortex subagent (opus)\n${prompt}`);
    const c = collapseToolCall(d, 60);
    expect(c.visible[0]!.text.split("\n")).toEqual(["Exocortex subagent (opus)", "Small TUI fix.", "", "Repo: /tmp/x", "Step 1.", "Step 2.", "Step 3.", "Step 4."]);
    expect(c.hiddenRows).toBe(15 - 8);
  });

  test("a long exo message shows in full under its header, collapsed like a long prompt", () => {
    const text = ["Two more from the owner for the same build (Oct 21 ~13:50Z):", "", ...Array.from({ length: 12 }, (_, i) => `${i + 1}. "We probably don't need item ${i + 1}."`)].join("\n");
    const block: ToolCallBlock = {
      type: "tool_call", toolCallId: "exo-m", toolName: "exo",
      input: { message: { conversation: "1792550206710-ixtxlt", text } },
      // What an older daemon recorded: flattened and cut at 100 characters.
      summary: `message: 1792550206710-ixtxlt: ${text.replace(/\s+/g, " ").slice(0, 100)}`,
    };
    const d = toolCallDisplay(block, reg([{ name: "exo", label: "Exocortex", color: "#1d9bf0" }]), []);
    expect(d.lines[0]!.text).toBe(`Exocortex message: 1792550206710-ixtxlt\n${text}`);
    const c = collapseToolCall(d, 60);
    expect(c.visible[0]!.text.split("\n")[0]).toBe("Exocortex message: 1792550206710-ixtxlt");
    expect(c.hiddenRows).toBe(15 - 8);
  });

  test("short exo calls stay on one line", () => {
    const one = (input: Record<string, unknown>) => toolCallDisplay(
      { type: "tool_call", toolCallId: JSON.stringify(input), toolName: "exo", input, summary: "" },
      reg([{ name: "exo", label: "Exocortex", color: "#1d9bf0" }]), [],
    ).lines.map((l) => l.text);
    expect(one({ message: { conversation: "c1", text: "Thanks, merged." } })).toEqual(["Exocortex message: c1: Thanks, merged."]);
    expect(one({ subagent: "Fix the typo." })).toEqual(["Exocortex subagent: Fix the typo."]);
    expect(one({ status: "c1" })).toEqual(["Exocortex status: c1"]);
  });

  test("shell commands always render in full", () => {
    const command = Array.from({ length: 20 }, (_, i) => `echo ${i}`).join("\n");
    const d = toolCallDisplay({ type: "tool_call", toolCallId: "s", toolName: "Bash", input: { command }, summary: command }, reg([]), []);
    expect(collapseToolCall(d, 40).hiddenRows).toBe(0);
  });

  test("invocation-local toolStyle wins over the registry", () => {
    const block: ToolCallBlock = {
      type: "tool_call", toolCallId: "c", toolName: "minecraft_grep", input: { query: "copper" }, summary: "copper",
      presentation: { toolStyle: { name: "minecraft_grep", label: "Minecraft Grep", color: "#12abef" } },
    };
    const d = toolCallDisplay(block, reg([{ name: "minecraft_grep", label: "Old", color: "#000000" }]), []);
    expect(d.lines[0]!.text).toBe("Minecraft Grep copper");
    expect(d.color).toBe("#12abef");
  });

  test("snapshotted bash styles come before global external styles", () => {
    const block: ToolCallBlock = {
      type: "tool_call", toolCallId: "l", toolName: "bash", input: { command: "./scripts/exo-deploy production" }, summary: "./scripts/exo-deploy production",
      presentation: { bashStyles: [{ cmd: "./scripts/exo-deploy", label: "Deploy", color: "#7aa2f7" }] },
    };
    expect(text(block, [BASH], [{ cmd: "./scripts/exo-deploy", label: "Global", color: "#ffffff" }])).toEqual(["Deploy production"]);
  });

  test("malformed persisted styles are rejected", () => {
    const block = {
      type: "tool_call", toolCallId: "b", toolName: "bash", input: { command: "./exo-bad" }, summary: "./exo-bad",
      presentation: { bashStyles: [{ cmd: "./exo-bad", label: "Bad\nLabel", color: "not-a-color" }] },
    } as ToolCallBlock;
    expect(text(block)).toEqual(["$ ./exo-bad"]);
  });

  test("multiline stdin stays attached to its external tool", () => {
    const stdin = "first line\n\nprintf 'data, not bash'\nlast line";
    const block: ToolCallBlock = { type: "tool_call", toolCallId: "e", toolName: "bash", input: { command: "image generate", stdin, timeout: 30_000 }, summary: `image generate --stdin ${stdin} --timeout 30000` };
    const d = toolCallDisplay(block, reg([BASH]), [{ cmd: "image", label: "Image", color: "#ff79c6" }]);
    expect(d.lines.map((l) => l.text)).toEqual(["Image generate --stdin first line", "", "printf 'data, not bash'", "last line --timeout 30000"]);
    expect(d.lines.every((l) => l.display.label === "Image")).toBe(true);
  });

  test("setup and wrappers are skipped; the external segment keeps its style (TUI output)", () => {
    const ext = [{ cmd: "gmail", label: "Gmail", color: "#4ddbb7" }];
    const cmd = "cd /tmp && timeout 30 gmail search newer_than:1d | head";
    const d = toolCallDisplay({ type: "tool_call", toolCallId: "m", toolName: "bash", input: { command: cmd }, summary: cmd }, reg([BASH]), ext);
    expect(d.lines.map((l) => [l.display.label, l.text])).toEqual([
      ["$", "$ cd /tmp && timeout 30"],
      ["Gmail", "Gmail search newer_than:1d | head"],
    ]);
  });
});
