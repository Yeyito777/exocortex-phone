/** PAR-412…PAR-417: the owner chat (TUI docs/owner-chat.md): chat fold, sent messages, views. */
import { describe, expect, test } from "bun:test";
import type { Block, Event, MessageMetadata, QueuedMessageInfo, UserMessageAutomation } from "../src/daemon/types";
import { emptyTranscript, type AssistantMsg, type Msg, type SystemMsg, type UserMsg } from "../src/state/transcript/model";
import { reduceTranscript } from "../src/state/transcript/reducer";
import { agentMessageFrom, isAgentMessage, notificationLabel, planChat } from "../src/ui/chat/fold";
import { takesReply } from "../src/state/chat-reply";
import { chatOrder, chatQueue, chatTimes, deliveredEntries, ownerSentAt, waitingMessage, type ChatSlot } from "../src/ui/chat/chat-order";
import { agentMessageLine, chatMetadataText, chatModelName, isTerminalNotice } from "../src/ui/chat/metadata";
import { currentView, flagsForView, toggleAllMessages, toggleToolOutput, toggleTurnWork, type ViewFlags } from "../src/state/view";

const C = "conv-1";
const owner = (key: string, text: string): UserMsg => ({ kind: "user", key, text, metadata: null });
const wake = (key: string, text: string): UserMsg => ({ kind: "user", key, text, metadata: null, automation: { kind: "chrono_wake" } });
const ai = (key: string, ownerReply?: boolean): AssistantMsg => ({
  kind: "assistant", key, blocks: [{ type: "text", text: key }],
  metadata: { startedAt: 1, endedAt: 2, model: "m", tokens: 1, ...(ownerReply !== undefined ? { ownerReply } : {}) } as MessageMetadata,
});
const sent = (key: string): SystemMsg => ({ kind: "system", key, text: "hi", metadata: { startedAt: 3, endedAt: 3, model: "m", tokens: 0, kind: "sent_message", sent: { route: "chat" } } as unknown as MessageMetadata });

describe("planChat", () => {
  test("quiet turns fold away with their unstamped run; his turns and sent messages stay", () => {
    const msgs: Msg[] = [
      owner("u:1", "how's it going?"), ai("a:1", true),
      wake("u:2", "wake: check mail"), ai("a:2"),
      wake("u:3", "notification"), ai("a:3"), sent("s:3"), ai("a:3b", false),
    ];
    const plan = planChat(msgs, false, true);
    expect([...plan.hidden].sort()).toEqual(["a:2", "a:3", "a:3b", "u:2", "u:3"]);
    expect(plan.live).toBeNull();
  });

  test("a live turn answering him is 'owner'; a live automated turn is 'quiet' and hidden", () => {
    const mine: Msg[] = [owner("u:1", "do it")];
    expect(planChat(mine, true, true).live).toBe("owner");
    const quiet: Msg[] = [owner("u:1", "hi"), ai("a:1", true), wake("u:2", "wake")];
    const plan = planChat(quiet, true, true);
    expect(plan.live).toBe("quiet");
    expect(plan.hidden.has("u:2")).toBe(true);
    expect(plan.hidden.has("u:1")).toBe(false);
  });

  test("an unanswered owner message (interrupted turn) keeps the next turn answering him", () => {
    const msgs: Msg[] = [owner("u:1", "hi"), ai("a:1"), wake("u:2", "wake")];
    expect(planChat(msgs, true, true).live).toBe("owner");
  });
});

describe("sent messages in the live stream", () => {
  const start: Event = { type: "streaming_started", convId: C, provider: "anthropic", model: "m", startedAt: 100, snapshotKind: "start" } as Event;
  const call: Event = { type: "tool_call", convId: C, toolCallId: "t1", toolName: "send_user_message", input: {}, summary: "send" } as Event;
  const result: Event = { type: "tool_result", convId: C, toolCallId: "t1", toolName: "send_user_message", output: "sent", isError: false } as Event;
  const message: Event = { type: "system_message", convId: C, text: "Your parcel arrived", metadata: { startedAt: 150, endedAt: 150, model: "m", tokens: 0, kind: "sent_message", sent: { route: "chat" } } } as unknown as Event;

  test("waits for its call's result, then sits right after it (where history puts it)", () => {
    let s = [start, { type: "text_chunk", convId: C, text: "checking" } as Event, call, message].reduce(reduceTranscript, emptyTranscript(C));
    expect(s.messages.some((m) => m.key === "s:150")).toBe(false);
    s = reduceTranscript(s, result);
    const at = s.messages.findIndex((m) => m.key === "s:150");
    expect(at).toBeGreaterThanOrEqual(0);
    expect(at).toBe(s.messages.length - 1);
    expect((s.messages[at] as SystemMsg).afterCall).toBeUndefined();
    // A repeat (replay) doesn't duplicate it.
    s = reduceTranscript(s, message);
    expect(s.messages.filter((m) => m.key === "s:150")).toHaveLength(1);
  });

  test("a prior result with a reused id does not split a newer send from its result", () => {
    const first = { ...call, toolName: "bash" } as Event;
    const earlier = { ...result, toolName: "bash", output: "earlier" } as Event;
    const before = [start, first, earlier, call, message].reduce(reduceTranscript, emptyTranscript(C));
    expect(before.tail).toMatchObject([{ key: "s:150", afterCall: "t1" }]);
    const after = reduceTranscript(before, result);
    expect(after.tail).toEqual([]);
    expect(after.messages).toMatchObject([
      { kind: "assistant", blocks: [{ type: "tool_call" }, { output: "earlier" }, { type: "tool_call" }, { output: "sent" }] },
      { kind: "system", key: "s:150" },
    ]);
    const late = [start, call, result, message].reduce(reduceTranscript, emptyTranscript(C));
    expect(late.tail).toEqual([]);
    expect(late.messages.at(-1)?.key).toBe("s:150");
  });

  test("with no call running it goes in at once", () => {
    const s = [start, message].reduce(reduceTranscript, emptyTranscript(C));
    expect(s.messages.at(-1)?.key).toBe("s:150");
  });

  test("message_complete carries ownerReply onto the turn's final message", () => {
    const blocks: Block[] = [{ type: "text", text: "done" }];
    const s = [start, { type: "text_chunk", convId: C, text: "done" } as Event,
      { type: "message_complete", convId: C, blocks, endedAt: 200, tokens: 3, ownerReply: true } as Event].reduce(reduceTranscript, emptyTranscript(C));
    expect((s.messages.at(-1) as AssistantMsg).metadata?.ownerReply).toBe(true);
  });
});

