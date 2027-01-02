/**
 * Composer attachments (PAR-237…242): per-draft images and documents, the
 * import actions behind the "+" menu, and the wire projection used on submit.
 *
 * - Images travel as `ImageAttachment` (base64; the shell already normalised
 *   them: JPEG/PNG, ≤2048 px, ≤~3.5 MB).
 * - Documents travel as bounded extracted text in an `<exocortex_file …>`
 *   envelope appended to the message text, exactly like the old app
 *   (`ChatComposerModels.swift` resolvedText); the daemon has no binary
 *   document type. `splitEnvelopes` reverses it for rewind/edit.
 *
 * Attachments are keyed by draft id (same ids as `drafts.ts`) and persisted
 * under `attachments/<id>` so they survive relaunch and a rewind can hand
 * images back to the draft. Imports always land in the draft they started
 * from, even if the user navigated away meanwhile (PAR-189).
 */
import { batch, signal, type Signal } from "@preact/signals";
import type { Bridge, MediaFile } from "../bridge/types";
import type { ImageAttachment } from "../daemon/types";
import { voiceMarker, type ImageMediaType } from "../daemon/protocol/messages";
import { uuid } from "../util/id";
import { clipText } from "../util/text";
import { inlineDocuments, trailingDocuments } from "../util/file-envelopes";
import { keySegment, ProtectedFiles, type Persist } from "./persist";

export const MAX_ATTACHMENTS = 6;
export const MAX_DOCUMENT_TEXT = 120_000;
export const MAX_SOURCE_BYTES = 24 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
/** Text + attachments per message (old app's budget). */
export const MAX_MESSAGE_BYTES = 12 * 1024 * 1024;
const SAVE_DELAY_MS = 500;
const IMAGE_TYPES: readonly ImageMediaType[] = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const TEXT_EXTENSIONS = new Set([
  "txt", "md", "markdown", "json", "jsonl", "yaml", "yml", "xml", "csv", "tsv", "swift", "ts", "tsx", "js", "jsx", "py", "rb",
  "rs", "go", "java", "kt", "c", "h", "cpp", "hpp", "sh", "zsh", "css", "html", "sql", "toml", "ini", "log",
]);

export const ATTACH_ERRORS = {
  tooMany: `You can attach up to ${MAX_ATTACHMENTS} items to one message.`,
  tooLarge: "Choose a file smaller than 24 MB.",
  imageTooLarge: `Choose an image no larger than ${MAX_IMAGE_BYTES / (1024 * 1024)} MB.`,
  unsupported: "This file type cannot be attached yet. Choose an image, PDF, or text-based file.",
  invalidImage: "The selected image could not be decoded.",
  unreadable: "The selected file could not be read as text.",
  pdfNoText: "This PDF has no extractable text. Attach page screenshots instead.",
  budget: "Message exceeds the 12 MB attachment budget. Remove an item before sending.",
  command: "Remove attachments to run a command.",
} as const;

export interface ImageItem {
  id: string;
  kind: "image";
  name: string;
  mediaType: ImageMediaType;
  base64: string;
  sizeBytes: number;
  width?: number;
  height?: number;
}

export interface FileItem {
  id: string;
  kind: "file";
  name: string;
  /** Extracted text (≤ MAX_DOCUMENT_TEXT). */
  text: string;
  /** Source document size. */
  sizeBytes: number;
  truncated: boolean;
  pageCount?: number;
}

/** A recording: normally sent the moment it ends, here when a send came back. Its id is the clip's. */
export interface VoiceItem {
  id: string;
  kind: "voice";
  name: string;
  /** IMA ADPCM WAV. */
  base64: string;
  sizeBytes: number;
  ms: number;
  levels: string;
}

export type ComposerAttachment = ImageItem | FileItem | VoiceItem;

/** An attachment read back from storage, whole. */
export function validAttachment(a: Partial<ComposerAttachment> | null | undefined): boolean {
  if (typeof a?.id !== "string") return false;
  if (a.kind === "image" || a.kind === "voice") return typeof a.base64 === "string" && a.base64.length > 0;
  return a.kind === "file" && typeof a.text === "string";
}

