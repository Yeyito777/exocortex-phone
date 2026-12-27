import type { Block, ImageRef, ToolCallBlock, ToolResultBlock } from "../../daemon/types";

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
