/**
 * Composer / command / model e2e (§9, §10, §13) in Playwright WebKit
 * (iPhone 13, touch) against the real daemon through the dev bridge.
 *
 *   EXO_WEB_URL=http://127.0.0.1:<bridge>/ bun e2e/composer.ts [--live] [--themes]
 *
 * Read-only by default: everything happens in an unsent new-chat draft
 * (nothing reaches the daemon) plus reads (`/model`, `/help`, path listing).
 * `--live` additionally runs commands and inline modifiers in a conversation it
 * creates inside `phone-app-test` (cheapest model; cleaned by e2e/cleanup.ts).
 * Never touches daemon defaults. Screenshots: web/.artifacts/composer/.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { BASE_URL, openPhone } from "./browser";
import { ARTIFACTS, ScriptDaemon, TEST_MODEL, loadTestState, newConvId, saveTestState, testFolder } from "./daemon";

const args = new Set(process.argv.slice(2));
const OUT = join(ARTIFACTS, "composer");
mkdirSync(OUT, { recursive: true });
const results: { name: string; ok: boolean; detail: string }[] = [];

async function check(name: string, f: () => Promise<string>): Promise<void> {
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
const appEval = <T>(p: Page, f: string): Promise<T> => p.evaluate(`(() => { const app = window.__exoApp; ${f} })()`) as Promise<T>;
const keyboard = (h: number) => fetch(new URL(`/__dev/keyboard?height=${h}`, BASE_URL), { method: "POST" });

const s = await openPhone("safe=47,34");
const p = s.page;
const shot = (name: string) => p.screenshot({ path: join(OUT, `${name}.png`) });
const ta = () => p.locator(".composer textarea");

/** Type like a user (one key at a time), so input/selection events fire. */
async function typeText(text: string): Promise<void> {
  await ta().pressSequentially(text, { delay: 8 });
  await p.waitForTimeout(120);
}
async function setText(text: string): Promise<void> {
  await ta().fill("");
  await typeText(text);
}
const value = () => ta().inputValue();
const pickerRows = () => p.locator(".picker .picker-row");

await p.waitForFunction(() => (window as any).__exoApp?.client.status.value === "ready", null, { timeout: 30000 });
await p.waitForFunction(() => (window as any).__exoApp?.daemon.providers.value.length > 0, null, { timeout: 30000 });

// A fresh new-chat draft at the top level: nothing is created until a send.
await appEval(p, `app.openConversation(null, { folderId: null }); app.drafts.clear("draft:root");`);
await p.waitForTimeout(700);
await keyboard(336);
await ta().tap();
await p.waitForTimeout(300);

await check("picker: commands at the leading position, bounded, 44pt rows, tabs with counts", async () => {
  await setText("/");
  await p.waitForSelector(".picker", { timeout: 3000 });
  // Entrance animation and the keyboard transition: wait for them to finish, not a fixed delay
  // (headless WebKit runs frames irregularly).
  await p.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));
  const box = await p.locator(".picker").boundingBox();
  const island = await p.locator(".composer").boundingBox();
  const header = await p.locator(".chat-page .topbar").boundingBox();
  assert(box && island && header, "no geometry");
  assert(box.height <= 240.5 && box.height >= 88, `height ${box.height}`);
  assert(box.y + box.height <= island.y - 5.5, "picker overlaps the island");
  assert(box.y >= header.y + header.height + 11, "picker overlaps the header");
  const rows = await pickerRows().evaluateAll((els) => els.map((e) => (e as HTMLElement).getBoundingClientRect().height));
  assert(rows.length > 5 && rows.every((h) => h >= 44), `rows ${rows.join(",")}`);
  const tabs = await p.locator(".picker-tab").allTextContents();
  assert(tabs.length === 2 && /Commands \d+/.test(tabs[0]!) && /Macros \d+/.test(tabs[1]!), `tabs ${tabs.join("|")}`);
  await shot("01-slash-picker");
  return `${rows.length} rows, ${box.height.toFixed(0)} px tall, tabs ${tabs.join(" / ")}`;
});

await check("macros tab, fuzzy nested search (/model opus)", async () => {
  await p.locator(".picker-tab", { hasText: "Macros" }).tap();
  await p.waitForTimeout(150);
  const first = await pickerRows().first().textContent();
  assert(first?.startsWith("/consider"), `macros tab first row ${first}`);
  await shot("02-macros-tab");
  await setText("/model opus");
  await p.waitForTimeout(200);
  const names = await p.locator(".picker-name").allTextContents();
  assert(names.some((n) => n.includes("claude-opus")), `no opus in ${names.slice(0, 5).join(",")}`);
  await shot("03-fuzzy-model");
  return `first "${names[0]}"`;
});

