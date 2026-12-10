/** PAR-402…PAR-405: folded turns, notifications and the live turn (TUI turn collapse). */
import { expect, test } from "bun:test";
import type { Block } from "../src/daemon/types";
import type { AssistantMsg, Msg, UserMsg } from "../src/state/transcript/model";
import { notificationBubble, notificationLabel, notificationPreview, ownSubagentIds, planFold as planAny, sameFold, turnKey, userBubble, type FoldStyle } from "../src/ui/chat/fold";

// The earlier rows look (kept behind the hidden `foldStyle: "rows"` setting); gutter tests at the end.
const planFold = (msgs: readonly Msg[], live: Block[] | null, isOpen: (key: string) => boolean) => planAny(msgs, live, isOpen, "rows");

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
  // Every committed step folds; the newest ("Round done.") shows under the working row.
  expect([...plan.byKey.get("a:1")!.hidden!]).toEqual([0, 1, 2]);
  expect(plan.byKey.get("a:1")!.summary).toBeNull();
  expect(plan.live!.summary).toBe("1 tool call");
  expect(plan.live!.revealed).toEqual({ msg: msgs[1] as AssistantMsg, block: 2 });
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
  expect(plan.runs.get("u:1")).toMatchObject({ run: "run:u:1", open: false, header: "3 background turns · 5 tool calls" });
  for (const key of ["a:1", "u:2", "a:2", "u:3"]) expect(plan.runs.get(key)?.header).toBeNull();
  expect(plan.runs.has("a:3")).toBe(false);
  expect(plan.byKey.get("a:3")).toMatchObject({ summary: null });
  expect(plan.runs.has("u:4")).toBe(false);
  // Opened: each turn is its own row, the notification leading its work, silent turns without a footer.
  const open = planFold(msgs, null, (key) => key === "run:u:1");
  expect(open.runs.get("u:1")).toMatchObject({ open: true });
  expect(open.byKey.get("a:1")).toMatchObject({ summary: "Chrono hard wake · 2 tool calls, 1 message", metaHidden: true });
  expect(open.byKey.get("a:3")).toMatchObject({ summary: "Chrono hard wake · 1 tool call" });
  expect(open.byKey.get("a:3")!.metaHidden).toBeUndefined();
});

test("a notification leads its turn's work row; one delivered mid-turn joins the next; an unanswered one keeps its row", () => {
  const note = (key: string, n: string) => user(key, `[notification] Subagent completed: exo:${n}`, { kind: "subagent_completion" });
  const msgs: Msg[] = [
    user("u:0", "go"), ai("a:0", [text("ok")]),
    note("u:1", "1"), note("u:2", "2"), ai("a:2", [...call("c"), text("Both merged.")]),
    user("u:3", "[chrono hard wake: chrono:1] Scheduled command failed", { kind: "chrono_hard_wake" }), ai("a:3", [...call("d")]),
    note("u:4", "4"),
  ];
  const plan = planFold(msgs, null, closed);
  expect(plan.byKey.get("a:2")!.summary).toBe("Subagent completion ×2 · 1 tool call");
  expect(plan.merged.get("u:1")).toEqual({ turn: "turn:u:2", open: false });
  expect(plan.merged.get("u:2")).toEqual({ turn: "turn:u:2", open: false });
  // A single silent turn is just its work row, without a footer (not a run).
  expect(plan.byKey.get("a:3")).toMatchObject({ summary: "Chrono hard wake · 1 tool call", metaHidden: true });
  expect(plan.runs.size).toBe(0);
  expect(plan.merged.has("u:4")).toBe(false);
});

test("a parent conversation's prompt is not a notification", () => {
  expect(notificationLabel(user("u", "Fix vimbrowser input.", { kind: "exo_send", sourceId: "p" }))).toBeNull();
});

// ── Gutter style, the default (PAR-407) ─────────────────────────────

const wakeMsg = (key: string) => user(key, `[chrono hard wake: chrono:${key}] Scheduled command failed`, { kind: "chrono_hard_wake" });
const silentMsg = (key: string) => ai(key, [text("checking"), ...call(`${key}a`)]);

