/**
 * His replies in the chat (Exocortex docs/owner-chat.md "His replies"): the
 * quote a chat message makes, and the message a chat id names.
 */
import { isOwnerPrompt, SENT_MESSAGE_KIND, type MessageQuote, type QueuedMessageInfo, type MessageMetadata } from "../daemon/types";
import { chatMessageId } from "../daemon/protocol/messages";
import type { Msg, UserMsg } from "./transcript/model";

/** One plain line of a quoted message: markdown marks and newlines out (TUI plainExcerpt). */
export function plainExcerpt(text: string): string {
  return text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|`+|~~)/g, "")
    .replace(/^\s*(#{1,6}|>|[-*+])\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Whether a message takes a reply: one he typed, or one the agent sent him. */
export function takesReply(m: Msg): boolean {
  if (m.kind === "system") return m.metadata?.kind === SENT_MESSAGE_KIND && !!m.metadata.sent?.id;
  if (m.kind !== "user" || m.failed || m.metadata?.system) return false;
  const automation = m.automation ?? m.metadata?.automation;
  // His message from before chat ids (no id, long since sent) takes none; a pending one refuses.
  return isOwnerPrompt(m.text, automation ? { automation } : null) && (!!m.metadata?.messageId || !!m.optimistic);
}

/** The quote a reply to `m` carries, or null when it has no chat id (yet). */
export function chatQuoteOf(m: Msg): MessageQuote | null {
  if (!takesReply(m)) return null;
  if (m.kind === "system") {
    const id = m.metadata!.sent!.id!;
    return { id, author: "agent", excerpt: plainExcerpt(m.text).slice(0, 200) || "(attachment)", at: m.metadata!.startedAt };
  }
  if (m.kind !== "user" || !m.metadata?.messageId) return null;
  return { id: m.metadata.messageId, author: "owner", excerpt: plainExcerpt(m.text).slice(0, 200) || (m.images?.length ? "(image)" : ""), at: m.metadata.startedAt };
}

/** The daemon uses the same chat id before and after taking this message. */
export function queuedReplyTarget(q: QueuedMessageInfo): UserMsg | null {
  if (!q.id || q.automation || q.command) return null;
  return {
    kind: "user", key: `q:${q.id}`, text: q.text || (q.images?.length ? "(image)" : ""),
    metadata: { messageId: chatMessageId(q.id), startedAt: q.createdAt } as MessageMetadata,
  };
}

/** Resolve a reply from this conversation, including messages still waiting on another device. */
export function quoteFor(msgs: readonly Msg[], id: string, queued: readonly QueuedMessageInfo[] = []): MessageQuote | null {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]!;
    if ((m.kind === "user" && m.metadata?.messageId === id) || (m.kind === "system" && m.metadata?.sent?.id === id)) return chatQuoteOf(m);
  }
  for (const q of queued) {
    if (chatMessageId(q.id) !== id) continue;
    const target = queuedReplyTarget(q);
    if (target) return chatQuoteOf(target);
  }
  return null;
}
