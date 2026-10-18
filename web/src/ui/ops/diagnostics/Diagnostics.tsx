/**
 * Diagnostics (§20): connection state with SSH/daemon reconnect counts and
 * the last errors, recent `shell.log` warnings/errors (what reaches the
 * update server's reports), and this device's reports from the update server.
 */
import { useState } from "preact/hooks";
import type { App } from "../../../state/app";
import { fetchReports, type DeviceReport } from "../../../state/ops/update-server";
import { formatDuration } from "../../format";
import { useApp } from "../../context";
import { openSheet } from "../../overlay/overlay";
import { KV, SectionTitle } from "../common";
import { formatAgo, useMinuteTick, useSecondTick } from "../../time";

export function diagnosticsText(app: App): string {
  const d = app.ops.diagnostics;
  const ssh = app.ssh.value;
  const lines = [
    `bundle ${app.hello.bundle.version} (${app.hello.bundle.source}) · shell ${app.hello.shell.version} (${app.hello.shell.build}) · ${app.hello.device.model} iOS ${app.hello.device.systemVersion}`,
    `daemon ${app.client.status.value} · handshakes ${app.client.connections.value} · latency ${app.client.latencyMs.value ?? "?"} ms · last error ${app.client.lastError.value ?? "none"}`,
    `ssh ${ssh?.state ?? "?"} attempt ${ssh?.attempt ?? "?"} · connects ${d.sshConnects.value} · drops ${d.sshDrops.value} · last error ${d.sshLastError.value?.error ?? "none"}`,
    "",
    ...d.log.value.map((l) => `${new Date(l.at).toISOString()} ${l.level} ${l.message}${l.data ? ` ${l.data}` : ""}`),
  ];
  return lines.join("\n");
}

function Connection() {
  const app = useApp();
  const now = useSecondTick();
  const d = app.ops.diagnostics;
  const ssh = app.ssh.value;
  const status = app.client.status.value;
  const net = d.network.value;
  const handshakes = app.client.connections.value;
  return (
    <>
      <KV k="Daemon" v={status} tone={status === "ready" ? "success" : "warning"} />
      <KV k="Round trip" v={app.client.latencyMs.value != null ? `${app.client.latencyMs.value} ms` : "—"} />
      <KV k="Daemon connections" v={`${handshakes} handshake${handshakes === 1 ? "" : "s"} · ${Math.max(0, handshakes - 1)} reconnect${handshakes === 2 ? "" : "s"}`} />
      {app.client.lastError.value && <KV k="Last daemon error" v={app.client.lastError.value} tone="error" />}
      <KV k="SSH" v={`${ssh?.state ?? "unknown"}${ssh && ssh.state !== "connected" && ssh.attempt ? ` · attempt ${ssh.attempt}` : ""}${ssh?.nextRetryAt && ssh.nextRetryAt > now ? ` · retry in ${Math.ceil((ssh.nextRetryAt - now) / 1000)}s` : ""}`} tone={ssh?.state === "connected" ? "success" : ssh?.state === "failed" ? "error" : "warning"} />
      {ssh?.connectedAt && <KV k="SSH up for" v={formatDuration(now - ssh.connectedAt)} />}
      <KV k="SSH sessions" v={`${d.sshConnects.value} connect${d.sshConnects.value === 1 ? "" : "s"} · ${d.sshDrops.value} drop${d.sshDrops.value === 1 ? "" : "s"} since launch`} />
      {d.sshLastError.value && <KV k="Last SSH error" v={`${d.sshLastError.value.error} · ${formatAgo(d.sshLastError.value.at, now)}`} tone="error" />}
      {net && <KV k="Network" v={`${net.status}${net.interface ? ` · ${net.interface}` : ""}${net.expensive ? " · expensive" : ""}${net.constrained ? " · low data" : ""}`} />}
      {app.daemon.connectivity.value && !app.daemon.connectivity.value.online && <KV k="Daemon network" v="offline (turns wait for the network)" tone="warning" />}
      <KV k="App running" v={formatDuration(now - d.launchedAt)} />
      {d.sshHistory.value.length > 1 && (
        <div class="diag-history meta">
          {d.sshHistory.value.slice(-8).map((h) => <div key={h.at}>{new Date(h.at).toLocaleTimeString("en-GB")} {h.state}{h.error ? ` — ${h.error}` : ""}</div>)}
        </div>
      )}
    </>
  );
}

function Logs() {
  const app = useApp();
  const now = useMinuteTick();
  const log = app.ops.diagnostics.log.value;
  const [open, setOpen] = useState<number | null>(null);
  if (!log.length) return <div class="ops-empty-row meta">No warnings or errors logged.</div>;
  return (
    <div class="diag-log">
      {[...log].reverse().map((l, i) => (
        <button key={`${l.at}-${i}`} class={`diag-entry ${l.level}`} onClick={() => setOpen(open === i ? null : i)}>
          <span class="diag-entry-head"><span class="eyebrow">{l.level}</span><span class="meta">{formatAgo(l.at, now)}</span></span>
          <span class="diag-msg selectable">{l.message}</span>
          {open === i && l.data && <pre class="diag-data selectable">{l.data}</pre>}
        </button>
      ))}
    </div>
  );
}

function Reports() {
  const app = useApp();
  const [reports, setReports] = useState<DeviceReport[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const load = () => {
    setLoading(true);
    setError(null);
    fetchReports(app.bridge, 60).then((r) => { setReports(r); setLoading(false); }, (e: unknown) => { setError(e instanceof Error ? e.message : String(e)); setLoading(false); });
  };
  const device = app.hello.device.model;
  const mine = reports?.filter((r) => !r.device || r.device.includes(device)) ?? null;
  return (
    <>
      {!reports && <button class="btn secondary" disabled={loading} onClick={load}>{loading ? "Loading…" : "Load update-server reports"}</button>}
      {error && <div class="meta error-text">{error}</div>}
      {mine && !mine.length && <div class="ops-empty-row meta">No reports from this device yet.</div>}
      {mine?.slice(0, 30).map((r, i) => (
        <div key={i} class={`diag-report ${/rollback|timeout|crash|error/.test(r.event) ? "bad" : ""}`}>
          <span class="eyebrow">{r.event}</span>
          <span class="meta">{r.bundleVersion ?? ""} · {new Date(r.at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</span>
          {r.message && r.message !== r.bundleVersion && <span class="diag-msg selectable">{r.message}</span>}
        </div>
      ))}
    </>
  );
}

function DiagnosticsView() {
  const app = useApp();
  const n = app.ops.diagnostics.log.value.length;
  return (
    <div class="ops-sheet">
      <div class="ops-scroll ops-pad">
        <SectionTitle right={<button class="btn plain" onClick={() => app.copy(diagnosticsText(app))}>Copy all</button>}>Connection</SectionTitle>
        <Connection />
        <SectionTitle right={n ? <button class="btn plain" onClick={() => app.ops.diagnostics.clearLog()}>Clear</button> : undefined}>Recent errors{n ? ` (${n})` : ""}</SectionTitle>
        <Logs />
        <SectionTitle>Update server reports</SectionTitle>
        <Reports />
      </div>
    </div>
  );
}

export function openDiagnostics(): void {
  openSheet(() => <DiagnosticsView />, { title: "Diagnostics", tall: true });
}