test("gutter: notifications and silent turns leave no row; the next reply carries the mark and opens them", () => {
  const msgs: Msg[] = [
    user("u:0", "start"), ai("a:0", [text("ok")]),
    wakeMsg("u:1"), silentMsg("a:1"),
    wakeMsg("u:2"), ai("a:2", [...call("r"), text("Restarted.")]),
  ];
  const plan = planAny(msgs, null, closed);
  expect(plan.runs.size).toBe(0);
  for (const key of ["u:1", "a:1", "u:2"]) expect(plan.gutter.get(key)).toEqual({ group: "group:u:1", open: false, role: "hidden", mark: true });
  expect(plan.gutter.get("a:2")).toEqual({ group: "group:u:1", open: false, role: "host", mark: true });
  expect(plan.byKey.get("a:2")).toMatchObject({ summary: null });
  expect(plan.byKey.get("a:2")!.hidden!.size).toBeGreaterThan(0);
  // A plain prompt-and-reply turn with no folded work has no mark.
  expect(plan.gutter.has("a:0")).toBe(false);
  // Opened: every member shows (notifications as full blocks) and carries the mark.
  const open = planAny(msgs, null, (key) => key === "group:u:1");
  expect(open.gutter.get("u:1")).toMatchObject({ open: true });
  expect(open.merged.get("u:1")).toEqual({ turn: "group:u:1", open: true });
  expect(open.byKey.get("a:2")!.hidden).toBeNull();
});

test("gutter: a stretch with no reply after it leaves no trace, as in the TUI (Find in chat still opens it)", () => {
  const msgs: Msg[] = [user("u:0", "start"), ai("a:0", [text("ok")]), wakeMsg("u:1"), silentMsg("a:1")];
  expect(planAny(msgs, null, closed).gutter.get("u:1")).toMatchObject({ role: "hidden", mark: true });
  expect(planAny(msgs, null, closed).gutter.get("a:1")).toMatchObject({ role: "hidden", mark: true });
  const found = planAny(msgs, null, (k) => k === "group:u:1");
  expect(found.gutter.get("a:1")).toMatchObject({ role: "hidden", open: true });
  expect(found.byKey.get("a:1")!.hidden).toBeNull();
  const off = planAny(msgs, null, closed, "gutter", false);
  expect(off.gutter.get("u:1")).toMatchObject({ role: "hidden", mark: false });
});

test("rows: an opened turn's row leads it, above its first notification (one delivered before the turn first)", () => {
  const note = (key: string) => user(key, `[notification] Subagent completed: exo:${key}`, { kind: "subagent_completion" });
  const msgs: Msg[] = [user("u:0", "go"), ai("a:0", [text("ok")]), note("u:1"), wakeMsg("u:2"), ai("a:2", [...call("c"), text("Merged.")])];
  const closedPlan = planFold(msgs, null, closed);
  expect(closedPlan.byKey.get("a:2")!.summary).toBeTruthy();
  expect(closedPlan.merged.get("u:1")!.lead).toBeUndefined();
  const open = planFold(msgs, null, (key) => key === "turn:u:2");
  expect(open.merged.get("u:1")).toEqual({ turn: "turn:u:2", open: true, lead: closedPlan.byKey.get("a:2")!.summary! });
  expect(open.merged.get("u:2")!.lead).toBeUndefined();
  expect(open.byKey.get("a:2")!.summary).toBeNull();
  // A turn a prompt started keeps its row on its work, below the prompt.
  const prompt: Msg[] = [user("u:0", "go"), ai("a:0", [...call("p"), text("done")])];
  expect(planFold(prompt, null, (key) => key === "turn:u:0").byKey.get("a:0")!.summary).toBe("1 tool call");
});

// ── Notices and the live turn (TUI parity) ──────────────────────────

const notice = (key: string, text: string): Msg => ({ kind: "system", key, text, metadata: null });

test("informational notices fold with the turn's work; errors and warnings stay", () => {
  const msgs: Msg[] = [
    user("u:0", "check the VM"), ai("a:0", [text("On it."), ...call("x")]), notice("s:1", "✗ Daemon restarted"), ai("a:1", [...call("y"), text("All healthy.")]),
    user("u:2", "again"), ai("a:2", [text("Partial")]), notice("s:3", "✗ OpenAI API error (500): server error"),
    user("u:4", "more"), ai("a:4", [text("ok")]), notice("s:5", "⟳ Overloaded — retrying in 5s (1/3)…"), notice("s:6", "⚠ Automatic context compaction failed; continuing without it."),
  ];
  for (const style of ["gutter", "rows"] as const) {
    const plan = planAny(msgs, null, closed, style);
    const hidden = (key: string) => (plan.merged.get(key) && !plan.merged.get(key)!.open) || plan.gutter.get(key)?.role === "hidden";
    expect(hidden("s:1")).toBe(true);
    expect(hidden("s:5")).toBe(true);
    expect(hidden("s:3")).toBe(false);
    expect(hidden("s:6")).toBe(false);
  }
  // Gutter: the restart joins the reply's mark, and opening it shows it.
  expect(planAny(msgs, null, closed).gutter.get("a:1")).toMatchObject({ role: "host" });
  const open = planAny(msgs, null, (key) => key === "group:u:0");
  expect(open.merged.get("s:1")).toEqual({ turn: "group:u:0", open: true });
});

