/** Pure ops logic: Chrono grammar/format, usage + accounts view models, activity rows, BTW reducer/replay, notification rule, boot history. */
import { describe, expect, test } from "bun:test";
import type { AccountsSnapshot, ClaudeAccountInfo, ConversationSummary, Event } from "../src/daemon/types";
import { accountsView, censorEmail, routingNote } from "../src/state/ops/accounts-view";
import { actionVoiceRow, formatRecordingLength, type ActionVoiceRecording } from "../src/state/ops/action-voice";
import { activityCount, activityRows } from "../src/state/ops/activity";
import { BtwMutationReplay, projectBtw, reduceBtw, turnHasAnswer, type BtwPanel } from "../src/state/ops/btw";
import { chronoCommand, formatChronoRecurrence, formatChronoResult, parseChronoArgs } from "../src/state/ops/chrono";
import { appendBoot } from "../src/state/ops/diagnostics";
import { isCompletion, pingFor, lastSentText, lastReplyText, lastAssistantText, notificationTitle, snippetFromText } from "../src/state/ops/notify";
import { formatAccountDuration, formatTaskCountdown, formatTaskElapsed, msUntilLabelChange, parseGoalDuration, formatGoalDuration } from "../src/state/ops/time";
import { parseHttpResponse } from "../src/state/ops/update-server";
import { compactFiveHourText, compactUsage, fiveHourShare, providerUsageView, usageSummaryLine, usageTone, windowView } from "../src/state/ops/usage-view";
import { summary } from "./fake-daemon";

// Fixed local "now": Wed 2026-10-14 10:00 local.
const NOW = new Date(2026, 9, 14, 10, 0, 0).getTime();

