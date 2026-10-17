import { openPhone } from "./browser";
const s = await openPhone("safe=47,34&debug");
const p = s.page;
for (let i = 0; i < 8; i++) {
  const d = await p.evaluate(() => { const app = (window as any).__exoApp; if (!app) return null; const id = app.ui.openConvId.value; const st = app.transcripts.peek(id)?.current; return { id, n: st?.messages.length, fromCache: st?.fromCache, loaded: st?.loaded, rows: document.querySelectorAll(".transcript-content > [data-key]").length, status: app.client.status.value }; }).catch((e) => String(e));
  console.log(i * 100, JSON.stringify(d));
  await p.waitForTimeout(100);
}
await s.close();
