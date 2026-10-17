import { openPhone } from "./browser";
const s = await openPhone("safe=47,34&debug");
const p = s.page;
await p.waitForSelector(".sb-folder");
await p.waitForTimeout(3000);
const r = await p.evaluate(() => {
  const app = (window as any).__exoApp;
  const out: any = { open: app.ui.openConvId.value, page: app.ui.page.value };
  for (const c of app.sidebar.conversations.value.values()) if (c.folderId === "folder-1792265927964-96ktkb") out[c.id] = { title: c.title, streaming: c.streaming, pending: !!app.transcripts.peek(c.id)?.current.pending, msgs: app.transcripts.peek(c.id)?.current.messages.map((m: any) => m.kind + (m.optimistic ? "*" : "")).join(",") };
  return out;
});
console.log(JSON.stringify(r, null, 1));
await s.close();