describe("chrono grammar (tui/src/chronoschedule.ts)", () => {
  test("list / cancel", () => {
    expect(parseChronoArgs("", NOW)).toEqual({ action: "list" });
    expect(parseChronoArgs("list", NOW)).toEqual({ action: "list" });
    expect(parseChronoArgs("cancel ab12cd34", NOW)).toEqual({ action: "cancel", scheduleId: "ab12cd34" });
    expect(parseChronoArgs("cancel", NOW)).toEqual({ error: "Usage: /chrono cancel <id|all>" });
  });
  test("a cancelled schedule can still have a wake on its way", () => {
    const cancelled = [{ id: "chrono:abcdefgh1234", title: "Check" }];
    const warning = "A queued wake could not be recalled and may still arrive.";
    expect(formatChronoResult({ cancelled, schedules: [], warning })).toContain(warning);
    expect(formatChronoResult({ cancelled, schedules: [] })).toBe("Cancelled abcdefgh · Check");
  });
  test("migrated schedules have distinct cancellation ids", () => {
    const cancelled = [{ id: "chrono:migrated:abcdefgh1234", title: "Check" }];
    expect(formatChronoResult({ cancelled, schedules: [] })).toContain("migrated:abcdefgh");
  });
  test("once: delays, clock times, days, ISO", () => {
    expect(parseChronoArgs("30m check it", NOW)).toEqual({ action: "create", at: NOW + 30 * 60_000, message: "check it" });
    expect(parseChronoArgs("in 2h 30m check it", NOW)).toMatchObject({ at: NOW + 150 * 60_000, message: "check it" });
    expect(parseChronoArgs("at 9am standup", NOW)).toMatchObject({ at: new Date(2026, 9, 15, 9, 0).getTime(), message: "standup" });
    expect(parseChronoArgs("noon lunch", NOW)).toMatchObject({ at: new Date(2026, 9, 14, 12, 0).getTime() });
    expect(parseChronoArgs("tomorrow 14:30 x", NOW)).toMatchObject({ at: new Date(2026, 9, 15, 14, 30).getTime() });
    expect(parseChronoArgs("fri 5pm wrap up", NOW)).toMatchObject({ at: new Date(2026, 9, 16, 17, 0).getTime(), message: "wrap up" });
    expect(parseChronoArgs("2026-12-24 18:00 xmas", NOW)).toMatchObject({ at: new Date(2026, 11, 24, 18, 0).getTime() });
    expect(parseChronoArgs("2026-12-24T18:00 xmas", NOW)).toMatchObject({ at: new Date(2026, 11, 24, 18, 0).getTime() });
  });
  test("repeat forms", () => {
    expect(parseChronoArgs("every 2h ping", NOW)).toMatchObject({ at: NOW + 2 * 3_600_000, repeat: { unit: "hour", interval: 2 } });
    expect(parseChronoArgs("every weekday at 8:30 standup", NOW)).toMatchObject({ at: new Date(2026, 9, 15, 8, 30).getTime(), repeat: { unit: "week", weekdays: ["mon", "tue", "wed", "thu", "fri"] } });
    expect(parseChronoArgs("every mon,thu at 18:00 gym", NOW)).toMatchObject({ at: new Date(2026, 9, 15, 18, 0).getTime(), repeat: { unit: "week", weekdays: ["mon", "thu"] } });
    expect(parseChronoArgs("hourly tick", NOW)).toMatchObject({ at: NOW + 3_600_000, repeat: { unit: "hour" } });
    expect(parseChronoArgs("daily at 9am x", NOW)).toMatchObject({ repeat: { unit: "day" } });
    expect(parseChronoArgs("every day at 9am x", NOW)).toMatchObject({ at: new Date(2026, 9, 15, 9, 0).getTime(), repeat: { unit: "day" } });
    expect(parseChronoArgs("monthly x", NOW)).toMatchObject({ repeat: { unit: "month" } });
  });
  test("shell commands and errors", () => {
    expect(parseChronoArgs("in 5m !make test", NOW)).toMatchObject({ command: "make test" });
    expect(parseChronoArgs("in 5m !", NOW)).toEqual({ error: "Add a shell command after !." });
    expect(parseChronoArgs("in 5m", NOW)).toEqual({ error: "Add a message to send, or !command to run in the shell." });
    expect(parseChronoArgs("tomorrow x", NOW)).toEqual({ error: "Add a time to the day, such as tomorrow 9am or fri 17:30." });
    expect(parseChronoArgs("every 90s x", NOW)).toEqual({ error: "Repeat periods must be whole minutes." });
    expect(parseChronoArgs("today 9am x", NOW)).toEqual({ error: "Today at 09:00 has already passed." });
  });
  test("wire command uses an ISO instant and the phone's zone", () => {
    const cmd = chronoCommand("c1", { action: "create", at: NOW + 60_000, message: "x" }) as unknown as Record<string, unknown>;
    expect(cmd.type).toBe("chrono");
    expect(cmd.at).toBe(new Date(NOW + 60_000).toISOString());
    expect(typeof cmd.timezone).toBe("string");
    expect(chronoCommand("c1", { action: "list" })).toEqual({ type: "chrono", convId: "c1", action: "list" });
  });
  test("display", () => {
    expect(formatChronoRecurrence({ kind: "interval", everyMs: 7_200_000, anchorAt: 0 })).toBe("every 2h");
    expect(formatChronoRecurrence({ kind: "calendar", unit: "week", interval: 1, timezone: "Z/None", hour: 8, minute: 30, second: 0, anchorDate: "", weekdays: [1, 2, 3, 4, 5] }, "Z/None")).toBe("every weekday at 08:30");
    expect(formatChronoRecurrence({ kind: "calendar", unit: "month", interval: 1, timezone: "Z/None", hour: 9, minute: 0, second: 0, anchorDate: "", dayOfMonth: 2 }, "Z/None")).toBe("every month on the 2nd at 09:00");
    const s = { id: "chrono:abcdef123456", title: "t", nextAt: NOW + 2 * 3_600_000, kind: "message" as const, payload: "hello", status: "scheduled" as const };
    expect(formatChronoResult({ created: s, schedules: [s] }, NOW)).toBe("Scheduled abcdef12  12:00 (in 2h) · once · hello");
    expect(formatChronoResult({ cancelled: [{ id: s.id, title: "t" }], schedules: [] }, NOW)).toBe("Cancelled abcdef12 · t");
    expect(formatChronoResult({ schedules: [] }, NOW)).toBe("No Chrono schedules in this conversation. /chrono help shows how to add one.");
    expect(formatChronoResult({ schedules: [s, { ...s, id: "chrono:2", kind: "command", payload: "ls", status: "running" }] }, NOW)).toBe(
      "Chrono schedules (2):\n  abcdef12  12:00 (in 2h) · once · hello\n  2  12:00 (in 2h) · once · running · !ls",
    );
  });
});

describe("durations", () => {
  test("TUI formats", () => {
    expect(formatTaskElapsed(NOW - 5_000, NOW)).toBe("5s");
    expect(formatTaskElapsed(NOW - 65_000, NOW)).toBe("1m 5s");
    expect(formatTaskElapsed(NOW - 3 * 3_600_000 - 120_000, NOW)).toBe("3h 2m");
    expect(formatTaskElapsed(NOW - 9 * 86_400_000, NOW)).toBe("1w 2d");
    expect(formatTaskCountdown(NOW + 30_000, NOW)).toBe("in 30s");
    expect(formatTaskCountdown(NOW + 90 * 60_000, NOW)).toBe("in 2h");
    expect(formatTaskCountdown(NOW - 1, NOW)).toBe("due");
    expect(formatAccountDuration(125 * 60_000)).toBe("2h05m");
    expect(formatAccountDuration(26 * 3_600_000)).toBe("1d2h");
    expect(parseGoalDuration("9h2m1s")).toBe(9 * 3_600_000 + 2 * 60_000 + 1000);
    expect(parseGoalDuration("abc")).toBeNull();
    expect(formatGoalDuration(90_061_000)).toBe("1d1h1m1s");
  });
  test("labels repaint on unit boundaries only", () => {
    expect(msUntilLabelChange(NOW - 1500, NOW)).toBe(500);
    expect(msUntilLabelChange(NOW - 2 * 3_600_000 - 10_000, NOW)).toBe(50_000);
    expect(msUntilLabelChange(NOW, NOW, NOW + 3 * 86_400_000)).toBe(86_400_000);
  });
});