describe("views (TUI Ctrl+O / Ctrl+I / Ctrl+Shift+I)", () => {
  const chat: ViewFlags = { showAllMessages: false, showTurnWork: false, toolOutput: false };
  test("the layers", () => {
    expect(currentView(chat, true)).toBe("chat");
    expect(currentView(chat, false)).toBe("messages");
    expect(currentView(toggleAllMessages(chat, true)!, true)).toBe("messages");
    expect(toggleAllMessages(chat, false)).toBeNull();
    const work = toggleTurnWork(chat);
    expect(currentView(work, true)).toBe("work");
    const detail = toggleToolOutput(work);
    expect(currentView(detail, true)).toBe("detail");
    expect(currentView(toggleToolOutput(detail), true)).toBe("work");
    expect(toggleTurnWork(detail)).toEqual(chat);
    expect(toggleAllMessages(detail, true)).toEqual(chat);
  });
  test("menu picks keep where Work and Detail came from", () => {
    const fromMessages = flagsForView("work", flagsForView("messages", chat));
    expect(fromMessages).toEqual({ showAllMessages: true, showTurnWork: true, toolOutput: false });
    expect(flagsForView("chat", fromMessages)).toEqual(chat);
  });
});

test("chat rows name the model as the messages view does (TUI 7a8923b3)", () => {
  expect(chatModelName("claude-opus-5-5")).toBe("Opus-5.5");
  expect(chatModelName("deepseek-v4-pro")).toBe("DeepSeek V4 Pro");
  expect(chatModelName("gpt-6-astra")).toBe("GPT-6-Astra");
});

