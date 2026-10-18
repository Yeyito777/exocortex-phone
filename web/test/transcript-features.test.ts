/** Transcript feature logic: metadata footer, file envelopes, find, export, queue labels, notices, reader find. */
import { describe, expect, test } from "bun:test";
import type { MessageMetadata, QueuedMessageInfo } from "../src/daemon/types";
import type { AssistantMsg, Msg, SystemMsg, UserMsg } from "../src/state/transcript/model";
import { emptyTranscript } from "../src/state/transcript/model";
import { reduceTranscript } from "../src/state/transcript/reducer";
import { formatBytes, plainUserText, splitUserText } from "../src/ui/chat/fileenvelope";
import { footerMetadata, metadataLabel, metadataParts, metadataText, segmentMetadata } from "../src/ui/chat/metadata";
import { exportTranscript, msgPlainText } from "../src/ui/chat/plaintext";
import { fold, searchMessages } from "../src/ui/chat/search";
import { orderQueued, queueLabel } from "../src/ui/chat/queue-labels";
import { findMatches } from "../src/ui/reader/Reader";

const meta = (startedAt: number, endedAt: number | null, extra: Partial<MessageMetadata> = {}): MessageMetadata => ({ startedAt, endedAt, model: "claude-opus-5-5", tokens: 100, ...extra });
const user = (t: number, text = "hi"): UserMsg => ({ kind: "user", key: `u:${t}`, text, metadata: meta(t, t) });
const ai = (t: number, e: number | null, text = "ok", extra: Partial<MessageMetadata> = {}): AssistantMsg => ({ kind: "assistant", key: `a:${t}`, blocks: [{ type: "text", text }], metadata: meta(t, e, extra) });
const env = { tools: new Map(), styles: [] };

describe("metadata footer (PAR-116–119)", () => {
  test("MODEL | N.N tok/s | DURATION with the TUI model name and EWMA throughput", () => {
    const m = meta(0, 125_000, { generationThroughput: { provider: "anthropic", model: "claude-opus-5-5", rates: [50, 100] } });
    const p = metadataParts(m, { now: 0 });
    expect(p.model).toBe("Opus-5.5");
    // Normalised weights newest-first: (100 + 50·(1 − 2/11)) / (1 + 9/11) = 77.5
    expect(p.rate).toBe("77.5");
    expect(metadataText(p)).toBe("Opus-5.5 | 77.5 tok/s | 2m 5s");
    expect(metadataLabel(p)).toBe("Model Opus-5.5, 77.5 tokens per second, duration 2m 5s");
  });

  test("unknown throughput: 0.0 while live, — once ended; token counts on demand", () => {
    expect(metadataParts(meta(0, null), { now: 3000 }).rate).toBe("0.0");
    expect(metadataParts(meta(0, 3000), { now: 9000 }).rate).toBe("—");
    expect(metadataText(metadataParts(meta(0, 3000, { tokens: 12345 }), { now: 0, showTokens: true }))).toBe("Opus-5.5 | — tok/s | 3s | 12,345 tokens");
  });

  test("duration counts from workTimerStartedAt and ticks while live", () => {
    const m = meta(1000, null, { workTimerStartedAt: 5000 });
    expect(metadataParts(m, { now: 5000 + 3_723_000 }).duration).toBe("1h 2m 3s");
    expect(metadataParts(meta(0, 9 * 86_400_000), { now: 0 }).duration).toBe("1w 2d 0h 0m 0s");
  });

  test("model display names (PAR-118)", () => {
    const name = (model: string) => metadataParts(meta(0, 1, { model }), { now: 0 }).model;
    expect(name("claude-opus-5-5-20261001[1m]")).toBe("Opus-5.5");
    expect(name("gpt-6-astra")).toBe("GPT-6-Astra");
    expect(name("gpt-6.1-sol")).toBe("GPT-6.1-Sol");
    expect(name("gpt-daybreak-blue-latest")).toBe("Daybreak Blue");
    expect(name("deepseek-v4-pro")).toBe("DeepSeek V4 Pro");
    expect(name("mystery")).toBe("Mystery");
  });

  test("one footer per run of assistant segments; tokens of distinct turns add; the 2h gap restarts it (PAR-117)", () => {
    const msgs: Msg[] = [user(0), ai(1000, 5000), ai(6000, 9000), user(10_000), ai(11_000, 12_000), ai(12_000 + 3 * 3_600_000, 12_000 + 3 * 3_600_000 + 4000)];
    const f = footerMetadata(msgs, false);
    expect([...f.keys()]).toEqual([2, 5]);
    expect(f.get(2)!.startedAt).toBe(1000);
    expect(f.get(2)!.tokens).toBe(200);
    expect(f.get(5)!.startedAt).toBe(12_000 + 3 * 3_600_000);
  });

  test("a system notice between segments shows a footer before it and aggregates after it (TUI)", () => {
    const notice: SystemMsg = { kind: "system", key: "s:1", text: "Claude account switched" };
    const msgs: Msg[] = [user(0), ai(1000, 2000), notice, ai(3000, 4000)];
    const f = footerMetadata(msgs, false);
    expect([...f.keys()]).toEqual([1, 3]);
    expect(f.get(3)!.startedAt).toBe(1000);
    // A terminal "✗" notice is a boundary.
    const msgs2: Msg[] = [user(0), ai(1000, 2000), { kind: "system", key: "s:2", text: "✗ aborted", color: "error" }, ai(3000, 4000)];
    expect(footerMetadata(msgs2, false).get(3)!.startedAt).toBe(3000);
  });

  test("the live tail continues the run; the message before it carries no footer", () => {
    const msgs: Msg[] = [user(0), ai(1000, 2000)];
    expect(footerMetadata(msgs, true).size).toBe(0);
    expect(segmentMetadata(msgs, msgs.length - 1, meta(3000, null))!.startedAt).toBe(1000);
  });
});

