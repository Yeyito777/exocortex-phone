import { openPhone, BASE_URL } from "./browser";
const s = await openPhone("safe=47,34&debug");
const p = s.page;
await p.waitForSelector(".sb-folder");
const open = await p.locator(".sb-folder.open", { hasText: "phone-app-test" }).count();
if (!open) await p.locator(".sb-folder", { hasText: "phone-app-test" }).click();
await p.locator(".sb-conv", { hasText: "whale" }).first().click();
await p.waitForSelector(".row-assistant", { timeout: 15000 });
await p.waitForTimeout(800);
const st = () => p.evaluate(() => { const app = (window as any).__exoApp; const id = app.ui.openConvId.value; const t = app.transcripts.peek(id)?.current; return { status: app.client.status.value, conns: app.client.connections.value, pending: t?.pending ? t.pending.blocks.map((b: any) => b.type + ":" + (b.text?.length ?? "")).join(",") : null, msgs: t?.messages.length }; });
await p.locator(".composer textarea").fill("Count from 1 to 1500, one number per line, nothing else.");
await p.locator(".cbtn.send").click();
await p.waitForSelector(".row-assistant.live .blk-text", { timeout: 30000 });
await p.waitForTimeout(300);
console.log("streaming", await st());
await fetch(new URL("/__dev/drop", BASE_URL), { method: "POST" });
await p.waitForTimeout(300);
console.log("dropped", await st());
await s.shot("10-dropped");
for (let i = 0; i < 20; i++) {
  await p.waitForTimeout(500);
  const r = await st();
  if (r.status === "ready") { console.log("reconnected after", (i + 1) * 500, "ms", r); break; }
}
await p.waitForFunction(() => { const app = (window as any).__exoApp; return !app.transcripts.peek(app.ui.openConvId.value)?.current.pending; }, null, { timeout: 90000 });
await p.waitForTimeout(800);
console.log("final", await st());
const lastText = await p.evaluate(() => { const rows = document.querySelectorAll(".row-assistant"); return rows[rows.length - 1]?.textContent?.slice(-120); });
console.log("last assistant tail:", JSON.stringify(lastText));
await s.shot("11-after-reconnect");
console.log(s.logs.filter((l) => !l.includes("interactive-widget")).slice(-10).join("\n"));
await s.close();