test("the folder agents notice folds away like an informational notice, before a first or a later prompt", () => {
  const agents = (key: string): Msg => ({
    kind: "system", key, text: "[info] There are other agents working in this project: {b: Peer}", color: "muted",
    metadata: { startedAt: 1, endedAt: 1, model: "m", tokens: 0, system: true, kind: "folder_agents" },
  });
  const msgs: Msg[] = [
    agents("s:0"), user("u:1", "hello"), ai("a:1", [text("Hi.")]),
    agents("s:2"), user("u:3", "again"), ai("a:3", [text("Done.")]),
  ];
  for (const style of ["gutter", "rows"] as const) {
    const plan = planAny(msgs, null, closed, style);
    const hidden = (key: string) => (plan.merged.get(key) && !plan.merged.get(key)!.open) || plan.gutter.get(key)?.role === "hidden";
    expect(hidden("s:0")).toBe(true);
    expect(hidden("s:2")).toBe(true);
  }
});

test("the live turn: committed steps all fold; the newest committed one renders under the working row", () => {
  const msgs: Msg[] = [user("u:0", "run the checks"), ai("a:0", [...call("c1"), ...call("c2")])];
  const plan = planAny(msgs, [], closed);
  expect(plan.byKey.get("a:0")!.hidden!.size).toBe(4);
  expect(plan.live!.revealed).toEqual({ msg: msgs[1] as AssistantMsg, block: 2 });
  expect(plan.live!.summary).toBe("1 tool call");
  // Once the next step streams, it is what shows.
  const streaming = planAny(msgs, [{ type: "tool_call", toolCallId: "c3", toolName: "bash", input: {}, summary: "run c3" }], closed);
  expect(streaming.live!.revealed).toBeNull();
  expect(streaming.live!.hidden!.has(0)).toBe(false);
});

// ── A message delivered into the running turn (TUI c0ea731e, planHistory) ──

import { emptyTranscript, type TranscriptState } from "../src/state/transcript/model";
import { reduceTranscript, type TranscriptInput } from "../src/state/transcript/reducer";
import type { Event } from "../src/daemon/types";

const C = "c";
const RUN = 1_000;
const bash = (id: string, command: string) => ({ type: "tool_call", toolCallId: id, toolName: "bash", input: { command }, summary: command });
const ok = (id: string) => ({ type: "tool_result", toolCallId: id, toolName: "bash", output: "ok", isError: false });

/** A conversation streaming a run its prompt started at RUN. */
function liveRun(provider: "anthropic" | "openai" = "anthropic") {
  let state: TranscriptState = emptyTranscript(C);
  const send = (event: object) => { state = reduceTranscript(state, { convId: C, ...event } as TranscriptInput); };
  send({ type: "conversation_loaded", provider, model: "m", effort: "low", fastMode: false, entries: [], contextTokens: 1, toolOutputsIncluded: false, historyStartIndex: 0, historyTotalEntries: 0, hasOlderHistory: false });
  send({ type: "local_send", text: "run the checks", startedAt: RUN, model: "m" });
  send({ type: "streaming_started", provider, model: "m", startedAt: RUN, snapshotKind: "start" } as Event);
  return { get state() { return state; }, send };
}

/** What the transcript shows: user text, visible blocks, then the live row: "Working · summary", its step, its open blocks. */
function frame(state: TranscriptState, style: FoldStyle = "rows"): string[] {
  const live = state.pending ? state.pending.blocks : null;
  const plan = planAny(state.tail.length ? [...state.messages, ...state.tail] : state.messages, live, closed, style, true, state.pending?.metadata.startedAt);
  const label = (b: Block) => b.type === "tool_call" ? `bash ${b.summary}` : b.type === "text" ? b.text : null;
  const rows: string[] = [];
  for (const m of state.messages) {
    if (m.kind === "user") {
      if (plan.merged.get(m.key) && !plan.merged.get(m.key)!.open) continue;
      rows.push(m.text);
      continue;
    }
    if (m.kind !== "assistant") continue;
    const fold = plan.byKey.get(m.key);
    if (fold?.summary) rows.push(`[${fold.summary}]`);
    m.blocks.forEach((b, i) => { if (!fold?.hidden?.has(i) && label(b)) rows.push(label(b)!); });
  }
  if (state.pending && plan.live) {
    rows.push(`* Working${plan.live.summary ? ` · ${plan.live.summary}` : ""}`);
    const rev = plan.live.revealed;
    if (rev) rows.push(label(rev.msg.blocks[rev.block]!)!);
    state.pending.blocks.forEach((b, i) => { if (!plan.live!.hidden?.has(i) && label(b)) rows.push(label(b)!); });
  }
  return rows;
}

