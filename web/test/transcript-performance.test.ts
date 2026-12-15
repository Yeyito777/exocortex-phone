import { expect, test } from "bun:test";
import type { Block } from "../src/daemon/types";
import { spacerSum } from "../src/ui/chat/estimate";
import { liveFoldShape, planFold, sameFold } from "../src/ui/chat/fold";
import { groupDay } from "../src/ui/chat/groups";
import { localDayKey } from "../src/ui/chat/metadata";

test("streaming text and thinking reuse the plan only while the folded work and revealed step stay the same", () => {
  const call: Block = { type: "tool_call", toolCallId: "id", toolName: "test", input: {}, summary: "test" };
  const text = (text: string): Block => ({ type: "text", text });
  const thinking = (text: string): Block => ({ type: "thinking", text });
  const shapes: Block[][] = [
    [], [call], [text("")], [text("answer")], [text("answer grows")],
    [call, thinking("a")], [call, thinking("abc")], [call, text(" ")], [call, text("shown")],
    [thinking("a"), call], [text("work"), call], [call, call], [text("work"), text("shown")],
  ];
  const plans = shapes.map((blocks) => planFold([], blocks, () => false).live!);
  expect(liveFoldShape(shapes[3]!)).toBe(liveFoldShape(shapes[4]!));
  expect(liveFoldShape(shapes[5]!)).toBe(liveFoldShape(shapes[6]!));
  for (const [i, a] of shapes.entries()) for (const [j, b] of shapes.entries()) {
    if (liveFoldShape(a) === liveFoldShape(b)) expect(sameFold(plans[i], plans[j])).toBe(true);
  }
  const fold = plans[1]!;
  expect(sameFold(fold, { ...fold, metaHidden: true })).toBe(false);
});

test("local day grouping agrees with the info-line calendar at midnight, year boundaries and DST", () => {
  for (const ms of [new Date(2026, 0, 1).getTime(), new Date(2026, 2, 8, 2).getTime(), new Date(2026, 10, 1, 2).getTime()]) {
    for (const instant of [ms - 1, ms, ms + 1]) {
      expect(groupDay(instant)).toBe(localDayKey(instant));
      expect(groupDay(instant, "America/Havana")).toBe(localDayKey(instant, "America/Havana"));
    }
  }
});

test("moving either window edge counts just the crossing rows and picks up their measurements", () => {
  const heights = [11, 12, 13, 14, 15, 16];
  let reads = 0;
  const estimate = (i: number) => { reads++; return heights[i]!; };
  const above = spacerSum(0, estimate);
  const below = spacerSum(heights.length, estimate);
  expect(above(2)).toBe(23);
  expect(below(4)).toBe(31);
  expect(reads).toBe(4);
  heights[2] = 20;
  expect(above(3)).toBe(43);
  expect(below(4)).toBe(31);
  expect(reads).toBe(5);
  expect(above(1)).toBe(11);
  heights[3] = 22;
  expect(below(3)).toBe(53);
  expect(below(6)).toBe(0);
  expect(above(0)).toBe(0);
});
