/**
 * Delete what the e2e/fixture scripts created on the real daemon: the
 * conversations recorded in .artifacts/test-state.json, then the
 * phone-app-test folder (only if it is ours and empty of anything else).
 *
 *   bun e2e/cleanup.ts            # dry run: lists what would be deleted
 *   bun e2e/cleanup.ts --yes
 */
import { ScriptDaemon, loadTestState, saveTestState } from "./daemon";

const yes = process.argv.includes("--yes");
const st = loadTestState();
const d = new ScriptDaemon();
const { conversations, folders } = await d.bootstrap();
const ours = conversations.filter((c) => st.conversations.includes(c.id));
const folder = folders.find((f) => f.id === st.folderId);
const others = folder ? conversations.filter((c) => c.folderId === folder.id && !st.conversations.includes(c.id)) : [];
console.log(`conversations to delete: ${ours.map((c) => `${c.id} "${c.title}"`).join(", ") || "none"}`);
console.log(`folder: ${folder ? `${folder.id} ${folder.name}` : "none"}${others.length ? ` (keeps ${others.length} chats we did not create — folder not deleted)` : ""}`);
if (!yes) {
  console.log("dry run; pass --yes to delete");
  d.close();
  process.exit(0);
}
for (const c of ours) {
  await d.request({ type: "delete_conversation", convId: c.id }, { accept: (e) => e.type === "ack" || e.type === "conversation_deleted" }).catch((e) => console.log("delete failed", c.id, String(e)));
}
if (folder && !others.length && folder.name === "phone-app-test") {
  await d.request({ type: "delete_folder", folderId: folder.id, mode: "recursive" }, { accept: (e) => e.type === "ack" }).catch((e) => console.log("folder delete failed", String(e)));
  saveTestState({ conversations: [] });
} else {
  saveTestState({ ...st, conversations: [] });
}
console.log("done");
d.close();
process.exit(0);
