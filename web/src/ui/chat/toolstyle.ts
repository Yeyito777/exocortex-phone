/**
 * Tool call label/colour/detail, following tui/src/toolstyles.ts:
 * presentation.toolStyle > registry (tools_available) > MCP server name > tool name;
 * bash-like calls take the style of the first real executable (external tool styles).
 */
import type { ExternalToolStyle, ToolCallBlock, ToolDisplayInfo } from "../../daemon/types";
import { parseMcpToolName } from "../../daemon/types";

export interface ToolStyle {
  label: string;
  color: string | null;
  detail: string;
}

const BASH_TOOLS = new Set(["bash", "Bash", "exec_command", "client_bash", "remote_bash"]);
const SKIP_WORDS = new Set(["set", "cd", "export", "unset", "source", ".", "do", "then", "else", "fi", "done", "{", "}", "(", ")"]);
const WRAPPERS = new Set(["env", "command", "time", "timeout", "nohup", "nice", "sudo", "exec"]);

function firstExecutable(command: string): { cmd: string; rest: string } | null {
  for (const raw of command.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const segments = line.split(/&&|\|\||;|\|/);
    for (const seg of segments) {
      const words = seg.trim().split(/\s+/);
      let i = 0;
      while (i < words.length) {
        const w = words[i]!;
        if (!w) { i++; continue; }
        if (SKIP_WORDS.has(w)) { words.splice(0); break; }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) { i++; continue; }
        if (WRAPPERS.has(w) || w === "/usr/bin/time") {
          i++;
          while (i < words.length && /^-/.test(words[i]!)) i++;
          if (w === "timeout" && i < words.length && /^\d/.test(words[i]!)) i++;
          continue;
        }
        const exe = w.replace(/^.*\//, "");
        return { cmd: exe, rest: words.slice(i + 1).join(" ") };
      }
    }
  }
  return null;
}

export function resolveToolStyle(
  block: ToolCallBlock,
  registry: ReadonlyMap<string, ToolDisplayInfo>,
  external: readonly ExternalToolStyle[],
): ToolStyle {
  const reg = block.presentation?.toolStyle?.name === block.toolName ? block.presentation.toolStyle : registry.get(block.toolName);
  let summary = block.presentation?.detail ?? block.summary ?? "";
  if (block.toolName === "exo" && !block.presentation?.detail && typeof block.input?.subagent === "string") summary = `subagent: ${block.input.subagent}`;

  if (BASH_TOOLS.has(block.toolName)) {
    const command = typeof block.input?.command === "string" ? block.input.command : typeof block.input?.cmd === "string" ? block.input.cmd : summary;
    const exe = firstExecutable(command);
    if (exe) {
      const styles = [...(block.presentation?.bashStyles ?? []).slice(0, 16), ...external];
      const hit = styles.find((s) => exe.cmd === s.cmd);
      if (hit) return { label: hit.label, color: hit.color, detail: exe.rest || summary };
    }
    const label = reg?.label ?? "$";
    return { label: label === "$" ? "$ Bash" : label, color: reg?.color ?? null, detail: summary };
  }
  const mcp = parseMcpToolName(block.toolName);
  const label = reg?.label ?? mcp?.label ?? block.toolName;
  const detail = mcp && !reg ? [mcp.tool, summary].filter(Boolean).join(" ") : summary === label ? "" : summary;
  return { label, color: reg?.color ?? null, detail };
}
