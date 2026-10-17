/** Per-conversation disclosure state for thinking/tool blocks (keys survive live → canonical). */
import { signal, type Signal } from "@preact/signals";

const byConv = new Map<string, Signal<ReadonlySet<string>>>();

function setFor(convId: string): Signal<ReadonlySet<string>> {
  let s = byConv.get(convId);
  if (!s) byConv.set(convId, (s = signal(new Set())));
  return s;
}

/** Whether `key` is toggled away from its default (`defaultOpen`). */
export function isExpanded(convId: string, key: string, defaultOpen: boolean): boolean {
  const toggled = setFor(convId).value.has(key);
  return defaultOpen ? !toggled : toggled;
}

export function toggleExpanded(convId: string, key: string): void {
  const s = setFor(convId);
  const next = new Set(s.value);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  s.value = next;
}
