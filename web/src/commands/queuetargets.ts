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

interface Candidate { completionName: string; label: string; aliases: string[]; desc: string; waitTarget: QueueWaitTarget }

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

function descendantCount(src: QueueTargetSource, folderId: string): number {
  const ids = new Set([folderId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const f of src.folders.values()) if (f.parentId && ids.has(f.parentId) && !ids.has(f.id)) { ids.add(f.id); changed = true; }
  }
  let n = 0;
  for (const c of src.conversations.values()) if (c.folderId && ids.has(c.folderId)) n++;
  return n;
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

function candidates(src: QueueTargetSource): Candidate[] {
  const convs = [...src.conversations.values()]
    .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.id.localeCompare(b.id))
    .map((c): Candidate => {
      const title = c.title?.trim() || "Untitled";
      return {
        completionName: title, label: title, aliases: unique([title, c.id]),
        desc: `in ${folderPath(src.folders, c.folderId) || "top-level"}`,
        waitTarget: { type: "conversation", convId: c.id, label: title },
      };
    });
  const folders = [...src.folders.values()]
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    .map((f): Candidate => {
      const label = folderPath(src.folders, f.id) || f.name || "Folder";
      const n = descendantCount(src, f.id);
      return {
        completionName: `${FOLDER_ICON} ${label}`, label, aliases: unique([label, f.name, f.id]),
        desc: `${n} conversation${n === 1 ? "" : "s"}`,
        waitTarget: { type: "folder", folderId: f.id, label },
      };
    });
  return [...convs, ...folders];
}

export function queueTargetItems(src: QueueTargetSource): CompletionItem[] {
  return candidates(src).map((c) => ({ name: c.completionName, desc: c.desc, aliases: c.aliases }));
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
  let length = 0;
  let target: QueueWaitTarget | undefined;
  for (const c of candidates(src)) {
    for (const form of unique([c.completionName, c.label, ...c.aliases])) {
      const folded = form.toLowerCase();
      if (folded.length <= length || !lower.startsWith(folded)) continue;
      if (folded.length < lower.length && !/\s/.test(lower[folded.length]!)) continue;
      target = c.waitTarget;
      length = folded.length;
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
