// `bun server/src/push-send.ts`: one message to the owner's phone as a push (docs/PUSH.md).
// Input as Exocortex gives its push command: the text on stdin, EXOCORTEX_CONVERSATION_ID,
// EXOCORTEX_CONVERSATION_TITLE and EXOCORTEX_ATTACHMENTS in the environment; the key as
// APNS_KEY_P8_B64, APNS_KEY_ID and APPLE_TEAM_ID. Exit 0: Apple took it. 3: no phone is
// registered. 1: it failed, and why is on stderr.

import { PushDevices, pushAll } from "./push.ts";
import { defaultStateDir } from "./store.ts";

const env = process.env;
const devices = new PushDevices(defaultStateDir());
if (!devices.list().length) process.exit(3);
const { EXOCORTEX_CONVERSATION_ID: convId, APNS_KEY_P8_B64: p8, APNS_KEY_ID: keyId, APPLE_TEAM_ID: teamId } = env;
if (!convId || !p8 || !keyId || !teamId) {
  console.error("push: EXOCORTEX_CONVERSATION_ID, APNS_KEY_P8_B64, APNS_KEY_ID and APPLE_TEAM_ID are required");
  process.exit(1);
}
const { sent, errors } = await pushAll(
  devices,
  {
    convId,
    title: (env.EXOCORTEX_CONVERSATION_TITLE ?? "").replace(/\s+/g, " ").trim(),
    text: await Bun.stdin.text(),
    files: (env.EXOCORTEX_ATTACHMENTS ?? "").split("\n").filter(Boolean).length,
  },
  { p8: Buffer.from(p8, "base64").toString("utf8"), keyId, teamId },
);
if (errors.length) console.error(`push: ${errors.join("; ")}`);
process.exit(sent ? 0 : 1);
