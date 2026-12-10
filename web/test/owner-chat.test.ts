/** PAR-412…PAR-417: the owner chat (TUI docs/owner-chat.md): chat fold, sent messages, views. */
import { describe, expect, test } from "bun:test";
import type { Block, Event, MessageMetadata } from "../src/daemon/types";
import { emptyTranscript, type AssistantMsg, type Msg, type SystemMsg, type UserMsg } from "../src/state/transcript/model";
import { reduceTranscript } from "../src/state/transcript/reducer";
import { planChat } from "../src/ui/chat/fold";
import { chatModelName } from "../src/ui/chat/metadata";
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
