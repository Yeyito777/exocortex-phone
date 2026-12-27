/** Transcript feature logic: metadata footer, file envelopes, find, export, queue labels, notices, reader find. */
import { describe, expect, test } from "bun:test";
import type { MessageMetadata, QueuedMessageInfo } from "../src/daemon/types";
import type { AssistantMsg, Msg, SystemMsg, UserMsg } from "../src/state/transcript/model";
import { emptyTranscript } from "../src/state/transcript/model";
import { collectResults } from "../src/state/transcript/tools";
import { reduceTranscript } from "../src/state/transcript/reducer";
import { resolveText, splitEnvelopes } from "../src/state/attachments";
import { formatBytes, plainUserText, splitUserText } from "../src/ui/chat/fileenvelope";
import { footerMetadata, formatFinishTime, localDayKey, metadataLabel, metadataParts, metadataText, segmentMetadata } from "../src/ui/chat/metadata";
import { exportTranscript, msgPlainText } from "../src/ui/chat/plaintext";
import { fold, searchMessages } from "../src/ui/chat/search";
import { orderQueued, queueLabel } from "../src/ui/chat/queue-labels";
import { findMatches } from "../src/ui/reader";

const meta = (startedAt: number, endedAt: number | null, extra: Partial<MessageMetadata> = {}): MessageMetadata => ({ startedAt, endedAt, model: "claude-opus-5-5", tokens: 100, ...extra });
const user = (t: number, text = "hi"): UserMsg => ({ kind: "user", key: `u:${t}`, text, metadata: meta(t, t) });
const ai = (t: number, e: number | null, text = "ok", extra: Partial<MessageMetadata> = {}): AssistantMsg => ({ kind: "assistant", key: `a:${t}`, blocks: [{ type: "text", text }], metadata: meta(t, e, extra) });
const env = { tools: new Map(), styles: [] };

