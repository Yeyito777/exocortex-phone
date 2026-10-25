/**
 * Folded turns and notifications (PAR-402…PAR-405), with the fake bridge (no
 * daemon): history reads as a plain chat (PAR-407): a finished turn's work and
 * the notifications it answered leave only a thin mark at the left edge (tap to
 * open), "Show all work" opens everything, and the live turn shows only its
 * newest step under "Working".
 *
 *   bun run build && bun run serve:dist &   # then:
 *   bun e2e/turn-fold.ts [--entries=<display entries .json>]
 *
 * `--entries` also screenshots a real conversation's history (e.g. exported
 * from an exotest instance). Screenshots: web/.artifacts/turn-fold/.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { openPhone } from "./browser";
import { ARTIFACTS } from "./daemon";

const OUT = join(ARTIFACTS, "turn-fold");
mkdirSync(OUT, { recursive: true });
const entriesFlag = process.argv.find((a) => a.startsWith("--entries="))?.slice("--entries=".length);

function assert(c: unknown, m: string): asserts c { if (!c) throw new Error(m); }

const MODEL = "claude-opus-5-5";
let t = Date.UTC(2026, 9, 20, 14, 0, 0);
let call = 0;
const user = (text: string, automation?: { kind: string; sourceId?: string }) => {
  t += 60_000;
  return { type: "user", text, metadata: { startedAt: t, endedAt: t, model: MODEL, tokens: 0, ...(automation ? { automation } : {}) } };
};
const ai = (steps: Array<[string, string] | string>, final: string) => {
  const blocks: unknown[] = [];
  for (const step of steps) {
    if (typeof step === "string") { blocks.push({ type: "text", text: step }); continue; }
    const id = `c${++call}`;
    blocks.push({ type: "tool_call", toolCallId: id, toolName: "bash", input: { command: step[0] }, summary: step[0] });
    blocks.push({ type: "tool_result", toolCallId: id, toolName: "bash", output: step[1], isError: false });
  }
  blocks.push({ type: "text", text: final });
  return { type: "ai", blocks, metadata: { startedAt: t + 1000, endedAt: t + 15_000, model: MODEL, tokens: 900, generationThroughput: { provider: "anthropic", model: MODEL, rates: [82] } } };
};

// The TUI demo's synthetic conversation: real prompts between every kind of notification.
const synthetic = [
  user("can you check whether the calendar has anything for tomorrow and tell me if I should leave earlier for MAT137?"),
  ai(["Let me look at tomorrow's calendar and the TTC status.", ["cal events --from 2026-10-21 --to 2026-10-22", "09:10 MAT137"], ["google search 'TTC line 1 delays today'", "regular service"]],
    "Tomorrow: **MAT137 at 09:10** in MP 102, CSC110 tutorial at 13:00, and **PS3 due 18:00**. Line 1 is running normally, so your usual 08:25 departure is fine."),
  user("[notification] Subagent completed: exo:1792542985334-1cdtmi Task: Exocortex TUI: wider expanded Tasks panel.\n\nResult: Merged tasks-panel-wide-expand into main (3321d23a) and pushed. Tests: 412 pass, typecheck clean.", { kind: "subagent_completion" }),
  ai([["git -C ~/Workspace/exocortex log --oneline -3", "3321d23a Merge"]], "The Tasks panel change is merged and pushed (3321d23a)."),
  // The owner's own DM, relayed: it reads as their message.
  user("[notification] Discord/paramount · DM\nYeyito [ch:1031060518775038003]\n\n→ Yeyito <@310543961825738754> [owner]:\nyo did the tasks panel thing land? also remind me to email my TA tonight\n[msg:1562297770168291348]\n\nAction: Discord notification for `paramount`.\n\nFilter output:\nRoute: owner (Yeyito) · dm", { kind: "external_notification" }),
  ai([["discord send -a paramount 1031060518775038003 'Yes, merged and live.'", "sent"], ["cal event create --title 'Email CSC110 TA' --date 2026-10-20 --start 20:00", "created"]], "Replied on Discord and added a 20:00 deadline for the TA email."),
  user("[chrono wake: chrono:cc58afc4-d9e9-437c-a3e4-aeb2831ef5e2] Pushy check: did Yeyito send the TA email? If not, nudge him on Discord.", { kind: "chrono_wake" }),
  ai([["gmail search 'to:ta' --since 6h", "(no results)"]], "No TA email yet, so I nudged him on Discord."),
  user("[notification] Background task finished: task_31 `bun test` in ~/Workspace/exocortex/tui (exit 0, 48s)", { kind: "background_task_completion" }),
  ai([], "Background test run passed (exit 0)."),
  user("ok thanks. what's left on my plate today?"),
  ai(["Checking the calendar and inbox.", ["cal events --from 2026-10-20 --to 2026-10-21", "20:00 Deadline"], ["gmail list --unread --limit 5", "2 receipts"]],
    "Left today: **email your CSC110 TA by 20:00**. Inbox only has two receipts, nothing that needs you."),
];

const s = await openPhone("bridge=fake&safe=47,34");
const p: Page = s.page;
await p.waitForFunction(() => !!(window as any).__exoApp, null, { timeout: 15000 });
await p.evaluate(() => {
  const app = (window as any).__exoApp;
  app.daemon.tools.value = new Map([["bash", { name: "bash", label: "$", color: "#d19a66" }]]);
  app.daemon.externalStyles.value = [
    { cmd: "gmail", label: "Gmail", color: "#4ddbb7" },
    { cmd: "discord", label: "Discord", color: "#5865f2" },
    { cmd: "cal", label: "Calendar", color: "#1d9bf0" },
    { cmd: "google", label: "Google", color: "#ea4335" },
  ];
  app.settings.update({ showTurnWork: false });
});

async function show(id: string, entries: unknown[]) {
  await p.evaluate(({ id, entries }) => {
    const app = (window as any).__exoApp;
    const store = app.transcripts.get(id);
    const n = entries.filter((e: any) => e.type !== "system_instructions").length;
    store.dispatch({ type: "conversation_loaded", convId: id, provider: "anthropic", model: "claude-opus-5-5", effort: "high", fastMode: false, entries,
      historyStartIndex: 0, historyTotalEntries: n, hasOlderHistory: false, contextTokens: 1000, toolOutputsIncluded: true });
    app.ui.openConvId.value = id;
    app.setPage("chat");
  }, { id, entries });
  await p.waitForFunction((id) => document.querySelector(".transcript.placed") && (window as any).__exoApp.ui.openConvId.value === id, id, { timeout: 10000 });
  await p.waitForTimeout(500);
}
const shot = (name: string) => p.screenshot({ path: join(OUT, `${name}.png`) });
const count = (sel: string) => p.locator(sel).count();
const toBottom = async () => { await p.evaluate(() => { const t = document.querySelector(".transcript")!; t.scrollTop = t.scrollHeight; }); await p.waitForTimeout(400); };
const scrollTo = (sel: string) => p.evaluate((sel) => document.querySelector(sel)?.scrollIntoView({ block: "center" }), sel);

// 1. Folded by default (gutter style, PAR-407): a plain chat, a thin mark where work is folded.
await show("fold", synthetic);
assert(await count(".row-user.automated") === 0, "a notification still renders as the user's bubble");
assert(await count(".row-notification") === 0, "notifications leave no row");
assert(await count(".turn-fold") === 0, "turns leave no work row");
assert((await p.locator(".row-user .bubble-text").allTextContents()).some((t) => t === "yo did the tasks panel thing land? also remind me to email my TA tonight"), "the owner's relayed DM is their bubble");
assert(await count(".blk-tool") === 0, "finished turns show no tool calls");
assert(await count(".gutter-mark") === 6, "one mark per reply with folded work or a notification");
await shot("01-folded-bottom");
await scrollTo(".row-user");
await shot("02-folded-top");

// 2. Tap a mark: that spot opens.
await p.locator(".gutter-mark").first().click();
await p.waitForTimeout(300);
assert(await count(".blk-tool") === 2, "the tapped turn shows its two tool calls");
assert(await count(".gutter-mark.open") === 1, "only that spot opens");
await shot("03-turn-tapped-open");
await p.locator(".gutter-mark.open").first().click();
await p.waitForTimeout(200);

// 3. The notification's spot: the notification (in full, on the left) and its work,
// below where the tap was, in order (the mark moves to the top of what opened).
const tappedTop = await p.locator(".gutter-mark").nth(1).evaluate((b) => b.closest(".vrows > [data-key]")!.getBoundingClientRect().top);
await p.locator(".gutter-mark").nth(1).click();
await p.waitForTimeout(400);
const opened = await p.evaluate(() => {
  const rows = [...document.querySelectorAll<HTMLElement>(".vrows > [data-key]")].filter((r) => r.getBoundingClientRect().height > 0);
  const firstOpen = rows.find((r) => r.querySelector(":scope > .gutter-mark.open"))!;
  const at = (sel: string) => rows.findIndex((r) => r.matches(sel) || !!r.querySelector(sel));
  return { top: firstOpen.getBoundingClientRect().top, first: rows.indexOf(firstOpen), note: at(".row-notification.open"), tool: at(".blk-tool"), reply: rows.findIndex((r) => r.textContent!.includes("The Tasks panel change is merged")) };
});
assert(Math.abs(opened.top - tappedTop) < 3, `the opened spot starts where the tap was (${opened.top} vs ${tappedTop})`);
assert(opened.first === opened.note && opened.note < opened.tool && opened.tool <= opened.reply, `opened in order below the mark: ${JSON.stringify(opened)}`);
assert(await count(".row-notification.open") === 1, "the tapped spot shows its notification");
assert(await count(".blk-tool") === 1, "and its work");
assert(await count(".gutter-mark.open") === 2, "the mark runs down everything that opened");
await scrollTo(".row-notification.open");
await shot("04-notification-tapped-open");
await p.locator(".gutter-mark.open").first().click();
await p.waitForTimeout(200);
assert(await count(".row-notification") === 0, "a tap closes it again");

// 3b. With marks off nothing shows at all.
await p.evaluate(() => (window as any).__exoApp.settings.update({ foldMarks: false }));
await p.waitForTimeout(300);
assert(await count(".gutter-mark") === 0, "marks off: no marks");
assert(await count(".blk-tool") === 0 && await count(".row-notification") === 0, "and still no work");
await shot("04b-marks-off");
await p.evaluate(() => (window as any).__exoApp.settings.update({ foldMarks: true }));

// 4. Show all work (the TUI's Ctrl+O), from the chat menu or Settings.
await p.evaluate(() => (window as any).__exoApp.settings.update({ showTurnWork: true }));
await p.waitForTimeout(400);
assert(await count(".row-notification.open") === 3, "Show all work opens every notification");
assert(await count(".blk-tool") === 8, "Show all work shows every tool call");
assert(await count(".gutter-mark") === 0, "no marks when everything shows");
await shot("05-show-all-bottom");
await scrollTo(".row-notification");
await shot("06-show-all-top");
await p.evaluate(() => (window as any).__exoApp.settings.update({ showTurnWork: false }));

// 4b. Find in chat opens the folded spot holding the hit.
await p.locator('[aria-label="Conversation menu"]').click();
await p.locator(".action-item", { hasText: "Find in chat" }).click();
await p.locator(".find-input").fill("TTC line 1");
await p.waitForTimeout(400);
await p.locator(".find-hit").first().click();
await p.waitForTimeout(800);
assert(await count(".gutter-mark.open") === 1, "Find in chat opened the folded spot holding its hit");
assert((await p.locator(".blk-tool").allTextContents()).some((t) => t.includes("TTC line 1")), "the hit is visible");
await shot("05b-find-opened-turn");
await p.locator(".gutter-mark.open").first().click();

// 4c. The queue shows only the owner's own messages; Show all work adds notifications, in the automated bubble.
await p.evaluate(() => {
  const app = (window as any).__exoApp;
  app.sidebar.queue.value = [
    { id: "q1", convId: "fold", text: "[notification] Gmail · new mail from TA: office hours moved to 15:00", timing: "next-turn", source: "daemon", automation: { kind: "external_notification" } },
    { id: "q2", convId: "fold", text: "also check if PS3 is still due 18:00", timing: "next-turn", source: "daemon" },
  ];
});
await p.waitForTimeout(300);
assert(await count(".row-user.queued") === 1 && await count(".row-user.queued.automated") === 0, "folded: only the owner's queued message shows");
await toBottom();
await shot("11-queue-folded");
await p.evaluate(() => (window as any).__exoApp.settings.update({ showTurnWork: true }));
await p.waitForTimeout(400);
assert(await count(".row-user.queued.automated") === 1, "Show all work: the queued notification shows, in the automated bubble");
assert((await p.locator(".row-user.queued.automated .queued-label").textContent())?.startsWith("⚙ Notification · from Gmail · new mail from TA"), "its label says why it is there");
await toBottom();
await shot("12-queue-show-all");
await p.evaluate(() => { const app = (window as any).__exoApp; app.settings.update({ showTurnWork: false }); app.sidebar.queue.value = []; });

// 4c'. Show all work closes what was opened one by one, either way (the TUI's Ctrl+O).
await p.locator(".gutter-mark").first().click();
await p.waitForTimeout(300);
assert(await count(".gutter-mark.open") > 0, "opened one");
await p.evaluate(() => (window as any).__exoApp.settings.update({ showTurnWork: true }));
await p.waitForTimeout(300);
await p.evaluate(() => (window as any).__exoApp.settings.update({ showTurnWork: false }));
await p.waitForTimeout(300);
assert(await count(".gutter-mark.open") === 0 && await count(".blk-tool") === 0, "Show all work off leaves everything folded");

// 4d. The earlier rows look stays behind a hidden setting.
await p.evaluate(() => (window as any).__exoApp.settings.update({ foldStyle: "rows" }));
await p.waitForTimeout(300);
assert(await count(".turn-fold") === 6 && await count(".gutter-mark") === 0, "foldStyle rows: one work row per turn");
// Opening a notification's turn: its row stays where it was tapped and leads, then the notification, then the work.
const rowTop = await p.locator(".turn-fold", { hasText: /Subagent completion/i }).first().evaluate((b) => b.getBoundingClientRect().top);
await p.locator(".turn-fold", { hasText: /Subagent completion/i }).first().click();
await p.waitForTimeout(400);
const rowsOpen = await p.evaluate(() => {
  const head = document.querySelector<HTMLElement>(".turn-fold.open")!;
  const note = document.querySelector<HTMLElement>(".row-notification.open .bubble")!;
  const tool = document.querySelector<HTMLElement>(".blk-tool")!;
  return { head: head.getBoundingClientRect().top, note: note.getBoundingClientRect().top, tool: tool.getBoundingClientRect().top, inNote: !!head.closest(".row-notification") };
});
assert(rowsOpen.inNote && rowsOpen.head < rowsOpen.note && rowsOpen.note < rowsOpen.tool, `rows: the turn row leads its notification and work: ${JSON.stringify(rowsOpen)}`);
assert(Math.abs(rowsOpen.head - rowTop) < 3, `rows: the turn row stays where it was tapped (${rowsOpen.head} vs ${rowTop})`);
await p.locator(".turn-fold.open").first().click();
await p.waitForTimeout(300);
assert(await count(".turn-fold.open") === 0 && await count(".row-notification") === 0, "rows: tapping the row again folds it");
await p.evaluate(() => (window as any).__exoApp.settings.update({ foldStyle: "gutter" }));
await p.waitForTimeout(300);

// 4e. A turn a notice split (a daemon restart mid-turn): its folded first part leaves no lone footer.
await show("split", [
  user("start"), ai([], "ok"),
  user("[notification] Subagent completed: exo:1 Task: x", { kind: "subagent_completion" }),
  { ...ai([["ssh zurich uptime", "up"]], ""), blocks: [{ type: "tool_call", toolCallId: "s1", toolName: "bash", input: { command: "ssh zurich uptime" }, summary: "ssh zurich uptime" }, { type: "tool_result", toolCallId: "s1", toolName: "bash", output: "up", isError: false }] },
  { type: "system", text: "✗ Daemon restarted", metadata: { startedAt: t + 1, endedAt: t + 1, model: "", tokens: 0, system: true } },
  ai([["ssh zurich df", "ok"]], "All healthy."),
]);
assert(await count(".meta-line") === 2, `no lone footer before the notice (${await count(".meta-line")} footers)`);

// 4f. A top-level conversation's own subagents: their messages and notices fold away; Show all work
// shows them as the automated bubble, from the subagent. A subagent's own conversation keeps its parent's prompts.
await p.evaluate(() => {
  const app = (window as any).__exoApp;
  const summary = (id: string, title: string, parentConversationId?: string) => [id, { id, title, provider: "anthropic", model: "claude-opus-5-5", effort: "high", fastMode: false, createdAt: 1, updatedAt: 1, messageCount: 2, marked: false, pinned: false, streaming: false, unread: false, sortOrder: 0, folderId: null, ...(parentConversationId ? { parentConversationId } : {}) }];
  app.sidebar.conversations.value = new Map([...app.sidebar.conversations.value, summary("wren", "rebuild twitter iphone app"), summary("timeline", "You are the timeline feature agent", "wren")]);
});
const childEntries = [
  user("build the timeline"), ai([], "Delegated to the timeline agent."),
  user("FYI: the feed API changed shape.", { kind: "exo_send", sourceId: "timeline" }), ai([], "Noted the API change."),
  user("[notification] Subagent replied (still working): exo:timeline\nTask: timeline\nWoken by: your message\n\nResult:\nfeed half done", { kind: "subagent_completion", sourceId: "timeline" }), ai([], "It is still working."),
  user("[notification] Subagent completed: exo:timeline\nTask: timeline\n\nResult:\nTimeline merged as 3f2a1c.", { kind: "subagent_completion", sourceId: "timeline" }), ai([["git log -1", "3f2a1c"]], "Timeline is in."),
];
await show("wren", childEntries);
assert(await count(".row-user.automated") === 0 && await count(".row-notification") === 0, "top-level: its subagents' messages leave no row");
assert((await p.locator(".transcript").textContent())?.includes("Timeline is in.") && !(await p.locator(".transcript").textContent())?.includes("feed API changed"), "top-level: the replies stay, the subagent's words fold");
await shot("10b-subagent-folded");
await p.evaluate(() => (window as any).__exoApp.settings.update({ showTurnWork: true }));
await p.waitForTimeout(400);
const childLabels = await p.locator(".row-notification.open .automation-label").allTextContents();
assert(JSON.stringify(childLabels) === JSON.stringify(["⚙ Exo delegation · from You are the timeline feature agent", "⚙ Subagent completion · from You are the timeline feature agent", "⚙ Subagent completion · from You are the timeline feature agent"]), `Show all work: automated bubbles from the subagent: ${JSON.stringify(childLabels)}`);
await shot("10c-subagent-show-all");
await p.evaluate(() => (window as any).__exoApp.settings.update({ showTurnWork: false }));
await show("timeline", [user("Rebuild the timeline.", { kind: "exo_send", sourceId: "wren" }), ai([], "On it.")]);
assert((await p.locator(".row-user.automated .automation-label").allTextContents()).join() === "⚙ Exo delegation · from rebuild twitter iphone app", "a subagent keeps its parent's prompt in view");

// 5. The live turn: only the newest command, under a working row.
await show("live", [user("Run ls, sleep 20, uname -a and sleep 40, one per tool call, then say done.")]);
await p.evaluate(() => {
  const store = (window as any).__exoApp.transcripts.get("live");
  const startedAt = Date.now() - 37_000;
  store.dispatch({ type: "streaming_started", convId: "live", startedAt, model: "claude-opus-5-5", provider: "anthropic", snapshotKind: "start" });
  const steps = [["ls /tmp | head -3", "a\nb\nc"], ["sleep 20 && echo first", "first"], ["uname -a", "Linux whale 7.0.2-arch1-1"]];
  steps.forEach(([cmd, out], i) => {
    store.dispatch({ type: "tool_call", convId: "live", toolCallId: `l${i}`, toolName: "bash", input: { command: cmd }, summary: cmd });
    store.dispatch({ type: "tool_result", convId: "live", toolCallId: `l${i}`, toolName: "bash", output: out, isError: false });
  });
  store.dispatch({ type: "tool_call", convId: "live", toolCallId: "l3", toolName: "bash", input: { command: "sleep 40 && echo second" }, summary: "sleep 40 && echo second" });
});
await p.waitForTimeout(500);
assert(await count(".turn-fold.working-row") === 1, "the live turn has a working row");
assert(await count(".row-assistant.live .blk-tool") === 1, "the live turn shows only its newest command");
await shot("07-live-turn");

// 6. ...and once it finishes, a folded turn like the others.
await p.evaluate(() => {
  const store = (window as any).__exoApp.transcripts.get("live");
  const blocks = store.pending.peek().blocks;
  store.dispatch({ type: "tool_result", convId: "live", toolCallId: "l3", toolName: "bash", output: "second", isError: false });
  store.dispatch({ type: "message_complete", convId: "live", blocks: [...blocks, { type: "tool_result", toolCallId: "l3", toolName: "bash", output: "second", isError: false }, { type: "text", text: "done." }], endedAt: Date.now(), tokens: 120 });
});
await p.waitForTimeout(500);
assert(await count(".turn-fold.working-row") === 0, "no working row once finished");
assert(await count(".blk-tool") === 0, "the finished turn folds");
await shot("08-live-turn-finished");

// 7. Opening a conversation mid-turn, after a daemon restart: the notice folds, and the
// Working row stays directly above the newest command on every update as tool calls stream.
await show("midturn", [
  user("Check the VM, then the disk, then the logs."),
  ai([["ssh zurich uptime", "up 3 days"]], ""),
  { type: "system", text: "✗ Daemon restarted", color: "error", metadata: null },
  { ...ai([["ssh zurich df -h", "40% used"]], ""), blocks: (ai([["ssh zurich df -h", "40% used"]], "") as any).blocks.slice(0, 2) },
]);
await p.evaluate(() => {
  const store = (window as any).__exoApp.transcripts.get("midturn");
  store.dispatch({ type: "streaming_started", convId: "midturn", startedAt: Date.now() - 5_000, model: "claude-opus-5-5", provider: "anthropic", snapshotKind: "start" });
});
const commands = ["ssh zurich df -h"];
const order = async (step: string) => {
  await p.waitForTimeout(150);
  const o = await p.evaluate(() => {
    const visible = (el: Element) => (el as HTMLElement).getBoundingClientRect().height > 0;
    const working = document.querySelector(".turn-fold.working-row");
    const tools = [...document.querySelectorAll(".blk-tool")].filter(visible);
    return {
      working: working ? working.getBoundingClientRect().top : null,
      tools: tools.map((t) => ({ top: t.getBoundingClientRect().top, text: t.textContent ?? "" })),
      notice: [...document.querySelectorAll(".vrows *")].some((el) => visible(el) && el.children.length === 0 && (el.textContent ?? "").includes("Daemon restarted")),
    };
  });
  assert(o.working !== null, `${step}: a working row`);
  assert(o.tools.length === 1, `${step}: one command in view (${o.tools.length})`);
  assert(o.tools[0]!.text.includes(commands.at(-1)!), `${step}: the newest command (${o.tools[0]!.text})`);
  assert(o.working! < o.tools[0]!.top, `${step}: the working row above it (${o.working} vs ${o.tools[0]!.top})`);
  assert(!o.notice, `${step}: the restart notice folds`);
};
await order("opened mid-turn");
await shot("09-midturn-opened");
for (const [id, command] of [["m3", "tail -50 live.log"], ["m4", "grep -c error live.log"], ["m5", "date -u"]] as const) {
  await p.evaluate(({ id, command }) => {
    (window as any).__exoApp.transcripts.get("midturn").dispatch({ type: "tool_call", convId: "midturn", toolCallId: id, toolName: "bash", input: { command }, summary: command });
  }, { id, command });
  commands.push(command);
  await order(`${id} called`);
  await p.evaluate(({ id }) => {
    (window as any).__exoApp.transcripts.get("midturn").dispatch({ type: "tool_result", convId: "midturn", toolCallId: id, toolName: "bash", output: "ok", isError: false });
  }, { id });
  await order(`${id} done`);
}
await shot("10-midturn-streaming");

if (entriesFlag) {
  await show("real", JSON.parse(readFileSync(entriesFlag, "utf8")));
  await shot("11-real-folded");
  await p.evaluate(() => (window as any).__exoApp.settings.update({ showTurnWork: true }));
  await p.waitForTimeout(400);
  await shot("12-real-show-all");
  await p.evaluate(() => (window as any).__exoApp.settings.update({ showTurnWork: false }));
}

// Chromium (EXO_E2E_CHROMIUM) also asks for /favicon.ico, which dist does not have.
const chromiumFavicon = (l: string) => !!process.env.EXO_E2E_CHROMIUM && l.includes("Failed to load resource");
const errors = s.logs.filter((l) => (l.startsWith("[pageerror]") || l.startsWith("[error]")) && !chromiumFavicon(l));
await s.close();
if (errors.length) { console.error(errors.join("\n")); process.exit(1); }
console.log(`✓ turn-fold: screenshots in ${OUT}`);