export class AttachError extends Error {}

// ── wire projection ─────────────────────────────────────────────────

function utf8Base64(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

function fromUtf8Base64(b64: string): string {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

const TRUNCATION_NOTE = "\n[Content truncated by the phone client.]";

export function fileEnvelope(f: FileItem): string {
  const safeName = f.name.replace(/[\r\n]/g, " ");
  return `<exocortex_file name_base64="${utf8Base64(safeName)}" size_bytes="${f.sizeBytes}" truncated="${f.truncated}">\n`
    + `[Attached file: ${safeName}]\n${f.text}${f.truncated ? TRUNCATION_NOTE : ""}\n</exocortex_file>`;
}

/** Message text as sent: the typed text, then one envelope per document. */
export function resolveText(text: string, attachments: readonly ComposerAttachment[]): string {
  const base = text.trim();
  const files = attachments.filter((a): a is FileItem => a.kind === "file");
  const voice = attachments.filter((a) => a.kind === "voice").map((a) => voiceMarker(a.id));
  if (!files.length && !voice.length) return base;
  const rendered = [...voice, ...files.map(fileEnvelope)].join("\n\n");
  return base ? `${base}\n\n${rendered}` : rendered;
}

export function toImageAttachments(attachments: readonly ComposerAttachment[]): ImageAttachment[] {
  return attachments.filter((a): a is ImageItem => a.kind === "image").map((a) => ({
    mediaType: a.mediaType, base64: a.base64, sizeBytes: a.sizeBytes,
    ...(a.width ? { width: a.width } : {}), ...(a.height ? { height: a.height } : {}),
  }));
}

/** Image attachments back into composer items (rewind, queue pull-back). */
export function fromImageAttachments(images: readonly ImageAttachment[], startIndex = 0): ImageItem[] {
  return images.map((img, i) => ({
    id: uuid(), kind: "image", name: `Image ${startIndex + i + 1}`, mediaType: img.mediaType, base64: img.base64,
    sizeBytes: img.sizeBytes || Math.floor(img.base64.length * 0.75),
    ...(img.width ? { width: img.width } : {}), ...(img.height ? { height: img.height } : {}),
  }));
}

const ENVELOPE_RE = /<exocortex_file name_base64="([^"]*)" size_bytes="(\d+)" truncated="(true|false)">\n\[Attached file: [^\n]*\]\n([\s\S]*?)\n<\/exocortex_file>/g;

/** Split a sent message back into typed text and document attachments. */
export function splitEnvelopes(text: string): { text: string; files: FileItem[] } {
  const files: FileItem[] = [];
  if (!text.includes("<exocortex_file ")) return { text, files };
  let stripped = "", cursor = 0;
  for (const m of trailingDocuments(text) ?? inlineDocuments(text, ENVELOPE_RE, "\n</exocortex_file>")) {
    const [, b64 = "", size, truncated, body = ""] = m;
    let start = m.index;
    while (start > cursor && text[start - 1] === "\n") start--;
    stripped += text.slice(cursor, start);
    cursor = m.index + m[0].length;
    let name = "file";
    try { name = fromUtf8Base64(b64); } catch { /* keep default */ }
    const isTruncated = truncated === "true";
    const content = isTruncated && body.endsWith(TRUNCATION_NOTE) ? body.slice(0, -TRUNCATION_NOTE.length) : body;
    files.push({ id: uuid(), kind: "file", name, text: content, sizeBytes: Number(size), truncated: isTruncated });
  }
  return { text: files.length ? (stripped + text.slice(cursor)).trim() : text, files };
}

/** A UTF-16 code unit needs at most three UTF-8 bytes. Check the length
 * first so a large recovered draft never needs an even larger buffer. */
export function textOverBudget(text: string): boolean {
  return text.length > MAX_MESSAGE_BYTES || (text.length * 3 > MAX_MESSAGE_BYTES && new TextEncoder().encode(text).length > MAX_MESSAGE_BYTES);
}