const typed = (text: string, startedAt: number, queueId: string) => ({ type: "user_message", text, startedAt, queueId });

test("an owner's next-turn message (Claude): the last command stays under Working until the next one starts, on every frame", () => {
  const r = liveRun();
  r.send(bash("t1", "uptime")); r.send(ok("t1"));
  r.send(bash("t2", "df -h")); r.send(ok("t2"));
  const working = ["* Working · 1 tool call", "bash df -h"];
  expect(frame(r.state)).toEqual(["run the checks", ...working]);
  r.send(typed("also check memory", 5_000, "q1"));
  expect(frame(r.state)).toEqual(["run the checks", "also check memory", ...working]);
  r.send({ type: "block_start", blockType: "thinking" });
  r.send({ type: "thinking_chunk", text: "Memory next." });
  expect(frame(r.state)).toEqual(["run the checks", "also check memory", ...working]);
  r.send({ type: "tokens_update", tokens: 40 });
  expect(frame(r.state)).toEqual(["run the checks", "also check memory", ...working]);
  r.send(bash("t3", "free -m"));
  expect(frame(r.state)).toEqual(["run the checks", "also check memory", "* Working · 2 tool calls", "bash free -m"]);
  r.send(ok("t3"));
  expect(frame(r.state)).toEqual(["run the checks", "also check memory", "* Working · 2 tool calls", "bash free -m"]);
  r.send({ type: "text_chunk", text: "Memory is fine." });
  expect(frame(r.state)).toEqual(["run the checks", "also check memory", "* Working · 3 tool calls", "Memory is fine."]);
  r.send({ type: "message_complete", endedAt: 9_000, tokens: 40, blocks: [bash("t1", "uptime"), ok("t1"), bash("t2", "df -h"), ok("t2"), { type: "thinking", text: "Memory next." }, bash("t3", "free -m"), ok("t3"), { type: "text", text: "Memory is fine." }] });
  r.send({ type: "streaming_stopped" });
  // The turn ended: its work folds as usual, each turn on its own.
  expect(frame(r.state)).toEqual(["run the checks", "[2 tool calls]", "also check memory", "[1 tool call]", "Memory is fine."]);
});

test("steering now (other providers): mid-thought the command stays; mid-text the text stays in view above the message", () => {
  const thinking = liveRun("openai");
  thinking.send(bash("t1", "uptime")); thinking.send(ok("t1"));
  thinking.send({ type: "thinking_chunk", text: "Disk next." });
  expect(frame(thinking.state)).toEqual(["run the checks", "* Working", "bash uptime"]);
  thinking.send(typed("check memory instead", 5_000, "s1"));
  expect(frame(thinking.state)).toEqual(["run the checks", "check memory instead", "* Working", "bash uptime"]);
  thinking.send(bash("t2", "free -m"));
  expect(frame(thinking.state)).toEqual(["run the checks", "check memory instead", "* Working · 1 tool call", "bash free -m"]);

  const text = liveRun("openai");
  text.send(bash("t1", "uptime")); text.send(ok("t1"));
  text.send({ type: "text_chunk", text: "Now checking disk" });
  expect(frame(text.state)).toEqual(["run the checks", "* Working · 1 tool call", "Now checking disk"]);
  // The text before the message is a reply, already in view: it is not repeated under Working.
  text.send(typed("check memory instead", 5_000, "s2"));
  expect(frame(text.state)).toEqual(["run the checks", "Now checking disk", "check memory instead", "* Working · 1 tool call"]);
});

test("a notification delivered mid-turn: no row of its own, its label leads the Working row, the command stays", () => {
  const r = liveRun();
  r.send(bash("t1", "git push")); r.send(ok("t1"));
  r.send({ type: "user_message", text: "[notification] Subagent completed: exo:1", startedAt: 5_000, queueId: "n1", automation: { kind: "subagent_completion" } });
  expect(frame(r.state)).toEqual(["run the checks", "* Working · Subagent completion", "bash git push"]);
  r.send(typed("and the tags", 6_000, "q1"));
  expect(frame(r.state)).toEqual(["run the checks", "and the tags", "* Working · Subagent completion", "bash git push"]);
  r.send(bash("t2", "git push --tags"));
  expect(frame(r.state)).toEqual(["run the checks", "and the tags", "* Working · Subagent completion · 1 tool call", "bash git push --tags"]);
});