describe("usage view (old app thresholds + combined capacity)", () => {
  test("colours: accent > 20%, warning ≤ 20%, error at 0", () => {
    expect(usageTone(21)).toBe("accent");
    expect(usageTone(20)).toBe("warning");
    expect(usageTone(0)).toBe("error");
  });
  test("remaining, reset lines, badges", () => {
    const w = windowView("5-hour", { utilization: 34, resetsAt: NOW + 3_600_000 }, 100, NOW);
    expect(w.label).toBe("66% remaining");
    expect(w.reset.startsWith("Resets ")).toBe(true);
    expect(windowView("Weekly", { utilization: 10, resetsAt: NOW - 1 }, 100, NOW).reset).toBe("Reset time passed · awaiting provider update");
    expect(windowView("Weekly", { utilization: 10, resetsAt: null }, 100, NOW).reset).toBe("Reset time unavailable");
    const combined = windowView("5-hour", { utilization: 60, resetsAt: NOW + 80 * 60_000, resets: [NOW + 80 * 60_000, NOW + 185 * 60_000, NOW + 999 * 60_000] }, 200, NOW);
    expect(combined.label).toBe("140/200% remaining");
    expect(combined.fraction).toBe(70);
    expect(combined.reset).toBe("Resets in 1h20m · 3h05m");
    const v = providerUsageView("openai", { fiveHour: null, sevenDay: { utilization: 100, resetsAt: NOW + 1 }, resetCredits: { availableCount: 2, nextExpiresAt: null } }, NOW - 301_000, true, NOW);
    expect(v.badge).toBe("LAST KNOWN");
    expect(v.windows[0]!.tone).toBe("error");
    expect(v.resets).toEqual({ available: 2, nextExpires: null });
    expect(providerUsageView("anthropic", null, NOW, false, NOW)).toMatchObject({ badge: "OFFLINE · LAST KNOWN", empty: true, name: "Anthropic" });
  });
});

describe("Action Button recordings", () => {
  const row = (state: ActionVoiceRecording["state"], error?: string) => actionVoiceRow({ recordingId: "r", createdAt: NOW, durationMs: 72_400, state, ...(error ? { error } : {}) });
  test("lost status requires Retry, a requested discard or a delivered message only needs cleanup", () => {
    const local = (localFailure: ActionVoiceRecording["localFailure"]) => actionVoiceRow({
      recordingId: "r", createdAt: NOW, durationMs: 72_400, state: "failed", localFailure,
    });
    expect(local("metadata")).toMatchObject({ status: "Recording status unavailable.", canRetry: true });
    expect(local("discard")).toMatchObject({ status: "Could not confirm discard.", canRetry: false, delivered: false });
    expect(local("cleanup")).toMatchObject({ status: "Message delivered. Could not remove the recording.", canRetry: false, delivered: true });
  });
  test("length, status and what can be done", () => {
    expect(formatRecordingLength(0)).toBe("0:00");
    expect(formatRecordingLength(72_400)).toBe("1:12");
    expect(formatRecordingLength(300_000)).toBe("5:00");
    expect(row("pending")).toMatchObject({ status: "Not sent yet", stopped: false, canRetry: true });
    expect(row("uploaded")).toMatchObject({ status: "Transcribing", stopped: false, canRetry: false });
    expect(row("no_speech")).toMatchObject({ status: "No speech was detected in the recording.", stopped: true, canRetry: true });
    expect(row("too_short")).toMatchObject({ status: "The recording was too short to transcribe.", stopped: true, canRetry: true });
    expect(row("failed", "provider down").status).toBe("Could not be transcribed: provider down");
    expect(row("pending").title.startsWith("1:12 · ")).toBe(true);
  });
});