/** Encoded size of a submission (text + attachments), for the 12 MB budget. */
export function submissionBytes(text: string, attachments: readonly { sizeBytes: number }[]): number {
  let n = new TextEncoder().encode(text).length;
  for (const a of attachments) n += a.sizeBytes;
  return n;
}

/** What the attachments add to the wire, for a request's time limit. */
export function uploadBytes(attachments: readonly ComposerAttachment[] = []): number {
  return attachments.reduce((n, a) => n + (a.kind === "file" ? 0 : a.base64.length), 0);
}

// ── MediaFile → attachment ──────────────────────────────────────────

function extension(name: string): string {
  const i = name.lastIndexOf(".");
  return i < 0 ? "" : name.slice(i + 1).toLowerCase();
}

function decodeText(base64: string): string | null {
  let bytes: Uint8Array;
  try {
    const bin = atob(base64);
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  } catch {
    return null;
  }
  for (const enc of ["utf-8", "utf-16"]) {
    try { return new TextDecoder(enc, { fatal: true }).decode(bytes); } catch { /* next */ }
  }
  try { return new TextDecoder("latin1").decode(bytes); } catch { return null; }
}

/** Validate and convert one picked/pasted file. Throws AttachError with a user-facing message. */
export function fromMediaFile(file: MediaFile, name = file.name): ComposerAttachment {
  if (file.sizeBytes > MAX_SOURCE_BYTES) throw new AttachError(ATTACH_ERRORS.tooLarge);
  const mime = (file.mimeType || "").toLowerCase();
  if (mime.startsWith("image/")) {
    if (!IMAGE_TYPES.includes(mime as ImageMediaType) || !file.base64) throw new AttachError(ATTACH_ERRORS.invalidImage);
    if (file.sizeBytes > MAX_IMAGE_BYTES) throw new AttachError(ATTACH_ERRORS.imageTooLarge);
    return {
      id: uuid(), kind: "image", name, mediaType: mime as ImageMediaType, base64: file.base64, sizeBytes: file.sizeBytes,
      ...(file.width ? { width: file.width } : {}), ...(file.height ? { height: file.height } : {}),
    };
  }
  const isPDF = mime === "application/pdf" || extension(file.name) === "pdf";
  let text = file.text;
  let truncated = !!file.textTruncated;
  if (text === undefined || text === null) {
    if (isPDF) throw new AttachError(ATTACH_ERRORS.pdfNoText);
    const textual = mime.startsWith("text/") || /json|xml|yaml|toml|javascript|typescript|x-sh|sql/.test(mime) || TEXT_EXTENSIONS.has(extension(file.name));
    if (!textual) throw new AttachError(ATTACH_ERRORS.unsupported);
    const decoded = file.base64 ? decodeText(file.base64) : null;
    if (decoded === null) throw new AttachError(ATTACH_ERRORS.unreadable);
    text = decoded;
  }
  if (isPDF && !text.trim()) throw new AttachError(ATTACH_ERRORS.pdfNoText);
  if (text.length > MAX_DOCUMENT_TEXT) {
    text = clipText(text, MAX_DOCUMENT_TEXT);
    truncated = true;
  }
  return { id: uuid(), kind: "file", name, text, sizeBytes: file.sizeBytes, truncated, ...(file.pageCount ? { pageCount: file.pageCount } : {}) };
}

// ── store ───────────────────────────────────────────────────────────

export type ImportSource = "photos" | "camera" | "files" | "paste";

interface Saved { v: 1; draftId?: string; items: ComposerAttachment[] }

export class AttachmentStore {
  private readonly files = new ProtectedFiles("attachments/");
  readonly loadState = this.files.state;
  private readonly dirtyBeforeLoad = new Set<string>();

  get hasDeferredEdits(): boolean {
    return this.dirtyBeforeLoad.size > 0;
  }

