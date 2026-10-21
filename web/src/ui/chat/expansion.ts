/**
 * Per-conversation disclosure state for thinking/tool/system blocks (PAR-122).
 * Keys (`<rowKey>/<block>`) survive live → completed → canonical; the most
 * recent 1000 toggles persist under `ui/disclosures` so reloads and hot
 * updates reopen what the reader had open.
 */
import { signal, type Signal } from "@preact/signals";
import type { Persist } from "../../state/persist";

const MAX_KEYS = 1000;
const STORAGE_KEY = "ui/disclosures";
const byConv = new Map<string, Signal<ReadonlySet<string>>>();
/** Toggle order across conversations, oldest first (`conv\u0000key`). */
let order: string[] = [];
let persist: Persist | null = null;
let loading: Promise<void> | null = null;

function setFor(convId: string): Signal<ReadonlySet<string>> {
  let s = byConv.get(convId);
  if (!s) byConv.set(convId, (s = signal(new Set())));
  return s;
}

/** The conversation's toggled keys, for code that plans many rows from them at once. */
export function disclosureSet(convId: string): Signal<ReadonlySet<string>> {
  return setFor(convId);
}

/** Whether `key` is toggled away from its default (`defaultOpen`). */
export function isExpanded(convId: string, key: string, defaultOpen: boolean): boolean {
  const toggled = setFor(convId).value.has(key);
  return defaultOpen ? !toggled : toggled;
}

export function toggleExpanded(convId: string, key: string): void {
  const s = setFor(convId);
  const next = new Set(s.value);
  const id = `${convId}\u0000${key}`;
  order = order.filter((x) => x !== id);
  if (next.has(key)) next.delete(key);
  else { next.add(key); order.push(id); }
  s.value = next;
  while (order.length > MAX_KEYS) {
    const [c, k] = order.shift()!.split("\u0000") as [string, string];
    const old = byConv.get(c);
    if (old?.value.has(k)) { const n = new Set(old.value); n.delete(k); old.value = n; }
  }
  persist?.schedule(STORAGE_KEY, 800, () => order);
}

/** Restore persisted disclosures once (idempotent). */
export function loadDisclosures(p: Persist): Promise<void> {
  persist = p;
  loading ??= p.getJSON<string[]>(STORAGE_KEY).then((saved) => {
    if (!Array.isArray(saved)) return;
    const restored = saved.filter((x) => typeof x === "string" && x.includes("\u0000")).slice(-MAX_KEYS);
    for (const id of restored) {
      const [c, k] = id.split("\u0000") as [string, string];
      const s = setFor(c);
      if (!s.value.has(k)) s.value = new Set([...s.value, k]);
    }
    order = [...restored.filter((x) => !order.includes(x)), ...order];
  }, () => {});
  return loading;
}