describe("usage view: accounts with no 5-hour limit", () => {
  const weekly = { utilization: 34, resetsAt: NOW + 86_400_000 };
  const reset = NOW + 80 * 60_000;

  test("some accounts: the row counts only the limited ones and crosses out the others' share", () => {
    const usage = { fiveHour: { utilization: 1, resetsAt: reset }, sevenDay: weekly, capacity: 200, fiveHourCapacity: 100 };
    const [five, week] = providerUsageView("anthropic", usage, NOW, true, NOW).windows;
    expect(five).toMatchObject({ title: "5-hour", label: "99/100% remaining", fraction: 99, tone: "accent", crossed: 50, scope: "1 of 2 accounts" });
    expect(five!.reset.startsWith("Resets ")).toBe(true);
    expect(week).toMatchObject({ title: "Weekly", label: "166/200% remaining", crossed: 0 });
    expect(week!.scope).toBeUndefined();
    expect(fiveHourShare(usage, 200)).toEqual({ capacity: 100, crossed: 50, limited: 1, total: 2 });
    const line = usageSummaryLine("anthropic", usage, NOW);
    expect(line).toContain("5-hour: 99/100% remaining · resets in 1h20m");
    expect(line).toContain("weekly: 166/200% remaining");
    const chip = compactUsage(usage, NOW)!;
    expect(chip).toMatchObject({ fiveHour: 99, fiveHourCrossed: 50, fiveHourScope: "1 of 2 accounts", tone: "accent" });
    expect(compactFiveHourText(chip)).toBe("99% left");
  });

  test("two of three with the limit keep both resets and scale to 200", () => {
    const resets = [reset, NOW + 185 * 60_000];
    const usage = { fiveHour: { utilization: 150, resetsAt: reset, resets }, sevenDay: weekly, capacity: 300, fiveHourCapacity: 200 };
    const five = providerUsageView("anthropic", usage, NOW, true, NOW).windows[0]!;
    expect(five).toMatchObject({ label: "50/200% remaining", fraction: 25, reset: "Resets in 1h20m · 3h05m", scope: "2 of 3 accounts" });
    expect(five.crossed).toBeCloseTo(33.33, 1);
  });

  test("a limited account running out warns about the 5-hour row even with others unlimited", () => {
    const usage = { fiveHour: { utilization: 95, resetsAt: reset }, sevenDay: weekly, capacity: 200, fiveHourCapacity: 100 };
    expect(providerUsageView("anthropic", usage, NOW, true, NOW).windows[0]).toMatchObject({ label: "5/100% remaining", tone: "warning" });
    expect(compactUsage(usage, NOW)!.tone).toBe("warning");
  });

  test("the limited accounts' usage not reported yet stays unknown, not full or empty alarm", () => {
    const usage = { fiveHour: null, sevenDay: weekly, capacity: 300, fiveHourCapacity: 200 };
    expect(providerUsageView("anthropic", usage, NOW, true, NOW).windows[0]).toMatchObject({ label: "?/200% remaining", fraction: 0, tone: "accent", reset: "Reset time unavailable" });
    expect(compactFiveHourText(compactUsage(usage, NOW)!)).toBe("unknown");
  });

  test("every account: not applicable, never unknown, 0% or a full bar", () => {
    for (const usage of [
      { fiveHour: null, sevenDay: weekly, capacity: 200, fiveHourCapacity: 0 },
      { fiveHour: null, sevenDay: weekly, noFiveHourLimit: true },
    ]) {
      const five = providerUsageView("anthropic", usage, NOW, true, NOW).windows[0]!;
      expect(five).toEqual({ title: "5-hour", fraction: 0, label: "Not applicable", tone: "accent", reset: "", crossed: 100 });
      expect(usageSummaryLine("anthropic", usage, NOW)).toContain("5-hour: not applicable · weekly:");
      const chip = compactUsage(usage, NOW)!;
      expect(chip).toMatchObject({ fiveHour: null, fiveHourCrossed: 100 });
      expect(chip.tone).toBe("accent");
      expect(compactFiveHourText(chip)).toBe("not applicable");
    }
  });

  test("nothing changes for OpenAI or when no account is verified", () => {
    const openai = { fiveHour: null, sevenDay: { utilization: 10, resetsAt: NOW + 1000 } };
    const v = providerUsageView("openai", openai, NOW, true, NOW);
    expect(v.windows.map((w) => w.title)).toEqual(["Weekly"]);
    expect(usageSummaryLine("openai", openai, NOW)).toContain("5-hour: n/a");
    expect(compactFiveHourText(compactUsage(openai, NOW)!)).toBe("unknown");

    const combined = { fiveHour: { utilization: 60, resetsAt: reset, resets: [reset, reset + 1000] }, sevenDay: weekly, capacity: 200 };
    const five = providerUsageView("anthropic", combined, NOW, true, NOW).windows[0]!;
    expect(five).toMatchObject({ label: "140/200% remaining", fraction: 70, crossed: 0 });
    expect(five.scope).toBeUndefined();
    expect(compactUsage(combined, NOW)).toEqual({ fiveHour: 70, weekly: 83, tone: "accent", fiveHourCrossed: 0 });

    const single = { fiveHour: { utilization: 34, resetsAt: reset }, sevenDay: weekly };
    expect(providerUsageView("anthropic", single, NOW, true, NOW).windows[0]).toMatchObject({ label: "66% remaining", crossed: 0 });
  });
});

