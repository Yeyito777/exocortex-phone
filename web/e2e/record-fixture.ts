/**
 * Record real daemon traffic for a short turn in a conversation we create in
 * the phone-app-test folder; writes test/fixtures/<name>.ndjson.
 *
 *   bun e2e/record-fixture.ts stream-basic "Reply with a two-item markdown list."
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ScriptDaemon, TEST_MODEL, loadTestState, newConvId, saveTestState, testFolder } from "./daemon";

const [name = "stream-basic", prompt = "Reply with a two-item markdown list about whales. Keep it short."] = process.argv.slice(2);
const d = new ScriptDaemon();
const { folders } = await d.bootstrap();
const folderId = await testFolder(d, folders);
const convId = newConvId();
const st = loadTestState();
st.conversations.push(convId);
saveTestState(st);

const lines: string[] = [];
d.on((e, raw) => {
  const mine = e.convId === convId || e.summary?.id === convId || e.type === "queue_updated"
    || (e.type === "sidebar_state_patched" && (e.conversations ?? []).some((c: any) => c.id === convId));
  if (mine) lines.push(raw);
});
const startedAt = Date.now();
lines.push(JSON.stringify({ type: "__local_send", convId, text: prompt, startedAt }));
await d.request({
  type: "new_conversation", convId, ...TEST_MODEL, title: "pending", folderId,
  initialMessage: { text: prompt, startedAt },
}, { accept: (e) => e.type === "conversation_created" });
d.send({ type: "subscribe", convId });
await d.waitFor((e) => e.convId === convId && (e.type === "message_complete" || e.type === "streaming_stopped"), 120000);
await Bun.sleep(1500);
const loaded = await d.request({ type: "load_conversation", convId, viewport: { rows: 60, cols: 50 } }, { accept: (e) => e.type === "conversation_loaded" });
lines.push(JSON.stringify(loaded));
d.close();
const dir = join(import.meta.dir, "../test/fixtures");
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, `${name}.ndjson`), lines.join("\n") + "\n");
console.log(`recorded ${lines.length} events for ${convId} → test/fixtures/${name}.ndjson`);
process.exit(0);
