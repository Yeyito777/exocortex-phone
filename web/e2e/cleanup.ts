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
  // Acknowledged only by the conversation_deleted broadcast (no reqId).
  const gone = d.waitFor((e) => e.type === "conversation_deleted" && e.convId === c.id, 20000);
  d.send({ type: "delete_conversation", convId: c.id });
  await gone.then(() => console.log("deleted", c.id), (e) => console.log("delete failed", c.id, String(e)));
}
if (folder && !others.length && folder.name === "phone-app-test") {
  const gone = d.waitFor((e) => e.type === "sidebar_state_patched" && (e.removedFolderIds ?? []).includes(folder.id), 20000);
  d.send({ type: "delete_folder", folderId: folder.id, mode: "recursive" });
  await gone.then(() => console.log("deleted folder", folder.id), (e) => console.log("folder delete failed", String(e)));
  saveTestState({ conversations: [] });
} else {
  saveTestState({ ...st, conversations: [] });
}
console.log("done");
d.close();
process.exit(0);