test("a client joining after the message went in shows the same rows", () => {
  const msgs: Msg[] = [
    { kind: "user", key: "u:1", text: "run the checks", metadata: { startedAt: RUN, endedAt: RUN, model: "m", tokens: 0 } },
    ai("a:1", [...call("t1"), ...call("t2")]),
    { kind: "user", key: "u:2", text: "also check memory", metadata: { startedAt: 5_000, endedAt: 5_000, model: "m", tokens: 0, queueEntryId: "q1" } },
  ];
  const plan = planAny(msgs, [], closed, "rows", true, RUN);
  expect(plan.live!.summary).toBe("1 tool call");
  expect(plan.live!.revealed).toEqual({ msg: msgs[1] as AssistantMsg, block: 2 });
  expect(plan.byKey.get("a:1")!.summary).toBeNull();
});

test("a message-end handoff starts a new run: the last turn's command does not carry over", () => {
  const msgs: Msg[] = [
    { kind: "user", key: "u:1", text: "run the checks", metadata: { startedAt: RUN, endedAt: RUN, model: "m", tokens: 0 } },
    ai("a:1", [...call("t1")]),
    notice("s:1", "✗ Interrupted"),
    { kind: "user", key: "u:2", text: "next one", metadata: { startedAt: 5_000, endedAt: 5_000, model: "m", tokens: 0, queueEntryId: "m1" } },
  ];
  // The handoff's run carries its own start (5_000), so the prompt is not "delivered into" it.
  const plan = planAny(msgs, [], closed, "rows", true, 5_000);
  expect(plan.live).toMatchObject({ summary: null, revealed: null });
  expect(plan.byKey.get("a:1")!.summary).toBe("1 tool call");
});

test("a notification delivered after a typed message: the command still stays under Working", () => {
  const r = liveRun();
  r.send(bash("t1", "uptime")); r.send(ok("t1"));
  r.send(typed("also check memory", 5_000, "q1"));
  r.send({ type: "user_message", text: "[notification] Subagent completed: exo:1", startedAt: 6_000, queueId: "n1", automation: { kind: "subagent_completion" } });
  expect(frame(r.state)).toEqual(["run the checks", "also check memory", "* Working · Subagent completion", "bash uptime"]);
});

test("only the owner's own words get their bubble; another conversation's prompt is automated, from its sender", () => {
  const titles = new Map([["gap354", "You are GAP354, a research agent"]]);
  const title = (id: string) => titles.get(id);
  const relay = "[notification] Discord/paramount · DM\nYeyito [ch:1]\n\n→ Yeyito <@3> [owner]:\nfix it\n[msg:5]";
  expect(userBubble(user("u:1", "typed"), title)).toEqual({ automated: false, label: null });
  expect(userBubble(user("u:2", relay, { kind: "external_notification" }), title)).toEqual({ automated: false, label: "via Discord/paramount | DM" });
  expect(userBubble(user("u:3", "[GAP354 → manager] done", { kind: "exo_send", sourceId: "gap354" }), title))
    .toEqual({ automated: true, label: "⚙ Exo delegation · from You are GAP354, a research agent" });
  expect(userBubble(user("u:4", "by id", { kind: "exo_send", sourceId: "1791667824123-k14mhj" }), title))
    .toEqual({ automated: true, label: "⚙ Exo delegation · from 1791667824123-k14mhj" });
  expect(userBubble(user("u:5", "no id", { kind: "exo_send" }), title)).toEqual({ automated: true, label: "⚙ Exo delegation · from another conversation" });
  expect(userBubble(user("u:6", "quoting\n→ Yeyito <@3> [owner]:\nhi", { kind: "exo_send", sourceId: "gap354" }), title).automated).toBe(true);
  expect(userBubble(user("u:7", "wake", { kind: "chrono_wake" }), title)).toEqual({ automated: true, label: "⚙ Chrono" });
});

test("gutter: images the attach tool added stay in view when a message went into the turn after them", () => {
  const ref = { id: "e".repeat(64), mediaType: "image/png" as const, width: 400, height: 200, sizeBytes: 5000 };
  const attach: Block[] = [
    { type: "tool_call", toolCallId: "i", toolName: "attach", input: {}, summary: "a.png" },
    { type: "tool_result", toolCallId: "i", toolName: "attach", output: "Attached 1 image", isError: false, images: [ref] },
  ];
  const midRun = (key: string, t: string): UserMsg => ({ kind: "user", key, text: t, metadata: { startedAt: 5_000, endedAt: 5_000, model: "m", tokens: 0, queueEntryId: "q1" } });
  const note = (key: string) => user(key, `[notification] Subagent completed: exo:${key}`, { kind: "subagent_completion" });
  for (const mid of [midRun("u:1", "also the old one"), note("u:1")]) {
    const msgs: Msg[] = [user("u:0", "compare the two"), ai("a:0", [...call("c"), ...attach]), mid, ai("a:1", [...call("d"), text("B is better.")])];
    const plan = planAny(msgs, null, closed);
    // The part before the message keeps its row (its images), like the TUI and Ctrl+O.
    expect(plan.gutter.get("a:0")?.role ?? "shown").not.toBe("hidden");
    expect(plan.gutter.get("a:1")?.role ?? "shown").not.toBe("hidden");
  }
  // A turn that only attached them keeps them before the next prompt too.
  const only: Msg[] = [user("u:0", "send the chart"), ai("a:0", attach), user("u:1", "thanks"), ai("a:1", [text("Sure.")])];
  expect(planAny(only, null, closed).gutter.get("a:0")?.role ?? "shown").not.toBe("hidden");
});