describe("chat view finish (FINISH.md)", () => {
  const TZ = "America/Toronto";
  const at = (iso: string) => Date.parse(iso);
  test("F3: Discord's dated divider (full date, never Today); the info line names the day", async () => {
    const { chatDayLabel, chatClock, formatClock, chatMetadataText } = await import("../src/ui/chat/metadata");
    const now = at("2026-12-10T15:00:00Z"); // Thursday Dec 10, 10:00am Toronto
    expect(chatDayLabel(at("2026-12-10T13:00:00Z"), TZ)).toBe("December 10, 2026");
    expect(chatDayLabel(at("2026-12-10T02:00:00Z"), TZ)).toBe("December 9, 2026"); // 9pm Toronto
    expect(chatDayLabel(at("2025-12-08T15:00:00Z"), TZ)).toBe("December 8, 2025");
    expect(chatClock(at("2026-12-10T13:00:00Z"), now, TZ)).toBe("8:00am");
    expect(chatClock(at("2026-12-10T02:12:00Z"), now, TZ)).toBe("Yesterday 9:12pm");
    expect(chatClock(at("2026-12-08T19:10:00Z"), now, TZ)).toBe("Tuesday 2:10pm");
    expect(chatClock(at("2026-12-04T19:10:00Z"), now, TZ)).toBe("Friday 2:10pm"); // 6 days ago
    expect(chatClock(at("2026-12-03T19:10:00Z"), now, TZ)).toBe("Dec 3 2:10pm"); // 7 days ago
    expect(chatClock(at("2025-12-08T19:10:00Z"), now, TZ)).toBe("Dec 8 2025 2:10pm");
    // Rolls over at midnight.
    expect(chatClock(at("2026-12-10T13:00:00Z"), at("2026-12-11T05:01:00Z"), TZ)).toBe("Yesterday 8:00am");
    expect(formatClock(at("2026-12-10T02:12:00Z"), TZ)).toBe("9:12pm");
    const meta = { startedAt: at("2026-12-10T02:00:00Z"), endedAt: at("2026-12-10T02:12:00Z"), model: "claude-opus-5-5", tokens: 1 } as MessageMetadata;
    expect(chatMetadataText(meta, { now, timeZone: TZ })).toBe("Opus-5.5 | 12m 0s | Yesterday 9:12pm");
  });
  test("message groups (Discord's): same side, <= 7:00 apart, same day; quotes start one; status rows and dividers end one", async () => {
    const { messageGroups } = await import("../src/ui/chat/groups");
    const t0 = at("2026-12-10T15:00:00Z"); // 10:00am Toronto
    const min = 60_000;
    const o = (key: string, m: number, quote = false) => ({ key, side: "owner" as const, at: t0 + m * min, quote });
    const a = (key: string, m: number, quote = false) => ({ key, side: "agent" as const, at: t0 + m * min, quote });
    const g = messageGroups([
      o("h1", 0), o("h2", 2), o("h3", 9), // 7:00 apart joins
      { key: "react", side: "skip" },
      a("s1", 10), a("s2", 11), a("r", 12),
      o("h4", 13), o("h5", 21), // 8 minutes: a new group
      o("q", 22, true), o("h6", 23), // a quote starts a group; the next joins it
      { key: "err", side: "break" }, o("h7", 24),
      { key: "relay", side: "break" }, o("h8", 25),
    ], TZ);
    const place = (k: string) => { const p = g.get(k)!; return `${p.first ? "F" : "-"}${p.last ? "L" : "-"}`; };
    expect(["h1", "h2", "h3"].map(place)).toEqual(["F-", "--", "-L"]);
    expect(["s1", "s2", "r"].map(place)).toEqual(["F-", "--", "-L"]);
    expect(["h4", "h5"].map(place)).toEqual(["FL", "FL"]);
    expect(["q", "h6"].map(place)).toEqual(["F-", "-L"]);
    expect(["h7", "h8"].map(place)).toEqual(["FL", "FL"]);
    expect(g.has("react")).toBe(false);
    // Across local midnight never joins, even a minute apart.
    const mid = at("2026-12-11T05:00:00Z"); // midnight Toronto
    const d = messageGroups([{ key: "x", side: "owner", at: mid - 30_000, quote: false }, { key: "y", side: "owner", at: mid + 30_000, quote: false }], TZ);
    expect([d.get("x")!.last, d.get("y")!.first]).toEqual([true, true]);
  });
  test("F21: a sent message whose push to his phone failed says so; one with no push route says nothing", async () => {
    const { chatMetadataText } = await import("../src/ui/chat/metadata");
    const m = { startedAt: at("2026-12-10T15:00:00Z"), endedAt: at("2026-12-10T15:00:00Z"), model: "deepseek-v4-pro", tokens: 0 } as MessageMetadata;
    const now = at("2026-12-10T15:05:00Z");
    expect(chatMetadataText(m, { now, timeZone: TZ, sent: { route: "chat", pushFailed: true, workStartedAt: null } })).toBe("DeepSeek V4 Pro | 10:00am | phone failed");
    expect(chatMetadataText(m, { now, timeZone: TZ, sent: { route: "chat", workStartedAt: null } })).toBe("DeepSeek V4 Pro | 10:00am");
    expect(chatMetadataText(m, { now, timeZone: TZ, sent: { route: "phone", workStartedAt: null } })).toBe("DeepSeek V4 Pro | 10:00am | phone");
    expect(chatMetadataText(m, { now, timeZone: TZ, sent: { route: "terminal", workStartedAt: null } })).toBe("DeepSeek V4 Pro | 10:00am");
  });
  test("F20: a WhatsApp /ai relay reads as his words, from the chat it was sent in", async () => {
    const { ownerRelay } = await import("../src/ui/chat/fold");
    const text = "[notification] WhatsApp · owner /ai\nMom [chat:5076@s.whatsapp.net]\n\n→ Owner <5071@s.whatsapp.net> [owner] ↳ [reply-to:ABC]:\n/ai tell her I land at 6:40pm on the 19th\n[msg:XYZ]";
    const relay = ownerRelay({ kind: "user", key: "u:wa", text, metadata: null, automation: { kind: "external_notification" } } as UserMsg);
    expect(relay).toEqual({ text: "tell her I land at 6:40pm on the 19th", source: "WhatsApp | Mom", replyTo: true });
    const dm = "[notification] Discord/paramount · DM\nYeyito [ch:1]\n\n→ Yeyito <@3> [owner]:\nping\n[msg:5]";
    expect(ownerRelay({ kind: "user", key: "u:dc", text: dm, metadata: null, automation: { kind: "external_notification" } } as UserMsg)).toEqual({ text: "ping", source: "Discord/paramount | DM", replyTo: false });
  });
  test("F14: the error that ended his turn is what the ping says; a stop, a reply or a sent message isn't one", async () => {
    const { lastErrorText } = await import("../src/state/ops/notify");
    const user = { type: "user", text: "book it" } as never;
    const err = { type: "system", text: "✗ DeepSeek API error (500): Internal server error (fake)" } as never;
    expect(lastErrorText([user, err])).toBe("✗ DeepSeek API error (500): Internal server error (fake)");
    expect(lastErrorText([user, { type: "system", text: "✗ Interrupted" } as never])).toBeNull();
    expect(lastErrorText([err, user])).toBeNull();
  });
});

describe("planChat: only his words, not the unanswered part of a run he joined (TUI 6530a953)", () => {
  const u = (key: string, text: string, startedAt: number, automation?: UserMsg["automation"]): UserMsg => ({ kind: "user", key, text, metadata: { startedAt } as MessageMetadata, ...(automation ? { automation } : {}) });
  const r = (key: string, startedAt: number, ownerReply?: boolean): AssistantMsg => ({
    kind: "assistant", key, blocks: [{ type: "text", text: key }],
    metadata: { startedAt, endedAt: startedAt + 1, model: "m", tokens: 1, ...(ownerReply !== undefined ? { ownerReply } : {}) } as MessageMetadata,
  });
  test("his message joining an automated turn shows alone: not its prompt, nor what it wrote before he came in", () => {
    const msgs: Msg[] = [u("u:hi", "hi", 500), r("a:hello", 600, true), u("u:del", "[mail sweep] 2 new messages", 2_000, { kind: "exo_send", sourceId: "other" }), r("a:checking", 2_000), u("u:copa", "also book the Copa flight", 5_000)];
    const done = planChat([...msgs, r("a:booked", 2_000, true)], false, true);
    expect(done.hidden.has("u:del")).toBe(true);
    expect(done.hidden.has("a:checking")).toBe(true);
    expect(done.hidden.has("u:copa")).toBe(false);
    expect(done.hidden.has("a:booked")).toBe(false);
    // The same while the run still goes.
    const live = planChat(msgs, true, true, 2_000);
    expect(live.hidden.has("u:del")).toBe(true);
    expect(live.hidden.has("a:checking")).toBe(true);
    expect(live.hidden.has("u:copa")).toBe(false);
    expect(live.live).toBe("owner");
  });
  test("a reply cut by his message mid-stream is not a reply", () => {
    const plan = planChat([u("u:1", "plan my day", 1_000), r("a:cut", 1_000), u("u:2", "and the gym?", 4_000), r("a:ans", 1_000, true)], false, true);
    expect(plan.hidden.has("a:cut")).toBe(true);
    expect(plan.hidden.has("u:1")).toBe(false);
    expect(plan.hidden.has("a:ans")).toBe(false);
  });
  test("a turn a restart cut off shows only the replay's answer; a stopped reply he followed stays", () => {
    const replayed = planChat([u("u:1", "what's on tomorrow?", 1_000), r("a:cut", 1_000), u("u:rs", "[daemon restarted]", 9_000, { kind: "daemon_restart" }), r("a:ans", 9_000, true)], false, true);
    expect(replayed.hidden.has("a:cut")).toBe(true);
    expect(replayed.hidden.has("u:rs")).toBe(true);
    expect(replayed.hidden.has("a:ans")).toBe(false);
    const stopped = planChat([u("u:1", "long answer please", 1_000), r("a:first", 1_000), u("u:2", "never mind, short", 9_000), r("a:short", 9_000, true)], false, true);
    expect(stopped.hidden.has("a:first")).toBe(false);
  });
});

