import { expect, test } from "bun:test";
import { FakeBridge } from "../src/bridge/fake";
import { App } from "../src/state/app";
import { summary } from "./fake-daemon";

for (const path of ["direct", "mid-turn"]) {
  for (const next of ["", "new thought"]) {
    test(`${path} refusal restores a reply only with its text (next draft: ${next || "empty"})`, async () => {
      const bridge = new FakeBridge();
      await bridge.start();
      const app = new App(bridge);
      try {
        await app.hydrate();
        app.sidebar.upsert(summary("c1", { ownerChat: true }));
        const quote = { id: "first", author: "agent" as const, excerpt: "Earlier", at: 1 };
        app.client.request = async () => { throw Error("declined"); };
        const pending = path === "direct"
          ? app.sendMessage("c1", "answer", undefined, { fromChat: true }, quote)
          : app.queueMessage("c1", "answer", "steer", undefined, { fromChat: true }, quote);
        if (next) app.drafts.set("c1", next);
        expect(await pending).toBe(false);
        expect(app.failedSends.peek().at(-1)).toMatchObject({ restored: !next, replyTo: quote });
        expect(app.drafts.get("c1")).toBe(next || "answer");
        expect(app.chatReplies.peek().get("c1")).toEqual(next ? undefined : quote);
      } finally {
        app.dispose();
      }
    });
  }
}
