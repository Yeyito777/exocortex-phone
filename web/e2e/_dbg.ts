import { openPhone } from "./browser";
const s = await openPhone("safe=47,34&debug");
const p = s.page;
await p.waitForSelector(".sb-conv");
await p.locator(".sb-conv", { hasText: "paramount" }).first().click();
await p.waitForSelector(".row-assistant", { timeout: 15000 });
await p.waitForTimeout(2500);
const dbg = () => p.evaluate(() => {
  const t = (window as any).__transcript; const sc = document.querySelector<HTMLElement>(".transcript")!;
  return { follow: t.follow.current, anchor: t.anchor.current, prog: t.programmatic.current, top: sc.scrollTop, h: sc.scrollHeight, ch: sc.clientHeight, n: document.querySelectorAll(".transcript-content > [data-key]").length };
});
console.log(JSON.stringify(await dbg()));
await p.evaluate(() => { const sc = document.querySelector<HTMLElement>(".transcript")!; sc.scrollTop = 0; });
for (let i = 0; i < 8; i++) { await p.waitForTimeout(600); console.log(JSON.stringify(await dbg())); }
await s.close();