test("a top-level conversation's own subagents' messages fold like notifications; a subagent's parent's prompts never do", () => {
  const conversations = new Map([
    ["wren", { id: "wren" }],
    ["timeline", { id: "timeline", parentConversationId: "wren" }],
    ["stranger", { id: "stranger" }],
  ]);
  const own = ownSubagentIds("wren", conversations)!;
  expect([...own]).toEqual(["timeline"]);
  expect(ownSubagentIds("timeline", conversations)).toBeNull();
  expect(ownSubagentIds("missing", conversations)).toBeNull();
  const ownSubagent = (id: string) => own.has(id);
  const up = user("u:2", "FYI: the feed API changed.", { kind: "exo_send", sourceId: "timeline" });
  const stranger = user("u:3", "Heads up.", { kind: "exo_send", sourceId: "stranger" });
  expect(notificationLabel(up, ownSubagent)).toBe("Exo delegation");
  expect(notificationLabel(up)).toBeNull();
  expect(notificationLabel(stranger, ownSubagent)).toBeNull();
  // Gutter style: the message folds away with the turn it led, the reply carries the mark.
  const msgs: Msg[] = [user("u:1", "build it"), ai("a:1", [text("Delegated.")]), up, ai("a:2", [...call("c1"), text("Noted.")])];
  const plan = planAny(msgs, null, closed, "gutter", true, undefined, ownSubagent);
  expect(plan.gutter.get("u:2")?.role).toBe("hidden");
  expect(plan.gutter.get("a:2")?.role).toBe("host");
  expect(planAny(msgs, null, closed, "gutter", true).gutter.get("u:2")).toBeUndefined();
  // Live: it leads the working row like a notification.
  const live = planAny([...msgs.slice(0, 3)], [...call("c2"), ...call("c3")], closed, "gutter", true, undefined, ownSubagent);
  expect(live.live!.summary).toBe("Exo delegation · 1 tool call");
});

test("shown in full, a notification is the automated bubble with why it is there and who sent it", () => {
  const title = (id: string) => (id === "timeline" ? "You are the timeline feature agent" : undefined);
  const bubble = (m: UserMsg, label: string) => notificationBubble(m.text, m.automation, label, title);
  expect(bubble(user("n:1", "[notification] Subagent stopped: exo:timeline", { kind: "subagent_completion", sourceId: "timeline" }), "Subagent completion"))
    .toEqual({ automated: true, label: "⚙ Subagent completion · from You are the timeline feature agent" });
  expect(bubble(user("n:2", "FYI", { kind: "exo_send", sourceId: "timeline" }), "Exo delegation").label).toBe("⚙ Exo delegation · from You are the timeline feature agent");
  expect(bubble(user("n:3", "[notification] Discord/paramount · DM\nFede [ch:1]\n\n→ Fede <@4>:\nhey", { kind: "external_notification" }), "Notification").label).toBe("⚙ Notification · from Discord/paramount · DM");
  expect(bubble(user("n:4", "Process the latest subscription event.", { kind: "external_notification" }), "Notification").label).toBe("⚙ Notification");
  expect(bubble(user("n:5", "[chrono wake: chrono:abc] check", { kind: "chrono_wake", sourceId: "chrono:abc" }), "Chrono").label).toBe("⚙ Chrono");
  expect(bubble(user("n:6", "[notification] Subagent completed: exo:old"), "Notification").label).toBe("⚙ Notification");
});

// ── Gutter look (the default) while a turn runs: never a bare marker where the live turn's work is ──

/**
 * What the default (gutter) look shows, as Transcript renders it: "|" for a marker line (folded
 * work nothing answered), "|text" for a reply carrying the marker, then the tail notices and the
 * live row.
 */
