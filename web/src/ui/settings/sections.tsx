/**
 * Settings sections. Extension point: `registerSettingsSection({ id, title, order, Component })`
 * from any feature module; sections render in `order`.
 */
import type { ComponentType } from "preact";
import { useApp } from "../context";
import { THEMES, type ThemeName } from "../../theme/themes";
import type { Settings } from "../../state/settings";
import { IconCheck, IconCopy } from "../icons";
import { formatRelative } from "../format";

export interface SettingsSection {
  id: string;
  title: string;
  order: number;
  Component: ComponentType;
}

const sections: SettingsSection[] = [];

export function registerSettingsSection(s: SettingsSection): void {
  const i = sections.findIndex((x) => x.id === s.id);
  if (i >= 0) sections[i] = s;
  else sections.push(s);
  sections.sort((a, b) => a.order - b.order);
}

export function settingsSections(): readonly SettingsSection[] {
  return sections;
}

// ── building blocks ─────────────────────────────────────────────────

export function Field({ label, value, mono, copy }: { label: string; value: string; mono?: boolean; copy?: boolean }) {
  const app = useApp();
  return (
    <div class="field">
      <div class="field-label eyebrow">{label}</div>
      <div class={`field-value${mono ? " mono" : ""} selectable`}>
        <span>{value}</span>
        {copy && <button class="field-copy" aria-label={`Copy ${label}`} onClick={() => app.copy(value)}><IconCopy /></button>}
      </div>
    </div>
  );
}

export function Toggle({ label, detail, k }: { label: string; detail?: string; k: keyof Settings }) {
  const app = useApp();
  const on = !!app.settings.value.value[k];
  return (
    <button class="toggle-row" role="switch" aria-checked={on} onClick={() => { app.haptic("selection"); app.settings.update({ [k]: !on } as Partial<Settings>); }}>
      <span class="toggle-text">
        <span>{label}</span>
        {detail && <span class="meta">{detail}</span>}
      </span>
      <span class={`switch${on ? " on" : ""}`}><span /></span>
    </button>
  );
}

// ── built-in sections ───────────────────────────────────────────────

function Appearance() {
  const app = useApp();
  const current = app.settings.value.value.theme;
  return (
    <>
      <div class="theme-grid">
        {(Object.keys(THEMES) as ThemeName[]).map((name) => {
          const t = THEMES[name];
          return (
            <button class={`theme-card${current === name ? " selected" : ""}`} onClick={() => { app.haptic("selection"); app.settings.update({ theme: name }); }}
              style={{ background: t.palette.appBackground, borderColor: current === name ? t.palette.accent : undefined }}>
              <span class="theme-swatches">
                {[t.palette.accent, t.palette.secondaryAccent, t.palette.surfaceBackground].map((c) => <span style={{ background: c }} />)}
              </span>
              <span class="theme-name" style={{ color: t.palette.text }}>{t.label}{current === name && <IconCheck />}</span>
              <span class="theme-summary" style={{ color: t.palette.muted }}>{t.summary}</span>
            </button>
          );
        })}
      </div>
      <Toggle label="Expand thinking" detail="Show reasoning open by default" k="expandThinking" />
      <Toggle label="Expand tool calls" detail="Show tool output open by default" k="expandTools" />
      <Toggle label="Haptics" k="haptics" />
      <Toggle label="Completion notifications" detail="When a chat finishes in the background" k="notifyOnComplete" />
    </>
  );
}

