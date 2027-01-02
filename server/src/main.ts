// Entry point: `bun server/src/main.ts`. See server/README.md.

import { join } from "node:path";
import { startServer } from "./app.ts";
import { PushDevices } from "./push.ts";
import { commandSecretSaver } from "./secret.ts";
import { Store, defaultStateDir } from "./store.ts";
import { VideoStore } from "./video.ts";
import { VoiceInbox, tcpVoiceDaemon } from "./voice.ts";

const hostname = process.env.EXO_PHONE_UPDATES_HOST || "127.0.0.1";
const port = Number(process.env.EXO_PHONE_UPDATES_PORT || 46283);
const store = new Store(defaultStateDir());
const daemonPort = Number(process.env.EXO_PHONE_DAEMON_PORT || 46281);
const daemon = tcpVoiceDaemon({ host: "127.0.0.1", port: daemonPort });
const voiceConv = process.env.EXO_PHONE_VOICE_CONV;
const voice = voiceConv
  ? new VoiceInbox({
      dir: join(store.dir, "voice"),
      convId: voiceConv,
      daemon,
    })
  : undefined;
const attachmentsDir = process.env.EXO_PHONE_ATTACHMENTS_DIR;
const video = attachmentsDir ? new VideoStore({ dir: join(store.dir, "video"), attachmentsDir }) : undefined;
const secretCommand = process.env.EXO_PHONE_SECRET_COMMAND?.trim();
const saveSecret = secretCommand ? commandSecretSaver(secretCommand.split(/\s+/)) : undefined;
const app = await startServer({ store, voice, video, saveSecret, push: new PushDevices(store.dir), daemon, laneTo: { host: "127.0.0.1", port: daemonPort }, hostname, port });
console.log(
  `exocortex-phone-updates listening on ${hostname}:${app.port}, state ${store.dir}, current ${store.getCurrent()?.version ?? "(none)"}`,
);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    app.stop();
    process.exit(0);
  });
}
