/**
 * Minimal scripted daemon client for tests/fixtures: NDJSON over
 * `/usr/bin/ssh whale -W 127.0.0.1:46281`. Never point mutations at
 * conversations you did not create (see AGENTS.md); use `testFolder()`.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const SSH = "/usr/bin/ssh";
const CONTROL = ["-o", "BatchMode=yes", "-o", "ControlMaster=auto", "-o", "ControlPath=/tmp/exo-dev-ssh-%C", "-o", "ControlPersist=300"];
export const ARTIFACTS = join(import.meta.dir, "../.artifacts");
const STATE_FILE = join(ARTIFACTS, "test-state.json");

export type Ev = { type: string; reqId?: string; convId?: string; [k: string]: any };

export class ScriptDaemon {
  private proc = Bun.spawn([SSH, ...CONTROL, process.env.EXO_SSH_HOST ?? "whale", "-W", "127.0.0.1:46281"], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  private listeners = new Set<(e: Ev, raw: string) => void>();
  private seq = 0;
  readonly done: Promise<void>;

  constructor() {
    this.done = (async () => {
      const dec = new TextDecoder();
      let buf = "";
      for await (const chunk of this.proc.stdout) {
        buf += dec.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (!line.trim()) continue;
          let e: Ev;
          try { e = JSON.parse(line); } catch { continue; }
          for (const l of this.listeners) l(e, line);
        }
      }
    })();
  }

  on(l: (e: Ev, raw: string) => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  send(cmd: Record<string, unknown>): void {
    this.proc.stdin.write(JSON.stringify(cmd) + "\n");
    void this.proc.stdin.flush();
  }

  request(cmd: Record<string, unknown>, opts: { timeoutMs?: number; accept?: (e: Ev) => boolean } = {}): Promise<Ev> {
    const reqId = `script-${++this.seq}-${Date.now()}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { off(); reject(new Error(`${cmd.type} timed out`)); }, opts.timeoutMs ?? 20000);
      const off = this.on((e) => {
        if (e.reqId !== reqId) return;
        if (e.type === "error") { clearTimeout(timer); off(); reject(new Error(e.message)); return; }
        if (opts.accept && !opts.accept(e)) return;
        clearTimeout(timer); off(); resolve(e);
      });
      this.send({ ...cmd, reqId });
    });
  }

  waitFor(pred: (e: Ev) => boolean, timeoutMs = 60000): Promise<Ev> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { off(); reject(new Error("waitFor timed out")); }, timeoutMs);
      const off = this.on((e) => { if (pred(e)) { clearTimeout(timer); off(); resolve(e); } });
    });
  }

  async bootstrap(): Promise<{ conversations: any[]; folders: any[] }> {
    this.send({ type: "client_capabilities", capabilities: ["targeted-unwind", "sidebar-reorder-delta", "sidebar-state-patch", "history-block-pagination"] });
    const list = this.waitFor((e) => e.type === "conversations_list", 30000);
    await this.request({ type: "ping" }, { accept: (e) => e.type === "pong" });
    const l = await list;
    return { conversations: l.conversations, folders: l.folders ?? [] };
  }

  close(): void {
    try { this.proc.stdin.end(); } catch {}
    this.proc.kill();
  }
}

interface TestState { folderId?: string; conversations: string[] }

export function loadTestState(): TestState {
  if (!existsSync(STATE_FILE)) return { conversations: [] };
  return JSON.parse(readFileSync(STATE_FILE, "utf8"));
}
export function saveTestState(s: TestState): void {
  mkdirSync(ARTIFACTS, { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
}

/** The `phone-app-test` folder this checkout created (created on first use). */
export async function testFolder(d: ScriptDaemon, folders: any[]): Promise<string> {
  const st = loadTestState();
  if (st.folderId && folders.some((f) => f.id === st.folderId)) return st.folderId;
  const patched = d.waitFor((e) => e.type === "sidebar_state_patched" && (e.folders ?? []).some((f: any) => f.name === "phone-app-test" && !folders.some((g) => g.id === f.id)));
  await d.request({ type: "create_folder", name: "phone-app-test", parentId: null });
  const ev = await patched;
  const folder = ev.folders.find((f: any) => f.name === "phone-app-test" && !folders.some((g) => g.id === f.id));
  st.folderId = folder.id;
  saveTestState(st);
  return folder.id;
}

export function newConvId(): string {
  return `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
}

/** Cheapest/fastest model for live tests. */
export const TEST_MODEL = { provider: "anthropic", model: "claude-haiku-5-5", effort: "low" } as const;
