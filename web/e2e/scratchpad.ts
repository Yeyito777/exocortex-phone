/**
 * Scratchpad end to end (PAR-409–411) against a TEST daemon, never the real
 * one: it writes the scratchpad.md it is given. Seed the test daemon with a
 * conversation whose workspace has a scratchpad.md and one without, serve the
 * bundle through the dev bridge pointed at that daemon's socket (on whale,
 * which cannot ssh to itself), then:
 *
 *   EXO_WEB_URL=http://127.0.0.1:<port>/ bun e2e/scratchpad.ts <convId> <path/to/scratchpad.md> <convIdWithout>
 *
 * Checks: the chip and its count, the card closed by default, opening it,
 * the markdown subset, a live edit shown without a reload, the open card
 * remembered across a reload, no chip without a file, and a blanked file
 * removing it. Screenshots: web/.artifacts/scratchpad-*.png
 */
import { readFileSync, writeFileSync } from "node:fs";
import type { Page } from "playwright-core";
import { openPhone } from "./browser";

const [convId, file, otherId] = process.argv.slice(2);
if (!convId || !file || !otherId) {
  console.error("usage: bun e2e/scratchpad.ts <convId> <scratchpad.md> <convIdWithout>");
  process.exit(2);
}
const original = readFileSync(file, "utf8");
const results: { name: string; ok: boolean; detail: string }[] = [];

async function check(name: string, f: () => Promise<string>): Promise<void> {
  try {
    results.push({ name, ok: true, detail: await f() });
  } catch (err) {
    results.push({ name, ok: false, detail: err instanceof Error ? err.message : String(err) });
  }
  const r = results[results.length - 1]!;
  console.log(`${r.ok ? "✓" : "✗"} ${name} — ${r.detail}`);
}
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
const appEval = <T>(p: Page, f: string): Promise<T> => p.evaluate(`(() => { const app = window.__exoApp; ${f} })()`) as Promise<T>;
const cardLines = (p: Page) => p.$$eval(".scratch-card .scratch-line", (els) => els.map((e) => `${(e as HTMLElement).dataset.kind ?? ""}|${e.textContent}`));

async function openChat(p: Page, id: string): Promise<void> {
  await p.waitForFunction(() => (window as any).__exoApp?.client.status.value === "ready" && (window as any).__exoApp.sidebar.loaded.value, null, { timeout: 20000 });
  await appEval(p, `app.openConversation(${JSON.stringify(id)}); return null;`);
  await p.waitForTimeout(800);
}

let s = await openPhone("safe=47,34");
let p = s.page;
try {
  await openChat(p, convId);

  await check("chip shows with the open to-do count; card closed by default", async () => {
    await p.waitForSelector(".scratch-chip", { timeout: 10000 });
    const text = (await p.textContent(".scratch-chip"))?.trim();
    assert(text === "Scratchpad4", `chip text ${text}`);
    assert(!(await p.$(".scratch-card")), "card open by default");
    await s.shot("scratchpad-closed");
    return text!;
  });

  await check("tap opens the card with the TUI's markdown subset", async () => {
    await p.tap(".scratch-chip");
    await p.waitForSelector(".scratch-card");
    const lines = await cardLines(p);
    assert(lines[0] === "heading|Today", `first ${lines[0]}`);
    assert(lines[1] === "open|○MAT137: Problem Set 7 due Thu 23:59", `second ${lines[1]}`);
    assert(lines.some((l) => l === "done|✓ECO101 Writing 6"), "done item");
    assert(lines.some((l) => l === "note|Claude main renews Dec 8."), "note");
    const urgent = await p.$eval(".scratch-urgent", (e) => [e.textContent, getComputedStyle(e).color]);
    assert(urgent[0] === "due Thu 23:59", `urgent ${urgent[0]}`);
    const nested = await p.$$eval(".scratch-line[data-kind=open]", (els) => els.map((e) => getComputedStyle(e).paddingLeft));
    assert(nested.some((x) => parseFloat(x) > 0), "nested item not indented");
    await s.shot("scratchpad-open");
    return `${lines.length} lines, urgent ${urgent[1]}`;
  });

  await check("a live edit shows without a reload", async () => {
    writeFileSync(file, original.replace("- [ ] Book the dentist cleaning", "- [x] Book the dentist cleaning\n- [ ] Live edit from the test **now**"));
    await p.waitForFunction(() => [...document.querySelectorAll(".scratch-card .scratch-line")].some((e) => e.textContent?.includes("Live edit from the test")), null, { timeout: 15000 });
    const chip = (await p.textContent(".scratch-chip"))?.trim();
    assert(chip === "Scratchpad4", `chip after edit ${chip}`);
    await s.shot("scratchpad-live-edit");
    return `chip ${chip}`;
  });

  await check("tapping the card wraps every line, again collapses", async () => {
    await p.tap(".scratch-card");
    assert(await p.$(".scratch-card[data-expanded]"), "not expanded");
    await p.tap(".scratch-card");
    assert(!(await p.$(".scratch-card[data-expanded]")), "still expanded");
    return "ok";
  });

  await check("the open card is remembered across a reload", async () => {
    await p.reload();
    await openChat(p, convId);
    await p.waitForSelector(".scratch-card", { timeout: 10000 });
    return "open after reload";
  });

  await check("no chip in a conversation without a scratchpad", async () => {
    await openChat(p, otherId);
    await p.waitForTimeout(500);
    assert(!(await p.$(".scratch-chip")), "chip shown");
    assert(!(await p.$(".scratch-card")), "card shown");
    return "none";
  });

  await check("tapping the chip folds the card; a blanked file removes the chip", async () => {
    await openChat(p, convId);
    await p.tap(".scratch-chip");
    assert(!(await p.$(".scratch-card")), "card still open");
    writeFileSync(file, "\n  \n");
    await p.waitForFunction(() => !document.querySelector(".scratch-chip"), null, { timeout: 15000 });
    return "gone";
  });
} finally {
  writeFileSync(file, original);
  const errors = s.logs.filter((l) => l.startsWith("[pageerror]"));
  if (errors.length) console.log(errors.join("\n"));
  await s.close();
}
const failed = results.filter((r) => !r.ok).length;
console.log(`${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