describe("talking through tools (Exocortex 6716fe81, docs/owner-chat.md)", () => {
  const typed = (key: string, text: string, startedAt: number, messageId?: string): UserMsg => ({ kind: "user", key, text, metadata: { startedAt, ...(messageId ? { messageId } : {}) } as MessageMetadata });
  const reply = (key: string, startedAt: number, ownerReply?: boolean): AssistantMsg => ({
    kind: "assistant", key, blocks: [{ type: "text", text: key }],
    metadata: { startedAt, endedAt: startedAt + 1, model: "m", tokens: 1, ...(ownerReply !== undefined ? { ownerReply } : {}) } as MessageMetadata,
  });
  const reaction = (key: string, emoji: string, id: string, at: number): SystemMsg => ({ kind: "system", key, text: `reacted ${emoji}`, metadata: { startedAt: at + 5, endedAt: at + 5, model: "m", tokens: 0, kind: "reaction", reaction: { emoji, target: { id, author: "owner", excerpt: "x", at } } } as unknown as MessageMetadata });

  test("his message in a turn stamped ownerReply:false still shows; the work log folds", async () => {
    const plan = planChat([typed("u:1", "book it", 1_000, "k3f9a"), reply("a:log", 1_000, false)], false, true);
    expect(plan.hidden.has("u:1")).toBe(false);
    expect(plan.hidden.has("a:log")).toBe(true);
  });
  test("his relayed Discord/WhatsApp message is a notification: it folds out of Chat", () => {
    const relay: UserMsg = { kind: "user", key: "u:r", text: "[notification] Discord/paramount · DM\nYeyito [ch:1]\n\n→ Yeyito <@3> [owner]:\nping\n[msg:5]", metadata: { startedAt: 1 } as MessageMetadata, automation: { kind: "external_notification" } };
    expect(planChat([relay, reply("a:r", 1, false)], false, true).hidden.has("u:r")).toBe(true);
  });
  test("a reaction is a chip under the message with its id, the newest wins; never a row", async () => {
    const { chatReactions, isReaction, reactionFor } = await import("../src/ui/chat/fold");
    const his = typed("u:1", "book it", 1_000, "k3f9a");
    const live = typed("u:2", "and the hotel", 2_000);
    const msgs: Msg[] = [his, reaction("s:1", "👍", "k3f9a", 1_000), live, reaction("s:2", "👀", "zzzzz", 2_000), reaction("s:3", "❤️", "k3f9a", 1_000)];
    const r = chatReactions(msgs);
    expect(reactionFor(his, r)).toBe("❤️");
    // His message that came in live has no id yet: matched by its time.
    expect(reactionFor(live, r)).toBe("👀");
    // Its entry leaves no row in any view (Transcript buildRows hides every reaction).
    expect(isReaction(msgs[1]!)).toBe(true);
  });
  test("a reply's quote is one plain line", async () => {
    const { plainExcerpt } = await import("../src/ui/chat/sent");
    expect(plainExcerpt("**Book** the `Copa` flight\n- 19th\n[link](http://x)")).toBe("Book the Copa flight 19th link");
  });
  test("quoted documents with long blank sections and incomplete links still make one plain line", async () => {
    const { plainExcerpt } = await import("../src/state/chat-reply");
    const broken = "[".repeat(32_000);
    const incomplete = "[source](".repeat(4_000);
    expect(plainExcerpt("Before" + "\n ".repeat(16_000) + "next\n# [heading](url)\n" + broken)).toBe("Before next heading " + broken);
    expect(plainExcerpt("![map](one)\r\n - [**next**](two)\n" + incomplete)).toBe("map next " + incomplete);
    expect(plainExcerpt("[a[b](x) [unchanged] ![photo](y)\u2028 > more")).toBe("a[b [unchanged] photo more");
  });
  test("Working and a reply's time count from his oldest unanswered message (ee0e0af3)", async () => {
    const { chatTurnMetadata } = await import("../src/ui/chat/fold");
    // A quiet turn he joined at 5000 counts from his message, not its own start.
    const msgs: Msg[] = [typed("u:0", "hi", 100), reply("a:0", 100, false), { ...wake("u:w", "[chrono]"), metadata: { startedAt: 1_000 } as MessageMetadata }, typed("u:1", "where are we", 5_000)];
    expect(chatTurnMetadata(msgs, msgs.length, { startedAt: 1_000, endedAt: 9_000, model: "m", tokens: 1 } as MessageMetadata).startedAt).toBe(5_000);
    // His message waited in the queue: the turn's own later start.
    expect(chatTurnMetadata([typed("u:1", "x", 5_000)], 1, { startedAt: 7_000, endedAt: 9_000, model: "m", tokens: 1 } as MessageMetadata).startedAt).toBe(5_000);
    expect(chatTurnMetadata([typed("u:1", "x", 7_000)], 1, { startedAt: 7_000, endedAt: 9_000, model: "m", tokens: 1 } as MessageMetadata).startedAt).toBe(7_000);
  });
  test("his live message carries its chat id (user_message.messageId), so a reaction finds it at once", () => {
    const fresh = reduceTranscript(emptyTranscript(C), { type: "user_message", convId: C, text: "book it", startedAt: 1_000, messageId: "k3f9a" } as Event);
    expect((fresh.messages.at(-1) as UserMsg).metadata?.messageId).toBe("k3f9a");
    // His optimistic bubble gets the id when the daemon echoes it.
    const opt = reduceTranscript(emptyTranscript(C), { type: "local_send", text: "and the hotel", startedAt: 2_000 });
    const confirmed = reduceTranscript(opt, { type: "user_message", convId: C, text: "and the hotel", startedAt: 2_000, messageId: "zz9aa" } as Event);
    const users = confirmed.messages.filter((m) => m.kind === "user") as UserMsg[];
    expect(users).toHaveLength(1);
    expect(users[0]!.metadata?.messageId).toBe("zz9aa");
    expect(users[0]!.optimistic).toBeUndefined();
  });
  test("a reaction made mid-turn keeps its metadata (a chip at once), not a raw notice", () => {
    let st = reduceTranscript(emptyTranscript(C), { type: "user_message", convId: C, text: "thanks", startedAt: 1_000, messageId: "k3f9a" } as Event);
    st = reduceTranscript(st, { type: "streaming_started", convId: C, model: "m", startedAt: 1_100 } as Event);
    st = reduceTranscript(st, { type: "system_message", convId: C, text: "reacted 👍 to \"thanks\"", metadata: { startedAt: 1_200, endedAt: 1_200, model: "m", tokens: 0, kind: "reaction", reaction: { emoji: "👍", target: { id: "k3f9a", author: "owner", excerpt: "thanks", at: 1_000 } } } } as unknown as Event);
    const r = st.messages.find((m) => m.kind === "system") as SystemMsg;
    expect(r.metadata?.kind).toBe("reaction");
    expect(st.pending).not.toBeNull();
  });
  test("outside the chat view a failed push reads `· phone failed`", async () => {
    const { sentMessageLine } = await import("../src/ui/chat/metadata");
    const meta = { startedAt: Date.now(), endedAt: Date.now(), model: "m", tokens: 0, kind: "sent_message", sent: { route: "chat", pushFailed: true } } as unknown as MessageMetadata;
    expect(sentMessageLine(meta, Date.now())).toMatch(/^↗ .+ · phone failed$/);
  });
});

