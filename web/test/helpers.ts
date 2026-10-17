import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Event } from "../src/daemon/types";

export type FixtureLine = Event | { type: "__local_send"; convId: string; text: string; startedAt: number };

/** Recorded real daemon traffic (e2e/record-fixture.ts). */
export function loadFixture(name: string): FixtureLine[] {
  return readFileSync(join(import.meta.dir, "fixtures", `${name}.ndjson`), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

export function tick(ms = 0): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export async function until(pred: () => boolean, timeoutMs = 2000): Promise<void> {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > timeoutMs) throw new Error("until: timed out");
    await tick(5);
  }
}
