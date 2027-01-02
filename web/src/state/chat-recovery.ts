/**
 * Chat sends until the daemon has them. A later page takes up the recent ones
 * where the last one stopped: the daemon takes one identity once, so a copy
 * that did arrive is never sent twice. The rest (old ones, a chat that was
 * still being created) show as the message he wrote, for him to decide.
 */
import { computed, effect, signal } from "@preact/signals";
import type { SSHState } from "../bridge/types";
import type { DisplayEntry, Event, MessageQuote } from "../daemon/types";
import { uuid } from "../util/id";
import type { App, ChatSubmission, FailedSend } from "./app";
import { MAX_MESSAGE_BYTES, toImageAttachments, validAttachment, type ComposerAttachment } from "./attachments";
import { storageId, type DraftLoadState } from "./drafts";
import { HELD_SENDS_PREFIX, keySegment } from "./persist";
import { messageKey, someReceipt } from "./receipts";
import { sameSentText } from "./voice-notes";

export type HeldAttempt = { id: string; startedAt?: undefined } | {
  id?: string;
  startedAt: number;
  /** The turn can start or end while inline model settings are applied. */
  queueIfBusy?: string;
};

type FirstUser = Extract<DisplayEntry, { type: "user" }>;

interface StoredSend {
  v: 1;
  scope: string;
  convId: string;
  id: string;
  at: number;
  order: number;
  text: string;
  creation?: ChatSubmission["creation"];
  original?: string;
  attachments: readonly ComposerAttachment[];
  replyTo?: MessageQuote;
  /** Saved before admitting a write. Missing id means a legacy direct send. */
  attempt?: HeldAttempt;
  /** Goes by itself from a later page. Never a draft, a refusal, or a send its settings were still changing for. */
  resume?: true;
}

export type KeptSend = StoredSend & FailedSend;

const keyFor = (id: string) => HELD_SENDS_PREFIX + keySegment(id);
export const daemonScope = (ssh: SSHState) => JSON.stringify([ssh.host, ssh.hostKeyFingerprint]);

/** Older than this, a message he wrote has probably lost its moment. */
const RESUME_MS = 24 * 60 * 60_000;

function resumable(row: StoredSend): boolean {
  return row.resume === true && Date.now() - row.at < RESUME_MS && (!row.attempt || !!row.attempt.id);
}

function proofs(row: Pick<StoredSend, "attempt" | "convId">): string[] {
  const p = row.attempt;
  const keys = p?.id ? [messageKey(row.convId, p.id, p.startedAt)] : [];
  if (p?.startedAt !== undefined && p.queueIfBusy) keys.push(messageKey(row.convId, p.queueIfBusy));
  return keys;
}

function bubble(row: StoredSend): KeptSend {
  const images = toImageAttachments(row.attachments);
  return {
    ...row, restored: false, reason: "kept on this phone", ...(images.length ? { images } : {}),
    ...(row.attempt ? { unconfirmed: !row.attempt.id ? "legacy" : row.attempt.startedAt === undefined ? "queue" : "direct" } : {}),
  };
}

export class ChatRecovery {
  readonly loadState = signal<DraftLoadState>("loading");
  private readonly saved = signal<readonly KeptSend[]>([]);
  private readonly copies = new Map<string, StoredSend>();
  private readonly admissions = new Map<string, Promise<void>>();
  private readonly transfers = new Map<string, () => void>();
  private readonly skip = new Set<string>();
  private loading?: Promise<void>;
  private readonly early = new Set<string>();
  private readonly initial = new Map<string, { scope: string; convId: string; first: FirstUser }>();
  private readonly confirmedCreations = new Map<string, { scope: string; convId: string }>();
  private order = 0;

  constructor(private readonly app: App) {}

  scope(): string | undefined {
    const ssh = this.app.ssh.value;
    return ssh ? daemonScope(ssh) : undefined;
  }

  readonly rows = computed(() => {
    const scope = this.scope();
    return this.saved.value.filter(row => row.scope === scope);
  });