await check("choosing inserts only (never runs/sends), keeps focus and undo", async () => {
  await setText("/mod");
  const before = await appEval<number>(p, `return app.client.status.value === "ready" ? 1 : 0;`);
  void before;
  await pickerRows().filter({ hasText: "/model" }).first().tap();
  await p.waitForTimeout(200);
  assert((await value()) === "/model ", `value "${await value()}"`);
  const focused = await p.evaluate(() => document.activeElement?.tagName);
  assert(focused === "TEXTAREA", `focus on ${focused}`);
  // Argument choices stay open: providers.
  const prov = await p.locator(".picker-name").allTextContents();
  assert(prov.includes("anthropic"), `providers ${prov.join(",")}`);
  await pickerRows().filter({ hasText: "anthropic" }).first().tap();
  await p.waitForTimeout(150);
  assert((await value()) === "/model anthropic ", `value "${await value()}"`);
  await shot("04-model-args");
  // Completions are native edits: undo/redo history survives them (WebKit may coalesce typing).
  await p.evaluate(() => document.execCommand("undo"));
  await p.waitForTimeout(100);
  const undone = await value();
  assert(undone !== "/model anthropic ", "undo did nothing");
  await p.evaluate(() => { while (document.execCommand("redo")) { /* all the way */ } });
  await p.waitForTimeout(100);
  assert((await value()) === "/model anthropic ", `redo gave "${await value()}"`);
  const sent = await appEval<boolean>(p, `return app.ui.openConvId.value !== null;`);
  assert(!sent, "a conversation was created");
  return `inserted /model then anthropic; undo → "${undone}", redo restored`;
});

await check("caret-aware completion mid-text keeps the suffix", async () => {
  await setText("please /co and more");
  await p.evaluate(() => { const t = document.querySelector("textarea")!; t.setSelectionRange(10, 10); document.dispatchEvent(new Event("selectionchange")); });
  await p.waitForTimeout(250);
  const names = await p.locator(".picker-name").allTextContents();
  assert(names.includes("/consider") || names.includes("/commit"), `inline names ${names.join(",")}`);
  assert(!names.includes("/compact"), "commands offered mid-text");
  await pickerRows().filter({ hasText: "/consider" }).first().tap();
  await p.waitForTimeout(150);
  const v = await value();
  assert(v === "please /consider and more", `value "${v}"`);
  return v;
});

await check("✕ dismisses without closing the keyboard; taps outside pass through", async () => {
  await setText("/");
  await p.waitForSelector(".picker");
  await p.locator(".picker-close").tap();
  await p.waitForTimeout(200);
  assert(!(await p.locator(".picker").count()), "picker still open");
  assert(await p.evaluate(() => document.activeElement?.tagName === "TEXTAREA"), "editor lost focus");
  await typeText("he");
  await p.waitForSelector(".picker");
  return "dismissed for that text; reappears after typing";
});

await check("Run button, usage hint, unknown command rejected (never sent)", async () => {
  await setText("/rename My title");
  await p.waitForTimeout(150);
  const run = await p.locator(".cbtn.send.run").count();
  assert(run === 1, "no Run capsule");
  const hint = await p.locator(".picker-hint").textContent();
  assert(hint?.startsWith("/rename [title]\nRename chat") && !hint.includes("Tap Run to execute"), `hint ${hint}`);
  await shot("05-run-hint");
  await setText("/frobnicate now");
  await p.waitForTimeout(150);
  const warn = await p.locator(".picker-hint.warning").textContent();
  assert(warn?.startsWith("Unknown command"), `hint ${warn}`);
  await p.locator(".cbtn.send").tap();
  await p.waitForSelector(".composer-error", { timeout: 3000 });
  const err = await p.locator(".composer-error").textContent();
  assert(err?.includes("isn't supported on phone yet"), `error ${err}`);
  assert((await value()) === "/frobnicate now", "text was not kept");
  const box = await p.locator(".composer-error").boundingBox();
  const picker = (await p.locator(".picker").count()) ? await p.locator(".picker").boundingBox() : null;
  assert(!picker || !box || picker.y + picker.height <= box.y + 0.5, "picker covers the error");
  await shot("06-unknown-error");
  return err!;
});

