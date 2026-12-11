#!/usr/bin/env bun
/**
 * Agents' messages (Exocortex 529a1c6c, docs/delegation-models.md "Display"),
 * in the browser against a PRIVATE demo daemon behind the dev bridge (never
 * the real daemon: see owner-chat.ts's safety notes). Client-only: a child's
 * report (exo_send with the agent-message header) and this conversation's
 * own message to another (an agent_message entry) are fed straight into the
 * open transcript's store, so nothing reaches the daemon.
 *  - Chat: the report stays out; the agent message shows muted on the agent
 *    side with `→ <receiver> | <model> | <time> | <clock>`, takes no swipe,
 *    and is no new message to him.
 *  - Messages: `← <sender> | woken by: <task>` above the report's body, its
 *    header stripped; the agent message shows `→ <receiver> | <clock>`.
 *
 *   EXO_E2E_CHROMIUM=<chrome> EXO_WEB_URL=http://127.0.0.1:5362/ bun e2e/agent-messages.ts --conv <id> [--out DIR]
 */
import { chromium, devices } from "playwright-core";

const argv = process.argv.slice(2);
const opt = (name: string, fallback?: string) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : fallback; };
const convId = opt("conv", "1789038000000-pmount")!;
const out = opt("out");
const BASE_URL = process.env.EXO_WEB_URL ?? "http://127.0.0.1:5362/";
const chromePath = process.env.EXO_E2E_CHROMIUM;

let failed = 0;
const check = (ok: boolean, what: string, detail?: unknown) => {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${detail === undefined ? "" : `  ${JSON.stringify(detail)}`}`);
};

const browser = chromePath ? await chromium.launch({ executablePath: chromePath }) : await chromium.launch();
const context = await browser.newContext({ ...devices["iPhone 13"] });
const p = await context.newPage();
await p.goto(`${BASE_URL}?safe=47,34&debug`);
await p.waitForFunction(() => (window as any).__exoApp?.client.status.value === "ready" && (window as any).__exoApp.sidebar.loaded.value, null, { timeout: 40000 });
await p.evaluate((c) => { const a = (window as any).__exoApp; a.setView("chat"); a.openConversation(c); }, convId);
await p.waitForFunction((id) => (window as any).__exoApp.transcripts.peek(id)?.current.loaded, convId, { timeout: 20000 });
await p.waitForTimeout(1500);

const other = await p.evaluate((c) => {
  const a = (window as any).__exoApp;
  const o = [...a.sidebar.conversations.value.values()].find((x: any) => x.id !== c && x.title);
  return o ? { id: o.id as string, title: (o.title as string).split("\n")[0]!.replace(/\s+/g, " ").trim() } : null;
}, convId);
if (!other) throw new Error("needs a second conversation in the sidebar for a title");
const now = Date.now();
await p.evaluate(({ c, o, now }) => {
  const s = (window as any).__exoApp.transcripts.peek(c);
  s.dispatch({ type: "user_message", convId: c, text: `[message from exo:${o} (Stale title), your subagent; woken by: its task]\n\nE2E-REPORT all green.`, startedAt: now - 60000, automation: { kind: "exo_send", sourceId: o } });
  s.dispatch({ type: "system_message", convId: c, text: "E2E-AGENT the swipe is native now.", color: "muted", metadata: { startedAt: now - 30000, endedAt: now - 30000, model: "claude-opus-5-5", tokens: 0, kind: "agent_message", agentMessage: { to: o, relation: "parent" } } });
}, { c: convId, o: other.id, now });

const read = () => p.evaluate(() => {
  const agent = document.querySelector(".row-agent-message") as HTMLElement | null;
  const from = document.querySelector(".row-agent-from") as HTMLElement | null;
  const text = agent?.querySelector(".blk-text") as HTMLElement | null;
  const rows = [...document.querySelectorAll(".vrows [data-key]")] as HTMLElement[];
  return {
    agentLine: agent?.querySelector(".agent-message-line")?.textContent ?? null,
    agentColor: text ? getComputedStyle(text).color : null,
    bodyColor: getComputedStyle(document.body).color,
    swipe: agent ? agent.matches(".row-user[data-key], .row-sent[data-key]") : null,
    from: from?.innerText ?? null,
    reportBubble: rows.some((r) => r.innerText.includes("E2E-REPORT") && !r.classList.contains("row-agent-from") && r.getBoundingClientRect().height > 0),
    cue: (document.querySelector(".new-messages") as HTMLElement | null)?.innerText ?? null,
  };
});
const settle = async () => { await p.waitForTimeout(800); await p.evaluate(() => { const t = document.querySelector(".transcript")!; t.scrollTop = t.scrollHeight; }); await p.waitForTimeout(400); };

await settle();
const chat = await read();
if (out) await p.screenshot({ path: `${out}/agent-chat.png` });
console.log(`  chat ${JSON.stringify(chat)}`);
check(!!chat.agentLine && new RegExp(`^→ .+ \\| .+ \\| \\d`).test(chat.agentLine) && chat.agentLine.includes("Opus"), "chat: the agent message's line is `→ <receiver> | <model> | <time> | <clock>`", chat.agentLine);
check(chat.agentColor !== chat.bodyColor, "chat: its text is muted");
check(chat.swipe === false, "chat: it takes no reply swipe");
check(chat.from === null && !chat.reportBubble, "chat: the child's report stays out");
check(chat.cue === null, "chat: it is no new message to him");

await p.evaluate(() => (window as any).__exoApp.setView("messages"));
await settle();
const messages = await read();
if (out) await p.screenshot({ path: `${out}/agent-messages.png` });
console.log(`  messages ${JSON.stringify(messages)}`);
check(messages.from === `← ${other.title} | woken by: its task\n\nE2E-REPORT all green.`, "messages: the report reads `← <live sender title> | woken by: its task`, then its body, header stripped", messages.from);
check(!messages.reportBubble, "messages: no automated bubble or notification for it");
check(!!messages.agentLine && /^→ .+ \| \d/.test(messages.agentLine) && !messages.agentLine.includes("Opus"), "messages: the agent message's line is `→ <receiver> | <clock>`", messages.agentLine);

await p.evaluate(() => (window as any).__exoApp.setView("chat"));
await browser.close();
console.log(failed ? `${failed} FAILED` : "all passed");
process.exit(failed ? 1 : 0);