  /** Both native pickers and browser FileReader pastes use these counts. */
  get hasImports(): boolean {
    for (const count of this.importing.values()) if (count.peek()) return true;
    return false;
  }

  private readonly lists = new Map<string, Signal<readonly ComposerAttachment[]>>();
  private readonly importing = new Map<string, Signal<number>>();
  private readonly errors = new Map<string, Signal<string | null>>();

  constructor(
    private readonly bridge: Bridge,
    private readonly persist: Persist,
  ) {}

  /** Restore saved attachments (cold start). Items added before the load keep their place after the saved ones. */
  async load(): Promise<void> {
    const read = await this.files.read(this.persist);
    if (!read) return;
    batch(() => {
      for (const [key, value] of Object.entries(read.values)) {
        const saved = value as Partial<Saved>;
        const draftId = saved?.draftId ?? key.slice("attachments/".length);
        if (saved?.v !== 1 || typeof draftId !== "string" || this.storageKey(draftId) !== key
          || !Array.isArray(saved.items) || !saved.items.every(validAttachment)) {
          read.invalid(key);
          continue;
        }
        const s = this.signalFor(draftId);
        const ids = new Set(s.value.map((a) => a.id));
        s.value = [...saved.items.filter((a) => !ids.has(a.id)), ...s.value];
      }
      read.finish();
      for (const id of this.dirtyBeforeLoad) {
        if (!this.canSave(id)) continue;
        this.schedule(id);
        this.dirtyBeforeLoad.delete(id);
      }
    });
  }

  canSave(draftId: string): boolean {
    return this.files.canSave(this.storageKey(draftId));
  }

  signalFor(draftId: string): Signal<readonly ComposerAttachment[]> {
    let s = this.lists.get(draftId);
    if (!s) this.lists.set(draftId, (s = signal<readonly ComposerAttachment[]>([])));
    return s;
  }

  /** Imports in flight for a draft ("Preparing…" chip). */
  importingFor(draftId: string): Signal<number> {
    let s = this.importing.get(draftId);
    if (!s) this.importing.set(draftId, (s = signal(0)));
    return s;
  }

  /** Last attachment error for a draft (shown above the composer). */
  errorFor(draftId: string): Signal<string | null> {
    let s = this.errors.get(draftId);
    if (!s) this.errors.set(draftId, (s = signal<string | null>(null)));
    return s;
  }

  get(draftId: string): readonly ComposerAttachment[] {
    return this.lists.get(draftId)?.value ?? [];
  }

  set(draftId: string, items: readonly ComposerAttachment[]): void {
    const s = this.signalFor(draftId);
    if (s.value === items) return;
    s.value = items;
    if (this.canSave(draftId)) this.schedule(draftId);
    else this.dirtyBeforeLoad.add(draftId);
  }

  add(draftId: string, items: readonly ComposerAttachment[]): void {
    if (!items.length) return;
    this.set(draftId, [...this.get(draftId), ...items.slice(0, this.remaining(draftId))]);
  }

  remove(draftId: string, id: string): void {
    this.set(draftId, this.get(draftId).filter((a) => a.id !== id));
    this.errorFor(draftId).value = null;
  }

  clear(draftId: string): void {
    if (this.get(draftId).length) this.set(draftId, []);
    this.errorFor(draftId).value = null;
  }

  /** Put items back in front (failed send, rewind), skipping ones already there. */
  restore(draftId: string, items: readonly ComposerAttachment[]): void {
    const current = this.get(draftId);
    const ids = new Set(current.map((a) => a.id));
    // A recovered message may meet a full draft. Keep both through reload,
    // and enforce the per-message limit at submit as well as import.
    this.set(draftId, [...items.filter((a) => !ids.has(a.id)), ...current]);
  }