function claudeAccount(id: string, extra: Partial<ClaudeAccountInfo> = {}): ClaudeAccountInfo {
  return {
    id, email: `${id}@example.com`, plan: "max", configDir: `~/.claude-${id}`, state: "ready", stateDetail: null,
    limitedUntil: null, blockedUntil: null, usage: { fiveHour: { utilization: 10, resetsAt: NOW + 3_600_000 }, sevenDay: { utilization: 20, resetsAt: NOW + 86_400_000 * 2 } },
    usageUpdatedAt: NOW, activeTurns: 0, conversations: [], loginCommand: null, ...extra,
  };
}

function snapshot(accounts: ClaudeAccountInfo[], extra: Partial<AccountsSnapshot["claude"]> = {}): AccountsSnapshot {
  return {
    generatedAt: NOW, enabled: true,
    claude: {
      proxied: false, accounts, combined: null,
      routing: { cacheTtlMs: 3_600_000, fiveHourFloor: 10, weeklyFloor: 10, fiveHourComfort: 50, scoreTie: 0, coldMoveRatio: 1 },
      nextNewWork: { account: accounts[0]?.id ?? "main", detail: "" },
      currentConversation: { convId: "c1", account: accounts[1]?.id ?? null, lastUsedAt: NOW, warm: true },
      ...extra,
    },
    openai: { proxied: false, accounts: [{ index: 1, email: "jane@corp.io", displayName: null, plan: "pro", current: true }, { index: 2, email: null, displayName: "Work", plan: null, current: false }] },
  };
}

describe("accounts view (tui/src/accountsscreen.ts)", () => {
  test("row states, tags, current and new work", () => {
    const snap = snapshot([
      claudeAccount("main"),
      claudeAccount("max2", { state: "limited", limitedUntil: NOW + 2 * 3_600_000 }),
      claudeAccount("max3", { state: "blocked", stateDetail: "401", blockedUntil: NOW + 600_000 }),
      claudeAccount("max4", { state: "signed_out", loginCommand: "claude login" }),
      claudeAccount("max5", { state: "not_subscription", stateDetail: "api key" }),
      claudeAccount("max6", { state: "unchecked" }),
    ]);
    const v = accountsView(snap, { fiveHour: { utilization: 50, resetsAt: NOW + 60_000 }, sevenDay: null }, false, NOW);
    const [claude, openai] = v.sections;
    expect(claude!.rows.map((r) => r.dot)).toEqual(["success", "warning", "error", "error", "warning", "muted"]);
    expect(claude!.rows[0]!.tag).toEqual({ tone: "muted", text: "new work" });
    expect(claude!.rows[1]!.tag).toEqual({ tone: "warning", text: "limited 2h" });
    expect(claude!.rows[1]!.current).toBe(true);
    expect(claude!.rows[2]!.note!.map((s) => s.text).join("")).toBe("blocked: 401 · retry in 10m");
    expect(claude!.rows[4]!.note!.map((s) => s.text).join("")).toBe("not a subscription (api key)");
    expect(claude!.rows[5]!.note!.map((s) => s.text).join("")).toBe("checking…");
    expect(claude!.rows[0]!.windows![0]).toEqual({ pct: 10, reset: "1h" });
    expect(v.notes.some((n) => n.map((s) => s.text).join("") === "sign in max4: claude login")).toBe(true);
    expect(openai!.columns).toBe(false);
    expect(openai!.rows[0]).toMatchObject({ name: "jane@corp.io", current: true, dot: "success" });
    expect(openai!.rows[0]!.windows![0]).toEqual({ pct: 50, reset: "1m" });
    expect(openai!.rows[1]).toMatchObject({ name: "Work", current: false });
    expect(openai!.rows[1]!.windows).toBeUndefined();
    expect(accountsView(snap, null, true, NOW).sections[1]!.rows[0]!.name).toBe("j***@corp.io");
  });
  test("an account with no 5-hour limit shows n/a; one not reported yet shows nothing", () => {
    const weekly = { utilization: 20, resetsAt: NOW + 86_400_000 };
    const rows = accountsView(snapshot([
      claudeAccount("ultra", { usage: { fiveHour: null, sevenDay: weekly, noFiveHourLimit: true } }),
      claudeAccount("fresh", { usage: { fiveHour: null, sevenDay: weekly } }),
      claudeAccount("max"),
    ]), null, false, NOW).sections[0]!.rows;
    expect(rows[0]!.windows![0]).toEqual({ pct: 0, reset: "", notApplicable: true });
    expect(rows[0]!.windows![1]!.pct).toBe(20);
    expect(rows[1]!.windows![0]).toBeNull();
    expect(rows[2]!.windows![0]!.pct).toBe(10);
    expect(rows[2]!.windows![0]!.notApplicable).toBeUndefined();
  });
  test("routing notes", () => {
    const near = claudeAccount("max2", { usage: { fiveHour: { utilization: 95, resetsAt: NOW + 1000 }, sevenDay: { utilization: 1, resetsAt: NOW + 1000 } } });
    const snap = snapshot([claudeAccount("main"), near]);
    expect(routingNote(snap.claude, NOW)!.map((s) => s.text).join("")).toBe("max2 is near its 5-hour limit → new work goes to main");
    expect(routingNote({ ...snap.claude, nextNewWork: null }, NOW)).toEqual([{ tone: "warning", text: "no account can take new work" }]);
    expect(routingNote({ ...snap.claude, nextNewWork: { account: "max2", detail: "" } }, NOW)!.map((s) => s.text).join("")).toBe("every account is near a limit → new work goes to max2");
    const remote = accountsView(snapshot([claudeAccount("main")], { remote: { alias: "whale", host: null, state: "disconnected", message: "ssh refused" } }), null, false, NOW);
    expect(remote.notes[0]!.map((s) => s.text).join("")).toBe("/proxy whale down: ssh refused");
  });
  test("loading, proxied, censoring", () => {
    expect(accountsView(null, null, false, NOW)).toEqual({ loading: true, sections: [], notes: [] });
    const p = accountsView(snapshot([], { proxied: true }), null, false, NOW);
    expect(p.sections[0]).toMatchObject({ label: "Claude", proxiedLine: "the remote daemon's login (/proxy)" });
    expect(censorEmail("jane@corp.io")).toBe("j***@corp.io");
    expect(censorEmail("not-an-email")).toBe("******");
  });
});

