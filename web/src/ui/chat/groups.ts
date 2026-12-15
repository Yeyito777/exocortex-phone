/**
 * The chat view's message groups (Discord's): consecutive messages from the
 * same side, each within 7 minutes of the one before, on the same local day,
 * read as one. His bubbles stack; on the agent's side only the last keeps its
 * info line. A message carrying a reply quote starts a group (later ones may
 * join it); any other shown row (a day divider, an error or notice, a relay of
 * his) ends one, and so does a relay of his the chat folds
 * away. Other rows that don't show don't count.
 */
import { localDayKey } from "./metadata";

/** Discord's: a message more than 7 minutes after the previous one starts a new group. */
export const GROUP_GAP_MS = 7 * 60_000;

export type GroupSide = "owner" | "agent";

/** One row in order: a group member (its side, time, whether it carries a quote), a row that ends a group, or one that doesn't show. */
export type GroupItem =
  | { key: string; side: GroupSide; at: number | null; quote: boolean }
  | { key: string; side: "break" }
  | { key: string; side: "skip" };

export interface GroupPlace {
  /** Starts its group (his bubble keeps the normal gap above it). */
  first: boolean;
  /** Ends its group (the agent's message keeps its info line). */
  last: boolean;
}

/** A row's place in its group for rendering: null alone (or outside the Chat view). */
export type RowGroup = "first" | "mid" | "last" | null;

/** Classes for a grouped row: `grp-cont` joins the one above (a tight stack for his bubbles, a blank line for the agent), `grp-open` has more below (no info line). */
export function groupClass(g: RowGroup | undefined): string {
  return g === "first" ? " grp-open" : g === "mid" ? " grp-cont grp-open" : g === "last" ? " grp-cont" : "";
}

/** The phone's local day is available directly. Reserve Intl for explicit zones. */
export function groupDay(ms: number, timeZone?: string): string {
  if (timeZone) return localDayKey(ms, timeZone);
  const date = new Date(ms);
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

/** Each member's place in its group; a message alone is first and last. */
export function messageGroups(items: readonly GroupItem[], timeZone?: string): Map<string, GroupPlace> {
  const out = new Map<string, GroupPlace>();
  let prev: { key: string; side: GroupSide; at: number | null } | null = null;
  for (const item of items) {
    if (item.side === "skip") continue;
    if (item.side === "break") { prev = null; continue; }
    const joins = prev !== null && !item.quote && prev.side === item.side && joinsInTime(prev.at, item.at, timeZone);
    if (joins) out.get(prev!.key)!.last = false;
    out.set(item.key, { first: !joins, last: true });
    prev = { key: item.key, side: item.side, at: item.at };
  }
  return out;
}

function joinsInTime(before: number | null, at: number | null, timeZone?: string): boolean {
  if (before === null || at === null) return false;
  return at - before <= GROUP_GAP_MS && groupDay(before, timeZone) === groupDay(at, timeZone);
}