  /** Keep the provisional composer out of the regular draft namespace.
   * The reserved id might never become a conversation, or might already
   * belong to someone else's creation. Never put this draft on that chat. */
  watchCreation(first: ChatSubmission) {
    const { scope, convId, creation } = first;
    const { drafts, attachments, persist } = this.app;
    let id = uuid().toLowerCase();
    const release = persist.deferDrafts([`drafts/${storageId(convId)}`, attachments.storageKey(convId)]);
    let current: StoredSend | undefined;
    const stop = effect(() => {
      const text = drafts.signalFor(convId).value;
      const files = attachments.signalFor(convId).value;
      if (!current && !text && !files.length) return;
      current = text || files.length ? {
        v: 1, scope, id, convId, creation, at: current?.at ?? Date.now(),
        order: current?.order ?? this.nextOrder(), text, attachments: files,
      } : undefined;
      const key = keyFor(id);
      if (this.loadState.peek() !== "ok") this.skip.add(key);
      const snapshot = current;
      persist.schedule(key, 500, () => snapshot);
    });
    return {
      // The immediate protected submit replaces this draft in the very
      // same file. Later typing can be flushed independently, even on exit.
      take: () => {
        const previous = id;
        id = uuid().toLowerCase();
        current = undefined;
        return previous;
      },
      stop, release,
      keep: () => {
        if (current) {
          this.copies.set(id, current);
          this.keep(id);
        }
      },
      remove: () => { if (current) void persist.remove(keyFor(id)); },
    };
  }

  /** A sidebar row proves only the id. Check the first prompt from the
   * wire including its timestamp and every full photo before moving any
   * unsent follow-ups to the newly established conversation. */
  private settleCreation(scope: string, convId: string, first: FirstUser): void {
    const head = this.saved.peek().find(row => row.scope === scope && row.convId === convId && row.creation?.firstId === row.id);
    if (!head || head.attempt?.startedAt === undefined || head.attempt.startedAt !== first.metadata?.startedAt || !sameSentText(head.text, first)
      || first.metadata?.directSendId || first.metadata?.queueEntryId || first.metadata?.automation
      || (head.images?.length ?? 0) !== (first.images?.length ?? 0)
      || head.images?.some((photo, i) => !photo.base64 || photo.base64 !== first.images?.[i]?.base64
        || photo.mediaType !== first.images[i]?.mediaType)) return;
    // Another file from this creation can still be locked. Retain only
    // the verified group identity for it until a complete read succeeds.
    this.initial.delete(scope + convId);
    if (this.loadState.peek() !== "ok") this.confirmedCreations.set(head.id, { scope, convId });
    this.adoptFollowUps(scope, convId, head.id);
    this.retire(head.id, true);
  }

  private adoptFollowUps(scope: string, convId: string, firstId: string): void {
    this.saved.value = this.saved.peek().map(row => {
      if (row.id === firstId || row.scope !== scope || row.convId !== convId || row.creation?.firstId !== firstId) return row;
      const record = { ...this.copies.get(row.id)!, creation: undefined };
      this.copies.set(row.id, record);
      void this.app.persist.setJSON(keyFor(row.id), record);
      return bubble(record);
    });
  }

  /** A full device can still delete files. Keep the saved composer until
   * its replacement has been written, restored or archived as a refusal. */
  reserve(id: string, draft: string): void {
    this.transfers.set(id, this.app.persist.deferDrafts([
      `drafts/${storageId(draft)}`, this.app.attachments.storageKey(draft),
    ]));
  }

  release(id: string): void {
    this.transfers.get(id)?.();
    this.transfers.delete(id);
  }

  /** A later flush can save the withheld copy before the failure index. */
  releaseSaved(): void {
    for (const id of this.transfers.keys()) {
      if (this.copies.has(id) && !this.app.persist.isScheduled(keyFor(id))) this.release(id);
    }
  }

  /** One atomic file per bubble. Keep images once, among the original
   * attachments, even for a message with no caption. */
  async protect(send: ChatSubmission, attempt?: HeldAttempt): Promise<boolean> {
    const { scope, id, convId, at, text, replyTo, origin } = send;
    const attachments = origin.restoreAttachments ?? [];
    const original = origin.restoreText !== text ? origin.restoreText : undefined;
    const record: StoredSend = { v: 1, id, scope, convId, at, creation: send.creation, order: send.order, text, original, attachments, replyTo, attempt, resume: send.resume };
    const key = keyFor(id);
    this.copies.set(id, record);
    if (this.loadState.peek() !== "ok") this.skip.add(key);
    // Start each save now, but never allow a faster acknowledgement to
    // admit a later tap to the channel first in this same chat.
    const group = JSON.stringify([scope, convId]);
    const prior = this.admissions.get(group);
    const save = this.app.persist.setJSON(key, record);
    const done = prior ? Promise.all([prior, save]).then(() => {}) : save;
    this.admissions.set(group, done);
    try {
      await done;
      const kept = this.copies.get(id) === record && !this.app.persist.isScheduled(key);
      if (kept) origin.onKept?.();
      return kept;
    } finally {
      if (this.admissions.get(group) === done) this.admissions.delete(group);
    }
  }

  nextOrder(): number { return this.order++; }

  requireScope(send: ChatSubmission): void {
    if (this.scope() !== send.scope) throw new Error("The connection changed.");
  }