describe("his replies (Exocortex aea60a80, docs/owner-chat.md \"His replies\")", () => {
  const his = (key: string, text: string, startedAt: number, messageId?: string, optimistic = false): UserMsg => ({ kind: "user", key, text, metadata: { startedAt, ...(messageId ? { messageId } : {}) } as MessageMetadata, ...(optimistic ? { optimistic: true } : {}) });
  const sentMsg = (key: string, text: string, id?: string): SystemMsg => ({ kind: "system", key, text, metadata: { startedAt: 3_000, endedAt: 3_000, model: "m", tokens: 0, kind: "sent_message", sent: { route: "terminal", ...(id ? { id } : {}) } } as unknown as MessageMetadata });
  test("his typed message with an id and the agent's sent message take a reply; quiet work, old messages and notices don't", async () => {
    const { takesReply, chatQuoteOf } = await import("../src/state/chat-reply");
    expect(chatQuoteOf(his("u:1", "**book** it\nnow", 1_000, "k3f9a"))).toEqual({ id: "k3f9a", author: "owner", excerpt: "book it now", at: 1_000 });
    expect(chatQuoteOf(sentMsg("s:1", "Chapters 3 and 4.", "s7k2q"))).toEqual({ id: "s7k2q", author: "agent", excerpt: "Chapters 3 and 4.", at: 3_000 });
    // Pending (no id yet): takes the gesture, answers "isn't sent yet".
    expect(takesReply(his("u:2", "pending", 2_000, undefined, true))).toBe(true);
    expect(chatQuoteOf(his("u:2", "pending", 2_000, undefined, true))).toBeNull();
    expect(takesReply(his("u:3", "from before ids", 500))).toBe(false);
    expect(takesReply(sentMsg("s:2", "no id"))).toBe(false);
    expect(takesReply(wake("u:w", "[chrono] wake"))).toBe(false);
    expect(takesReply(ai("a:1", false))).toBe(false);
  });
  test("a quote never ends halfway through an emoji at the excerpt limit", async () => {
    const { chatQuoteOf } = await import("../src/state/chat-reply");
    const prefix = "a".repeat(199);
    expect(chatQuoteOf(his("u:1", prefix + "📎 file", 1000, "k3f9a"))?.excerpt).toBe(prefix);
    expect(chatQuoteOf(sentMsg("s:1", prefix + "📎 file", "s7k2q"))?.excerpt).toBe(prefix);
    const fits = "a".repeat(198) + "📎";
    expect(chatQuoteOf(sentMsg("s:2", fits + " file", "s7k2q"))?.excerpt).toBe(fits);
  });
  test("a photo-only message and an attachment-only send can be quoted before reload", async () => {
    const { chatQuoteOf } = await import("../src/state/chat-reply");
    const image = { mediaType: "image/png" as const, base64: "", imageId: "img", sizeBytes: 42 };
    const photo = { ...his("u:1", "", 1000, "k3f9a"), images: [image] };
    expect(chatQuoteOf(photo)?.excerpt).toBe("(image)");
    expect(chatQuoteOf(sentMsg("s:1", "", "s7k2q"))?.excerpt).toBe("(attachment)");
    expect(chatQuoteOf({ ...photo, text: "caption" })?.excerpt).toBe("caption");
  });
  test("a queued reply's bubble finds its quote by the id", async () => {
    const { quoteFor } = await import("../src/state/chat-reply");
    expect(quoteFor([his("u:1", "hi", 1_000, "k3f9a"), sentMsg("s:1", "Chapters 3 and 4.", "s7k2q")], "s7k2q")?.author).toBe("agent");
    expect(quoteFor([], "zzzzz")).toBeNull();
  });
  test("his reply carries its quote on the optimistic bubble, and keeps it after the echo", () => {
    const quote = { id: "s7k2q", author: "agent" as const, excerpt: "Chapters 3 and 4.", at: 3_000 };
    const opt = reduceTranscript(emptyTranscript(C), { type: "local_send", text: "and 5?", startedAt: 4_000, replyTo: quote });
    expect((opt.messages.at(-1) as UserMsg).metadata?.replyTo).toEqual(quote);
    const echoed = reduceTranscript(opt, { type: "user_message", convId: C, text: "and 5?", startedAt: 4_000, messageId: "m2x9p", replyTo: quote } as Event);
    const users = echoed.messages.filter((m) => m.kind === "user") as UserMsg[];
    expect(users).toHaveLength(1);
    expect(users[0]!.metadata?.replyTo).toEqual(quote);
    expect(users[0]!.metadata?.messageId).toBe("m2x9p");
  });
});