describe("activity rows (tui/src/activitypanel.ts)", () => {
  test("goal first, Chrono wait hidden, labels, colours, subscriptions divider", () => {
    const conv = summary("c1", {
      tasks: [
        { id: "child", kind: "subagent", title: "research", startedAt: NOW - 5000 },
        { id: "t-agent", kind: "background", title: "", startedAt: NOW - 70_000, toolName: "Agent" },
        { id: "chrono:abc", kind: "chrono", title: "ping", startedAt: NOW - 1000, dueAt: NOW + 90_000, chronoMode: "wake" },
        { id: "chrono:wait:1", kind: "chrono", title: "wait", startedAt: NOW, chronoMode: "wait" },
        { id: "b1", kind: "background", title: "npm run dev", startedAt: NOW - 3_700_000, toolName: "bash" },
      ],
      integrations: [{ id: "i1", toolName: "discord", sourceId: "s", label: "#general", delivery: "wake", status: "active", createdAt: 1 }],
    }) as ConversationSummary;
    const goal = { objective: "ship it", status: "paused" as const, createdAt: NOW - 1000, updatedAt: NOW, turns: 2, reason: "waiting on CI" };
    const tools = new Map([["chrono", { name: "chrono", label: "Chrono", color: "#123456" }]]);
    const rows = activityRows({ summary: conv, goal, tools, styles: [{ cmd: "discord", label: "Discord", color: "#5865f2" }] }, NOW);
    expect(rows.map((r) => r.label)).toEqual(["◇ Goal", "◆ Exocortex", "◆ Agent", "◷ Chrono", "$ Bash", "Discord"]);
    expect(rows[0]).toMatchObject({ title: "ship it — waiting on CI", time: "paused", color: "#c792ea" });
    expect(rows[2]!.title).toBe("Subagent task");
    expect(rows[3]).toMatchObject({ time: "in 2m", color: "#123456" });
    expect(rows[4]).toMatchObject({ time: "1h 1m", color: "#d19a66" });
    expect(rows[5]).toMatchObject({ title: "#general", time: "wake active", divider: "Subscriptions", color: "#5865f2" });
    expect(activityCount({ summary: conv, goal, tools, styles: [] })).toBe(6);
    expect(activityCount({ summary: conv, goal: { ...goal, status: "complete" }, tools, styles: [] })).toBe(5);
  });
});