  /** Recover the discarded chat's attachments, including any pending picker or paste. */
  move(from: string, to: string): void {
    if (from === to) return;
    const transfer = () => {
      const items = this.get(from);
      if (!items.length) return;
      this.restore(to, items);
      this.clear(from);
    };
    transfer();
    const pending = this.importing.get(from);
    if (!pending?.peek()) return;
    // Both import paths finish writing to the captured draft before clearing
    // their pending count. Keep the restored composer busy until then.
    const target = this.importingFor(to);
    target.value = target.peek() + 1;
    const unsubscribe = pending.subscribe((count) => {
      if (count) return;
      unsubscribe();
      const error = this.errorFor(from).peek();
      transfer();
      if (error) this.errorFor(to).value = error;
      target.value = target.peek() - 1;
    });
  }

  /** Persisted JSON value for `attachments/<id>` (null = remove). Exposed for protected flushes (rewind). */
  snapshot(draftId: string): Saved | null {
    const items = this.get(draftId);
    return items.length ? { v: 1, draftId, items: [...items] } : null;
  }

  storageKey(draftId: string): string {
    return `attachments/${keySegment(draftId)}`;
  }

  private schedule(draftId: string): void {
    const key = this.storageKey(draftId);
    this.persist.schedule(key, SAVE_DELAY_MS, () => this.snapshot(draftId));
  }

  remaining(draftId: string): number {
    return Math.max(0, MAX_ATTACHMENTS - this.get(draftId).length);
  }

  /**
   * Run one "+" menu import into `draftId` (captured now: the result lands
   * there even if the user switches chats). Returns how many items were added.
   */
  async import(draftId: string, source: ImportSource): Promise<number> {
    const err = this.errorFor(draftId);
    err.value = null;
    const capacity = this.remaining(draftId);
    if (capacity <= 0) {
      err.value = ATTACH_ERRORS.tooMany;
      return 0;
    }
    const pending = this.importingFor(draftId);
    pending.value += 1;
    try {
      let files: MediaFile[];
      try {
        const res = source === "photos" ? await this.bridge.call("media.pickPhotos", { limit: capacity })
          : source === "camera" ? await this.bridge.call("media.takePhoto")
          : source === "files" ? await this.bridge.call("media.pickDocuments", { maxTextChars: MAX_DOCUMENT_TEXT })
          : await this.bridge.call("media.clipboardImage");
        files = res?.files ?? [];
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (/^cancelled/.test(msg)) return 0;
        err.value = bridgeErrorText(msg, source);
        return 0;
      }
      if (source === "paste" && !files.length) {
        err.value = "There is no image on the clipboard.";
        return 0;
      }
      const start = this.get(draftId).length;
      const added: ComposerAttachment[] = [];
      let lastError: string | null = null;
      // A paste may have filled slots while the picker was open.
      const room = this.remaining(draftId);
      for (const [i, file] of files.slice(0, room).entries()) {
        const name = source === "photos" ? `Photo ${start + i + 1}`
          : source === "camera" ? `Camera photo.${file.mimeType === "image/png" ? "png" : "jpg"}`
          : source === "paste" ? `Pasted image ${start + i + 1}`
          : file.name;
        try {
          added.push(fromMediaFile(file, name));
        } catch (e) {
          lastError = e instanceof Error ? e.message : String(e);
        }
      }
      this.add(draftId, added);
      if (files.length > room) lastError = ATTACH_ERRORS.tooMany;
      if (lastError) err.value = lastError;
      return added.length;
    } finally {
      pending.value = Math.max(0, pending.value - 1);
    }
  }
}

function bridgeErrorText(msg: string, source: ImportSource): string {
  const body = msg.replace(/^[a-z_]+:\s*/, "");
  if (/^denied/.test(msg)) return source === "camera" ? "Camera access is denied. Allow it in Settings." : `${body || "Access denied"}.`;
  if (/larger than \d+ MB|too large/i.test(body)) return ATTACH_ERRORS.tooLarge;
  if (/^unavailable/.test(msg)) return source === "camera" ? "No camera is available on this device." : body || "Not available on this device.";
  if (/could not be decoded/i.test(body)) return ATTACH_ERRORS.invalidImage;
  return body || "The attachment could not be added.";
}