  private remove(id: string, confirmed = false): void {
    const key = keyFor(id);
    this.copies.delete(id);
    this.release(id);
    if (this.loadState.peek() !== "ok") this.skip.add(key);
    if (!confirmed) {
      void this.app.persist.remove(key);
      return;
    }
    // Replace the payload on an exact receipt. A failed unlink or termination
    // partway through cleanup must not show it as unconfirmed on next launch.
    const { persist } = this.app;
    void persist.setJSON(key, { v: 1, id, retired: true }).then(() => {
      if (persist.isScheduled(key)) void persist.remove(key);
      else this.cleanMarker(key);
    });
  }

  /** Cleanup of an empty receipt can wait until next launch. A failed
   * unlink here must not block updates as though a draft were unsaved. */
  private cleanMarker(key: string): void {
    void this.app.bridge.call("storage.remove", { key }).catch(() => {});
  }

  /** Keep the original with its own daemon, outside the live backlog.
   * Failed preparation never handed a prompt to the channel. */
  keep(id: string, status?: "unsent"): void {
    let row = this.copies.get(id);
    if (!row) return;
    if (row.resume || (status === "unsent" && row.attempt)) {
      row = { ...row, resume: undefined, ...(status === "unsent" ? { attempt: undefined } : {}) };
      this.copies.set(id, row);
      void this.app.persist.setJSON(keyFor(id), row);
    }
    this.saved.value = [...this.saved.peek(), bubble(row)];
  }

  retire(id?: string, confirmed = false): void {
    if (!id || !this.copies.has(id)) return;
    if (this.saved.peek().some(row => row.id === id)) this.saved.value = this.saved.peek().filter(row => row.id !== id);
    this.remove(id, confirmed);
  }

  /** Read photos one message at a time after first paint. A failed read
   * remains independently retryable and cannot overwrite another chat. */
  load(): Promise<void> {
    return this.loading ??= this.read().finally(() => { this.loading = undefined; });
  }

  private async read(): Promise<void> {
    this.loadState.value = "loading";
    let failed = false;
    try {
      const { keys } = await this.app.bridge.call("storage.list", { prefix: HELD_SENDS_PREFIX });
      const loaded = new Set(this.saved.peek().map(f => keyFor(f.id)));
      const next: KeptSend[] = [];
      for (const key of keys) {
        if (this.skip.has(key) || loaded.has(key)) continue;
        const row = await this.app.persist.getJSON<StoredSend & { retired?: true }>(key);
        if (this.skip.has(key)) continue;
        if (row?.retired === true && row.v === 1 && typeof row.id === "string" && key === keyFor(row.id)) {
          this.cleanMarker(key);
          continue;
        }
        if (!row || row.v !== 1 || typeof row.id !== "string" || key !== keyFor(row.id)
          || typeof row.scope !== "string" || typeof row.text !== "string" || typeof row.convId !== "string"
          || typeof row.at !== "number" || !Array.isArray(row.attachments) || !row.attachments.every(validAttachment)) {
          failed = true;
          continue;
        }
        this.copies.set(row.id, row);
        this.app.voiceNotes.rememberItems(row.attachments);
        next.push(bubble(row));
      }
      const kept = next.filter(row => {
        if (!this.copies.has(row.id)) return false;
        if (!proofs(row).some(key => this.early.has(row.scope + key))) return true;
        this.remove(row.id, true);
        return false;
      });
      kept.sort((a, b) => a.at - b.at || a.order - b.order);
      const shown = kept.filter(row => !resumable(row));
      if (shown.length) this.saved.value = [...this.saved.peek(), ...shown].sort((a, b) => a.at - b.at || a.order - b.order);
      for (const { id, scope, convId, at, text, original, attachments, images, replyTo, attempt } of kept.filter(resumable)) {
        this.app.resumeHeld({ id, scope, convId, at, text, images, replyTo, attempt,
          origin: { draftId: convId, fromChat: true, restoreText: original ?? text, restoreAttachments: attachments } });
      }
    } catch { failed = true; }
    for (const [id, { scope, convId }] of this.confirmedCreations) this.adoptFollowUps(scope, convId, id);
    for (const { scope, convId, first } of this.initial.values()) this.settleCreation(scope, convId, first);
    if (!failed) {
      this.initial.clear();
      this.confirmedCreations.clear();
      this.skip.clear();
      this.early.clear();
    }
    this.loadState.value = failed ? "failed" : "ok";
  }

