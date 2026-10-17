import { BASE_URL, openPhone } from "./browser";
const s = await openPhone("safe=47,34&debug");
const p = s.page;
await p.waitForSelector(".sb-row", { timeout: 20000 });
await p.evaluate(() => (window as any).__exoApp.openConversation("1792265928289-9c1f0a"));
await p.waitForSelector(".row-assistant", { timeout: 20000 });
await p.waitForTimeout(1500);
// Scroll up a bit to set a reading anchor.
await p.evaluate(() => { const sc = document.querySelector<HTMLElement>(".transcript")!; sc.scrollTop = Math.max(0, sc.scrollTop - 900); sc.dispatchEvent(new Event("scroll")); });
await p.waitForTimeout(800);
const before = await p.evaluate(() => {
  const sc = document.querySelector<HTMLElement>(".transcript")!;
  const top = sc.getBoundingClientRect().top;
  const el = [...document.querySelectorAll<HTMLElement>(".transcript-content > [data-key]")].find((e) => e.getBoundingClientRect().bottom > top + 1 && !e.dataset.key!.startsWith("__"))!;
  return { key: el.dataset.key, y: Math.round(el.getBoundingClientRect().top - top), version: (window as any).__exoApp.updates.status.value?.current.version };
});
console.log("before", before, await p.evaluate(() => JSON.stringify([...(window as any).__exoApp.ui.anchors.entries()].slice(-2))));
let reloaded = false;
p.on("framenavigated", () => { reloaded = true; });
await fetch(new URL("/__dev/stage?version=20990101.000000-test&notes=demo", BASE_URL), { method: "POST" });
for (let i = 0; i < 24; i++) {
  await p.waitForTimeout(250);
  const d = await p.evaluate(() => { const t = (window as any).__transcript; const sc = document.querySelector<HTMLElement>(".transcript"); return t && sc ? { f: t.follow.current, a: t.anchor.current?.offset, top: Math.round(sc.scrollTop), h: sc.scrollHeight, placed: sc.classList.contains("placed") } : null; }).catch(() => "nav");
  console.log(i, JSON.stringify(d));
}
await p.waitForSelector(".row-assistant", { timeout: 20000 });
await p.waitForTimeout(1500);
const after = await p.evaluate((key) => {
  const sc = document.querySelector<HTMLElement>(".transcript")!;
  const el = document.querySelector<HTMLElement>(`[data-key="${key}"]`);
  return { page: (window as any).__exoApp.ui.page.value, y: el ? Math.round(el.getBoundingClientRect().top - sc.getBoundingClientRect().top) : null, version: (window as any).__exoApp.updates.status.value?.current.version, chip: !!document.querySelector(".update-chip") };
}, before.key);
console.log("reloaded", reloaded, "after", after);
console.log(s.logs.filter((l) => l.includes("[transcript]") || l.includes("[cache]") || l.includes("[app]")).join("\n"));
await s.shot("13-after-update");
await s.close();
