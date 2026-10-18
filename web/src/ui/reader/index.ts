/**
 * Opening the full-text reader (PAR-332): every "Open" / "Read full" lands
 * here. The sheet itself (./Reader.tsx) is a lazy chunk.
 *
 *   openReader({ title: "Bash output", text })
 */
import { setReaderPresenter } from "../../commands/run";
import type { App } from "../../state/app";
import { lazy, openLazy } from "../lazy";

export const READER_MAX_MATCHES = 500;

export interface ReaderOptions {
  title: string;
  text: string;
  /** Initial find query (e.g. from "Find in chat"). */
  query?: string;
}

export const loadReader = lazy(() => import("./Reader"));

export function openReader(opts: ReaderOptions): void {
  openLazy(loadReader, (m) => m.openReaderSheet(opts));
}

// Long command results (commands/run.ts showNotice) open here.
setReaderPresenter((title, text) => openReader({ title, text }));

/** Case-insensitive match offsets (at most `max`). */
export function findMatches(text: string, query: string, max = READER_MAX_MATCHES): number[] {
  const q = query.toLowerCase();
  if (!q) return [];
  const hay = text.length === text.toLowerCase().length ? text.toLowerCase() : null;
  const out: number[] = [];
  if (hay) {
    for (let i = hay.indexOf(q); i >= 0 && out.length < max; i = hay.indexOf(q, i + Math.max(1, q.length))) out.push(i);
    return out;
  }
  // Lowercasing changed the length (rare scripts): compare window by window.
  for (let i = 0; i + q.length <= text.length && out.length < max; i++) {
    if (text.slice(i, i + q.length).toLowerCase() === q) { out.push(i); i += q.length - 1; }
  }
  return out;
}

/** Share sheet (copy where the shell has none). */
export function shareText(app: App, text: string): void {
  if (!app.bridge.has("share.present")) { app.copy(text); return; }
  app.haptic("light");
  void app.bridge.call("share.present", { text }).catch(() => {});
}
