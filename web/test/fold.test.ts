/** PAR-402…PAR-405: folded turns, notifications and the live turn (TUI turn collapse). */
import { expect, test } from "bun:test";
import type { Block } from "../src/daemon/types";
import type { AssistantMsg, Msg, UserMsg } from "../src/state/transcript/model";
import { notificationLabel, notificationPreview, planFold, sameFold, turnKey } from "../src/ui/chat/fold";

const user = (key: string, text: string, automation?: UserMsg["automation"]): UserMsg => ({ kind: "user", key, text, metadata: null, ...(automation ? { automation } : {}) });
const ai = (key: string, blocks: Block[]): AssistantMsg => ({ kind: "assistant", key, blocks, metadata: null });
const call = (id: string): Block[] => [
  { type: "tool_call", toolCallId: id, toolName: "bash", input: {}, summary: `run ${id}` },
  { type: "tool_result", toolCallId: id, toolName: "bash", output: "", isError: false },
];
const text = (t: string): Block => ({ type: "text", text: t });
const closed = () => false;

test("a finished turn folds its thinking, tools and interim text above the final reply", () => {
  const msgs: Msg[] = [user("u:1", "what changed?"), ai("a:1", [{ type: "thinking", text: "hm" }, text("Checking."), ...call("c1"), ...call("c2"), text("Two files.")])];
  const fold = planFold(msgs, null, closed).byKey.get("a:1")!;
  expect(fold.summary).toBe("2 tool calls, 1 message");
  expect([...fold.hidden!].sort()).toEqual([0, 1, 2, 3, 4, 5]);
  expect(fold.turn).toBe(turnKey(msgs[0]!));
});

test("a reply without tools only hides its thinking, with no summary row", () => {
  const msgs: Msg[] = [user("u:1", "hi"), ai("a:1", [{ type: "thinking", text: "greet" }, text("Hello.")])];
  const fold = planFold(msgs, null, closed).byKey.get("a:1")!;
  expect(fold.summary).toBeNull();
  expect([...fold.hidden!]).toEqual([0]);
});

test("an opened turn shows everything and keeps its summary row to close it", () => {
  const msgs: Msg[] = [user("u:1", "go"), ai("a:1", [...call("c1"), text("Done.")]), user("u:2", "again"), ai("a:2", [...call("c2"), text("Done again.")])];
  const plan = planFold(msgs, null, (turn) => turn === "turn:u:1");
  expect(plan.byKey.get("a:1")).toMatchObject({ hidden: null, open: true, summary: "1 tool call" });
  expect(plan.byKey.get("a:2")!.hidden!.size).toBe(2);
});

test("the live turn keeps only its newest step and counts the rest on its working row", () => {
  const msgs: Msg[] = [user("u:1", "run")];
  const live = [text("Starting."), ...call("c1"), ...call("c2")];
  const plan = planFold(msgs, live, closed);
  expect(plan.live!.summary).toBe("1 tool call, 1 message");
  expect([...plan.live!.hidden!].sort()).toEqual([0, 1, 2, 4]);
  // Streaming text replaces the command as the step in view.
  expect(planFold(msgs, [...live, text("All done")], closed).live!.hidden!.has(5)).toBe(false);
});

test("between rounds the live turn keeps its newest committed step in view", () => {
  const msgs: Msg[] = [user("u:1", "run"), ai("a:1", [...call("c1"), text("Round done.")])];
  const plan = planFold(msgs, [], closed);
  expect([...plan.byKey.get("a:1")!.hidden!]).toEqual([0, 1]);
  expect(plan.byKey.get("a:1")!.summary).toBeNull();
  expect(plan.live!.summary).toBe("1 tool call");
});

test("notifications are told apart by metadata, or by the prefixes untagged history used", () => {
  expect(notificationLabel(user("u", "done", { kind: "subagent_completion" }))).toBe("Subagent completion");
  expect(notificationLabel(user("u", "[notification] WhatsApp · message Mom"))).toBe("Notification");
  expect(notificationLabel(user("u", "[chrono wake: chrono:1] Check in"))).toBe("Notification");
  expect(notificationLabel(user("u", "[sic] I typed this"))).toBeNull();
  expect(notificationPreview(
    "[notification] Discord/paramount · DM\nYeyito [ch:1]\n\n→ Yeyito <@2> [owner] ↳ [reply-to:3]:\nare you there?\n\nAction: Discord notification for `paramount`.",
  )).toBe("Discord/paramount · DM Yeyito → Yeyito [owner]: are you there?");
});

test("equal plans compare equal, so memoised rows skip re-rendering", () => {
  const msgs: Msg[] = [user("u:1", "go"), ai("a:1", [...call("c1"), text("Done.")])];
  const a = planFold(msgs, null, closed).byKey.get("a:1");
  const b = planFold(msgs, null, closed).byKey.get("a:1");
  expect(a).not.toBe(b);
  expect(sameFold(a, b)).toBe(true);
  expect(sameFold(a, planFold(msgs, null, () => true).byKey.get("a:1"))).toBe(false);
});

test("runs of silent background turns fold into one row; a reply turn joins and keeps its reply (PAR-406)", () => {
  const wake = (key: string) => user(key, `[chrono hard wake: chrono:${key}] Scheduled command failed`, { kind: "chrono_hard_wake" });
  const silent = (key: string) => ai(key, [text("checking"), ...call(`${key}a`), ...call(`${key}b`)]);
  const msgs: Msg[] = [
    user("u:0", "start"), ai("a:0", [text("ok")]),
    wake("u:1"), silent("a:1"),
    wake("u:2"), silent("a:2"),
    wake("u:3"), ai("a:3", [...call("r"), text("Restarted.")]),
    user("u:4", "typed"), ai("a:4", [text("fine")]),
  ];
  const plan = planFold(msgs, null, closed);
  expect(plan.runs.get("u:1")).toMatchObject({ run: "run:u:1", open: false, header: "3 background turns · 5 tool calls", label: null });
  for (const key of ["a:1", "u:2", "a:2", "u:3"]) expect(plan.runs.get(key)?.header).toBeNull();
  // The reply turn's own work row joins the run's; its reply stays.
  expect(plan.runs.has("a:3")).toBe(false);
  expect(plan.byKey.get("a:3")).toMatchObject({ summary: null });
  expect(plan.byKey.get("a:3")!.hidden!.has(2)).toBe(false);
  expect(plan.runs.has("u:4")).toBe(false);
  // Opened: only the first message keeps the ▾ row; every turn shows as before.
  const open = planFold(msgs, null, (key) => key === "run:u:1");
  expect(open.runs.get("u:1")).toMatchObject({ open: true });
  expect(open.runs.size).toBe(1);
  expect(open.byKey.get("a:3")!.summary).toBe("1 tool call");
});

test("a single silent turn is one row with its label; an unanswered notification stays a notification and ends a run", () => {
  const msgs: Msg[] = [user("u:1", "[chrono hard wake: chrono:1] Scheduled command failed", { kind: "chrono_hard_wake" }), ai("a:1", [...call("c")]), user("u:2", "[notification] x", { kind: "subagent_completion" })];
  const plan = planFold(msgs, null, closed);
  expect(plan.runs.get("u:1")).toMatchObject({ header: "Chrono hard wake · 1 tool call", label: "Chrono hard wake", preview: "Scheduled command failed" });
  expect(plan.runs.get("a:1")?.header).toBeNull();
  expect(plan.runs.has("u:2")).toBe(false);
});