describe("finish time on the metadata footer", () => {
  const at = (iso: string) => Date.parse(iso);
  const now = at("2026-10-23T18:30:00Z"); // 2:30pm in New York, 3:30am Oct 24 in Tokyo
  const NY = "America/New_York";

  test("today, yesterday, older, other year (12-hour clock, no leading zero, lowercase am/pm)", () => {
    expect(formatFinishTime(at("2026-10-23T18:03:00Z"), now, NY)).toBe("2:03pm");
    expect(formatFinishTime(at("2026-10-23T09:05:00Z"), now, NY)).toBe("5:05am");
    expect(formatFinishTime(at("2026-10-23T02:41:00Z"), now, NY)).toBe("yesterday 10:41pm");
    expect(formatFinishTime(at("2026-10-19T13:12:00Z"), now, NY)).toBe("Oct 19 9:12am");
    expect(formatFinishTime(at("2025-10-19T13:12:00Z"), now, NY)).toBe("Oct 19 2025 9:12am");
  });

  test("noon and midnight edges", () => {
    expect(formatFinishTime(at("2026-10-23T12:00:00Z"), now, "UTC")).toBe("12:00pm");
    expect(formatFinishTime(at("2026-10-23T12:59:00Z"), now, "UTC")).toBe("12:59pm");
    expect(formatFinishTime(at("2026-10-23T00:05:00Z"), now, "UTC")).toBe("12:05am");
    expect(formatFinishTime(at("2026-10-23T00:00:00Z"), now, "UTC")).toBe("12:00am");
    expect(formatFinishTime(at("2026-10-22T23:59:00Z"), now, "UTC")).toBe("yesterday 11:59pm");
    expect(formatFinishTime(at("2026-10-23T01:00:00Z"), now, "UTC")).toBe("1:00am");
  });

  test("the zone decides today/yesterday and the year", () => {
    // 18:03Z is already Oct 24 3:03am in Tokyo, the same day as `now` there.
    expect(formatFinishTime(at("2026-10-23T18:03:00Z"), now, "Asia/Tokyo")).toBe("3:03am");
    expect(formatFinishTime(at("2026-10-23T18:03:00Z"), at("2026-10-24T18:30:00Z"), "Asia/Tokyo")).toBe("yesterday 3:03am");
    // Dec 31 evening in New York is already Jan 1 in UTC: "yesterday" across the year boundary.
    expect(formatFinishTime(at("2026-12-31T22:00:00Z"), at("2027-01-01T12:00:00Z"), "UTC")).toBe("yesterday 10:00pm");
    expect(formatFinishTime(at("2026-12-30T22:00:00Z"), at("2027-01-01T12:00:00Z"), "UTC")).toBe("Dec 30 2026 10:00pm");
  });

  test("missing or invalid endedAt shows nothing", () => {
    expect(formatFinishTime(null, now, "UTC")).toBeNull();
    expect(formatFinishTime(undefined, now, "UTC")).toBeNull();
    expect(formatFinishTime(Number.NaN, now, "UTC")).toBeNull();
  });

  test("appended last in the text and label; absent while live or without endedAt", () => {
    const m = meta(at("2026-10-23T17:00:00Z"), at("2026-10-23T18:03:00Z"), { tokens: 5000, generationThroughput: { provider: "anthropic", model: "claude-opus-5-5", rates: [87.9] } });
    const p = metadataParts(m, { now, showTokens: true, timeZone: NY });
    expect(p.finished).toBe("2:03pm");
    expect(metadataText(p)).toBe("Opus-5.5 | 87.9 tok/s | 2:03pm | 5,000 tokens");
    expect(metadataLabel(p)).toBe("Model Opus-5.5, 87.9 tokens per second, finished at 2:03 PM, 5,000 tokens");
    const y = metadataParts(meta(0, at("2026-10-23T02:41:00Z")), { now, timeZone: NY });
    expect(metadataText(y)).toBe("Opus-5.5 | — tok/s | yesterday 10:41pm");
    expect(metadataText(metadataParts(meta(0, at("2026-10-19T13:12:00Z")), { now, timeZone: NY }))).toBe("Opus-5.5 | — tok/s | Oct 19 9:12am");
    // the duration stays in the data, just not on screen
    expect(p.duration).toBe("1h 3m 0s");
    expect(metadataLabel(y).endsWith("finished yesterday at 10:41 PM")).toBe(true);
    const old = metadataParts(meta(0, at("2025-10-19T13:12:00Z")), { now, timeZone: NY });
    expect(metadataLabel(old).endsWith("finished Oct 19 2025 at 9:12 AM")).toBe(true);
    expect(metadataParts(m, { now, active: true, timeZone: NY }).finished).toBeNull();
    expect(metadataParts(m, { now, showFinish: false, timeZone: NY }).finished).toBeNull();
    const live = metadataParts(meta(0, null), { now, timeZone: NY });
    expect(live.finished).toBeNull();
    // no endedAt: the duration stays on screen and in the label
    expect(metadataText(live)).toBe(`Opus-5.5 | 0.0 tok/s | ${live.duration}`);
    expect(metadataLabel(live)).toContain(`duration ${live.duration}`);
    expect(metadataText(live)).not.toContain("|  ");
    expect(metadataLabel(live)).not.toContain("finished");
  });

  test("timer while working, clock the render the message becomes final", () => {
    const started = at("2026-10-23T17:58:11Z");
    const working = meta(started, null);
    const during = metadataParts(working, { now: started + 72_000, showFinish: false, timeZone: NY });
    expect(metadataText(during)).toBe("Opus-5.5 | 0.0 tok/s | 1m 12s");
    expect(metadataLabel(during)).toBe("Model Opus-5.5, 0.0 tokens per second, duration 1m 12s");
    // endedAt arrives: same message, no longer live → the clock replaces the timer
    const done = metadataParts({ ...working, endedAt: started + 289_000 }, { now: started + 400_000, timeZone: NY });
    expect(metadataText(done)).toBe("Opus-5.5 | — tok/s | 2:03pm");
    // a persisted endedAt kept live (still streaming) keeps the timer
    expect(metadataText(metadataParts({ ...working, endedAt: started + 289_000 }, { now: started + 72_000, active: true, showFinish: false, timeZone: NY }))).toBe("Opus-5.5 | — tok/s | 1m 12s");
  });

  test("localDayKey changes exactly at local midnight", () => {
    expect(localDayKey(at("2026-10-23T03:59:59Z"), NY)).not.toBe(localDayKey(at("2026-10-23T04:00:00Z"), NY));
    expect(localDayKey(at("2026-10-23T04:00:00Z"), NY)).toBe(localDayKey(at("2026-10-24T03:59:59Z"), NY));
  });
});