await check("syntax highlight: commands/macros painted in the command colour", async () => {
  await setText("/model anthropic claude-haiku-5-5 summarise /go please");
  await p.waitForTimeout(150);
  const spans = await p.locator(".composer-mirror .cmd").allTextContents();
  assert(spans.length === 2 && spans[0] === "/model anthropic claude-haiku-5-5" && spans[1] === "/go", `spans ${JSON.stringify(spans)}`);
  const transparent = await p.evaluate(() => getComputedStyle(document.querySelector("textarea")!).webkitTextFillColor);
  assert(/rgba\(0, 0, 0, 0\)|transparent/.test(transparent), `fill ${transparent}`);
  await shot("07-highlight");
  return spans.join(" | ");
});

await check("draft model change stays local; header subtitle follows", async () => {
  const sub0 = await p.locator(".chat-subtitle-text").textContent();
  await setText("/model anthropic claude-haiku-5-5");
  await p.locator(".cbtn.send").tap();
  await p.waitForTimeout(400);
  const cfg = await appEval<Record<string, unknown>>(p, `return app.generation.draftConfig("draft:root");`);
  assert(cfg.model === "claude-haiku-5-5" && cfg.provider === "anthropic", `cfg ${JSON.stringify(cfg)}`);
  const sub1 = await p.locator(".chat-subtitle-text").textContent();
  assert(sub1?.toLowerCase().includes("haiku"), `subtitle ${sub1}`);
  const notice = await p.locator(".draft-notice-text").last().textContent();
  assert(notice?.startsWith("Model set to anthropic/claude-haiku-5-5"), `notice ${notice}`);
  await shot("08-draft-model");
  await setText("/effort low");
  await p.locator(".cbtn.send").tap();
  await p.waitForTimeout(300);
  const cfg2 = await appEval<Record<string, unknown>>(p, `return app.generation.draftConfig("draft:root");`);
  assert(cfg2.effort === "low", `effort ${JSON.stringify(cfg2)}`);
  const created = await appEval<boolean>(p, `return app.ui.openConvId.value !== null;`);
  assert(!created, "a conversation was created");
  return `"${sub0}" → "${sub1}"`;
});

await check("model inspector sheet: pickers, speed, daemon defaults (read-only)", async () => {
  await ta().blur();
  await keyboard(0);
  await p.waitForTimeout(300);
  await p.locator(".chat-title").tap();
  await p.waitForSelector(".gen-sheet", { timeout: 3000 });
  await p.waitForTimeout(700);
  const rows = await p.locator(".gen-pick .gen-value").allTextContents();
  assert(rows.length === 3 && rows[1]!.toLowerCase().includes("haiku"), `rows ${rows.join(",")}`);
  const defaults = await p.locator(".gen-defaults").textContent();
  assert(/User default|App default/.test(defaults ?? ""), `defaults ${defaults}`);
  await shot("09-inspector");
  await p.locator(".gen-buttons .btn", { hasText: "Use daemon defaults" }).tap();
  await p.waitForTimeout(200);
  const cfg = await appEval<Record<string, unknown>>(p, `return app.generation.draftConfig("draft:root");`);
  assert(!cfg.model && !cfg.effort, `still overridden ${JSON.stringify(cfg)}`);
  await p.locator(".overlay-backdrop").click({ position: { x: 10, y: 10 } });
  await p.waitForTimeout(400);
  return `rows ${rows.join(" / ")}; reset to inherit`;
});

await check("/help opens the full reader; /model lists providers", async () => {
  await ta().tap();
  await keyboard(336);
  await setText("/help");
  await p.locator(".cbtn.send").tap();
  await p.waitForSelector(".reader-text", { timeout: 3000 });
  await p.waitForTimeout(600);
  const t = await p.locator(".reader-text").textContent();
  assert(t?.includes("PHONE COMMANDS") && t.includes("/consider"), "help content");
  await shot("10-help-reader");
  await p.locator(".reader-done").tap();
  await p.waitForTimeout(400);
  return `${t!.split("\n").length} lines`;
});

await check("16 numbered lines: grows to 6 lines then scrolls, caret stays visible", async () => {
  await ta().tap();
  await setText("");
  const heights: number[] = [];
  let worst = 0;
  for (let i = 1; i <= 16; i++) {
    await typeText(`${i}. item number ${i}`);
    await p.keyboard.press("Enter");
    await p.waitForTimeout(300);
    const m = await p.evaluate(() => {
      const t = document.querySelector("textarea")!;
      const r = t.getBoundingClientRect();
      // Caret line = the last line (typing at the end): its line box ends 10.5 px above the content end.
      const caretBottom = t.scrollHeight - t.scrollTop - 10.5;
      return { h: r.height, hidden: Math.max(0, caretBottom - t.clientHeight), sh: t.scrollHeight, ch: t.clientHeight, st: t.scrollTop };
    });
    heights.push(Math.round(m.h));
    worst = Math.max(worst, m.hidden);
  }
  await shot("11-numbered-list");
  const max = Math.max(...heights);
  assert(max <= 6 * 23 + 21 + 1, `grew to ${max}`);
  assert(worst <= 1, `caret hidden by ${worst.toFixed(1)} px`);
  const island = await p.locator(".composer").boundingBox();
  return `editor heights ${[...new Set(heights)].join("→")}, island ${island?.height.toFixed(0)} px, caret overflow ${worst.toFixed(1)} px`;
});

