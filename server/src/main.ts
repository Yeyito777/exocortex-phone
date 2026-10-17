// Entry point: `bun server/src/main.ts`. See server/README.md.

import { startServer } from "./app.ts";
import { Store, defaultStateDir } from "./store.ts";

const hostname = process.env.EXO_PHONE_UPDATES_HOST || "127.0.0.1";
const port = Number(process.env.EXO_PHONE_UPDATES_PORT || 46283);
const store = new Store(defaultStateDir());
const app = await startServer({ store, hostname, port });
console.log(
  `exocortex-phone-updates listening on ${hostname}:${app.port}, state ${store.dir}, current ${store.getCurrent()?.version ?? "(none)"}`,
);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    app.stop();
    process.exit(0);
  });
}
