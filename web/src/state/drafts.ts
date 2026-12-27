/**
 * Protected per-chat composer drafts (PAR-188), persisted under `drafts/<id>`.
 * Draft ids: a conversation id, or `draft:<folderId|root>` for an unsent new chat.
 *
 * Saves are debounced (500 ms) and flushed on background/pagehide. If the saved
 * drafts cannot be read, nothing is ever written over them: edits stay in
 * memory until a retried load succeeds, then merge after the saved text.
 */
import type { MessageQuote } from "../daemon/types";
import { signal, type Signal } from "@preact/signals";
import { keySegment, ProtectedFiles, type Persist } from "./persist";

export type RestoredPrompt = ({ createdId: string } | { messageKey: string }) & {
  files: string[];
  error: string;
};

export interface Draft {
  text: string;
  updatedAt: number;
  /** Reconnect can undo an automatic restore until the first edit. */
  restoredFrom?: string | RestoredPrompt;
  /** A recovered reply. A late receipt can retire only its own copy. */
  returnedReply?: { scope: string; quote: MessageQuote; receipt?: string; selected?: true };
}

export function newDraftId(folderId: string | null | undefined): string {
  return `draft:${folderId ?? "root"}`;
}

/** Storage key segment for a draft id (`:` is not a valid key character). */
/** Storage key segment of a draft id (`drafts/<segment>`). */
export function storageId(id: string): string {
  return keySegment(id.replace(/^draft:/, "draft."));
}
function idFromStorage(segment: string): string {
  return segment.replace(/^draft\./, "draft:");
}

const SAVE_DELAY_MS = 500;
export const MAX_DRAFT_CHARS = 32 * 1024 * 1024;

export type DraftLoadState = "loading" | "ok" | "failed";

export class DraftStore {
  private readonly replies = new Map<string, NonNullable<Draft["returnedReply"]>>();
  private readonly restored = new Map<string, string | RestoredPrompt>();
  private readonly drafts = new Map<string, Signal<string>>();
  /** Ids edited before the saved drafts were readable; written once loading succeeds. */
  private readonly dirtyBeforeLoad = new Set<string>();
  private readonly files = new ProtectedFiles("drafts/");
  readonly loadState = this.files.state;

  constructor(private readonly persist: Persist) {}

  /** Load every stored draft. Text typed before the load finished is kept after the saved text. */
  async load(): Promise<void> {
    const read = await this.files.read(this.persist);
    if (!read) return;
    for (const [key, value] of Object.entries(read.values)) {
      const d = value as Partial<Draft>;
      if (typeof d?.text !== "string") {
        read.invalid(key);
        continue;
      }
      const id = idFromStorage(key.slice("drafts/".length));
      const s = this.signalFor(id);
      if (!s.value) {
        const returned = d.returnedReply;
        if (typeof returned?.scope === "string" && typeof returned.quote?.id === "string"
          && typeof returned.quote.excerpt === "string" && !this.dirtyBeforeLoad.has(id)) this.replies.set(id, returned);
        const receipt = d.restoredFrom;
        if (!this.dirtyBeforeLoad.has(id) && (typeof receipt === "string" || (receipt && typeof receipt === "object"
          && ("createdId" in receipt ? id.startsWith("draft:") && typeof receipt.createdId === "string" : typeof receipt.messageKey === "string")
          && typeof receipt.error === "string"
          && Array.isArray(receipt.files) && receipt.files.every(f => typeof f === "string")))) {
          this.restored.set(id, receipt);
        }
        s.value = d.text;
      } else if (s.value !== d.text && !s.value.startsWith(d.text)) {
        this.restored.delete(id);
        s.value = `${d.text}\n${s.value}`;
      }
    }
    read.finish();
    for (const id of this.dirtyBeforeLoad) {
      if (!this.canSave(id)) continue;
      this.save(id);
      this.dirtyBeforeLoad.delete(id);
    }
  }

  canSave(id: string): boolean {
    return this.files.canSave(`drafts/${storageId(id)}`);
  }

  get hasDeferredEdits(): boolean {
    return this.dirtyBeforeLoad.size > 0;
  }

  get isLoaded(): boolean {
    return this.loadState.value === "ok";
  }

  /** Reactive draft text for an id. */
  signalFor(id: string): Signal<string> {
    let s = this.drafts.get(id);
    if (!s) this.drafts.set(id, (s = signal("")));
    return s;
  }

  get(id: string): string {
    return this.drafts.get(id)?.value ?? "";
  }

  *restoredPrompts() {
    for (const [id, receipt] of this.restored) {
      if (typeof receipt !== "string") yield [id, receipt] as const;
    }
  }

  restoredFrom(id: string): Draft["restoredFrom"] {
    return this.restored.get(id);
  }

  /** Refuse an irreversible rewind or unqueue if prepending its text
   * would cause set() to clip the user's current draft. */
  requireRestoreRoom(id: string, text: string): void {
    const current = this.get(id);
    const size = current && text && current !== text ? text.length + 1 + current.length : (current || text).length;
    if (size > MAX_DRAFT_CHARS) throw new Error("Please shorten the draft or the message before restoring it.");
  }

  /** Reject an oversize edit as a whole. Slicing the result of an insertion
   * at the start would silently erase already saved text at the end. */
  set(id: string, text: string, restoredFrom?: Draft["restoredFrom"]): boolean {
    if (text.length > MAX_DRAFT_CHARS && text.length > this.get(id).length) return false;
    this.recover(id, text, restoredFrom);
    return true;
  }

  /** Recover both originals even when new typing filled the space after
   * handoff. Subsequent edits can shrink an oversized draft, never grow it. */
  recover(id: string, value: string, restoredFrom?: Draft["restoredFrom"]): void {
    const s = this.signalFor(id);
    if (s.value === value && this.restored.get(id) === restoredFrom) return;
    if (restoredFrom) this.restored.set(id, restoredFrom);
    else this.restored.delete(id);
    s.value = value;
    if (!this.canSave(id)) {
      this.dirtyBeforeLoad.add(id);
      return;
    }
    this.save(id);
  }

  returnedReplies() { return this.replies.entries(); }

  replyForReceipt(id: string, receipt: string) {
    const returned = this.replies.get(id);
    return returned?.receipt === receipt ? returned : undefined;
  }

  setReturnedReply(id: string, reply?: Draft["returnedReply"]): void {
    if (reply) this.replies.set(id, reply);
    else if (!this.replies.delete(id)) return;
    if (this.canSave(id)) this.save(id);
    else this.dirtyBeforeLoad.add(id);
  }

  private save(id: string): void {
    this.persist.schedule(`drafts/${storageId(id)}`, SAVE_DELAY_MS, () => {
      const v = this.get(id);
      const restoredFrom = this.restored.get(id);
      const returnedReply = this.replies.get(id);
      return v || restoredFrom || returnedReply ? ({ text: v, updatedAt: Date.now(), restoredFrom, returnedReply } satisfies Draft) : null;
    });
  }

  clear(id: string): void {
    this.set(id, "");
  }

  /** Move a new-chat draft onto the conversation it became. */
  move(from: string, to: string): void {
    const text = this.get(from);
    if (!text) return;
    this.recover(to, text);
    this.clear(from);
  }
}