describe("file envelopes (PAR-114)", () => {
  const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
  const env1 = `<exocortex_file name_base64="${b64("Résumé.pdf")}" size_bytes="48211" truncated="true">\n[Attached file: Résumé.pdf]\nLine one\nLine two\n[Content truncated by the phone client.]\n</exocortex_file>`;
  test("parsed into chips with name, size, truncation and the extracted body", () => {
    const parts = splitUserText(`Please read this\n\n${env1}`);
    expect(parts).toEqual([
      { kind: "text", text: "Please read this" },
      { kind: "file", name: "Résumé.pdf", sizeBytes: 48211, truncated: true, body: "Line one\nLine two\n[Content truncated by the phone client.]" },
    ]);
    expect(plainUserText(`x ${env1}`)).toBe("x\n\n[file: Résumé.pdf]");
    expect(formatBytes(48211)).toBe("48.2 KB");
    expect(formatBytes(999)).toBe("999 bytes");
  });
});

describe("find in chat (PAR-331)", () => {
  test("case- and diacritic-insensitive, preview from 80 chars before, ≤350 chars, role label", () => {
    expect(fold("Crème BRÛLÉE").folded).toBe("creme brulee");
    const long = `${"a".repeat(200)} the Café is open ${"b".repeat(500)}`;
    const hits = searchMessages([user(0, long), ai(1, 2, "Another cafe here.")], "CAFE", env);
    expect(hits.length).toBe(2);
    expect(hits[0]!.role).toBe("USER");
    expect(hits[0]!.preview.startsWith("…")).toBe(true);
    expect(hits[0]!.preview.slice(hits[0]!.start, hits[0]!.end)).toBe("Café");
    expect(hits[0]!.preview.length).toBeLessThanOrEqual(352);
    expect(hits[1]!.role).toBe("ASSISTANT");
  });

  test("at most 500 results; hidden model-only notices are not searched", () => {
    const many = user(0, "x ".repeat(2000));
    expect(searchMessages([many], "x", env).length).toBe(500);
    const hidden: SystemMsg = { kind: "system", key: "s", text: "secret host", metadata: { ...meta(0, 0), kind: "client_host" } };
    expect(searchMessages([hidden], "secret", env).length).toBe(0);
  });
});

describe("copy / export (PAR-142, PAR-333)", () => {
  test("message plain text joins blocks by blank lines; export is ROLE\\ntext", () => {
    const a: AssistantMsg = { kind: "assistant", key: "a:1", metadata: meta(1, 2), blocks: [
      { type: "thinking", text: "\nhmm\n\n" },
      { type: "tool_call", toolCallId: "t", toolName: "bash", input: { command: "ls" }, summary: "ls" },
      { type: "tool_result", toolCallId: "t", toolName: "bash", output: "", isError: false },
      { type: "text", text: "Done." },
    ] };
    const outputs = new Map([["t", "a.txt\n"]]);
    expect(msgPlainText(a, { ...env, outputs, withOutputs: true })).toBe("hmm\n\nbash ls\n\na.txt\n\nDone.");
    expect(exportTranscript([user(0, "Q"), a, ai(5, 6, "more")], { ...env, outputs })).toBe("USER\nQ\n\nASSISTANT\nhmm\n\nbash ls\n\na.txt\n\nDone.\n\nmore");
  });
});