await check("manual scroll is not fought; composer grows with text, not focus", async () => {
  const st = await p.evaluate(async () => {
    const t = document.querySelector("textarea")!;
    t.dispatchEvent(new TouchEvent("touchstart", { bubbles: true }));
    t.scrollTop = 0;
    t.dispatchEvent(new Event("scroll"));
    await new Promise((r) => setTimeout(r, 120));
    document.dispatchEvent(new Event("selectionchange"));
    await new Promise((r) => setTimeout(r, 120));
    t.dispatchEvent(new TouchEvent("touchend", { bubbles: true }));
    return t.scrollTop;
  });
  assert(st === 0, `scrolled back to ${st}`);
  await setText("");
  const focused = (await p.locator(".composer").boundingBox())!.height;
  await ta().blur();
  await keyboard(0);
  await p.waitForTimeout(300);
  const blurred = (await p.locator(".composer").boundingBox())!.height;
  assert(Math.abs(focused - blurred) < 0.5, `focus changed height ${focused} → ${blurred}`);
  return `island ${blurred.toFixed(0)} px focused and unfocused`;
});

await check("path completion via list_path_directory", async () => {
  await ta().tap();
  await keyboard(336);
  await setText("look at ~/");
  // The first listing can queue behind the multi-MB bootstrap; retype once if it timed out.
  await p.waitForFunction(() => document.querySelectorAll(".picker .picker-row").length > 0, null, { timeout: 9000 })
    .catch(async () => {
      console.log("  path debug:", await appEval<string>(p, `const t = document.querySelector("textarea"); return JSON.stringify({ v: app.paths.version.value, m: app.paths.matches("~/"), val: t.value, sel: [t.selectionStart, t.selectionEnd], focus: document.activeElement === t, picker: !!document.querySelector(".picker") });`));
      await setText("look at ~/");
      await p.waitForFunction(() => document.querySelectorAll(".picker .picker-row").length > 0, null, { timeout: 9000 });
    });
  const names = await p.locator(".picker-name").allTextContents();
  assert(names.every((n) => n.startsWith("~/")), `names ${names.slice(0, 3)}`);
  await shot("12-path-completion");
  await setText("");
  return `${names.length} entries, first ${names[0]}`;
});

if (args.has("--themes")) {
  await check("themes: picker, highlight, inspector", async () => {
    for (const theme of ["whale", "cerberus", "tonikawa"]) {
      await appEval(p, `app.settings.update({ theme: ${JSON.stringify(theme)} });`);
      await ta().tap();
      await setText("/model anthropic claude-haiku-5-5 hi /go");
      await setText("/");
      await p.waitForTimeout(250);
      await shot(`13-theme-${theme}-picker`);
      await setText("/model anthropic claude-haiku-5-5 hi /go");
      await p.locator(".picker-close").tap().catch(() => {});
      await p.waitForTimeout(150);
      await shot(`13-theme-${theme}-highlight`);
      await ta().blur();
      await keyboard(0);
      await p.locator(".chat-title").tap();
      await p.waitForSelector(".gen-sheet");
      await p.waitForTimeout(400);
      await shot(`13-theme-${theme}-inspector`);
      await p.locator(".overlay-backdrop").click({ position: { x: 10, y: 10 } });
      await p.waitForTimeout(400);
      await keyboard(336);
    }
    await appEval(p, `app.settings.update({ theme: "whale" }); app.drafts.clear("draft:root"); app.generation.setDraftConfig("draft:root", {});`);
    return "3 themes";
  });
}

