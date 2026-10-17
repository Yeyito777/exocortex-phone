/**
 * `/queue [target]` targets (PAR-227/262), a port of the TUI's
 * `queuetargets.ts`: a delay (`5m`, `2h 30m`), a conversation (newest first)
 * or a 📁 folder; absent means global idle.
 */
import type { ConversationSummary, FolderSummary, QueueWaitTarget } from "../daemon/types";
import type { CompletionItem } from "./macros";

const FOLDER_ICON = "📁";
const MAX_DATE_MS = 8_640_000_000_000_000;

export interface QueueTargetSource {
  conversations: ReadonlyMap<string, ConversationSummary>;
  folders: ReadonlyMap<string, FolderSummary>;
}

interface Candidate { completionName: string; label: string; aliases: string[]; desc: string; waitTarget: QueueWaitTarget }

/** shared/src/duration.ts `parseDurationMs`. */
export function parseDurationMs(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const d = value.trim();
  if (!d) return null;
  const re = /\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)/iy;
  let total = 0;
  let offset = 0;
  while (offset < d.length) {
    re.lastIndex = offset;
    const m = re.exec(d);
    if (!m) return null;
    const unit = m[2]!.toLowerCase();
    total += Number(m[1]) * (unit === "ms" ? 1 : unit === "s" ? 1e3 : unit === "m" ? 6e4 : unit === "h" ? 3.6e6 : 8.64e7);
    if (!Number.isFinite(total)) return null;
    offset = re.lastIndex;
  }
  const r = Math.round(total);
  return Number.isSafeInteger(r) && r > 0 && r <= MAX_DATE_MS - Date.now() ? r : null;
}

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
  let best: { target: QueueWaitTarget; length: number; i: number } | null = null;
  candidates(src).forEach((c, i) => {
    const forms = unique([c.completionName, c.label, ...c.aliases]).sort((a, b) => b.length - a.length);
    for (const form of forms) {
      if (!lower.startsWith(form.toLowerCase())) continue;
      if (form.length < rest.length && !/\s/.test(rest[form.length]!)) continue;
      if (!best || form.length > best.length) best = { target: c.waitTarget, length: form.length, i };
      break;
    }
  });
  const b = best as { target: QueueWaitTarget; length: number } | null;
  return b ? { target: b.target, end: start + b.length } : null;
}
