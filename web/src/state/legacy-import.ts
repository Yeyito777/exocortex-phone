/**
 * One-time import of the previous native app's data. The shell copies it into
 * storage before the first boot (ios/Shell/App/LegacyMigration.swift):
 *
 * - `legacy/old-app/drafts-v1`: the old `ProtectedDrafts/drafts-v1.json`
 *   verbatim — Swift Codable `[SavedChatDraft]` (attachments are synthesized
 *   enum JSON `{ image: { _0: … } }`, `Data` is base64, dates are seconds
 *   since 2001-01-01).
 * - `legacy/old-app/settings`: `{ theme?, notificationsCompletion? }`.
 * - `legacy/old-app/recordings`: `[{ recordingId, contextId?, legacyFile }]`,
 *   recordings already in `audio.list`; `contextId` is the chat/draft they
 *   belonged to when the shell could resolve it.
 *
 * Drafts merge like the old `restoreRejected` (old text first, never replacing
 * newer text); settings apply only where the web settings are still defaults.
 * A key is removed only after the imported data was flushed and read back, and
 * the shell deletes the old originals only once the key is gone, so a failure
 * anywhere leaves everything in place for the next attempt. Idempotent.
 */
import type { Recording } from "../bridge/types";
import type { ImageMediaType } from "../daemon/protocol/messages";
import { isThemeName } from "../theme/themes";
import type { App } from "./app";
import type { ComposerAttachment } from "./attachments";
import { storageId } from "./drafts";
import { isEmptyConfig, parseDraftConfig, type DraftConfig } from "./generation";
import { keySegment } from "./persist";
import { DEFAULT_SETTINGS } from "./settings";

export const LEGACY_PREFIX = "legacy/old-app/";
const DRAFTS_KEY = `${LEGACY_PREFIX}drafts-v1`;
const SETTINGS_KEY = `${LEGACY_PREFIX}settings`;
const RECORDINGS_KEY = `${LEGACY_PREFIX}recordings`;
/** Swift `Date` reference (2001-01-01T00:00:00Z) in Unix ms. */
const SWIFT_EPOCH_MS = 978_307_200_000;
const IMAGE_TYPES: readonly string[] = ["image/png", "image/jpeg", "image/gif", "image/webp"];

export interface LegacyDraft {
  id: string;
  text: string;
  attachments: ComposerAttachment[];
  config: DraftConfig;
  updatedAt: number;
}

export interface LegacyRecordingRef {
  recordingId: string;
  contextId?: string;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

function base64Bytes(b64: string): number {
  const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - pad);
}

/** Swift synthesized enum payload: `{ image: { _0: {…} } }`. */
function parseAttachment(raw: unknown): ComposerAttachment | null {
  if (!isObj(raw)) return null;
  const image = isObj(raw.image) ? (isObj(raw.image._0) ? raw.image._0 : raw.image) : null;
  if (image) {
    const { id, name, mediaType, data } = image;
    if (typeof data !== "string" || typeof mediaType !== "string" || !IMAGE_TYPES.includes(mediaType)) return null;
    return {
      id: typeof id === "string" ? id : `legacy-${name}`, kind: "image", name: typeof name === "string" ? name : "image",
      mediaType: mediaType as ImageMediaType, base64: data, sizeBytes: base64Bytes(data),
    };
  }
  const file = isObj(raw.file) ? (isObj(raw.file._0) ? raw.file._0 : raw.file) : null;
  if (file) {
    const { id, name, extractedText, sourceSizeBytes, isTruncated } = file;
    if (typeof extractedText !== "string") return null;
    return {
      id: typeof id === "string" ? id : `legacy-${name}`, kind: "file", name: typeof name === "string" ? name : "file",
      text: extractedText, sizeBytes: typeof sourceSizeBytes === "number" ? sourceSizeBytes : extractedText.length,
      truncated: isTruncated === true,
    };
  }
  return null;
}

/** Old `DraftConfiguration` (speed: standard|fast|ultrafast) → sparse web overrides. */
function parseConfig(raw: unknown): DraftConfig {
  if (!isObj(raw)) return {};
  const { speed, ...rest } = raw;
  const fastMode = speed === "fast" ? true : speed === "ultrafast" ? "ultrafast" : speed === "standard" ? false : undefined;
  return parseDraftConfig({ ...rest, ...(fastMode !== undefined ? { fastMode } : {}) });
}

/** Parse the old drafts file. Throws if it is not a JSON array. */
export function parseLegacyDrafts(raw: string): LegacyDraft[] {
  const list: unknown = JSON.parse(raw);
  if (!Array.isArray(list)) throw new Error("legacy drafts: not an array");
  const out: LegacyDraft[] = [];
  for (const d of list) {
    if (!isObj(d) || typeof d.id !== "string" || !d.id) continue;
    const attachments = Array.isArray(d.attachments)
      ? d.attachments.map(parseAttachment).filter((a): a is ComposerAttachment => a !== null) : [];
    out.push({
      id: d.id,
      text: typeof d.text === "string" ? d.text : "",
      attachments,
      config: parseConfig(d.configuration),
      updatedAt: typeof d.updatedAt === "number" ? Math.round(SWIFT_EPOCH_MS + d.updatedAt * 1000) : Date.now(),
    });
  }
  return out;
}

