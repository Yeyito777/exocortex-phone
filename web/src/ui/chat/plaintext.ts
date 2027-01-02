/**
 * Plain text of messages for Copy / Share / Find / Export (PAR-142, PAR-331,
 * PAR-333): block texts joined by blank lines, tool calls as their TUI lines,
 * tool outputs when loaded.
 */
import type { Block, ExternalToolStyle, ToolDisplayInfo, ToolResultBlock } from "../../daemon/types";
import type { Msg } from "../../state/transcript/model";
import { trimNewlines, trimTrailingNewlines } from "./newlines";
import { plainUserText } from "./fileenvelope";
import { voiceWords } from "../../state/voice-notes";
import { toolCallDisplay } from "./tools/display";

export interface PlainTextEnv {
  tools: ReadonlyMap<string, ToolDisplayInfo>;
  styles: readonly ExternalToolStyle[];
  /** Lazily loaded output for each occurrence of a tool result. */
  outputs?: ReadonlyMap<ToolResultBlock, string>;
  /** Include tool outputs (copy/export) — Find searches only what is shown collapsed. */
  withOutputs?: boolean;
}

function blockText(b: Block, env: PlainTextEnv): string {
  switch (b.type) {
    case "text":
    case "thinking":
      return trimNewlines(b.text);
    case "tool_call":
      return toolCallDisplay(b, env.tools, env.styles).lines.map((l) => l.text).join("\n");
    case "tool_result": {
      if (!env.withOutputs) return "";
      return trimTrailingNewlines(b.output || env.outputs?.get(b) || "");
    }
    default:
      return "";
  }
}

export function msgPlainText(m: Msg, env: PlainTextEnv): string {
  switch (m.kind) {
    case "user": {
      const parts = [plainUserText(voiceWords(m.text, "[voice message]"))];
      if (m.images?.length) parts.push(`${m.images.length} image attachment${m.images.length === 1 ? "" : "s"}`);
      return parts.filter(Boolean).join("\n\n");
    }
    case "assistant":
      return m.blocks.map((b) => blockText(b, env)).filter((t) => t.trim()).join("\n\n");
    case "system":
    case "instructions":
      return m.text;
  }
}

export function roleLabel(m: Msg): string {
  switch (m.kind) {
    case "user": return m.automation ? "AUTOMATED" : m.metadata?.system ? "SYSTEM" : "USER";
    case "assistant": return "ASSISTANT";
    case "system": return "SYSTEM";
    case "instructions": return "SYSTEM INSTRUCTIONS";
  }
}

/** "ROLE\n<plain blocks>" joined by blank lines (PAR-333). Consecutive assistant segments merge. */
export function exportTranscript(msgs: readonly Msg[], env: PlainTextEnv): string {
  const out: string[] = [];
  let lastRole = "";
  for (const m of msgs) {
    const text = msgPlainText(m, { ...env, withOutputs: env.withOutputs ?? true });
    if (!text.trim()) continue;
    const role = roleLabel(m);
    if (role === "ASSISTANT" && lastRole === "ASSISTANT") out[out.length - 1] += `\n\n${text}`;
    else out.push(`${role}\n${text}`);
    lastRole = role;
  }
  return out.join("\n\n");
}
