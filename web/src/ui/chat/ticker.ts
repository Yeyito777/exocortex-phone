/**
 * One shared 1 s ticker for every live clock (PAR-344): no per-row intervals.
 * The interval runs only while something subscribes and is aligned to whole
 * seconds so all live clocks change together.
 */
import { signal } from "@preact/signals";
import { useEffect, useState } from "preact/hooks";

const now = signal(Date.now());
let subscribers = 0;
let timer: ReturnType<typeof setTimeout> | null = null;

function schedule(): void {
  timer = setTimeout(() => {
    now.value = Date.now();
    if (subscribers > 0) schedule(); else timer = null;
  }, 1000 - (Date.now() % 1000) + 5);
}

function subscribe(): () => void {
  subscribers += 1;
  now.value = Date.now();
  if (!timer) schedule();
  return () => { subscribers -= 1; };
}

/** Current time, re-rendering every second while `active`. */
export function useSecondTick(active = true): number {
  const [, force] = useState(0);
  useEffect(() => {
    if (!active) return;
    const unsub = subscribe();
    const off = now.subscribe(() => force((n) => n + 1));
    return () => { off(); unsub(); };
  }, [active]);
  return active ? now.peek() : Date.now();
}