describe("BTW reducer + replay (tui/src/btw)", () => {
  const started: Event = { type: "btw_started", sessionId: "s1", convId: "c1", query: "why?", provider: "anthropic", model: "m", startedAt: 1 };
  test("streams by session/turn, ignores stale sessions, closes", () => {
    let p = reduceBtw(null, started as never) as BtwPanel;
    expect(p.phase).toBe("running");
    p = reduceBtw(p, { type: "btw_thinking_chunk", convId: "c1", sessionId: "s1", text: "hm" } as never)!;
    p = reduceBtw(p, { type: "btw_text_chunk", convId: "c1", sessionId: "s1", text: "Because" } as never)!;
    p = reduceBtw(p, { type: "btw_text_chunk", convId: "c1", sessionId: "s1", text: " reasons." } as never)!;
    const same = reduceBtw(p, { type: "btw_text_chunk", convId: "c1", sessionId: "OTHER", text: "x" } as never);
    expect(same).toBe(p);
    expect(p.turns[0]!.blocks).toEqual([{ type: "thinking", text: "hm" }, { type: "text", text: "Because reasons." }]);
    p = reduceBtw(p, { type: "btw_finished", convId: "c1", sessionId: "s1", endedAt: 2 } as never)!;
    expect(p.phase).toBe("complete");
    p = reduceBtw(p, { type: "btw_followup_started", convId: "c1", sessionId: "s1", turnId: "t2", query: "and?", startedAt: 3 } as never)!;
    expect(p.turns.length).toBe(2);
    expect(p.phase).toBe("running");
    p = reduceBtw(p, { type: "btw_error", convId: "c1", sessionId: "s1", turnId: "t2", message: "boom", endedAt: 4 } as never)!;
    expect(p.phase).toBe("error");
    expect(p.turns[1]!.status).toBe("boom");
    expect(turnHasAnswer(p.turns[1]!)).toBe(false);
    expect(reduceBtw(p, { type: "btw_closed", convId: "c1", sessionId: "nope" } as never)).toBe(p);
    expect(reduceBtw(p, { type: "btw_closed", convId: "c1", sessionId: "s1" } as never)).toBeNull();
    expect(reduceBtw(p, { type: "btw_snapshot", convId: "c1", btw: null } as never)).toBeNull();
  });
  test("snapshot projection upgrades text-only sessions", () => {
    const p = projectBtw("c1", { sessionId: "s", query: "q", provider: "anthropic", model: "m", startedAt: 1, endedAt: 2, phase: "complete", text: "answer", status: "Complete" })!;
    expect(p.turns).toEqual([{ id: "s", query: "q", startedAt: 1, endedAt: 2, phase: "complete", blocks: [{ type: "text", text: "answer" }], text: "answer", status: "Complete" }]);
  });
  test("replay settles on btw_mutation_settled / session events, never on snapshots alone", () => {
    const r = new BtwMutationReplay();
    r.record({ type: "btw_query", sessionId: "s1", convId: "c1", query: "q", startedAt: 1 });
    r.settle({ type: "btw_snapshot", convId: "c1", btw: null } as Event);
    expect(r.size).toBe(1);
    r.settle(started);
    expect(r.size).toBe(0);
    r.record({ type: "btw_followup", convId: "c1", sessionId: "s1", turnId: "t2", query: "q", startedAt: 1 });
    r.settle({ type: "btw_mutation_settled", convId: "c1", sessionId: "s1", turnId: "t9", mutation: "followup" } as Event);
    expect(r.size).toBe(1);
    r.settle({ type: "btw_mutation_settled", convId: "c1", sessionId: "s1", turnId: "t2", mutation: "followup" } as Event);
    expect(r.size).toBe(0);
    r.record({ type: "btw_close", convId: "c1", sessionId: "s1" });
    r.settle({ type: "btw_closed", convId: "c1", sessionId: "s1" } as Event);
    expect(r.size).toBe(0);
  });
});

