/**
 * Diagnostics (§20): recent `shell.log` warnings/errors (captured on their
 * way to the shell, persisted so they survive the reload they may cause),
 * SSH state transitions and reconnect counts, network changes, and the local
 * boot history of bundle versions (the on-device update history).
 *
 * Keys: `diag/log` LogEntry[] (≤ 60), `diag/boots` BootRecord[] (≤ 30).
 */
import { signal } from "@preact/signals";
import type { Bridge, LogLevel, NetworkInfo, SSHState } from "../../bridge/types";
import type { Persist } from "../persist";

export interface LogEntry { at: number; level: LogLevel; message: string; data?: string }

export interface BootRecord {
  version: string;
  source: string;
  firstAt: number;
  lastAt: number;
  boots: number;
  shellBuild: number;
  rolledBackFrom?: string;
}

const MAX_LOG = 60;
const MAX_BOOTS = 30;

export function appendBoot(list: readonly BootRecord[], b: { version: string; source: string; shellBuild: number; rolledBackFrom?: string }, at: number): BootRecord[] {
  const last = list[list.length - 1];
  if (last && last.version === b.version && last.source === b.source && !b.rolledBackFrom) {
    return [...list.slice(0, -1), { ...last, lastAt: at, boots: last.boots + 1, shellBuild: b.shellBuild }];
  }
  return [...list, { version: b.version, source: b.source, firstAt: at, lastAt: at, boots: 1, shellBuild: b.shellBuild, ...(b.rolledBackFrom ? { rolledBackFrom: b.rolledBackFrom } : {}) }].slice(-MAX_BOOTS);
}

export class DiagnosticsStore {
  readonly log = signal<readonly LogEntry[]>([]);
  readonly boots = signal<readonly BootRecord[]>([]);
  /** SSH sessions established since launch (first included). */
  readonly sshConnects = signal(0);
  /** Times an established SSH session dropped. */
  readonly sshDrops = signal(0);
  readonly sshLastError = signal<{ at: number; error: string } | null>(null);
  readonly sshHistory = signal<readonly { at: number; state: SSHState["state"]; error?: string }[]>([]);
  readonly network = signal<(NetworkInfo & { at: number }) | null>(null);
  readonly launchedAt = Date.now();
  private lastSsh: SSHState["state"] | null = null;
  private readonly disposers: (() => void)[] = [];

  constructor(private readonly bridge: Bridge, private readonly persist: Persist) {
    this.tapShellLog();
  }

  /** Wrap this bridge's `send`/`call` so every `shell.log` warn/error is also recorded here. */
  private tapShellLog(): void {
    const b = this.bridge as Bridge & { __diagTapped?: boolean };
    if (b.__diagTapped) return;
    b.__diagTapped = true;
    const send = b.send.bind(b);
    const call = b.call.bind(b);
    const record = (method: string, params: unknown) => {
      if (method !== "shell.log") return;
      const p = params as { level?: LogLevel; message?: string; data?: unknown } | undefined;
      if (p && (p.level === "warn" || p.level === "error")) this.record(p.level, String(p.message ?? ""), p.data);
    };
    b.send = ((method: string, ...params: unknown[]) => { try { record(method, params[0]); } catch { /* never break logging */ } return (send as (m: string, ...p: unknown[]) => void)(method, ...params); }) as Bridge["send"];
    b.call = ((method: string, ...params: unknown[]) => { try { record(method, params[0]); } catch { /* never break logging */ } return (call as (m: string, ...p: unknown[]) => Promise<unknown>)(method, ...params); }) as Bridge["call"];
  }

  record(level: LogLevel, message: string, data?: unknown): void {
    let d: string | undefined;
    if (data !== undefined) {
      try { d = (typeof data === "string" ? data : JSON.stringify(data)).slice(0, 1200); } catch { d = String(data); }
    }
    this.log.value = [...this.log.value, { at: Date.now(), level, message: message.slice(0, 600), ...(d ? { data: d } : {}) }].slice(-MAX_LOG);
    this.persist.schedule("diag/log", 1500, () => this.log.value);
  }

  clearLog(): void {
    this.log.value = [];
    void this.persist.remove("diag/log");
  }

  /** Load persisted history and record this boot. */
  async start(boot: { version: string; source: string; shellBuild: number; rolledBackFrom?: string }): Promise<void> {
    this.disposers.push(
      this.bridge.on("ssh.state", (s) => this.onSsh(s)),
      this.bridge.on("network", (e) => { const { type: _t, ...n } = e; this.network.value = { ...n, at: Date.now() }; }),
    );
    void this.bridge.call("ssh.status").then((s) => { if (this.lastSsh === null) this.onSsh(s); }, () => {});
    const v = await this.persist.getManyJSON(["diag/log", "diag/boots"]);
    const log = Array.isArray(v["diag/log"]) ? (v["diag/log"] as LogEntry[]) : [];
    // Entries recorded before storage answered come after the persisted ones.
    this.log.value = [...log, ...this.log.value].slice(-MAX_LOG);
    const boots = appendBoot(Array.isArray(v["diag/boots"]) ? (v["diag/boots"] as BootRecord[]) : [], boot, Date.now());
    this.boots.value = boots;
    void this.persist.setJSON("diag/boots", boots);
  }

  private onSsh(s: SSHState): void {
    const prev = this.lastSsh;
    this.lastSsh = s.state;
    if (prev === s.state) return;
    if (s.state === "connected") this.sshConnects.value += 1;
    if (prev === "connected" && s.state !== "connected") this.sshDrops.value += 1;
    if (s.error && s.state !== "connected") this.sshLastError.value = { at: Date.now(), error: s.error };
    this.sshHistory.value = [...this.sshHistory.value, { at: Date.now(), state: s.state, ...(s.error ? { error: s.error } : {}) }].slice(-20);
  }

  dispose(): void {
    for (const d of this.disposers.splice(0)) d();
  }
}