function gutterFrame(state: TranscriptState, isOpen: (key: string) => boolean = closed): string[] {
  const all = state.tail.length ? [...state.messages, ...state.tail] : state.messages;
  const plan = planAny(all, state.pending ? state.pending.blocks : null, isOpen, "gutter", true, state.pending?.metadata.startedAt);
  const label = (b: Block) => b.type === "tool_call" ? `bash ${b.summary}` : b.type === "text" ? b.text : null;
  const rows: string[] = [];
  for (const m of all) {
    const g = plan.gutter.get(m.key);
    if (g && !g.open && g.role === "hidden") continue;
    if (g && !g.open && g.role === "line") { rows.push("|"); continue; }
    const merged = plan.merged.get(m.key);
    if (merged && !merged.open) continue;
    if (m.kind === "user") { rows.push(m.text); continue; }
    if (m.kind === "system") { rows.push(m.text); continue; }
    if (m.kind !== "assistant") continue;
    const fold = plan.byKey.get(m.key);
    let mark = g?.role === "host" ? "|" : "";
    m.blocks.forEach((b, i) => { if (!fold?.hidden?.has(i) && label(b)) { rows.push(mark + label(b)!); mark = ""; } });
  }
  if (state.pending && plan.live) {
    rows.push(`* Working${plan.live.summary ? ` · ${plan.live.summary}` : ""}`);
    const rev = plan.live.revealed;
    if (rev) rows.push(label(rev.msg.blocks[rev.block]!)!);
    state.pending.blocks.forEach((b, i) => { if (!plan.live!.hidden?.has(i) && label(b)) rows.push(label(b)!); });
  }
  return rows;
}

test("gutter: an owner's next-turn message leaves no marker; the last command stays under Working (owner report Nov 24)", () => {
  const r = liveRun();
  r.send(bash("t1", "uptime")); r.send(ok("t1"));
  r.send(bash("t2", "df -h")); r.send(ok("t2"));
  const working = ["* Working · 1 tool call", "bash df -h"];
  expect(gutterFrame(r.state)).toEqual(["run the checks", ...working]);
  r.send(typed("also check memory", 5_000, "q1"));
  // Was: "run the checks", "|", "also check memory", … (a "nothing answered" marker over the live turn's own work).
  expect(gutterFrame(r.state)).toEqual(["run the checks", "also check memory", ...working]);
  r.send({ type: "streaming_started", provider: "anthropic", model: "m", startedAt: RUN } as Event);
  r.send({ type: "block_start", blockType: "thinking" });
  r.send({ type: "thinking_chunk", text: "Memory next." });
  expect(gutterFrame(r.state)).toEqual(["run the checks", "also check memory", ...working]);
  r.send(bash("t3", "free -m"));
  expect(gutterFrame(r.state)).toEqual(["run the checks", "also check memory", "* Working · 2 tool calls", "bash free -m"]);
  r.send(ok("t3"));
  r.send({ type: "text_chunk", text: "Memory is fine." });
  expect(gutterFrame(r.state)).toEqual(["run the checks", "also check memory", "* Working · 3 tool calls", "Memory is fine."]);
  r.send({ type: "message_complete", endedAt: 9_000, tokens: 40, blocks: [bash("t1", "uptime"), ok("t1"), bash("t2", "df -h"), ok("t2"), { type: "thinking", text: "Memory next." }, bash("t3", "free -m"), ok("t3"), { type: "text", text: "Memory is fine." }] });
  r.send({ type: "streaming_stopped" });
  // Finished, it reads as a plain chat: a prompt that got only tool calls leaves no trace (PAR-407, as in the TUI).
  expect(gutterFrame(r.state)).toEqual(["run the checks", "also check memory", "|Memory is fine."]);
});

test("gutter: opening the working row opens the work from before the delivered message too", () => {
  const r = liveRun();
  r.send(bash("t1", "uptime")); r.send(ok("t1"));
  r.send(bash("t2", "df -h")); r.send(ok("t2"));
  r.send(typed("also check memory", 5_000, "q1"));
  const plan = planAny(r.state.messages, r.state.pending!.blocks, () => false, "gutter", true, RUN);
  const turn = plan.live!.turn;
  const open = planAny(r.state.messages, r.state.pending!.blocks, (k) => k === turn, "gutter", true, RUN);
  const work = r.state.messages.find((m) => m.kind === "assistant")!;
  expect(plan.gutter.get(work.key)).toMatchObject({ group: turn, open: false, role: "hidden" });
  expect(open.gutter.get(work.key)).toMatchObject({ group: turn, open: true });
  expect(open.byKey.get(work.key)!.hidden).toBeNull();
  expect(open.live!.revealed).toBeNull();
});

