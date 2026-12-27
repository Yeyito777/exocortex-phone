/**
 * `/queue [target]` targets (PAR-227/262), a port of the TUI's
 * `queuetargets.ts`: a delay (`5m`, `2h 30m`), a conversation (newest first)
 * or a 📁 folder; absent means global idle.
 */
import type { ConversationSummary, FolderSummary, QueueWaitTarget } from "../daemon/types";
import { parseDurationMs } from "../state/ops/time";
import type { CompletionItem } from "./macros";

export { parseDurationMs };

const FOLDER_ICON = "📁";

export interface QueueTargetSource {
  conversations: ReadonlyMap<string, ConversationSummary>;
  folders: ReadonlyMap<string, FolderSummary>;
}

const conversationOrder = (a: ConversationSummary, b: ConversationSummary) =>
  b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.id.localeCompare(b.id);
const folderOrder = (a: FolderSummary, b: FolderSummary) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id);

export function folderPath(folders: ReadonlyMap<string, FolderSummary>, id: string | null | undefined): string {
  const names: string[] = [];
  const seen = new Set<string>();
  let f = id ? folders.get(id) : undefined;
  while (f && !seen.has(f.id)) {
    seen.add(f.id);
    names.unshift(f.name);
    f = f.parentId ? folders.get(f.parentId) : undefined;
  }
  return names.join("/");
}

/** Count each conversation once, then roll up the occupied folders. */
function descendantCounts(src: QueueTargetSource): Map<string, number> {
  const direct = new Map<string, number>();
  for (const c of src.conversations.values()) {
    if (c.folderId) direct.set(c.folderId, (direct.get(c.folderId) ?? 0) + 1);
  }
  const counts = new Map<string, number>();
  for (const [id, count] of direct) {
    const seen = new Set<string>();
    for (let f = src.folders.get(id); f && !seen.has(f.id); f = f.parentId ? src.folders.get(f.parentId) : undefined) {
      seen.add(f.id);
      counts.set(f.id, (counts.get(f.id) ?? 0) + count);
    }
  }
  return counts;
}

function unique(values: (string | null | undefined)[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of values) {
    const t = v?.trim();
    if (!t || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    out.push(t);
  }
  return out;
}

export function queueTargetItems(src: QueueTargetSource): CompletionItem[] {
  const counts = descendantCounts(src);
  // A typed title still follows the longest/newest match and duration
  // rules. A picked row must identify the exact chat or folder, even
  // for duplicate titles or a title starting with a delay like "5m".
  const byName = new Map<string, { id: string; item: CompletionItem }>();
  const target = (id: string, item: CompletionItem) => {
    const key = item.name.toLowerCase();
    const previous = byName.get(key);
    if (previous) previous.item.insertText = previous.id;
    else byName.set(key, { id, item });
    if (previous || parseDurationMs(item.name.split(/\s/, 1)[0])) item.insertText = id;
    return item;
  };
  const convs = [...src.conversations.values()].sort(conversationOrder).map(c => {
    const name = c.title?.trim() || "Untitled";
    return target(c.id, { name, aliases: unique([name, c.id]), desc: `in ${folderPath(src.folders, c.folderId) || "top-level"}` });
  });
  const folders = [...src.folders.values()].sort(folderOrder).map(f => {
    const label = folderPath(src.folders, f.id) || f.name || "Folder";
    const n = counts.get(f.id) ?? 0;
    return target(f.id, {
      name: `${FOLDER_ICON} ${label}`, aliases: unique([label, f.name, f.id]),
      desc: `${n} conversation${n === 1 ? "" : "s"}`,
    });
  });
  return [...convs, ...folders];
}

function matchDelay(text: string, argStart: number): { target: QueueWaitTarget; end: number } | null {
  const re = /[ \t]*(\S+)/y;
  re.lastIndex = argStart;
  let delayMs = 0;
  let end = argStart;
  const words: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const ms = parseDurationMs(m[1]);
    if (ms === null) break;
    delayMs += ms;
    end = re.lastIndex;
    words.push(m[1]!);
  }
  if (!words.length || !Number.isSafeInteger(delayMs)) return null;
  return { target: { type: "delay", delayMs, label: words.join(" ") }, end };
}

/** The target spelled after `/queue` (ending at `commandEnd`), with its end offset. */
export function matchQueueTarget(src: QueueTargetSource, text: string, commandEnd: number): { target: QueueWaitTarget; end: number } | null {
  let start = commandEnd;
  if (start >= text.length || !/\s/.test(text[start]!)) return null;
  while (start < text.length && /\s/.test(text[start]!)) start++;
  if (start >= text.length) return null;
  const delay = matchDelay(text, start);
  if (delay) return delay;
  const rest = text.slice(start);
  const lower = rest.toLowerCase();
  // Highlighting calls this on every key. No picker descriptions, sorting
  // or folder counts are needed to find the single longest matching name.
  const match = (name: string) => {
    const folded = name.trim().toLowerCase();
    return lower.startsWith(folded) && (folded.length === lower.length || /\s/.test(lower[folded.length]!)) ? folded.length : 0;
  };
  let length = 0;
  let target: QueueWaitTarget | undefined;
  let chat: ConversationSummary | undefined;
  for (const c of src.conversations.values()) {
    const label = c.title?.trim() || "Untitled";
    const n = Math.max(match(label), match(c.id));
    if (n > length || (n === length && chat && conversationOrder(c, chat) < 0)) {
      chat = c;
      length = n;
      target = { type: "conversation", convId: c.id, label };
    }
  }
  let folder: FolderSummary | undefined;
  for (const f of src.folders.values()) {
    const label = folderPath(src.folders, f.id) || f.name || "Folder";
    const n = Math.max(match(`${FOLDER_ICON} ${label}`), match(label), match(f.name), match(f.id));
    if (n > length || (n === length && folder && folderOrder(f, folder) < 0)) {
      folder = f;
      length = n;
      target = { type: "folder", folderId: f.id, label };
    }
  }
  if (!target) return null;
  // The target's length after lowercasing need not be its length in
  // the typed message (İ → i + combining dot). Never eat the next word.
  let end = start + length;
  if (lower.length !== rest.length) {
    end = start;
    let consumed = 0;
    for (const ch of rest) {
      end += ch.length;
      consumed += ch.toLowerCase().length;
      if (consumed === length) break;
    }
  }
  return { target, end };
}
