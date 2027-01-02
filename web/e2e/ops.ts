/**
 * Ops features end to end (Playwright WebKit, iPhone 13, touch) against the
 * REAL daemon through the dev bridge: settings sections (usage, notifications,
 * connection, storage, updates, diagnostics, about), Accounts, Diagnostics,
 * Update history; with --live also goal / Chrono / BTW / system prompt /
 * activity / completion notification + tap routing on a cheap conversation
 * this checkout creates inside its own `phone-app-test` folder.
 *
 *   EXO_BRIDGE_PORT=5341 bun dev/bridge-server.ts --serve dist   # terminal 1
 *   EXO_WEB_URL=http://127.0.0.1:5341/ bun e2e/ops.ts [--live]   # terminal 2
 *   (--only=<text> runs just the checks whose name contains it)
 *   bun e2e/cleanup.ts --yes
 *
 * Screenshots: web/.artifacts/ops/*.png (every key screen in all three themes).
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { BASE_URL, openPhone } from "./browser";
import { ARTIFACTS, ScriptDaemon, TEST_MODEL, loadTestState, newConvId, saveTestState, testFolder } from "./daemon";

const args = new Set(process.argv.slice(2));
const OUT = join(ARTIFACTS, "ops");
mkdirSync(OUT, { recursive: true });
const THEMES = ["whale", "cerberus", "tonikawa"] as const;
const results: { name: string; ok: boolean; detail: string }[] = [];

const ONLY = process.argv.find((a) => a.startsWith("--only="))?.slice(7);

async function check(name: string, f: () => Promise<string>): Promise<void> {
  if (ONLY && !name.includes(ONLY)) return;
  const t0 = Date.now();
  try {
    results.push({ name, ok: true, detail: `${await f()} (${Date.now() - t0} ms)` });
  } catch (err) {
    results.push({ name, ok: false, detail: err instanceof Error ? err.message : String(err) });
  }
  const r = results[results.length - 1]!;
  console.log(`${r.ok ? "✓" : "✗"} ${name} — ${r.detail}`);
}
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
const appEval = <T>(p: Page, f: string): Promise<T> => p.evaluate(`(async () => { const app = window.__exoApp; ${f} })()`) as Promise<T>;
const devCalls = async (): Promise<{ method: string; params: string }[]> => (await fetch(new URL("/__dev/calls", BASE_URL))).json() as Promise<{ method: string; params: string }[]>;
const devEvent = (e: unknown) => fetch(new URL("/__dev/event", BASE_URL), { method: "POST", body: JSON.stringify(e) });

const s = await openPhone("safe=47,34");
const p = s.page;
const shot = (name: string) => p.screenshot({ path: join(OUT, `${name}.png`) });
async function themed(name: string, setup?: () => Promise<void>): Promise<void> {
  for (const t of THEMES) {
    await appEval(p, `app.settings.update({ theme: ${JSON.stringify(t)} });`);
    await p.waitForTimeout(260);
    if (setup) await setup();
    await shot(`${name}-${t}`);
  }
  await appEval(p, `app.settings.update({ theme: "whale" });`);
}
async function closeSheets(): Promise<void> {
  for (let i = 0; i < 4 && (await p.locator(".overlay.shown").count()); i++) {
    await p.locator(".overlay.shown .overlay-backdrop").last().click({ position: { x: 10, y: 10 }, force: true });
    await p.waitForTimeout(300);
  }
}

await p.waitForFunction(() => (window as any).__exoApp?.client.status.value === "ready" && (window as any).__exoApp?.sidebar.loaded.value, null, { timeout: 30000 });

await check("settings: usage limits from usage_update", async () => {
  await appEval(p, `app.setPage("settings");`);
  await p.waitForTimeout(700);
  await p.waitForSelector('[data-section="usage"] .usage-provider, [data-section="usage"] .ops-empty-row', { timeout: 15000 });
  const providers = await p.locator('[data-section="usage"] .usage-provider').count();
  const labels = await p.locator('[data-section="usage"] .usage-pct').allTextContents();
  await themed("settings-top");
  return `${providers} providers · ${labels.slice(0, 4).join(", ")}`;
});

await check("settings: notifications toggle asks permission; push token shown", async () => {
  const section = p.locator('[data-section="notifications"]');
  await section.scrollIntoViewIfNeeded();
  const before = await appEval<boolean>(p, `return app.settings.value.value.notifyOnComplete;`);
  if (!before) await section.locator(".toggle-row").first().tap();
  await p.waitForFunction(() => (window as any).__exoApp.settings.value.value.notifyOnComplete === true, null, { timeout: 5000 });
  const calls = await devCalls();
  assert(calls.some((c) => c.method === "notifications.request") || before, "no notifications.request");
  await p.waitForFunction(() => !!(window as any).__exoApp.ops.notify.push.token.value, null, { timeout: 5000 });
  await p.waitForTimeout(300);
  await section.scrollIntoViewIfNeeded();
  await themed("settings-notifications");
  return `enabled; push.register ${calls.some((c) => c.method === "push.register") ? "called" : "pending"}`;
});

await check("settings: connection card, SSH, security, storage, updates, privacy, about", async () => {
  for (const id of ["connection", "storage", "updates", "privacy", "about"]) {
    const sec = p.locator(`[data-section="${id}"]`);
    assert(await sec.count(), `missing section ${id}`);
  }
  await p.locator('[data-section="connection"]').scrollIntoViewIfNeeded();
  const label = await p.locator(".conn-label").textContent();
  assert(label === "Connected", `card says ${label}`);
  await themed("settings-connection");
  await p.locator('[data-section="updates"]').scrollIntoViewIfNeeded();
  await themed("settings-updates");
  await p.locator('[data-section="about"]').scrollIntoViewIfNeeded();
  await shot("settings-about-whale");
  return "all sections present, card connected";
});

await check("diagnostics sheet: connection counters + recent errors", async () => {
  await appEval(p, `app.bridge.send("shell.log", { level: "warn", message: "e2e diagnostics probe" });`);
  await p.locator('[data-section="privacy"] .ops-nav-row').last().scrollIntoViewIfNeeded();
  await p.locator('[data-section="privacy"] .ops-nav-row').last().tap();
  await p.waitForSelector(".overlay.shown .diag-entry", { timeout: 5000 });
  const text = await p.locator(".overlay.shown .sheet-body").innerText();
  assert(text.includes("e2e diagnostics probe"), "probe not listed");
  assert(/SSH sessions\s*\d+ connect/.test(text), "no SSH counters");
  await p.locator(".overlay.shown .btn", { hasText: "Load update-server reports" }).tap();
  await p.waitForFunction(() => ![...document.querySelectorAll(".overlay.shown .btn")].some((b) => b.textContent?.includes("update-server reports")) || document.querySelectorAll(".overlay.shown .diag-report, .overlay.shown .ops-empty-row").length > 0, null, { timeout: 15000 });
  await p.waitForTimeout(300);
  await themed("diagnostics");
  const reports = await p.locator(".overlay.shown .diag-report").count();
  await closeSheets();
  return `probe listed, ${reports} update-server reports for this device`;
});

await check("update history: bundles, boots, release notes, rollback confirm", async () => {
  await p.locator('[data-section="updates"] .ops-nav-row').scrollIntoViewIfNeeded();
  await p.locator('[data-section="updates"] .ops-nav-row').tap();
  await p.waitForSelector(".overlay.shown .upd-row", { timeout: 5000 });
  await p.locator(".overlay.shown .btn", { hasText: "Load release notes" }).tap();
  await p.waitForFunction(() => ![...document.querySelectorAll(".overlay.shown .btn")].some((b) => b.textContent?.includes("release notes")), null, { timeout: 15000 }).catch(() => {});
  await p.waitForTimeout(300);
  await themed("update-history");
  const boots = await p.locator(".overlay.shown .upd-row").count();
  await p.locator(".overlay.shown .btn.destructive").tap();
  await p.waitForSelector(".overlay.shown .action-item.destructive", { timeout: 3000 });
  await shot("update-rollback-confirm-whale");
  // Cancel: never roll back the dev bridge from the suite.
  await p.locator(".overlay.shown .action-item.cancel").last().tap();
  await p.waitForTimeout(300);
  await closeSheets();
  return `${boots} rows; rollback confirmation shown and cancelled`;
});

await check("accounts screen (/accounts): watch on open, unwatch on close", async () => {
  await appEval(p, `void app.submit("/accounts");`);
  await p.waitForTimeout(2500);
  const open = await p.locator(".overlay.shown .acct-section, .overlay.shown .ops-empty").count();
  const toast = await p.locator(".toast").allTextContents();
  const enabled = await appEval<boolean>(p, `return !!app.ops.accounts.snapshot.value?.enabled;`);
  if (open) {
    await p.waitForSelector(".overlay.shown .acct-row", { timeout: 10000 });
    await themed("accounts");
    const rows = await p.locator(".overlay.shown .acct-row").count();
    await closeSheets();
    await p.waitForTimeout(300);
    assert(!(await appEval<boolean>(p, `return app.ops.accounts.open.value;`)), "still watching after close");
    return `${rows} account rows (enabled ${enabled}); unwatched on close`;
  }
  await shot("accounts-hint-whale");
  await closeSheets();
  return `single account: hint shown (${toast.join(" | ").slice(0, 60)})`;
});

await check("usage sheet + /usage summary", async () => {
  await appEval(p, `void app.submit("/usage");`);
  await p.waitForTimeout(500);
  // Results show as transcript/draft notices (PAR-206), toasts or the reader.
  const txt = (await p.locator(".toast, .draft-notice-text, .row-system").allTextContents()).join(" ") + (await p.locator(".overlay.shown").innerText().catch(() => ""));
  await shot("usage-summary-whale");
  await closeSheets();
  assert(/remaining|Waiting|Connect/.test(txt), `unexpected: ${txt.slice(0, 120)}`);
  return txt.replace(/\s+/g, " ").slice(0, 90);
});

await check("token statistics (/tokens)", async () => {
  await appEval(p, `void app.submit("/tokens");`);
  await p.waitForSelector(".overlay.shown .ops-sheet", { timeout: 5000 });
  await p.waitForTimeout(400);
  const has = await p.locator(".overlay.shown .tok-heat").count();
  await themed("tokens");
  const rows = await p.locator(".overlay.shown .tok-row").count();
  await closeSheets();
  return has ? `heatmap + ${rows} model rows` : "no token_stats reported (empty state shown)";
});

// ── live: a cheap conversation of our own ──────────────────────────────

async function ensureConversation(): Promise<string> {
  const st = loadTestState();
  const d = new ScriptDaemon();
  const { conversations, folders } = await d.bootstrap();
  const mine = st.conversations.find((id) => conversations.some((c: any) => c.id === id));
  if (mine) { d.close(); return mine; }
  const folderId = await testFolder(d, folders);
  const convId = newConvId();
  const latest = loadTestState();
  saveTestState({ ...latest, conversations: [...latest.conversations, convId] });
  await d.request({ type: "new_conversation", convId, ...TEST_MODEL, title: "pending", folderId, initialMessage: { text: "Reply with one word: ok", startedAt: Date.now() } }, { accept: (e) => e.type === "conversation_created" });
  await d.waitFor((e) => e.convId === convId && e.type === "streaming_stopped", 60000).catch(() => {});
  d.close();
  return convId;
}

if (args.has("--live")) {
  const convId = await ensureConversation();
  await appEval(p, `app.openConversation(${JSON.stringify(convId)});`);
  await p.waitForFunction((id) => (window as any).__exoApp.transcripts.peek(id)?.current.loaded, convId, { timeout: 20000 });
  await p.waitForTimeout(500);

  await check("chat menu lists the ops entries", async () => {
    await p.locator('.topbar [aria-label="Conversation menu"]').tap();
    await p.waitForSelector(".overlay.shown .action-item", { timeout: 3000 });
    const labels = await p.locator(".overlay.shown .action-label").allTextContents();
    for (const l of ["Activity & tasks", "Goal", "Chrono schedules", "Ask aside (BTW)", "System prompt"]) assert(labels.includes(l), `missing ${l}`);
    await themed("chat-menu");
    await closeSheets();
    return labels.join(" · ");
  });

  await check("usage warning chip at ≤ 20% (local event, restored after)", async () => {
    await appEval(p, `window.__usageBackup = app.ops.usage.get("anthropic"); app.handleEvent({ type: "usage_update", provider: "anthropic", usage: { fiveHour: { utilization: 88, resetsAt: Date.now() + 3600e3 }, sevenDay: { utilization: 40, resetsAt: Date.now() + 5 * 86400e3 } } });`);
    await p.waitForSelector(".chat-chips .usage-chip", { timeout: 3000 });
    await themed("usage-warn-chip");
    await appEval(p, `app.handleEvent({ type: "usage_update", provider: "anthropic", usage: window.__usageBackup ?? null });`);
    await p.waitForTimeout(200);
    return `chip ${await p.locator(".chat-chips .usage-chip").count() ? "still shown (real usage is low)" : "hidden again"}`;
  });

  await check("system prompt (read-only) via get_system_prompt", async () => {
    await appEval(p, `void app.submit("/system");`);
    await p.waitForSelector(".overlay.shown .reader-text", { timeout: 15000 });
    const n = (await p.locator(".overlay.shown .reader-text").innerText()).length;
    await themed("system-prompt");
    await closeSheets();
    assert(n > 100, "prompt too short");
    return `${n} chars`;
  });

  await check("Chrono: create via the form, list, cancel", async () => {
    await p.locator('.topbar [aria-label="Conversation menu"]').tap();
    await p.locator(".overlay.shown .action-item", { hasText: "Chrono schedules" }).tap();
    await p.waitForSelector(".overlay.shown .chrono-new", { timeout: 5000 });
    await p.waitForFunction(() => document.querySelector(".overlay.shown .ops-section-title .eyebrow")?.textContent?.includes("("), null, { timeout: 10000 });
    // Six hours out: never fires during the test.
    const when = await appEval<string>(p, `const d = new Date(Date.now() + 6 * 3600e3); const pad = (n) => String(n).padStart(2, "0"); return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + "T" + pad(d.getHours()) + ":" + pad(d.getMinutes());`);
    await p.locator('.overlay.shown input[type="datetime-local"]').fill(when);
    await p.locator(".overlay.shown textarea.ops-textarea").fill("phone e2e chrono probe (safe to ignore)");
    await themed("chrono-form");
    await p.locator(".overlay.shown .btn.primary").tap();
    await p.waitForSelector(".overlay.shown .chrono-row", { timeout: 15000 });
    await p.waitForTimeout(400);
    await themed("chrono-list");
    const n = await p.locator(".overlay.shown .chrono-row").count();
    await p.locator(".overlay.shown .chrono-row .btn.destructive").first().tap();
    await p.locator(".overlay.shown .action-item.destructive").last().tap();
    await p.waitForFunction(() => document.querySelectorAll(".overlay.shown .chrono-row").length === 0, null, { timeout: 15000 });
    await closeSheets();
    return `created (${n} listed) and cancelled`;
  });

  await check("BTW: ask aside, answer streams in the sheet, chip, end aside", async () => {
    await appEval(p, `void app.submit("/btw Reply with exactly one word: yes");`);
    await p.waitForSelector(".overlay.shown .btw-turn", { timeout: 5000 });
    await shot("btw-asking-whale");
    await p.waitForFunction(() => (window as any).__exoApp.ops.btw.peek((window as any).__exoApp.ui.openConvId.value)?.phase === "complete", null, { timeout: 90000 });
    await p.waitForTimeout(400);
    await themed("btw-answer");
    const answer = await p.locator(".overlay.shown .btw-answer").innerText();
    await closeSheets();
    await p.waitForSelector(".chat-chip", { timeout: 3000 });
    await themed("chat-chips");
    await p.locator(".chat-chip", { hasText: "BTW" }).tap();
    await p.waitForSelector(".overlay.shown .btw-turn", { timeout: 3000 });
    await p.locator(".overlay.shown .btw-bar .btn.destructive").tap();
    await p.locator(".overlay.shown .action-item.destructive").last().tap();
    await p.waitForFunction(() => !(window as any).__exoApp.ops.btw.peek((window as any).__exoApp.ui.openConvId.value), null, { timeout: 10000 });
    await closeSheets();
    return `answer: ${answer.replace(/\s+/g, " ").trim().slice(0, 40)}`;
  });

  await check("goal: set (1m limit), activity chip + panel, pause, clear", async () => {
    await p.locator('.topbar [aria-label="Conversation menu"]').tap();
    await p.locator(".overlay.shown .action-item", { hasText: "Goal" }).first().tap();
    await p.waitForSelector(".overlay.shown textarea.ops-textarea", { timeout: 3000 });
    await p.locator(".overlay.shown textarea.ops-textarea").fill("Reply with the single word ok, then mark the goal complete.");
    await p.locator(".overlay.shown input.ops-input").last().fill("1m");
    await p.locator(".overlay.shown .btn.primary").tap();
    await p.waitForSelector(".overlay.shown .goal-card", { timeout: 15000 });
    // Pause straight away so it does not keep spending turns.
    const pause = p.locator(".overlay.shown .goal-actions .btn", { hasText: "Pause" });
    if (await pause.count()) await pause.tap();
    await p.waitForTimeout(1200);
    await themed("goal");
    await closeSheets();
    const chip = await p.locator(".chat-chip", { hasText: "Tasks" }).count();
    if (chip) {
      await p.locator(".chat-chip", { hasText: "Tasks" }).tap();
      await p.waitForSelector(".overlay.shown .act-row", { timeout: 3000 });
      await themed("activity");
      await closeSheets();
    }
    await appEval(p, `await app.ops.setGoal(app.ui.openConvId.value, "clear");`);
    await p.waitForTimeout(800);
    return `goal set + paused + cleared; chip ${chip ? "shown" : "not shown (completed already)"}`;
  });

  await check("tasks: list_tasks for our conversation", async () => {
    await appEval(p, `await app.ops.listTasks(app.ui.openConvId.value);`);
    const n = await appEval<number>(p, `return app.ops.tasksState(app.ui.openConvId.value).value.tasks.length;`);
    return `${n} managed tasks (none started, so none stopped)`;
  });

  await check("completion notification for a chat not on screen + tap routing", async () => {
    // Let any goal turn settle first so the completion we wait for is ours.
    await p.waitForFunction(() => { const a = (window as any).__exoApp; return !a.isStreaming(a.ui.openConvId.value); }, null, { timeout: 90000 });
    await p.waitForTimeout(6000);
    await appEval(p, `app.settings.update({ notifyOnComplete: true }); window.__posts = []; const o = app.bridge.send.bind(app.bridge); app.bridge.send = (m, ...a) => { if (m === "notifications.post") window.__posts.push(a[0]); return o(m, ...a); };`);
    await appEval(p, `void app.submit("Reply with one word: done");`);
    await p.waitForFunction(() => { const a = (window as any).__exoApp; return a.isStreaming(a.ui.openConvId.value); }, null, { timeout: 15000 });
    const bg = (await devCalls()).some((c) => c.method === "shell.setBackgroundWork" && c.params.includes("true"));
    await appEval(p, `app.setPage("sidebar");`);
    await p.waitForFunction(() => ((window as any).__posts ?? []).length > 0, null, { timeout: 90000, polling: 500 });
    const post = await appEval<{ title: string; body: string; threadId: string; data: { convId: string } }>(p, `return window.__posts[0];`);
    assert(post.threadId === convId && post.data.convId === convId, "post lacks convId");
    // The body is the final response's start (the model may not answer exactly "done": earlier
    // goal turns in this chat colour its reply), so compare with the transcript, not a literal.
    const final = await appEval<string>(p, `const m = app.transcripts.peek(${JSON.stringify(convId)}).current.messages.filter((x) => x.kind === "assistant").at(-1);
      return (m?.blocks ?? []).filter((b) => b.type === "text").map((b) => b.text).join("\\n").trim();`);
    const head = post.body.replace(/…$/, "").trim();
    const firstLine = final.split("\n").map((l) => l.replace(/^[#>*\-\s`]+/, "").trim()).find(Boolean) ?? "";
    assert(head && post.body !== "Response finished" && firstLine.startsWith(head), `body is not the final response: ${JSON.stringify(post)} vs ${JSON.stringify(firstLine.slice(0, 120))}`);
    await devEvent({ type: "notifications.tapped", tap: { id: "e2e", threadId: convId, data: { convId } } });
    await p.waitForFunction((id) => { const a = (window as any).__exoApp; return a.ui.page.value === "chat" && a.ui.openConvId.value === id; }, convId, { timeout: 5000 });
    return `posted ${JSON.stringify(post).slice(0, 160)}; background grace ${bg ? "requested" : "not seen"}; tap opened the chat`;
  });
}

await closeSheets();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed${failed.length ? ` — failed: ${failed.map((f) => f.name).join(", ")}` : ""}`);
const errs = s.logs.filter((l) => l.startsWith("[pageerror]") || l.startsWith("[error]"));
if (errs.length) console.log("page errors:\n" + errs.slice(0, 20).join("\n"));
await s.close();
process.exit(failed.length ? 1 : 0);