  /** Exact receipts only, including live events that beat protected storage. */
  observe(event: Event): void {
    const scope = this.scope();
    if (!scope) return;
    const waiting = this.loadState.peek() !== "ok";
    if (event.type === "conversation_loaded" || event.type === "conversation_history_loaded" || event.type === "history_updated") {
      const first = (event.historyStartUserIndex ?? event.historyStartIndex) === 0 && event.entries.find(e => e.type === "user");
      if (first) {
        if (waiting && first.metadata?.startedAt !== undefined && !first.metadata.directSendId
          && !first.metadata.queueEntryId && !first.metadata.automation && !first.images?.some(photo => !photo.base64)) {
          // Retry may be much later. Bound the combined text and photo
          // payloads as well as the number of candidate histories.
          const key = scope + event.convId;
          this.initial.delete(key);
          this.initial.set(key, { scope, convId: event.convId, first });
          let remaining = MAX_MESSAGE_BYTES * 2;
          for (const [k, entry] of [...this.initial].reverse()) {
            remaining -= entry.first.text.length;
            for (const photo of entry.first.images ?? []) remaining -= photo.base64?.length ?? 0;
            if (remaining < 0) this.initial.delete(k);
          }
          if (this.initial.size > 8) this.initial.delete(this.initial.keys().next().value!);
        }
        this.settleCreation(scope, event.convId, first);
      }
    }
    const pending = new Map<string, { id: string }>();
    for (const row of [...this.rows.peek(), ...this.app.heldSends.peek()]) {
      for (const key of proofs(row)) pending.set(key, row);
    }
    if (!waiting && !pending.size) return;
    someReceipt(event, (convId, id, at) => {
      const key = messageKey(convId, id, at);
      const row = pending.get(key);
      if (row) {
        this.app.dropHeld(row.id);
        this.retire(row.id, true);
      }
      if (waiting) {
        this.early.add(scope + key);
        if (this.early.size > 8192) this.early.delete(this.early.values().next().value!);
      }
      return false;
    });
  }

  /** Restore recovered quotes only for their own daemon and chat. */
  restoreQuotes(): void {
    const { drafts, chatReplies } = this.app;
    const scope = this.scope();
    if (!scope || drafts.loadState.value === "loading") return;
    for (const [id, reply] of drafts.returnedReplies()) {
      if (!drafts.canSave(id)) continue;
      if (reply.scope === scope) {
        const selected = chatReplies.peek().get(id);
        if (selected && selected !== reply.quote) drafts.setReturnedReply(id);
        else this.app.restoreReply(id, reply.quote);
      } else if (chatReplies.peek().get(id) === reply.quote) {
        const remaining = new Map(chatReplies.peek());
        remaining.delete(id);
        chatReplies.value = remaining;
      }
    }
  }

  async returnToDraft(row: KeptSend): Promise<void> {
    const { drafts, attachments, chatReplies, composer, ui, voice, persist } = this.app;
    const { replyTo, attachments: files } = row;
    const convId = row.creation?.draftId ?? row.convId;
    if (!this.rows.peek().includes(row) || this.app.currentDraftId() !== convId) return;
    if (!this.app.canSaveDraft(convId)) throw Error("Saved drafts are unavailable.");
    if (drafts.get(convId) || drafts.restoredFrom(convId) || attachments.get(convId).length
      || attachments.importingFor(convId).peek() || chatReplies.peek().has(convId)
      || ui.composerComposing.peek() || voice.phaseFor(convId) !== "idle"
      || composer.submitting.peek().has(convId) || this.app.turns.isRewinding(convId)) {
      throw Error("Finish or clear the current draft first.");
    }
    const text = row.original ?? row.text;
    const keys = [`drafts/${storageId(convId)}`, attachments.storageKey(convId)];
    composer.setSubmitting(convId, true);
    try {
      drafts.recover(convId, text);
      if (files.length) attachments.set(convId, files);
      if (replyTo) this.app.returnReply(convId, replyTo);
      const saved = await persist.flushDrafts(keys);
      const unchanged = drafts.get(convId) === text && chatReplies.peek().get(convId) === replyTo
        && (files.length ? attachments.get(convId) === files : !attachments.get(convId).length);
      if (!saved || !unchanged || !this.rows.peek().includes(row)) {
        // A failed save or simultaneous receipt cannot consume a newer edit.
        if (unchanged) {
          drafts.clear(convId);
          if (files.length) attachments.clear(convId);
          if (replyTo) this.app.clearReply(convId);
          await persist.flushDrafts(keys);
        }
        if (this.rows.peek().includes(row)) throw Error("Could not save the draft. The message is still here.");
        return;
      }
      this.dismiss(row);
    } finally {
      composer.setSubmitting(convId, false);
    }
  }

  dismiss(row: KeptSend): void {
    if (!this.rows.peek().includes(row)) return;
    this.retire(row.id);
  }
}
