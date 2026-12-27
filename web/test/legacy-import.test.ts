/** Old native app → web import (state/legacy-import.ts) on FakeBridge. */
import { afterEach, describe, expect, test } from "bun:test";
import { FakeBridge } from "../src/bridge/fake";
import { App } from "../src/state/app";
import { importLegacy, mergeDraftText, parseLegacyDrafts } from "../src/state/legacy-import";
import { until } from "./helpers";

let app: App | null = null;
afterEach(() => { app?.dispose(); app = null; });

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const IMG_ID = "FD153018-4882-4B34-BE1F-77902B0AD9EE";
const FILE_ID = "FDD564DE-A354-4186-AE55-E1D5567A896A";

/** Exactly what Swift's JSONEncoder wrote for `[SavedChatDraft]` (schema 2 configuration). */
const OLD_DRAFTS = JSON.stringify([
  {
    id: "c1", text: "old chat draft", updatedAt: 813971693.47,
    attachments: [
      { image: { _0: { data: PNG, mediaType: "image/png", name: "a.png", id: IMG_ID } } },
      { file: { _0: { isTruncated: false, id: FILE_ID, name: "notes.md", extractedText: "# notes", sourceSizeBytes: 7 } } },
    ],
    configuration: { schemaVersion: 2, provider: "", model: "", effort: "", delegation: false, legacy: false },
  },
  {
    id: "draft:root", text: "new chat idea", updatedAt: 813971000, attachments: [],
    configuration: { schemaVersion: 2, provider: "anthropic", model: "claude-opus-5-5", effort: "high", speed: "fast", delegation: false, legacy: false },
  },
  // Pre-schema default (forced Astra) → inherits daemon defaults.
  { id: "draft:f1", text: "", updatedAt: 1, attachments: [], configuration: { provider: "openai", model: "gpt-6-astra", effort: "high", speed: "standard", delegation: false, legacy: false } },
]);

async function boot(seed: (b: FakeBridge) => void) {
  const bridge = new FakeBridge();
  seed(bridge);
  await bridge.start();
  app = new App(bridge);
  await app.hydrate();
  app.start();
  return bridge;
}

