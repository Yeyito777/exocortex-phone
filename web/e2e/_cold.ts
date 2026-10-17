import { openPhone } from "./browser";
const s = await openPhone("safe=47,34&debug");
const p = s.page;
await p.waitForSelector(".row-assistant, .sb-row", { timeout: 15000 });
await p.waitForTimeout(3000);
// Reload = what a hot update does. Measure when cached UI appears vs when the daemon is ready.
await p.evaluate(() => sessionStorage.setItem("t0", String(Date.now())));
await p.reload();
const t = await p.evaluate(async () => {
  const t0 = Number(sessionStorage.getItem("t0"));
  const out: Record<string, number> = {};
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline && !out.ready) {
    const app = (window as any).__exoApp;
    if (!out.content && document.querySelector(".row-assistant, .sb-conv")) out.content = Date.now() - t0;
    if (!out.ready && app?.client.status.value === "ready") out.ready = Date.now() - t0;
    await new Promise((r) => setTimeout(r, 5));
  }
  return out;
});
console.log("reload timings (ms since reload)", t);
await s.shot("12-after-reload");
await p.waitForTimeout(3000);
await s.shot("12b-after-reload-settled");
await s.close();
