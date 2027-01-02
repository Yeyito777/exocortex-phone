/**
 * His replies in the chat (Exocortex docs/owner-chat.md "His replies"): the
 * quote a chat message makes, and the message a chat id names.
 */
import { isOwnerPrompt, SENT_MESSAGE_KIND, type MessageQuote, type QueuedMessageInfo, type MessageMetadata } from "../daemon/types";
import { chatMessageId } from "../daemon/protocol/messages";
import { clipText } from "../util/text";
import type { Msg, UserMsg } from "./transcript/model";
import { voiceWords } from "./voice-notes";

/** Same one-level labels as !?[label](url). All openings before the
 * first ] share that close, so a failed match can skip them together. */
function linkLabels(text: string): string {
  const out: string[] = [];
  let start = 0;
  let open = text.indexOf("[");
  while (open !== -1) {
    const close = text.indexOf("]", open + 1);
    if (close === -1) break;
    if (text[close + 1] !== "(") {
      open = text.indexOf("[", close + 1);
      continue;
    }
    const end = text.indexOf(")", close + 2);
    if (end === -1) break;
    if (open > start) out.push(text.slice(start, text[open - 1] === "!" ? open - 1 : open));
    if (close > open + 1) out.push(text.slice(open + 1, close));
    start = end + 1;
    open = text.indexOf("[", start);
  }
  if (!start) return text;
  out.push(text.slice(start));
  return out.join("");
}

/** One plain line of a quoted message: markdown marks and newlines out (TUI plainExcerpt). */
export function plainExcerpt(text: string): string {
  return linkLabels(text)
    .replace(/(\*\*|__|`+|~~)/g, "")
    // Indent only on this line. Scanning every later blank line from
    // every line start in a long pasted document stalls the swipe.
    .replace(/^[^\S\r\n\u2028\u2029]*(#{1,6}|>|[-*+])\s+/gm, "")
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
    return { id, author: "agent", excerpt: clipText(plainExcerpt(m.text), 200) || "(attachment)", at: m.metadata!.startedAt };
  }
  if (m.kind !== "user" || !m.metadata?.messageId) return null;
  return { id: m.metadata.messageId, author: "owner", excerpt: clipText(plainExcerpt(voiceWords(m.text, "(voice message)")), 200) || (m.images?.length ? "(image)" : ""), at: m.metadata.startedAt };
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