describe("metadata footer (PAR-116–119)", () => {
  test("MODEL | N.N tok/s | DURATION with the TUI model name and EWMA throughput", () => {
    const m = meta(0, 125_000, { generationThroughput: { provider: "anthropic", model: "claude-opus-5-5", rates: [50, 100] } });
    const p = metadataParts(m, { now: 0, showFinish: false });
    expect(p.model).toBe("Opus-5.5");
    // Normalised weights newest-first: (100 + 50·(1 − 2/11)) / (1 + 9/11) = 77.5
    expect(p.rate).toBe("77.5");
    expect(metadataText(p)).toBe("Opus-5.5 | 77.5 tok/s | 2m 5s");
    expect(metadataLabel(p)).toBe("Model Opus-5.5, 77.5 tokens per second, duration 2m 5s");
  });

  test("unknown throughput: 0.0 while live, — once ended; token counts on demand", () => {
    expect(metadataParts(meta(0, null), { now: 3000 }).rate).toBe("0.0");
    expect(metadataParts(meta(0, 3000), { now: 9000 }).rate).toBe("—");
    expect(metadataText(metadataParts(meta(0, 3000, { tokens: 12345 }), { now: 0, showTokens: true, timeZone: "UTC" }))).toBe("Opus-5.5 | — tok/s | 12:00am | 12,345 tokens");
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
  test("bracketed file names and embedded end tags keep extracted text inside the chip", () => {
    const name = "queries[0].xml";
    const body = "\ninline </exocortex_file> example\n</exocortex_file>\nmore text\n";
    const doc = `<exocortex_file name_base64="${b64(name)}" size_bytes="85" truncated="false">\n[Attached file: ${name}]\n${body}\n</exocortex_file>`;
    const parts = splitUserText(`review\n\n${doc}\n\n${env1}`);
    expect(parts).toHaveLength(3);
    expect(parts[1]).toEqual({ kind: "file", name, sizeBytes: 85, truncated: false, body });
    expect(plainUserText(doc)).toBe("[file: queries[0].xml]");
  });
  for (const marker of ["prompt", "document"]) {
    test(`literal envelope examples in the ${marker} cannot promote document text into the draft`, () => {
      const prompt = marker === "prompt" ? 'Find "<exocortex_file " inside the sample.' : "review";
      const example = marker === "document" ? '\n<exocortex_file name_base64="..."' : "";
      const body = "first\n</exocortex_file>\n" + example + "\nrest of the document";
      const file = { kind: "file" as const, id: "f", name: "sample.xml", text: body, sizeBytes: body.length, truncated: false };
      const wire = resolveText(prompt, [file]);
      const restored = splitEnvelopes(wire);
      expect(restored.text).toBe(prompt);
      expect(restored.files.map(f => f.text)).toEqual([body]);
      expect(splitUserText(wire)).toEqual([
        { kind: "text", text: prompt },
        { kind: "file", name: file.name, sizeBytes: body.length, truncated: false, body },
      ]);
    });
  }
  test("a legacy inline chip after a current document keeps its own body", () => {
    const old = `<exocortex_file name_base64="${b64("old.txt")}" size_bytes="3">\nold\n</exocortex_file>`;
    const parts = splitUserText(env1 + "\n\n" + old);
    expect(parts).toHaveLength(2);
    expect(parts[1]).toEqual({ kind: "file", name: "old.txt", sizeBytes: 3, truncated: false, body: "old" });
  });
  test("an unfinished list after an inline file stays literal", () => {
    const rest = env1.slice(0, env1.indexOf("Line one")).repeat(2500);
    const text = "before " + env1 + "\nafter " + rest;
    expect(splitEnvelopes(text).text).toBe(("before \nafter " + rest).trim());
    expect(splitUserText(text).at(-1)).toEqual({ kind: "text", text: ("after " + rest).trim() });
    expect(splitEnvelopes(rest)).toEqual({ text: rest, files: [] });
    expect(splitUserText(rest)).toEqual([{ kind: "text", text: rest.trim() }]);
  });
  test("parsed into chips with name, size, truncation and the extracted body", () => {
    const parts = splitUserText(`Please read this\n\n${env1}`);
    expect(parts).toEqual([
      { kind: "text", text: "Please read this" },
      { kind: "file", name: "Résumé.pdf", sizeBytes: 48211, truncated: true, body: "Line one\nLine two\n[Content truncated by the phone client.]" },
    ]);
    expect(plainUserText(`x ${env1}`)).toBe("x\n\n[file: Résumé.pdf]");
    expect(plainUserText(`before ${env1} after`)).toBe("before\n\n[file: Résumé.pdf]\n\nafter");
    expect(formatBytes(48211)).toBe("48.2 KB");
    expect(formatBytes(999)).toBe("999 bytes");
  });
});

describe("find in chat (PAR-331)", () => {
  test("case- and diacritic-insensitive, preview from 80 chars before, ≤350 chars, role label", () => {
    expect(fold("Crème BRÛLÉE")).toBe("creme brulee");
    const long = `${"a".repeat(200)} the Café is open ${"b".repeat(500)}`;
    const hits = searchMessages([user(0, long), ai(1, 2, "Another cafe here.")], "CAFE", env);
    expect(hits.length).toBe(2);
    expect(hits[0]!.role).toBe("USER");
    expect(hits[0]!.preview.startsWith("…")).toBe(true);
    expect(hits[0]!.preview.slice(hits[0]!.start, hits[0]!.end)).toBe("Café");
    expect(hits[0]!.preview.length).toBeLessThanOrEqual(352);
    expect(hits[1]!.role).toBe("ASSISTANT");
  });

  test("case folding works beyond the BMP and across Greek word boundaries", () => {
    for (const [source, query] of [["𐐀", "𐐨"], ["κόσμος", "ΚΟΣΜΟΣ"]] as const) {
      const hit = searchMessages([user(0, source)], query, env)[0];
      expect(hit?.preview.slice(hit.start, hit.end)).toBe(source);
    }
  });

  test("Find maps matches back across combining marks, Hangul and emoji", () => {
    const text = "A\u030A 📎 한 cafe\u0301, 한 CAFÉ";
    const highlights = (q: string) => searchMessages([user(0, text)], q, env).map(h => h.preview.slice(h.start, h.end));
    expect(highlights("cafe")).toEqual(["cafe\u0301", "CAFÉ"]);
    expect(highlights("ᄒ")).toEqual(["한", "한"]); // The first letter of the decomposed syllable.
    expect(highlights("한")).toEqual(["한", "한"]);
    expect(highlights("📎")).toEqual(["📎"]);
  });

  test("Find clipping at either end of a preview never splits an emoji", () => {
    const text = "📎" + "a".repeat(79) + "find" + "b".repeat(265) + "📎";
    const hit = searchMessages([user(0, text)], "find", env)[0]!;
    expect(hit.preview).not.toMatch(/[\ud800-\udfff]/u);
    expect(hit.preview.slice(hit.start, hit.end)).toBe("find");
  });

  test("at most 500 results; hidden model-only notices are not searched", () => {
    const many = user(0, "x ".repeat(2000));
    expect(searchMessages([many], "x", env).length).toBe(500);
    const hidden: SystemMsg = { kind: "system", key: "s", text: "secret host", metadata: { ...meta(0, 0), kind: "client_host" } };
    expect(searchMessages([hidden], "secret", env).length).toBe(0);
  });
});

test("a page starting with a result pairs each later result with its own call", () => {
  const first = { type: "tool_call" as const, toolCallId: "t", toolName: "bash", input: {}, summary: "first" };
  const second = { ...first, summary: "second" };
  const above = { type: "tool_result" as const, toolCallId: "t", toolName: "bash", output: "above", isError: false };
  const a = { ...above, output: "alpha" }, b = { ...above, output: "beta" };
  const running = { ...first, summary: "still running" };
  const { results, paired } = collectResults([above, first, a, second, b, running]);
  expect(results.get(first)).toBe(a);
  expect(results.get(second)).toBe(b);
  expect(results.has(running)).toBe(false);
  expect([...paired]).toEqual([a, b]);
});

describe("copy / export (PAR-142, PAR-333)", () => {
  test("long interior blank runs survive trimming and tool output keeps leading whitespace", () => {
    const gap = "\n".repeat(32_768);
    const thinking = "  before" + gap + "after  ";
    const output = "\n\tline" + gap + "line\r";
    const msg: AssistantMsg = { kind: "assistant", key: "a:gaps", metadata: meta(1, 2), blocks: [
      { type: "thinking", text: "\n\n" + thinking + "\n" },
      { type: "tool_result", toolCallId: "t", toolName: "bash", output: output + "\n\n", isError: false },
    ] };
    expect(msgPlainText(msg, { ...env, withOutputs: true })).toBe(thinking + "\n\n" + output);
  });

  test("message plain text joins blocks by blank lines; export is ROLE\\ntext", () => {
    const a: AssistantMsg = { kind: "assistant", key: "a:1", metadata: meta(1, 2), blocks: [
      { type: "thinking", text: "\nhmm\n\n" },
      { type: "tool_call", toolCallId: "t", toolName: "bash", input: { command: "ls" }, summary: "ls" },
      { type: "tool_result", toolCallId: "t", toolName: "bash", output: "", isError: false },
      { type: "text", text: "Done." },
    ] };
    const result = a.blocks[2]!;
    if (result.type !== "tool_result") throw Error("expected compact result");
    const outputs = new Map([[result, "a.txt\n"]]);
    expect(msgPlainText(a, { ...env, outputs, withOutputs: true })).toBe("hmm\n\nbash ls\n\na.txt\n\nDone.");
    expect(exportTranscript([user(0, "Q"), a, ai(5, 6, "more")], { ...env, outputs })).toBe("USER\nQ\n\nASSISTANT\nhmm\n\nbash ls\n\na.txt\n\nDone.\n\nmore");
  });
});

describe("queued rows (PAR-143, tui/src/queue.ts)", () => {
  const q = (o: Partial<QueuedMessageInfo>): QueuedMessageInfo => ({ id: "q", convId: "c", text: "t", timing: "message-end", source: "daemon", createdAt: 1000, ...o });
  test("labels", () => {
    expect(queueLabel(q({ timing: "steer" }))).toBe("queued: steer");
    expect(queueLabel(q({ timing: "next-turn" }))).toBe("queued: next turn");
    expect(queueLabel(q({ timing: "next-turn", automation: { kind: "chrono_wake" } }))).toBe("queued: next turn");
    expect(queueLabel(q({}))).toBe("queued: message end");
    expect(queueLabel(q({ source: "global-idle" }))).toBe("queued: global idle");
    expect(queueLabel(q({ source: "global-idle", waitTarget: { type: "conversation", convId: "x", label: "Build" } }))).toBe("queued: after Build");
    expect(queueLabel(q({ source: "global-idle", waitTarget: { type: "folder", folderId: "f", label: "Work" } }))).toBe("queued: after folder Work");
  });
  test("grouping: steer, next turn, message end, specific target, global idle; FIFO within", () => {
    const list = [
      q({ id: "g", source: "global-idle" }), q({ id: "s1", timing: "steer" }), q({ id: "m1" }), q({ id: "n", timing: "next-turn" }),
      q({ id: "t", source: "global-idle", waitTarget: { type: "folder", folderId: "f", label: "W" } }), q({ id: "m2" }), q({ id: "s2", timing: "steer" }),
    ];
    expect(orderQueued(list).map((x) => x.id)).toEqual(["s1", "s2", "n", "m1", "m2", "t", "g"]);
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
