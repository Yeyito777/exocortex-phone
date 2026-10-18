/**
 * Update history and rollback (PAR-328/356, §20): what is running, what is
 * staged, the bundles on this phone (`updates.list`), the local boot history
 * and the published releases with their notes (update server, on demand).
 * Rollback reverts to the previous good bundle (or the embedded one).
 */
import { useEffect, useState } from "preact/hooks";
import type { App } from "../../../state/app";
import { fetchReleases, type ReleaseInfo } from "../../../state/ops/update-server";
import { useApp } from "../../context";
import { confirmAction, openSheet } from "../../overlay/overlay";
import { KV, SectionTitle } from "../common";
import { formatAgo, useMinuteTick } from "../../time";

type LocalBundle = { version: string; source: string; createdAt: string; healthy: boolean; active: boolean };

function when(iso: string | number | undefined): string {
  if (iso == null) return "";
  const t = typeof iso === "number" ? iso : Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  return new Date(t).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

export function confirmRollback(app: App): void {
  if (!app.bridge.has("updates.rollback")) return;
  confirmAction({
    title: "Roll back the app?",
    message: "Reverts to the previous good bundle (or the one built into the app) and reloads. Drafts and the open chat are kept.",
    confirm: "Roll back",
    run: () => void app.updates.rollback(),
  });
}

function UpdatesView() {
  const app = useApp();
  const st = app.updates.status.value;
  const now = useMinuteTick();
  const staged = app.updates.staged.value;
  const busy = app.updates.busy.value;
  const err = app.updates.error.value ?? st?.lastError;
  const has = (m: string) => app.bridge.has(m);
  const [bundles, setBundles] = useState<LocalBundle[] | null>(null);
  const [releases, setReleases] = useState<ReleaseInfo[] | null>(null);
  const [relError, setRelError] = useState<string | null>(null);
  const [relLoading, setRelLoading] = useState(false);
  const boots = app.ops.diagnostics.boots.value;
  const current = st?.current.version ?? app.hello.bundle.version;
  useEffect(() => {
    if (has("updates.list")) void app.bridge.call("updates.list").then((r) => setBundles(r.bundles), () => setBundles([]));
  }, [current]);
  const loadReleases = () => {
    setRelLoading(true);
    setRelError(null);
    fetchReleases(app.bridge).then((r) => { setReleases(r); setRelLoading(false); }, (e: unknown) => { setRelError(e instanceof Error ? e.message : String(e)); setRelLoading(false); });
  };
  return (
    <div class="ops-sheet">
      <div class="ops-scroll ops-pad">
        <KV k="Running" v={`${current} (${st?.current.source ?? app.hello.bundle.source})`} mono />
        {st?.current.createdAt && <KV k="Built" v={when(st.current.createdAt)} />}
        <KV k="State" v={`${st?.state ?? "unknown"}${st?.lastCheckAt ? ` · checked ${formatAgo(st.lastCheckAt, now)}` : ""}`} />
        {staged && <KV k="Ready to apply" v={`${staged.version}${staged.notes ? ` — ${staged.notes}` : ""}`} mono />}
        {app.hello.launch.rolledBackFrom && <KV k="Rolled back from" v={app.hello.launch.rolledBackFrom} tone="warning" mono />}
        {err && <div class="meta error-text">{err}</div>}
        <div class="btn-row wrap button-row">
          <button class="btn secondary" disabled={!has("updates.check") || !!busy} onClick={() => void app.updates.check()}>{busy === "checking" ? "Checking…" : "Check now"}</button>
          <button class="btn secondary" disabled={!staged || !!busy} onClick={() => void app.updates.apply()}>{busy === "applying" ? "Applying…" : "Apply"}</button>
          <button class="btn destructive" disabled={!has("updates.rollback") || !!busy} onClick={() => confirmRollback(app)}>{busy === "rolling-back" ? "Rolling back…" : "Rollback"}</button>
        </div>

        {bundles && bundles.length > 0 && (
          <>
            <SectionTitle>On this iPhone</SectionTitle>
            {bundles.map((b) => (
              <div key={b.version + b.source} class={`upd-row${b.active ? " active" : ""}`}>
                <span class="upd-version mono selectable">{b.version}</span>
                <span class="meta">{b.source} · {when(b.createdAt)}{b.active ? " · running" : ""}{b.healthy ? " · healthy" : " · unverified"}</span>
              </div>
            ))}
          </>
        )}

        <SectionTitle>Boot history</SectionTitle>
        {!boots.length && <div class="ops-empty-row meta">No boots recorded yet.</div>}
        {[...boots].reverse().map((b) => (
          <div key={`${b.version}-${b.firstAt}`} class={`upd-row${b.version === app.hello.bundle.version ? " active" : ""}`}>
            <span class="upd-version mono selectable">{b.version}</span>
            <span class="meta">{b.source} · first {when(b.firstAt)}{b.boots > 1 ? ` · ${b.boots} boots, last ${when(b.lastAt)}` : ""} · shell {b.shellBuild}{b.rolledBackFrom ? ` · rolled back from ${b.rolledBackFrom}` : ""}</span>
          </div>
        ))}

        <SectionTitle right={releases ? <button class="btn plain" onClick={loadReleases}>Refresh</button> : undefined}>Published releases</SectionTitle>
        {!releases && <button class="btn secondary" disabled={relLoading} onClick={loadReleases}>{relLoading ? "Loading…" : "Load release notes"}</button>}
        {relError && <div class="meta error-text">{relError}</div>}
        {releases && !releases.length && <div class="ops-empty-row meta">The update server has no releases.</div>}
        {releases?.slice(0, 40).map((r) => (
          <div key={r.version} class={`upd-row${r.version === current ? " active" : ""}`}>
            <span class="upd-version mono selectable">{r.version}{r.version === current ? "  ← running" : ""}</span>
            <span class="meta">{when(r.createdAt)}{r.applyImmediately ? " · applied immediately" : ""}{r.minShellBuild && r.minShellBuild > app.hello.shell.build ? ` · needs shell ${r.minShellBuild}` : ""}</span>
            {r.notes && <span class="upd-notes selectable">{r.notes}</span>}
          </div>
        ))}
      </div>
    </div>
  );
}

export function openUpdateHistory(): void {
  openSheet(() => <UpdatesView />, { title: "App updates", tall: true });
}