describe("queued rows (PAR-143, tui/src/queue.ts)", () => {
  const q = (o: Partial<QueuedMessageInfo>): QueuedMessageInfo => ({ id: "q", convId: "c", text: "t", timing: "message-end", source: "daemon", createdAt: 1000, ...o });
  test("labels", () => {
    expect(queueLabel(q({ timing: "next-turn" }), "openai")).toBe("queued: steer");
    expect(queueLabel(q({ timing: "next-turn" }), "anthropic")).toBe("queued: next turn");
    expect(queueLabel(q({ timing: "next-turn", automation: { kind: "chrono_wake" } }), "openai")).toBe("queued: next turn");
    expect(queueLabel(q({}), "openai")).toBe("queued: message end");
    expect(queueLabel(q({ source: "global-idle" }), "openai")).toBe("queued: global idle");
    expect(queueLabel(q({ source: "global-idle", waitTarget: { type: "conversation", convId: "x", label: "Build" } }), "openai")).toBe("queued: after Build");
    expect(queueLabel(q({ source: "global-idle", waitTarget: { type: "folder", folderId: "f", label: "Work" } }), "openai")).toBe("queued: after folder Work");
  });
  test("grouping: next turn, message end, specific target, global idle; FIFO within", () => {
    const list = [
      q({ id: "g", source: "global-idle" }), q({ id: "m1" }), q({ id: "n", timing: "next-turn" }),
      q({ id: "t", source: "global-idle", waitTarget: { type: "folder", folderId: "f", label: "W" } }), q({ id: "m2" }),
    ];
    expect(orderQueued(list).map((x) => x.id)).toEqual(["n", "m1", "m2", "t", "g"]);
  });
});

describe("client notices (PAR-129, PAR-161)", () => {
  test("a local notice lands after the live turn while streaming, inline otherwise; deduplicated", () => {
    let s = emptyTranscript("c");
    s = reduceTranscript(s, { type: "local_notice", text: "✗ boom", color: "error", id: "1" });
    expect(s.messages.at(-1)).toMatchObject({ kind: "system", text: "✗ boom", color: "error" });
    expect(reduceTranscript(s, { type: "local_notice", text: "✗ boom", color: "error", id: "1" })).toBe(s);
    s = reduceTranscript(s, { type: "streaming_started", convId: "c", startedAt: 5, model: "m", provider: "anthropic", snapshotKind: "start" } as never);
    s = reduceTranscript(s, { type: "local_notice", text: "✗ queue", color: "warning", id: "2" });
    expect(s.tail.length).toBe(1);
    s = reduceTranscript(s, { type: "streaming_stopped", convId: "c" } as never);
    expect(s.tail.length).toBe(0);
    expect(s.messages.at(-1)).toMatchObject({ text: "✗ queue" });
  });
});

describe("reader find (PAR-332)", () => {
  test("case-insensitive, non-overlapping, capped at 500", () => {
    expect(findMatches("Abc abc ABC", "abc")).toEqual([0, 4, 8]);
    expect(findMatches("aaaa", "aa")).toEqual([0, 2]);
    expect(findMatches("x".repeat(2000), "x").length).toBe(500);
    expect(findMatches("hello", "")).toEqual([]);
  });
});

describe("suspended turns (PAR-156)", () => {
  test("streaming_stopped {reason: suspended} marks the committed turn", () => {
    let s = emptyTranscript("c");
    s = reduceTranscript(s, { type: "streaming_started", convId: "c", startedAt: 5, model: "m", provider: "anthropic", snapshotKind: "start" } as never);
    s = reduceTranscript(s, { type: "text_chunk", convId: "c", text: "sleeping…" } as never);
    s = reduceTranscript(s, { type: "streaming_stopped", convId: "c", reason: "suspended" } as never);
    expect((s.messages.at(-1) as AssistantMsg).suspended).toBe(true);
  });
});