function Connection() {
  const app = useApp();
  const ssh = app.ssh.value;
  const status = app.client.status.value;
  const id = app.identity.value;
  const latency = app.client.latencyMs.value;
  const err = app.client.lastError.value;
  const online = app.daemon.connectivity.value;
  return (
    <>
      <div class="status-row">
        <span class={`status-dot ${status === "ready" ? "ok" : ssh?.state === "failed" ? "bad" : "wait"}`} />
        <span>{status === "ready" ? "Connected to daemon" : status === "handshaking" ? "Syncing with daemon…" : ssh?.state === "connected" ? "Connecting to daemon…" : `SSH ${ssh?.state ?? "unknown"}`}</span>
        {latency != null && status === "ready" && <span class="meta">{latency} ms</span>}
      </div>
      {err && status !== "ready" && <div class="meta error-text">{err}</div>}
      {ssh && <Field label="Host" value={ssh.host} mono />}
      {ssh && <Field label="Host key" value={ssh.hostKeyFingerprint} mono />}
      {ssh?.connectedAt && <Field label="SSH connected" value={`${formatRelative(ssh.connectedAt)} ago`} />}
      {online && !online.online && <Field label="Daemon network" value="Offline (turns wait for the network)" />}
      {id && <Field label="Device key fingerprint" value={id.fingerprint} mono copy />}
      {id && <Field label="Device public key" value={id.publicKey} mono copy />}
      <div class="button-row">
        <button class="text-btn" onClick={() => { app.haptic("light"); void app.bridge.call("ssh.connect").catch(() => {}); app.client.reconnect("reconnect requested"); }}>Reconnect</button>
      </div>
    </>
  );
}

function Updates() {
  const app = useApp();
  const hello = app.hello;
  const st = app.updates.status.value;
  const staged = app.updates.staged.value;
  const busy = app.updates.busy.value;
  const err = app.updates.error.value ?? st?.lastError;
  const has = (m: string) => app.bridge.has(m);
  return (
    <>
      <Field label="Bundle" value={`${st?.current.version ?? hello.bundle.version} (${st?.current.source ?? hello.bundle.source})`} mono />
      <Field label="Built into this bundle" value={__BUNDLE_VERSION__} mono />
      <Field label="Shell" value={`${hello.shell.version} (build ${hello.shell.build})`} mono />
      <Field label="Update state" value={`${st?.state ?? "unknown"}${st?.lastCheckAt ? ` · checked ${formatRelative(st.lastCheckAt)} ago` : ""}`} />
      {staged && <Field label="Ready to apply" value={`${staged.version}${staged.notes ? ` — ${staged.notes}` : ""}`} mono />}
      {err && <div class="meta error-text">{err}</div>}
      <div class="button-row">
        <button class="text-btn" disabled={!has("updates.check") || !!busy} onClick={() => void app.updates.check()}>{busy === "checking" ? "Checking…" : "Check"}</button>
        <button class="text-btn" disabled={!staged || !!busy} onClick={() => void app.updates.apply()}>{busy === "applying" ? "Applying…" : "Apply"}</button>
        <button class="text-btn danger" disabled={!has("updates.rollback") || !!busy} onClick={() => void app.updates.rollback()}>Rollback</button>
      </div>
    </>
  );
}

function Drafts() {
  const app = useApp();
  const state = app.drafts.loadState.value;
  if (state === "ok") return <div class="meta">Drafts are saved on this iPhone as you type.</div>;
  if (state === "loading") return <div class="meta">Reading saved drafts…</div>;
  return (
    <>
      <div class="meta error-text">Saved drafts could not be read. They are left untouched; new typing is kept in memory until they load. Retry when this iPhone is unlocked.</div>
      <div class="button-row"><button class="text-btn" onClick={() => void app.drafts.load()}>Retry</button></div>
    </>
  );
}

function About() {
  const app = useApp();
  const hello = app.hello;
  return (
    <>
      <Field label="Device" value={`${hello.device.model} · iOS ${hello.device.systemVersion}`} />
      <Field label="Bridge" value={`${app.bridge.kind} · v${hello.bridgeVersion} · ${hello.methods.length} methods`} />
    </>
  );
}

registerSettingsSection({ id: "appearance", title: "Appearance", order: 10, Component: Appearance });
registerSettingsSection({ id: "connection", title: "Connection", order: 20, Component: Connection });
registerSettingsSection({ id: "drafts", title: "Drafts", order: 25, Component: Drafts });
registerSettingsSection({ id: "updates", title: "App updates", order: 30, Component: Updates });
registerSettingsSection({ id: "about", title: "About", order: 90, Component: About });
