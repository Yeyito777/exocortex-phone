import { afterEach, expect, test } from "bun:test";
import { resolveObjectURL } from "node:buffer";
import { effect } from "@preact/signals";
import { FakeBridge } from "../src/bridge/fake";
import type { GetImageCommand } from "../src/daemon/types";
import { App } from "../src/state/app";
import { FakeDaemon } from "./fake-daemon";
import { until } from "./helpers";

let running: App | undefined;
afterEach(() => { running?.dispose(); running = undefined; });

async function setup() {
  const bridge = new FakeBridge({ sync: true });
  await bridge.start();
  const daemon = new FakeDaemon(bridge);
  const app = running = new App(bridge);
  await app.hydrate();
  app.start();
  await until(() => app.client.status.peek() === "ready");
  const requests = () => daemon.received.filter((c): c is GetImageCommand => c.type === "get_image");
  const reply = (cmd: GetImageCommand) => daemon.reply(cmd, {
    type: "image_data", reqId: cmd.reqId, imageId: cmd.imageId, format: "png",
    width: cmd.width, height: cmd.height, base64: "AQID",
  });
  const preview = (id: string, px = 256) => app.images.preview(id, "a", px, px);
  return { app, bridge, daemon, requests, reply, preview };
}

test("a mounted thumbnail shows a permanent failure without a render/request loop", async () => {
  const { daemon, preview, requests } = await setup();
  daemon.on("get_image", (cmd, d) => d.reply(cmd, { type: "error", message: "unsupported image" }));
  const states: string[] = [];
  const stop = effect(() => { states.push(preview("bad").value.status); });
  try {
    await until(() => states.includes("error") || requests().length >= 3);
    expect(requests()).toHaveLength(1);
    expect(states.at(-1)).toBe("error");
  } finally { stop(); }
  // A later mount can try again.
  expect(preview("bad").peek().status).toBe("loading");
});

test("an evicted in-flight image never creates a URL and obsolete queued requests are skipped", async () => {
  const { daemon, requests, preview, reply } = await setup();
  const first = preview("old");
  await until(() => requests().length === 1);
  for (let i = 0; i < 100; i++) preview(String(i));
  await until(() => requests().length === 3);
  daemon.on("get_image", (cmd) => { if (cmd.type === "get_image") reply(cmd); });
  for (const cmd of requests()) reply(cmd);
  await until(() => preview("99").peek().status === "ready");
  expect(first.peek().status).not.toBe("ready");
  expect(requests().length).toBeLessThanOrEqual(83);
});

test("cache pressure and memory warnings keep the mounted image, releasing unused URLs", async () => {
  const { bridge, daemon, preview, reply, app } = await setup();
  daemon.on("get_image", (cmd) => { if (cmd.type === "get_image") reply(cmd); });
  const displayed = preview("displayed");
  const stop = displayed.subscribe(() => {});
  try {
    await until(() => displayed.peek().status === "ready");
    const visible = displayed.peek();
    if (visible.status !== "ready") throw new Error("missing thumbnail");
    for (let i = 0; i < 90; i++) preview(String(i));
    const recent = preview("89");
    await until(() => recent.peek().status === "ready");
    const unused = recent.peek();
    if (unused.status !== "ready") throw new Error("missing thumbnail");
    expect(resolveObjectURL(visible.url)?.size).toBe(3);
    bridge.emit({ type: "memory.warning" });
    expect(resolveObjectURL(unused.url)).toBeUndefined();
    expect(preview("displayed")).toBe(displayed);
    expect(resolveObjectURL(visible.url)?.size).toBe(3);
    stop();
    app.dispose();
    running = undefined;
    expect(resolveObjectURL(visible.url)).toBeUndefined();
  } finally { stop(); }
});

test("large unmounted previews are bounded by image size and discarded on memory warning", async () => {
  const { bridge, daemon, preview, reply } = await setup();
  daemon.on("get_image", (cmd) => { if (cmd.type === "get_image") reply(cmd); });
  const urls: string[] = [];
  for (let i = 0; i < 5; i++) {
    const image = preview(String(i), 1024);
    await until(() => image.peek().status === "ready");
    const ready = image.peek();
    if (ready.status === "ready") urls.push(ready.url);
  }
  const live = () => urls.filter((url) => resolveObjectURL(url));
  const beforeWarning = live().length;
  bridge.emit({ type: "memory.warning" });
  expect(live()).toHaveLength(0);
  expect(beforeWarning).toBe(3);
});

test("a warning cancels queued work and a late reply cannot replace a reopened image", async () => {
  const { bridge, daemon, requests, preview, reply, app } = await setup();
  const old = preview("same");
  preview("b");
  preview("c");
  preview("queued");
  await until(() => requests().length === 3);
  bridge.emit({ type: "memory.warning" });
  const fresh = preview("same");
  expect(old === fresh).toBe(false);
  daemon.on("get_image", (cmd) => { if (cmd.type === "get_image") reply(cmd); });
  for (const cmd of requests()) reply(cmd);
  await until(() => fresh.peek().status === "ready");
  await app.client.probe();
  expect(requests().map((cmd) => cmd.imageId)).toEqual(["same", "b", "c", "same"]);
  expect(old.peek().status).not.toBe("ready");
});

test("a memory warning withdraws stale thumbnails queued behind an upload", async () => {
  const { app, bridge, daemon, preview, requests, reply } = await setup();
  let release!: () => void;
  const upload = new Promise<void>(resolve => { release = resolve; });
  bridge.handlers["channel.write"] = ({ data }) => {
    if (JSON.parse(data).type === "list_tasks") return upload;
  };
  app.client.send({ type: "list_tasks" });
  for (const id of ["a", "b", "c"]) preview(id);
  bridge.emit({ type: "memory.warning" });
  daemon.on("get_image", cmd => { if (cmd.type === "get_image") reply(cmd); });
  const visible = preview("viewer", 2048);
  const stop = visible.subscribe(() => {});
  try {
    release();
    await until(() => visible.peek().status === "ready");
    expect(requests().map(cmd => cmd.imageId)).toEqual(["viewer"]);
  } finally { stop(); }
});

test("the mounted viewer gets a slot before scrolled-away thumbnails on reconnect", async () => {
  const { app, bridge, preview, requests, reply } = await setup();
  bridge.dropSSH();
  for (let i = 0; i < 20; i++) preview("thumb-" + i);
  const visible = preview("viewer", 2048);
  const stop = visible.subscribe(() => {});
  try {
    bridge.setSSH({ state: "connected" });
    await until(() => requests().length >= 3);
    const first = requests();
    expect(first.map(cmd => cmd.imageId)).toEqual(["viewer", "thumb-0", "thumb-1"]);
    reply(first[0]!);
    await until(() => visible.peek().status === "ready");
    expect(app.client.connections.peek()).toBe(2);
  } finally { stop(); }
});