describe("relays above old replies (TUI c94b2481)", () => {
  const relayText = "[notification] WhatsApp · owner /ai\nMom [chat:5071@s.whatsapp.net]\n\n→ Owner <5079@s.whatsapp.net> [owner]:\n/ai tell her 6:40\n[msg:XYZ]";
  const relay = (key: string): UserMsg => ({ kind: "user", key, text: relayText, metadata: { startedAt: 1 } as MessageMetadata, automation: { kind: "external_notification" } });
  test("an old reply stamped his reply shows under the relayed message it answered", () => {
    expect(planChat([relay("u:r"), ai("a:r", true)], false, true).hidden.has("u:r")).toBe(false);
  });
  test("a relay answered where it came from (stamped quiet) folds away, and so does one in the live turn", () => {
    expect(planChat([relay("u:r"), ai("a:r", false)], false, true).hidden.has("u:r")).toBe(true);
    expect(planChat([owner("u:1", "hi"), ai("a:1", true), relay("u:r")], true, true).hidden.has("u:r")).toBe(true);
  });
});

describe("agents' messages (Exocortex 529a1c6c, docs/delegation-models.md \"Display\")", () => {
  const toParent = (key: string, text: string): SystemMsg => ({ kind: "system", key, text, color: "muted", metadata: { startedAt: 5, endedAt: 5, model: "claude-opus-5-5", tokens: 0, kind: "agent_message", agentMessage: { to: "parent-1", relation: "parent" } } as unknown as MessageMetadata });
  const report = (key: string, text: string): UserMsg => ({ kind: "user", key, text, metadata: null, automation: { kind: "exo_send", sourceId: "child-1" } });

  test("the child's message to its parent stays in the chat inside quiet work, and is no error or reply to him", () => {
    const msgs: Msg[] = [wake("u:1", "wake: build it"), ai("a:1"), toParent("s:1", "✗ build failed, fixing"), ai("a:2", false)];
    const plan = planChat(msgs, false, true);
    expect(plan.hidden.has("s:1")).toBe(false);
    expect([...plan.hidden].sort()).toEqual(["a:1", "a:2", "u:1"]);
    expect(isAgentMessage(msgs[2]!)).toBe(true);
    expect(isTerminalNotice(msgs[2]!)).toBe(false);
    expect(takesReply(msgs[2]!)).toBe(false);
  });

  test("its info line leads with `→ <parent>`; outside the chat `→ <parent> | <clock>`", () => {
    const meta = toParent("s:1", "done").metadata!;
    expect(chatMetadataText(meta, { now: 5, sent: { workStartedAt: 1 }, to: "Paramount" }).startsWith("→ Paramount | ")).toBe(true);
    expect(agentMessageLine(meta, "Paramount", 5)).toMatch(/^→ Paramount \| \S/);
    expect(agentMessageLine(null, "Paramount", 5)).toBe("→ Paramount");
  });

  test("live, it waits for its exo call's result and sits after it", () => {
    const start: Event = { type: "streaming_started", convId: C, provider: "anthropic", model: "m", startedAt: 100, snapshotKind: "start" } as Event;
    const call: Event = { type: "tool_call", convId: C, toolCallId: "t1", toolName: "mcp__exocortex__exo", input: {}, summary: "exo" } as Event;
    const result: Event = { type: "tool_result", convId: C, toolCallId: "t1", toolName: "mcp__exocortex__exo", output: "queued", isError: false } as Event;
    const message: Event = { type: "system_message", convId: C, text: "Report: done", color: "muted", metadata: { startedAt: 150, endedAt: 150, model: "m", tokens: 0, kind: "agent_message", agentMessage: { to: "p", relation: "parent" } } } as unknown as Event;
    let s = [start, { type: "text_chunk", convId: C, text: "reporting" } as Event, call, message].reduce(reduceTranscript, emptyTranscript(C));
    expect(s.messages.some((m) => m.key === "s:150")).toBe(false);
    s = reduceTranscript(s, result);
    expect(s.messages.at(-1)?.key).toBe("s:150");
  });

  test("in the parent, a report with its header reads as from the child outside the chat, a notification in it", () => {
    const own = (id: string) => id === "child-1";
    const woken = report("u:1", "[message from exo:child-1 (Build the app), your subagent; woken by: its task]\n\nAll green.");
    expect(agentMessageFrom(woken, (id) => (id === "child-1" ? "Build the app (live)" : null))).toEqual({ provenance: "← Build the app (live) | woken by: its task", body: "All green." });
    expect(notificationLabel(woken, own)).toBeNull();
    expect(notificationLabel(woken, own, true)).toBe("Exo delegation");
    const reply = report("u:2", "[reply from exo:child-1 (Build the app) to your message]\n\nYes.");
    expect(agentMessageFrom(reply, () => null)).toEqual({ provenance: "← Build the app | reply", body: "Yes." });
    // Without the header (a pre-contract report) it stays a folded notification.
    expect(agentMessageFrom(report("u:3", "Result: ok"), () => null)).toBeNull();
    expect(notificationLabel(report("u:3", "Result: ok"), own)).toBe("Exo delegation");
  });
});