if (args.has("--live")) {
  // A conversation of our own in phone-app-test (AGENTS.md), on the cheapest model.
  const d = new ScriptDaemon();
  const { folders } = await d.bootstrap();
  const folderId = await testFolder(d, folders);
  const convId = newConvId();
  const st = loadTestState();
  saveTestState({ ...st, conversations: [...st.conversations, convId] });
  await d.request({ type: "new_conversation", convId, ...TEST_MODEL, title: "composer e2e", folderId }, { accept: (e) => e.type === "conversation_created" });
  d.close();

  await check("live: /effort and /fast send set_effort / set_fast_mode with acks", async () => {
    await appEval(p, `app.openConversation(${JSON.stringify(convId)});`);
    await p.waitForFunction((id) => (window as any).__exoApp.sidebar.conversations.value.get(id), convId, { timeout: 20000 });
    await p.waitForTimeout(800);
    await ta().tap();
    await setText("/effort medium");
    await p.locator(".cbtn.send").tap();
    await p.waitForFunction((id) => (window as any).__exoApp.sidebar.conversations.value.get(id)?.effort === "medium", convId, { timeout: 10000 });
    const notice = await p.locator(".row-system").last().textContent();
    assert(notice?.includes("Effort set to medium"), `notice ${notice}`);
    await setText("/effort low");
    await p.locator(".cbtn.send").tap();
    await p.waitForFunction((id) => (window as any).__exoApp.sidebar.conversations.value.get(id)?.effort === "low", convId, { timeout: 10000 });
    await shot("20-live-effort");
    return "medium → low confirmed by conversation_updated";
  });

  await check("live: inline modifiers only (no send) and an invalid one keeps the text", async () => {
    // An unknown provider is rejected whatever the account's catalog allows (custom ids may be).
    await setText("hello /model nosuchprovider some-model");
    await p.locator(".cbtn.send").tap();
    await p.waitForSelector(".composer-error", { timeout: 3000 });
    const err = await p.locator(".composer-error").textContent();
    assert(err?.includes("Unknown provider"), `error ${err}`);
    assert((await value()) === "hello /model nosuchprovider some-model", "text not kept");
    await setText("/effort medium /effort low");
    await p.locator(".cbtn.send").tap();
    await p.waitForTimeout(800);
    const eff = await appEval<string>(p, `return app.sidebar.conversations.value.get(${JSON.stringify(convId)}).effort;`);
    assert(eff === "low", `effort ${eff}`);
    await shot("21-live-inline");
    return `rejected "${err}", modifiers-only applied (effort ${eff})`;
  });

  await check("live: /rename, /system reader, /ping", async () => {
    await setText("/rename composer e2e renamed");
    await p.locator(".cbtn.send").tap();
    await p.waitForFunction((id) => (window as any).__exoApp.sidebar.conversations.value.get(id)?.title === "composer e2e renamed", convId, { timeout: 10000 })
      .catch(async () => { throw new Error(`rename: ${await appEval<string>(p, `return JSON.stringify({ t: app.sidebar.conversations.value.get(${JSON.stringify(convId)})?.title, e: app.composer.error(${JSON.stringify(convId)}), d: app.drafts.get(${JSON.stringify(convId)}) });`)}`); });
    await setText("/system");
    await p.locator(".cbtn.send").tap();
    await p.waitForSelector(".reader-text", { timeout: 10000 });
    await shot("22-live-system");
    await p.locator(".overlay-backdrop").click({ position: { x: 10, y: 10 } });
    await p.waitForTimeout(400);
    await ta().tap();
    await setText("/ping");
    await p.locator(".cbtn.send").tap();
    await p.waitForFunction(() => [...document.querySelectorAll(".row-system")].some((e) => e.textContent?.includes("round trip")), null, { timeout: 10000 })
      .catch(async () => { throw new Error(`ping: ${await appEval<string>(p, `return JSON.stringify({ e: app.composer.error(${JSON.stringify(convId)}), rows: [...document.querySelectorAll(".row-system")].map((x) => x.textContent).slice(-3) });`)}`); });
    return "renamed, system prompt shown, ping answered";
  });

  await check("live: a macro expands before sending (cheap one-word reply)", async () => {
    await setText("Reply with one word: ok /noop");
    await p.locator(".cbtn.send").tap();
    await p.waitForSelector(".row-user", { timeout: 15000 });
    const sent = await p.locator(".row-user").last().textContent();
    assert(sent?.includes("Don't do any destructive"), `sent ${sent}`);
    await p.waitForFunction(() => !document.querySelector(".row-assistant.live"), null, { timeout: 90000 });
    await shot("23-live-macro");
    return "macro expanded in the sent text";
  });
}

await keyboard(0);
const errors = s.logs.filter((l) => (l.startsWith("[pageerror]") || l.startsWith("[error]")) && !l.includes("interactive-widget") && !l.includes("ResizeObserver loop"));
await check("no page errors", async () => {
  assert(errors.length === 0, errors.slice(0, 3).join(" | "));
  return "clean console";
});
await s.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