/** Old text first, current text kept (old app `restoreRejected`); no duplicate on re-import. */
export function mergeDraftText(current: string, legacy: string): string {
  if (!legacy || current === legacy || current.includes(legacy)) return current;
  return current ? `${legacy}\n${current}` : legacy;
}

/** Run the import if the shell left anything. Safe to call repeatedly. */
export async function importLegacy(app: App): Promise<void> {
  const { bridge } = app;
  const { keys } = await bridge.call("storage.list", { prefix: LEGACY_PREFIX });
  if (!keys.length || !app.drafts.isLoaded) return;
  const values = await bridge.call("storage.getMany", { keys });
  const verify: (() => Promise<boolean>)[] = [];
  const finished: string[] = [];
  const log = (message: string, data?: unknown) => bridge.send("shell.log", { level: "info", message: `legacy import: ${message}`, data });

  // Settings: only where the web app is still at its defaults.
  const rawSettings = values[SETTINGS_KEY];
  if (rawSettings != null) {
    let s: Obj = {};
    try { const v: unknown = JSON.parse(rawSettings); if (isObj(v)) s = v; } catch { /* nothing usable */ }
    const cur = app.settings.value.peek();
    const patch: { theme?: typeof cur.theme; notifyOnComplete?: boolean } = {};
    if (isThemeName(s.theme) && cur.theme === DEFAULT_SETTINGS.theme && s.theme !== cur.theme) patch.theme = s.theme;
    if (s.notificationsCompletion === true && cur.notifyOnComplete === DEFAULT_SETTINGS.notifyOnComplete) patch.notifyOnComplete = true;
    if (Object.keys(patch).length) {
      app.settings.update(patch);
      verify.push(async () => {
        const saved = await app.persist.getJSON<Obj>("settings");
        return !!saved && Object.entries(patch).every(([k, v]) => saved[k] === v);
      });
    }
    finished.push(SETTINGS_KEY);
    log("settings", patch);
  }

  // Drafts: text, attachments, and new-chat model overrides.
  const rawDrafts = values[DRAFTS_KEY];
  if (rawDrafts != null) {
    let drafts: LegacyDraft[] | null = null;
    try { drafts = parseLegacyDrafts(rawDrafts); } catch { log("drafts file is not readable; kept for a later version"); }
    if (drafts) {
      for (const d of drafts) {
        const text = mergeDraftText(app.drafts.get(d.id), d.text);
        if (text !== app.drafts.get(d.id)) app.drafts.recover(d.id, text);
        if (d.attachments.length) app.attachments.restore(d.id, d.attachments);
        if (d.id.startsWith("draft:") && !isEmptyConfig(d.config) && isEmptyConfig(app.generation.draftConfig(d.id))) {
          app.generation.setDraftConfig(d.id, d.config);
        }
        if (d.text) {
          verify.push(async () => (await app.persist.getJSON<{ text?: string }>(`drafts/${storageId(d.id)}`))?.text?.includes(d.text) === true);
        }
        if (d.attachments.length) {
          verify.push(async () => {
            const saved = await app.persist.getJSON<{ items?: { id: string }[] }>(`attachments/${keySegment(d.id)}`);
            const ids = new Set((saved?.items ?? []).map((a) => a.id));
            return d.attachments.every((a) => ids.has(a.id));
          });
        }
      }
      finished.push(DRAFTS_KEY);
      log(`${drafts.length} drafts`, drafts.map((d) => ({ id: d.id, chars: d.text.length, attachments: d.attachments.length })));
    }
  }

  // Recordings: become the saved recording of the chat they belonged to.
  const rawRecordings = values[RECORDINGS_KEY];
  const remaining: LegacyRecordingRef[] = [];
  let refs: LegacyRecordingRef[] | undefined;
  if (rawRecordings != null) {
    try {
      const value: unknown = JSON.parse(rawRecordings);
      if (Array.isArray(value) && value.every((r): r is LegacyRecordingRef =>
        isObj(r) && typeof r.recordingId === "string" && r.recordingId.length > 0)) refs = value;
    } catch { /* keep the original index */ }
    if (!refs) log("recording index is not readable; keeping the legacy copy");
  }
  if (refs) {
    const present = new Map<string, Recording>((await bridge.call("audio.list")).recordings.map((r) => [r.recordingId, r]));
    for (const ref of refs) {
      const rec = present.get(ref.recordingId);
      if (!rec) continue; // already discarded or transcribed
      const target = [ref.contextId, "draft:root"].find((id): id is string => !!id && app.voice.adopt(id, rec));
      if (target) {
        verify.push(async () => (await app.persist.getJSON<{ segments?: Recording[] }>(`voice/${keySegment(target)}`))?.segments?.some((s) => s.recordingId === rec.recordingId) === true);
      } else {
        remaining.push(ref); // every candidate draft already holds a recording: retry later
      }
    }
    log(`${refs.length} recordings`, { unplaced: remaining.length });
  }

  await app.flush();
  for (const check of verify) {
    if (!(await check().catch(() => false))) {
      log("could not confirm the imported data was saved; keeping the legacy copy");
      return;
    }
  }
  for (const key of finished) await bridge.call("storage.remove", { key });
  if (refs) {
    if (remaining.length) await bridge.call("storage.set", { key: RECORDINGS_KEY, value: JSON.stringify(remaining) });
    else await bridge.call("storage.remove", { key: RECORDINGS_KEY });
  }
}