describe("legacy import", () => {
  test("parses the Swift Codable drafts file", () => {
    const drafts = parseLegacyDrafts(OLD_DRAFTS);
    expect(drafts.map((d) => d.id)).toEqual(["c1", "draft:root", "draft:f1"]);
    expect(drafts[0]!.attachments).toEqual([
      { id: IMG_ID, kind: "image", name: "a.png", mediaType: "image/png", base64: PNG, sizeBytes: 70 },
      { id: FILE_ID, kind: "file", name: "notes.md", text: "# notes", sizeBytes: 7, truncated: false },
    ]);
    expect(drafts[0]!.updatedAt).toBe(Math.round(978_307_200_000 + 813971693.47 * 1000));
    expect(drafts[1]!.config).toEqual({ provider: "anthropic", model: "claude-opus-5-5", effort: "high", fastMode: true });
    expect(drafts[2]!.config).toEqual({});
  });

  test("merges like restoreRejected and never duplicates", () => {
    expect(mergeDraftText("", "old")).toBe("old");
    expect(mergeDraftText("new", "old")).toBe("old\nnew");
    expect(mergeDraftText("old\nnew", "old")).toBe("old\nnew");
    expect(mergeDraftText("same", "same")).toBe("same");
  });

  test("imports drafts, attachments, settings and a recording, then removes the legacy keys", async () => {
    const bridge = await boot((b) => {
      b.storage.set("legacy/old-app/drafts-v1", OLD_DRAFTS);
      b.storage.set("legacy/old-app/settings", JSON.stringify({ theme: "cerberus", notificationsCompletion: true }));
      b.storage.set("legacy/old-app/recordings", JSON.stringify([{ recordingId: "legacy-abc", contextId: "c1", legacyFile: "abc.wav" }]));
      b.storage.set("drafts/c1", JSON.stringify({ text: "typed in the new app", updatedAt: 1 }));
      b.recordings.set("legacy-abc", { recording: { recordingId: "legacy-abc", mimeType: "audio/wav", durationMs: 1200, sizeBytes: 38444, createdAt: 5 }, base64: "" });
    });
    await until(() => !bridge.storage.has("legacy/old-app/drafts-v1") && !bridge.storage.has("legacy/old-app/recordings"), 3000);
    expect(bridge.storage.has("legacy/old-app/settings")).toBe(false);
    expect(app!.drafts.get("c1")).toBe("old chat draft\ntyped in the new app");
    expect(app!.drafts.get("draft:root")).toBe("new chat idea");
    expect(app!.attachments.get("c1").map((a) => a.id)).toEqual([IMG_ID, FILE_ID]);
    expect(app!.generation.draftConfig("draft:root")).toEqual({ provider: "anthropic", model: "claude-opus-5-5", effort: "high", fastMode: true });
    expect(app!.settings.value.value.theme).toBe("cerberus");
    expect(app!.settings.value.value.notifyOnComplete).toBe(true);
    expect(app!.voice.savedFor("c1")?.segments.map((s) => s.recordingId)).toEqual(["legacy-abc"]);
    // Persisted, so the shell may now delete the originals.
    expect(JSON.parse(bridge.storage.get("drafts/c1")!).text).toBe("old chat draft\ntyped in the new app");
    expect(JSON.parse(bridge.storage.get("voice/c1")!).segments[0].recordingId).toBe("legacy-abc");
  });

  test("keeps non-default web settings and is idempotent", async () => {
    const bridge = await boot((b) => {
      b.storage.set("settings", JSON.stringify({ theme: "tonikawa" }));
      b.storage.set("legacy/old-app/settings", JSON.stringify({ theme: "cerberus" }));
      b.storage.set("legacy/old-app/drafts-v1", OLD_DRAFTS);
      b.storage.set("drafts/c1", JSON.stringify({ text: "old chat draft\nnewer", updatedAt: 1 })); // imported before
    });
    await until(() => !bridge.storage.has("legacy/old-app/drafts-v1"), 3000);
    expect(app!.settings.value.value.theme).toBe("tonikawa");
    expect(app!.drafts.get("c1")).toBe("old chat draft\nnewer");
  });

  test("keep a damaged recording index or blocked listing until a clean retry", async () => {
    const key = "legacy/old-app/recordings";
    const bridge = await boot(() => {});
    await until(() => app!.draftStorageState === "ok");
    for (const raw of ["partial", "{}", '[{"recordingId":"one"},{"damaged":true}]']) {
      bridge.storage.set(key, raw);
      await importLegacy(app!);
      expect(bridge.storage.get(key)).toBe(raw);
    }
    const pending = '[{"recordingId":"one"}]';
    bridge.storage.set(key, pending);
    bridge.handlers["audio.list"] = () => { throw Error("locked"); };
    await expect(importLegacy(app!)).rejects.toThrow(/locked/);
    expect(bridge.storage.get(key)).toBe(pending);
    delete bridge.handlers["audio.list"];
    await importLegacy(app!);
    expect(bridge.storage.has(key)).toBe(false);
    bridge.storage.set(key, "[]");
    await importLegacy(app!);
    expect(bridge.storage.has(key)).toBe(false);
  });

  test("keeps the legacy copy when the drafts file is unreadable", async () => {
    const bridge = await boot((b) => {
      b.storage.set("legacy/old-app/drafts-v1", "{not json");
      b.storage.set("legacy/old-app/settings", JSON.stringify({ theme: "cerberus" }));
    });
    await until(() => !bridge.storage.has("legacy/old-app/settings"), 3000);
    expect(bridge.storage.get("legacy/old-app/drafts-v1")).toBe("{not json");
  });
});