describe("chat order: his queued messages before what the agent sent after them (Exocortex f4f3d018)", () => {
  const T = 1_800_000_000_000;
  const typedAt = (key: string, text: string, startedAt: number, queuedAt?: number): UserMsg => ({ kind: "user", key, text, metadata: { startedAt, endedAt: startedAt, model: "m", tokens: 0, ...(queuedAt !== undefined ? { queuedAt, queueEntryId: `q-${key}` } : {}) } as MessageMetadata });
  const sendAt = (key: string, text: string, startedAt: number): SystemMsg => ({ kind: "system", key, text, color: "muted", metadata: { startedAt, endedAt: startedAt, model: "m", tokens: 0, kind: "sent_message", sent: { route: "chat", id: key } } as unknown as MessageMetadata });
  const work = (key: string): AssistantMsg => ({ kind: "assistant", key, blocks: [{ type: "text", text: "work" }], metadata: { startedAt: T, endedAt: T, model: "m", tokens: 1 } as MessageMetadata });
  const done = (key: string): AssistantMsg => ({ ...work(key), metadata: { startedAt: T, endedAt: T, model: "m", tokens: 1, ownerReply: false } as MessageMetadata });
  /** The Dec 11 case: he queued "like wtf" before the agent's send; the turn took it after. */
  const burst = (): Msg[] => [typedAt("u:1", "why is it broken", T), work("a:1"), sendAt("s:1", "On it: the build broke.", T + 50_000), work("a:2"), typedAt("u:2", "like wtf that's my job", T + 54_000, T + 43_000), done("a:3")];
  const shownOrder = (msgs: Msg[]) => {
    // Quiet work folds away, and a turn's tool work folds behind its reply (as the fold plan does).
    const hidden = planChat(msgs, false, true).hidden;
    return listed(msgs, [], (r) => !hidden.has(r.msg.key) && !(r.msg.kind === "assistant" && r.msg.metadata?.ownerReply === undefined));
  };
  const listed = (msgs: Msg[], waiting: QueuedMessageInfo[] = [], shows: (r: { msg: Msg }) => boolean = () => true, optimistic: string[] = []) => {
    const times = chatTimes(msgs);
    return chatOrder<ChatSlot>(msgs.map((msg, i) => ({ msg, at: times[i]! })), waiting.map((q) => ({ msg: waitingMessage(q, null), at: optimistic.includes(q.id) ? null : q.createdAt })), shows).map((r) => r.msg.key);
  };
  const queuedAt = (id: string, createdAt: number, more: Partial<QueuedMessageInfo> = {}): QueuedMessageInfo => ({ id, convId: C, text: id, timing: "next-turn", source: "daemon", createdAt, ...more });

  test("stored agent-first: his message shows first, then the agent's; the stored order is untouched", () => {
    const msgs = burst();
    expect(shownOrder(msgs)).toEqual(["u:1", "a:1", "u:2", "s:1", "a:2", "a:3"]);
    expect(msgs[2]!.key).toBe("s:1");
  });

  test("a message he sent after the agent's stays below it; one without queuedAt keeps its place", () => {
    const after = burst();
    after[4] = typedAt("u:2", "like wtf", T + 54_000, T + 51_000);
    expect(shownOrder(after).indexOf("s:1")).toBeLessThan(shownOrder(after).indexOf("u:2"));
    const old = burst();
    old[4] = typedAt("u:2", "like wtf", T + 54_000);
    expect(shownOrder(old).indexOf("s:1")).toBeLessThan(shownOrder(old).indexOf("u:2"));
  });

  test("several queued together keep his order; one sent after the agent's stays below it", () => {
    const msgs = burst();
    msgs.splice(5, 0, typedAt("u:3", "second", T + 54_000, T + 45_000), typedAt("u:4", "third, after", T + 54_000, T + 52_000));
    const order = shownOrder(msgs).filter((k) => ["u:1", "u:2", "u:3", "s:1", "u:4"].includes(k));
    expect(order).toEqual(["u:1", "u:2", "u:3", "s:1", "u:4"]);
  });

  test("it never crosses anything the chat shows (a reply to him)", () => {
    const msgs: Msg[] = [typedAt("u:1", "hi", T), { ...work("a:1"), metadata: { startedAt: T, endedAt: T, model: "m", tokens: 1, ownerReply: true } as MessageMetadata }, sendAt("s:1", "later", T + 50_000), typedAt("u:2", "q", T + 54_000, T + 10_000)];
    const hidden = planChat(msgs, false, true).hidden;
    // The reply shows: his message may move above the send only.
    expect(listed(msgs, [], (r) => !hidden.has(r.msg.key))).toEqual(["u:1", "a:1", "u:2", "s:1"]);
  });

  test("his message's time is when he sent it", () => {
    expect(ownerSentAt(typedAt("u", "x", T + 9, T + 1))).toBe(T + 1);
    expect(ownerSentAt(typedAt("u", "x", T + 9))).toBe(T + 9);
  });

  test("live: his waiting messages sit among the agent's sends by time, whatever their delivery time", () => {
    const msgs = [typedAt("u:1", "why", T), work("a:1"), sendAt("s:0", "before", T + 5), sendAt("s:1", "after", T + 20), sendAt("s:2", "later", T + 40)];
    const quiet = (r: { msg: Msg }) => r.msg.key !== "a:1";
    expect(listed(msgs, [queuedAt("1", T + 10, { timing: "message-end" }), queuedAt("2", T + 30, { timing: "steer" })], quiet)).toEqual(["u:1", "a:1", "s:0", "q:1", "s:1", "q:2", "s:2"]);
    // One the daemon doesn't have yet is the newest there is, whatever the phone's clock says.
    expect(listed(msgs, [queuedAt("1", T + 10)], quiet, ["1"]).at(-1)).toBe("q:1");
  });

  test("taking his messages changes nothing on screen: same order, same identity", () => {
    const before = [typedAt("u:1", "why", T), work("a:1"), sendAt("s:1", "after", T + 20)];
    const waiting = [queuedAt("q-u:2", T + 10), queuedAt("q-u:3", T + 30)];
    const quiet = (r: { msg: Msg }) => r.msg.kind !== "assistant";
    expect(listed(before, waiting, quiet)).toEqual(["u:1", "a:1", "q:q-u:2", "s:1", "q:q-u:3"]);
    const after = [...before, typedAt("u:2", "q-u:2", T + 41, T + 10), typedAt("u:3", "q-u:3", T + 42, T + 30)];
    expect(listed(after, [], quiet)).toEqual(["u:1", "a:1", "u:2", "s:1", "u:3"]);
    expect(after.slice(3).map((m) => `q:${(m as UserMsg).metadata!.queueEntryId}`)).toEqual(waiting.map((q) => waitingMessage(q, null).key));
  });

  test("a reply that came in after his waiting message stays below it, its work with it", () => {
    const reply = (key: string, startedAt: number, endedAt: number): AssistantMsg => ({ ...work(key), metadata: { startedAt, endedAt, model: "m", tokens: 1, ownerReply: true } as MessageMetadata });
    const msgs = [typedAt("u:1", "start", T), work("a:1"), reply("a:2", T, T + 50)];
    // Every piece of a reply counts from when it was in.
    expect(chatTimes(msgs)).toEqual([T, T + 50, T + 50]);
    expect(listed(msgs, [queuedAt("1", T + 10)], (r) => r.msg.key !== "a:1")).toEqual(["u:1", "q:1", "a:1", "a:2"]);
    expect(listed(msgs, [queuedAt("1", T + 60)], (r) => r.msg.key !== "a:1")).toEqual(["u:1", "a:1", "a:2", "q:1"]);
  });

  test("the queue in the chat: what he typed, until the transcript has it; nothing machine-made", () => {
    const auto = (id: string, kind: string, text: string) => queuedAt(id, T, { text, automation: { kind, sourceId: "x" } as unknown as UserMessageAutomation });
    const all = [
      queuedAt("typed", T), queuedAt("end", T + 1, { timing: "message-end" }), queuedAt("steer", T + 2, { timing: "steer" }), queuedAt("idle", T + 3, { source: "global-idle" }),
      auto("dm", "external_notification", "[notification] Discord/paramount · DM\n\n→ Yeyito <42> [owner]:\nand dinner?\n[msg:1]"),
      auto("other", "external_notification", "[notification] Discord/paramount · DM\n\n→ Sam <77> [unknown]:\nhey\n[msg:2]"),
      auto("ai", "external_notification", "[notification] WhatsApp · Mom\n\n→ Yeyito <42> [owner]:\n/ai flight?\n[msg:3]"),
      auto("exo", "exo_send", "[message from exo:c (Child), your subagent]\n\ndone"),
      auto("task", "background_task_completion", "Task finished"), auto("sub", "subagent_completion", "Subagent finished"), auto("chrono", "chrono", "[Chrono wake]\n\ncheck"),
      auto("goal", "goal_continuation", "Continue"), auto("restart", "daemon_restart", "Restarted"),
    ];
    expect(chatQueue(all, new Set()).map((q) => q.id)).toEqual(["typed", "end", "steer", "idle"]);
    const { ids, repeats } = deliveredEntries([typedAt("u:1", "typed", T, T), typedAt("u:2", "again", T, T), { ...typedAt("u:3", "again", T, T), metadata: typedAt("u:2", "again", T, T).metadata }]);
    expect([...ids]).toEqual(["q-u:1", "q-u:2"]);
    expect([...repeats]).toEqual(["u:3"]);
    expect(chatQueue([queuedAt("q-u:1", T), queuedAt("typed", T)], ids).map((q) => q.id)).toEqual(["typed"]);
  });

  test("the user_message echo carries queuedAt onto his message", () => {
    const start: Event = { type: "streaming_started", convId: C, provider: "anthropic", model: "m", startedAt: 100, snapshotKind: "start" } as Event;
    const echo: Event = { type: "user_message", convId: C, text: "like wtf", queueId: "q1", startedAt: 200, queuedAt: 150 } as Event;
    const s = [start, echo].reduce(reduceTranscript, emptyTranscript(C));
    expect((s.messages.at(-1) as UserMsg).metadata?.queuedAt).toBe(150);
  });
});
