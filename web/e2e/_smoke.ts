import { openPhone } from "./browser";
const s = await openPhone();
const p = s.page;
await p.waitForSelector(".sb-conv");
await p.locator(".sb-conv", { hasText: "paramount" }).first().click();
await p.waitForSelector(".row-assistant", { timeout: 15000 });
await p.waitForTimeout(2500);
await s.shot("05-paramount-bottom");
const info = async () => p.evaluate(() => {
  const sc = document.querySelector<HTMLElement>(".transcript")!;
  const app = (window as any).__exoApp;
  const st = app.transcripts.peek(app.ui.openConvId.value).current;
  return { top: Math.round(sc.scrollTop), h: sc.scrollHeight, rows: document.querySelectorAll(".transcript-content > [data-key]").length, start: st.window.startIndex, sb: st.window.startBlockIndex, hasOlder: st.window.hasOlder, msgs: st.messages.length };
});
console.log("bottom", await info());
// Scroll up in steps; check that the anchored row does not jump when pages prepend.
for (let i = 0; i < 12; i++) {
  const before = await p.evaluate(() => {
    const sc = document.querySelector<HTMLElement>(".transcript")!;
    sc.scrollTop -= 1500;
    return sc.scrollTop;
  });
  await p.waitForTimeout(700);
  const r = await info();
  console.log("step", i, "set", Math.round(before), r);
}
await s.shot("06-paramount-scrolled");
console.log(s.logs.filter((l) => !l.includes("interactive-widget")).slice(-20).join("\n"));
await s.close();