test("gutter: steering mid-thought and mid-text, and a notification then a message: no marker over the live turn", () => {
  const thinking = liveRun("openai");
  thinking.send(bash("t1", "uptime")); thinking.send(ok("t1"));
  thinking.send({ type: "thinking_chunk", text: "Disk next." });
  thinking.send(typed("check memory instead", 5_000, "s1"));
  expect(gutterFrame(thinking.state)).toEqual(["run the checks", "check memory instead", "* Working", "bash uptime"]);

  const text = liveRun("openai");
  text.send(bash("t1", "uptime")); text.send(ok("t1"));
  text.send({ type: "text_chunk", text: "Now checking disk" });
  text.send(typed("check memory instead", 5_000, "s2"));
  // The text before the message is a reply in view: it carries the marker for the command before it.
  expect(gutterFrame(text.state)).toEqual(["run the checks", "|Now checking disk", "check memory instead", "* Working · 1 tool call"]);

  const note = liveRun();
  note.send(bash("t1", "git push")); note.send(ok("t1"));
  note.send({ type: "user_message", text: "[notification] Subagent completed: exo:1", startedAt: 5_000, queueId: "n1", automation: { kind: "subagent_completion" } });
  expect(gutterFrame(note.state)).toEqual(["run the checks", "* Working · Subagent completion", "bash git push"]);
  note.send(typed("and the tags", 6_000, "q1"));
  expect(gutterFrame(note.state)).toEqual(["run the checks", "and the tags", "* Working · Subagent completion", "bash git push"]);
});

test("gutter: a notice that comes in mid-stream keeps the live turn folded under Working", () => {
  const r = liveRun();
  r.send(bash("t1", "uptime")); r.send(ok("t1"));
  r.send(bash("t2", "df -h"));
  r.send({ type: "system_message", text: "Provider notice: slow responses", streamSeq: 3 });
  expect(r.state.tail.length).toBe(1);
  // Was: the whole live turn unfolded (every block in view), as if nothing were running.
  expect(gutterFrame(r.state)).toEqual(["run the checks", "Provider notice: slow responses", "* Working · 1 tool call", "bash df -h"]);
  r.send(typed("also check memory", 5_000, "q1"));
  expect(gutterFrame(r.state)).toEqual(["run the checks", "also check memory", "Provider notice: slow responses", "* Working · 1 tool call", "bash df -h"]);
});

test("gutter: a turn that ended before the next message (stop, message-end handoff) leaves no trace; the new turn shows Working", () => {
  const msgs: Msg[] = [
    { kind: "user", key: "u:1", text: "run the checks", metadata: { startedAt: RUN, endedAt: RUN, model: "m", tokens: 0 } },
    ai("a:1", [...call("t1")]),
    notice("s:1", "✗ Interrupted"),
    { kind: "user", key: "u:2", text: "next one", metadata: { startedAt: 5_000, endedAt: 5_000, model: "m", tokens: 0, queueEntryId: "m1" } },
  ];
  const plan = planAny(msgs, [], closed, "gutter", true, 5_000);
  expect(plan.gutter.get("a:1")).toMatchObject({ role: "hidden", open: false });
  expect([...plan.gutter.values()].some((g) => g.role === "line")).toBe(false);
  expect(plan.live).toMatchObject({ summary: null, revealed: null });
});

test("a cached copy saved mid-turn remembers its run until the daemon's load", async () => {
  const { TranscriptStore } = await import("../src/state/transcripts");
  const r = liveRun();
  r.send({ type: "local_send_accepted", startedAt: RUN });
  r.send(bash("t1", "uptime")); r.send(ok("t1"));
  r.send(typed("also check memory", 5_000, "q1"));
  const store = new TranscriptStore(C);
  (store as unknown as { state: { value: TranscriptState } }).state.value = r.state;
  const cached = store.toCache()!;
  expect(cached.state.pending).toBeNull();
  expect(cached.state.cachedRun).toEqual({ key: r.state.pending!.key, startedAt: RUN, model: "m" });
  let s = reduceTranscript(emptyTranscript(C), { convId: C, type: "hydrate_cache", state: cached.state } as TranscriptInput);
  // Shown from the cache as live (Transcript's cached working row): the same rows as the live view.
  const asLive = { ...s, pending: { key: s.cachedRun!.key, blocks: [], metadata: { startedAt: s.cachedRun!.startedAt, endedAt: null, model: "m", tokens: 0 }, blockOffset: 0, committed: [], hydrated: true } };
  expect(gutterFrame(asLive)).toEqual(["run the checks", "also check memory", "* Working", "bash uptime"]);
  expect(gutterFrame(asLive)).toEqual(gutterFrame(r.state));
  s = reduceTranscript(s, { convId: C, type: "conversation_loaded", provider: "anthropic", model: "m", effort: "low", fastMode: false, entries: [], contextTokens: 1, toolOutputsIncluded: false, historyStartIndex: 0, historyTotalEntries: 0, hasOlderHistory: false } as TranscriptInput);
  expect(s.cachedRun).toBeNull();
});
