import type { Block, ImageRef, ToolCallBlock, ToolResultBlock } from "../../daemon/types";
import type { Msg } from "./model";

/** Call ids can be reused. Only a preceding, still unmatched call owns a
 * result. A page can even begin with the result of a call above the cut. */
export function collectResults(blocks: readonly Block[]) {
  const waiting = new Map<string, ToolCallBlock[]>();
  const results = new Map<ToolCallBlock, ToolResultBlock>();
  const paired = new Set<ToolResultBlock>();
  const images: ImageRef[] = [];
  for (const b of blocks) {
    if (b.type === "tool_call") {
      const group = waiting.get(b.toolCallId);
      if (group) group.push(b);
      else waiting.set(b.toolCallId, [b]);
    } else if (b.type === "tool_result") {
      const call = waiting.get(b.toolCallId)?.shift();
      if (call) {
        results.set(call, b);
        paired.add(b);
      }
      if (b.images?.length) images.push(...b.images);
    }
  }
  return { results, paired, images };
}

/** Only stored entries can have lazy results. Local live completions and
 * pending snapshots already carry their output, including genuine "". */
export function* historyResults(messages: readonly Msg[]) {
  for (const msg of messages) {
    if (msg.kind !== "assistant" || msg.idx === undefined) continue;
    for (const block of msg.blocks) if (block.type === "tool_result") yield block;
  }
}

export function groupResults(messages: readonly Msg[], ids: Iterable<string>) {
  const groups = new Map<string, ToolResultBlock[]>();
  for (const id of ids) groups.set(id, []);
  if (groups.size) for (const row of historyResults(messages)) groups.get(row.toolCallId)?.push(row);
  return groups;
}