describe("completion rule (tui/src/ping.ts)", () => {
  const base = summary("c1") as ConversationSummary;
  test("streaming → idle of a chain he waits on, with no stop reason, queue or sleep", () => {
    const owner = { ownerTurnFinished: true };
    expect(isCompletion({ prev: { streaming: true }, next: base, queued: 0, ...owner })).toBe(true);
    // A chain of only notifications, wakes or subagent reports is quiet work (TUI shouldPingForStreamCompletion).
    expect(isCompletion({ prev: { streaming: true }, next: base, queued: 0 })).toBe(false);
    expect(isCompletion({ prev: { streaming: false }, next: base, queued: 0, ...owner })).toBe(false);
    expect(isCompletion({ prev: { streaming: true }, next: base, queued: 1, ...owner })).toBe(false);
    expect(isCompletion({ prev: { streaming: true }, next: base, queued: 0, streamStopReason: "user", ...owner })).toBe(false);
    const sleeping = { ...base, tasks: [{ id: "chrono:sleep:1", kind: "chrono" as const, title: "", startedAt: 1, chronoMode: "sleep" as const }] };
    expect(isCompletion({ prev: { streaming: true }, next: sleeping, queued: 0, ...owner })).toBe(false);
  });

  test("owner chat pings (docs/owner-chat.md): sent messages always; his reply in the chat view, the chain end elsewhere", () => {
    const chat = { ...base, ownerChat: true as const };
    const idle = { prev: { ...chat, streaming: true } };
    // A sent message pings in every view.
    expect(pingFor({ summary: chat, ownerMessage: true }, idle.prev, 0, true)).toBe("sent");
    expect(pingFor({ summary: chat, ownerMessage: true }, idle.prev, 0, false)).toBe("sent");
    // Chat view: his reply, even while queued quiet turns carry the chain on; not the chain's end.
    expect(pingFor({ summary: { ...chat, streaming: true }, ownerReply: true }, idle.prev, 2, true)).toBe("reply");
    // His chain ending in an error pings once (ownerTurnFailed); a clean end that sent nothing never does.
    expect(pingFor({ summary: chat, ownerTurnFinished: true, ownerTurnFailed: true }, idle.prev, 0, true)).toBe("error");
    expect(pingFor({ summary: chat, ownerTurnFinished: true }, idle.prev, 0, true)).toBeNull();
    // Quiet work never pings.
    expect(pingFor({ summary: chat }, idle.prev, 0, true)).toBeNull();
    expect(pingFor({ summary: chat }, idle.prev, 0, false)).toBeNull();
    // Messages/Work views (and conversations without a chat) keep the chain-end ping.
    expect(pingFor({ summary: chat, ownerTurnFinished: true }, idle.prev, 0, false)).toBe("finished");
    expect(pingFor({ summary: { ...chat, streaming: true }, ownerReply: true }, idle.prev, 0, false)).toBeNull();
    expect(pingFor({ summary: base, ownerTurnFinished: true }, { ...base, streaming: true }, 0, true)).toBe("finished");
  });

  test("ping bodies: the sent message, the stamped reply", () => {
    const entries = [
      { type: "user" as const, text: "q" },
      { type: "ai" as const, blocks: [{ type: "text" as const, text: "My answer" }], metadata: { startedAt: 1, endedAt: 2, model: "m", tokens: 1, ownerReply: true } },
      { type: "system" as const, text: "Heads up: rent is due", metadata: { startedAt: 3, endedAt: 3, model: "m", tokens: 0, kind: "sent_message", sent: { route: "terminal" as const } } },
      { type: "user" as const, text: "[chrono wake: x] check" },
      { type: "ai" as const, blocks: [{ type: "text" as const, text: "quiet log" }], metadata: { startedAt: 4, endedAt: 5, model: "m", tokens: 1, ownerReply: false } },
    ];
    expect(lastSentText(entries)).toBe("Heads up: rent is due");
    expect(lastReplyText(entries)).toBe("My answer");
    expect(lastReplyText(entries.slice(3))).toBeNull();
  });
  test("snippet = first line of the final response", () => {
    expect(snippetFromText("## Done\n\nAll good")).toBe("Done");
    expect(snippetFromText("x".repeat(400))!.length).toBe(160);
    expect(lastAssistantText([{ type: "user", text: "q" }, { type: "ai", blocks: [{ type: "text", text: "first" }, { type: "tool_call", toolCallId: "1", toolName: "bash", input: {}, summary: "" }, { type: "text", text: "final" }], metadata: null }])).toBe("final");
    // A queued message may already follow the finished answer.
    expect(lastAssistantText([{ type: "ai", blocks: [{ type: "text", text: "answer" }], metadata: null }, { type: "user", text: "queued" }])).toBe("answer");
    expect(lastAssistantText([{ type: "ai", blocks: [{ type: "text", text: "older" }], metadata: null }, { type: "user", text: "q" }, { type: "ai", blocks: [{ type: "tool_call", toolCallId: "1", toolName: "bash", input: {}, summary: "" }], metadata: null }])).toBeNull();
    expect(notificationTitle("pending")).toBe("New chat");
    expect(notificationTitle(" Build fix ")).toBe("Build fix");
  });
});

describe("diagnostics", () => {
  test("boot history collapses repeated boots of one version", () => {
    let b = appendBoot([], { version: "v1", source: "downloaded", shellBuild: 1 }, 1);
    b = appendBoot(b, { version: "v1", source: "downloaded", shellBuild: 1 }, 2);
    b = appendBoot(b, { version: "v2", source: "downloaded", shellBuild: 1 }, 3);
    b = appendBoot(b, { version: "v1", source: "downloaded", shellBuild: 1, rolledBackFrom: "v2" }, 4);
    expect(b.map((x) => [x.version, x.boots, x.rolledBackFrom ?? null])).toEqual([["v1", 2, null], ["v2", 1, null], ["v1", 1, "v2"]]);
  });
  test("update-server HTTP responses", () => {
    const r = parseHttpResponse(new TextEncoder().encode("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n[]"));
    expect(r).toEqual({ status: 200, body: "[]" });
  });
});
