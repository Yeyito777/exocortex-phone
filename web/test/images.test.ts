/** Always-on inline images (PAR-400) on FakeBridge + scripted daemon. */
import { afterEach, describe, expect, test } from "bun:test";
import { FakeBridge } from "../src/bridge/fake";
import type { Event } from "../src/daemon/types";
import { App } from "../src/state/app";
import { FakeDaemon, summary } from "./fake-daemon";
import { until } from "./helpers";

let app: App | null = null;
afterEach(() => { app?.dispose(); app = null; });

async function ready() {
  const bridge = new FakeBridge();
  await bridge.start();
  const daemon = new FakeDaemon(bridge);
  daemon.on("ping", (cmd, d) => {
    d.reply(cmd, { type: "pong" });
    if (!(cmd as { updateStatusOnly?: boolean }).updateStatusOnly) d.push({ type: "conversations_list", conversations: [summary("c1"), summary("c2")], folders: [] } as Event);
  });
  app = new App(bridge);
  await app.hydrate();
  app.start();
  await until(() => app!.client.status.value === "ready" && app!.sidebar.loaded.value);
  return { app };
}

describe("inline images (PAR-400)", () => {
  test("no daemon flag gates them: the bootstrap snapshot no longer carries one", async () => {
    const { app } = await ready();
    expect("images" in app.daemon.snapshot()).toBe(false);
    expect("imagesEnabled" in app.daemon).toBe(false);
  });
});
