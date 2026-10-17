// State directory access: releases, the `current` pointer, objects, reports.
//
//   <dir>/objects/<sha256>          content-addressed files (immutable)
//   <dir>/releases/<version>.json   release manifests
//   <dir>/current.json              { "version": "…" }  (atomically replaced)
//   <dir>/reports.jsonl             device reports (bounded, newest kept)

import { watch, type FSWatcher } from "node:fs";
import { appendFile, mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";

export const SHA256_RE = /^[0-9a-f]{64}$/;
export const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export function defaultStateDir(): string {
  return process.env.EXO_PHONE_STATE_DIR || join(homedir(), ".local/share/exocortex-phone");
}

export type Manifest = {
  schema: number;
  version: string;
  createdAt: string;
  minShellBuild: number;
  applyImmediately: boolean;
  notes: string;
  entry: string;
  files: { path: string; sha256: string; size: number }[];
};

export type Current = { version: string; manifest: Manifest; bytes: Uint8Array };

export function isManifest(v: unknown): v is Manifest {
  if (!v || typeof v !== "object") return false;
  const m = v as Record<string, unknown>;
  return (
    typeof m.version === "string" &&
    VERSION_RE.test(m.version) &&
    typeof m.entry === "string" &&
    Array.isArray(m.files) &&
    m.files.every(
      (f) =>
        f &&
        typeof f === "object" &&
        typeof (f as any).path === "string" &&
        typeof (f as any).sha256 === "string" &&
        SHA256_RE.test((f as any).sha256),
    )
  );
}

type Waiter = { have: string | null; resolve: (c: Current | null) => void };

export class Store {
  readonly dir: string;
  readonly objectsDir: string;
  readonly releasesDir: string;
  readonly currentPath: string;
  readonly reportsPath: string;
  readonly maxReports: number;

  private current: Current | null = null;
  private currentRaw: string | null = null;
  private waiters = new Set<Waiter>();
  private watcher: FSWatcher | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private refreshing: Promise<void> | null = null;
  private refreshAgain = false;
  private debounce: ReturnType<typeof setTimeout> | null = null;
  private lastBadRaw: string | null = null;

  private reports: string[] = [];
  private reportsOnDisk = 0;
  private reportWrites: Promise<void> = Promise.resolve();

  constructor(dir = defaultStateDir(), opts: { maxReports?: number } = {}) {
    this.dir = dir;
    this.objectsDir = join(dir, "objects");
    this.releasesDir = join(dir, "releases");
    this.currentPath = join(dir, "current.json");
    this.reportsPath = join(dir, "reports.jsonl");
    this.maxReports = opts.maxReports ?? 5000;
  }

  async open(opts: { pollMs?: number } = {}): Promise<void> {
    await mkdir(this.objectsDir, { recursive: true, mode: 0o700 });
    await mkdir(this.releasesDir, { recursive: true, mode: 0o700 });
    await this.loadReports();
    await this.refresh();
    // current.json is replaced by rename, so watch the directory, not the file.
    // Any event triggers a (debounced, tiny) re-read: on macOS a rename only
    // reports the temp file's name, and reports.jsonl appends are rare.
    try {
      this.watcher = watch(this.dir, () => this.scheduleRefresh());
      this.watcher.on("error", (err) => console.error("watch error:", err));
    } catch (err) {
      console.error("fs.watch unavailable, relying on polling:", err);
    }
    // Fallback in case a watch event is missed (it's cheap: one tiny read).
    this.pollTimer = setInterval(() => void this.refresh(), opts.pollMs ?? 1000);
  }

  close(): void {
    this.watcher?.close();
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.debounce) clearTimeout(this.debounce);
    for (const w of this.waiters) w.resolve(null);
    this.waiters.clear();
  }

  getCurrent(): Current | null {
    return this.current;
  }

  waiterCount(): number {
    return this.waiters.size;
  }

  private scheduleRefresh() {
    if (this.debounce) return;
    this.debounce = setTimeout(() => {
      this.debounce = null;
      void this.refresh();
    }, 15);
  }

  /** Re-read current.json; wake waiters if the current version changed. */
  refresh(): Promise<void> {
    if (this.refreshing) {
      this.refreshAgain = true;
      return this.refreshing;
    }
    this.refreshing = (async () => {
      do {
        this.refreshAgain = false;
        await this.refreshOnce();
      } while (this.refreshAgain);
    })().finally(() => (this.refreshing = null));
    return this.refreshing;
  }

  private async refreshOnce(): Promise<void> {
    let raw: string | null;
    try {
      raw = await readFile(this.currentPath, "utf8");
    } catch (err: any) {
      if (err?.code !== "ENOENT") console.error("read current.json:", err);
      raw = null;
    }
    if (raw === this.currentRaw) return;
    let next: Current | null = null;
    if (raw !== null) {
      try {
        const version = JSON.parse(raw)?.version;
        if (typeof version !== "string" || !VERSION_RE.test(version)) throw new Error(`bad version ${version}`);
        next = await this.loadRelease(version);
        if (!next) throw new Error(`release ${version} not found`);
      } catch (err) {
        // Keep serving the previous release rather than nothing; retry on next poll.
        if (raw !== this.lastBadRaw) console.error("current.json invalid, keeping previous release:", err);
        this.lastBadRaw = raw;
        return;
      }
    }
    this.currentRaw = raw;
    const prev = this.current?.version ?? null;
    this.current = next;
    if ((next?.version ?? null) !== prev) {
      console.log(`current: ${prev ?? "(none)"} -> ${next?.version ?? "(none)"}`);
      this.wake();
    }
  }

  private wake() {
    const cur = this.current;
    if (!cur) return;
    for (const w of this.waiters) {
      if (w.have !== cur.version) {
        this.waiters.delete(w);
        w.resolve(cur);
      }
    }
  }

  async loadRelease(version: string): Promise<Current | null> {
    if (!VERSION_RE.test(version)) return null;
    let text: string;
    try {
      text = await readFile(join(this.releasesDir, `${version}.json`), "utf8");
    } catch {
      return null;
    }
    const manifest = JSON.parse(text);
    if (!isManifest(manifest) || manifest.version !== version) throw new Error(`invalid manifest ${version}`);
    return { version, manifest, bytes: new TextEncoder().encode(JSON.stringify(manifest)) };
  }

  /**
   * Resolve with the current release once it differs from `have`, or null on
   * timeout / client disconnect.
   */
  wait(have: string | null, timeoutMs: number, cancelled: Promise<void>): Promise<Current | null> {
    const cur = this.current;
    if (cur && cur.version !== have) return Promise.resolve(cur);
    return new Promise((resolve) => {
      let done = false;
      const w: Waiter = {
        have,
        resolve: (c) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          this.waiters.delete(w);
          resolve(c);
        },
      };
      const timer = setTimeout(() => w.resolve(null), timeoutMs);
      this.waiters.add(w);
      void cancelled.then(() => w.resolve(null));
    });
  }

  async listReleases(): Promise<Manifest[]> {
    let names: string[];
    try {
      names = await readdir(this.releasesDir);
    } catch {
      return [];
    }
    const out: Manifest[] = [];
    for (const name of names) {
      if (!name.endsWith(".json") || name.startsWith(".")) continue;
      try {
        const r = await this.loadRelease(name.slice(0, -5));
        if (r) out.push(r.manifest);
      } catch (err) {
        console.error(`skipping release ${name}:`, err);
      }
    }
    return out.sort((a, b) => (a.version < b.version ? 1 : a.version > b.version ? -1 : 0));
  }

  objectPath(sha256: string): string | null {
    return SHA256_RE.test(sha256) ? join(this.objectsDir, sha256) : null;
  }

  async readObject(sha256: string): Promise<Uint8Array | null> {
    const p = this.objectPath(sha256);
    if (!p) return null;
    try {
      const st = await stat(p);
      if (!st.isFile()) return null;
      return new Uint8Array(await readFile(p));
    } catch {
      return null;
    }
  }

  // --- reports -------------------------------------------------------------

  private async loadReports() {
    let text = "";
    try {
      text = await readFile(this.reportsPath, "utf8");
    } catch (err: any) {
      if (err?.code !== "ENOENT") throw err;
    }
    const lines = text.split("\n").filter((l) => l.trim().length > 0);
    this.reportsOnDisk = lines.length;
    this.reports = lines.slice(-this.maxReports);
  }

  addReports(lines: string[]): Promise<void> {
    this.reports.push(...lines);
    if (this.reports.length > this.maxReports) this.reports.splice(0, this.reports.length - this.maxReports);
    const write = this.reportWrites.then(async () => {
      // Append normally; compact (rewrite newest maxReports) once the file
      // is 10% over the bound so rewrites stay rare.
      if (this.reportsOnDisk + lines.length > Math.ceil(this.maxReports * 1.1)) {
        const tmp = `${this.reportsPath}.tmp`;
        await writeFile(tmp, this.reports.join("\n") + "\n", { mode: 0o600 });
        await rename(tmp, this.reportsPath);
        this.reportsOnDisk = this.reports.length;
      } else {
        await appendFile(this.reportsPath, lines.join("\n") + "\n", { mode: 0o600 });
        this.reportsOnDisk += lines.length;
      }
    });
    this.reportWrites = write.catch((err) => console.error("writing reports:", err));
    return write;
  }

  /** Newest first. */
  latestReports(n: number): unknown[] {
    return this.reports
      .slice(-n)
      .reverse()
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return { raw: l };
        }
      });
  }
}
