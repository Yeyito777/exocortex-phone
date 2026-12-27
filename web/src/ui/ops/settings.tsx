/**
 * Settings sections owned by the ops features: usage limits (5), notifications
 * (16), connection card + SSH + security (20), local storage + draft state
 * (25), app updates (30), privacy & diagnostics (80) and about (90).
 */
import { useEffect, useState } from "preact/hooks";
import { actionVoiceRow, type ActionVoiceRecording, type ActionVoiceRow } from "../../state/ops/action-voice";
import { DENIED_MESSAGE } from "../../state/ops/notify";
import { useApp } from "../context";
import { badgeCount } from "../format";
import { IconCopy } from "../icons";
import { confirmAction } from "../overlay/overlay";
import { Field, registerSettingsSection, SwitchRow, Toggle } from "../settings/sections";
import { shareText } from "../reader";
import { NavRow } from "./common";
import { formatAgo, useMinuteTick } from "../time";
import { confirmRollback, openDiagnostics, openUpdateHistory } from "./open";
import { UsageLimits } from "./usage/Usage";

const SSH_USER = "yeyito";
const SSH_PORT = 22;
const DAEMON_TARGET = "127.0.0.1:46281";

function UsageSection() {
  return <UsageLimits />;
}

function NotificationsSection() {
  const app = useApp();
  const n = app.ops.notify;
  const on = app.settings.value.value.notifyOnComplete;
  const auth = n.authorization.value;
  const error = n.error.value ?? (on && auth === "denied" ? DENIED_MESSAGE : null);
  const token = n.pushToken.value;
  const pushErr = n.pushError.value;
  return (
    <>
      <SwitchRow
        label="Completion notifications"
        detail="When any chat finishes and it isn't on screen"
        on={on}
        onToggle={() => { app.haptic("selection"); void n.setEnabled(!on); }}
      />
      {error && <div class="meta error-text ops-settings-note">{error}</div>}
      <div class="meta ops-settings-note">
        Delivered while the app holds its live SSH connection: in the foreground, and for a short grace period after you leave it with a turn running. iOS suspends the connection after that; remote push delivery needs a relay on whale that does not exist yet.
      </div>
      {app.bridge.has("push.register") && (token || pushErr) && (
        <Field label={`Push token${token ? ` (${token.environment})` : ""}`} value={token ? token.token : `Unavailable: ${pushErr}`} mono copy={!!token} />
      )}
    </>
  );
}

function ConnectionSection() {
  const app = useApp();
  useMinuteTick();
  const ssh = app.ssh.value;
  const { connected, label, error: err } = app.connection.value;
  const host = ssh?.host && ssh.host !== "fake" ? ssh.host.replace(/:\d+$/, "") : "yeyito.dev";
  const latency = app.client.latencyMs.value;
  const id = app.identity.value;
  return (
    <>
      <div class={`conn-card${connected ? " ok" : ""}`} role="status" aria-label={`${label}. ${err ?? `${host} · secure SSH`}`}>
        <span class="conn-dot" />
        <span class="conn-text">
          <span class="conn-label">{label}</span>
          <span class={`conn-sub${err ? " error-text" : ""}`}>{err ?? `${host} · secure SSH`}</span>
        </span>
        {connected && latency != null && <span class="meta">{latency} ms</span>}
      </div>
      {!connected && <button class="ops-row-btn" onClick={() => app.reconnect()}>Reconnect</button>}
      {ssh?.connectedAt && connected && <Field label="SSH session" value={`up since ${new Date(ssh.connectedAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })} (${formatAgo(ssh.connectedAt)})`} />}
      <NavRow label="Connection diagnostics" detail={`${app.ops.diagnostics.sshDrops.value} SSH drop${app.ops.diagnostics.sshDrops.value === 1 ? "" : "s"} · ${Math.max(0, app.client.connections.value - 1)} daemon reconnects since launch`} onClick={openDiagnostics} />

      <div class="ops-subhead eyebrow">SSH</div>
      <Field label="Account" value={`${SSH_USER}@${host}`} mono />
      <Field label="Port" value={String(SSH_PORT)} mono />
      <Field label="Forward target" value={DAEMON_TARGET} mono />
      <Field label="Channel" value="direct-tcpip" mono />

      <div class="ops-subhead eyebrow">Security</div>
      <Field label="Host verification" value={`Pinned Ed25519 key${ssh?.hostKeyFingerprint ? ` · ${ssh.hostKeyFingerprint}` : ""}`} />
      <Field label="Device identity" value={`Keychain-backed${id ? ` · ${id.fingerprint}` : ""}`} />
      {id?.publicKey.startsWith("ssh-ed25519 ") && (
        <>
          <button class="ops-row-btn" onClick={() => app.copy(id.publicKey)}>
            <IconCopy /> Copy this iPhone’s public key
          </button>
          <button class="ops-row-btn" onClick={() => shareText(app, id.publicKey)}>Share public key</button>
        </>
      )}
      <div class="meta ops-settings-note">Exocortex is reachable only through the authenticated SSH tunnel. The forwarded bridge remains bound to loopback on the computer.</div>
    </>
  );
}

/** Action Button recordings not delivered yet; nothing on a shell without them, or with none. */
function ActionVoiceRecordings() {
  const app = useApp();
  const [recordings, setRecordings] = useState<ActionVoiceRecording[]>([]);
  const supported = app.bridge.has("actionVoice.list");
  useEffect(() => {
    if (!supported) return;
    const load = () => void app.bridge.call("actionVoice.list").then((r) => setRecordings(r.recordings), () => {});
    load();
    const offChanged = app.bridge.on("actionVoice.changed", load);
    const offState = app.bridge.on("app.state", (e) => { if (e.state === "active") load(); });
    return () => { offChanged(); offState(); };
  }, [supported]);
  const discard = ({ recordingId, delivered }: ActionVoiceRow) => confirmAction({
    title: "Delete this recording?",
    ...(!delivered && { message: "It may already have been sent." }),
    confirm: "Discard",
    run: async () => {
      try {
        await app.bridge.call("actionVoice.discard", { recordingId });
      } catch {
        app.ui.toast(delivered ? "Message delivered. Could not remove the recording." : "Could not confirm discard.");
      }
    },
  });
  const retry = (recordingId: string) => {
    void app.bridge.call("actionVoice.retry", { recordingId }).catch(() => app.ui.toast("Could not retry recording."));
  };
  return (
    <>
      {recordings.map(actionVoiceRow).map((r) => (
        <div class="action-voice-row" key={r.recordingId}>
          <div class="action-voice-title">Action Button voice · {r.title}</div>
          <div class={`meta${r.stopped ? " error-text" : ""}`}>{r.status}</div>
          <div class="action-voice-actions">
            {r.canRetry && <button class="ops-row-btn" onClick={() => retry(r.recordingId)}>Retry</button>}
            <button class="ops-row-btn" onClick={() => discard(r)}>Discard</button>
          </div>
        </div>
      ))}
    </>
  );
}

function StorageSection() {
  const app = useApp();
  const clear = () => confirmAction({
    title: "Clear cached chats?",
    message: "Chat snapshots are downloaded again when opened. Drafts and failed recordings stay on this iPhone.",
    confirm: "Clear cached chats",
    run: async () => {
      try {
        await app.transcripts.clearCache();
      } catch {
        app.ui.toast("Could not clear cached chats.", "warning");
        return;
      }
      app.haptic("light");
      app.ui.toast("Cached chats cleared");
    },
  });
  const drafts = app.draftStorageState;
  return (
    <>
      <div class="ops-settings-note">Drafts and failed recordings are protected on this iPhone. Clearing chat snapshots does not erase them.</div>
      <ActionVoiceRecordings />
      {drafts === "loading" && <div class="meta ops-settings-note">Reading saved drafts…</div>}
      {drafts === "failed" && (
        <>
          <div class="meta error-text ops-settings-note">Saved drafts could not be read. They are left untouched; new typing is kept in memory until they load. Retry when this iPhone is unlocked.</div>
          <button class="ops-row-btn" onClick={() => void app.loadDraftStorage()}>Retry protected draft storage</button>
        </>
      )}
      <button class="ops-row-btn" onClick={clear}>Clear cached chats</button>
    </>
  );
}

function UpdatesSection() {
  const app = useApp();
  const hello = app.hello;
  const st = app.updates.status.value;
  const staged = app.updates.staged.value;
  const busy = app.updates.busy.value;
  const err = app.updates.error.value ?? st?.lastError;
  const has = (m: string) => app.bridge.has(m);
  useMinuteTick();
  return (
    <>
      <Field label="Bundle" value={`${st?.current.version ?? hello.bundle.version} (${st?.current.source ?? hello.bundle.source})`} mono />
      <Field label="Update state" value={`${st?.state ?? "unknown"}${st?.lastCheckAt ? ` · checked ${formatAgo(st.lastCheckAt)}` : ""}`} />
      {staged && <Field label="Ready to apply" value={`${staged.version}${staged.notes ? ` — ${staged.notes}` : ""}`} mono />}
      {err && <div class="meta error-text">{err}</div>}
      <div class="btn-row wrap button-row">
        <button class="btn secondary" disabled={!has("updates.check") || !!busy} onClick={() => { app.haptic("light"); void app.updates.check(); }}>{busy === "checking" ? "Checking…" : "Check now"}</button>
        <button class="btn secondary" disabled={!staged || !!busy} onClick={() => void app.updates.apply()}>{busy === "applying" ? "Applying…" : "Apply"}</button>
        <button class="btn destructive" disabled={!has("updates.rollback") || !!busy} onClick={() => confirmRollback(app)}>Rollback</button>
      </div>
      <NavRow label="Update history" detail="Bundles, boots and release notes" onClick={openUpdateHistory} />
    </>
  );
}

function PrivacySection() {
  const app = useApp();
  const errors = app.ops.diagnostics.log.value.filter((l) => l.level === "error").length;
  return (
    <>
      <Toggle label="Hide sensitive info" detail="Censor emails in Accounts and usage" k="hideSensitiveInfo" />
      <NavRow label="Diagnostics" detail="Connection, recent errors, update-server reports" badge={errors ? <span class="ops-badge">{badgeCount(errors)}</span> : undefined} onClick={openDiagnostics} />
    </>
  );
}

function AboutSection() {
  const app = useApp();
  const h = app.hello;
  return (
    <>
      <Field label="Shell" value={`${h.shell.version} (build ${h.shell.build})`} mono />
      <Field label="Bundle" value={`${h.bundle.version} · ${h.bundle.source}${h.bundle.firstBoot ? " · first boot" : ""}`} mono />
      <Field label="Built into this bundle" value={__BUNDLE_VERSION__} mono />
      <Field label="Device" value={`${h.device.name ? `${h.device.name} · ` : ""}${h.device.model} · iOS ${h.device.systemVersion}`} />
      <Field label="Bridge" value={`${app.bridge.kind} · v${h.bridgeVersion} · ${h.methods.length} methods`} />
      <div class="meta ops-settings-note">Exocortex for iPhone. The interface updates itself from whale; the native shell only changes when it is reinstalled from the Mac.</div>
    </>
  );
}

registerSettingsSection({ id: "usage", title: "Usage limits", order: 5, Component: UsageSection });
registerSettingsSection({ id: "notifications", title: "Notifications", order: 16, Component: NotificationsSection });
registerSettingsSection({ id: "connection", title: "Connection", order: 20, Component: ConnectionSection });
// Draft-storage state is shown here (PAR-326).
registerSettingsSection({ id: "storage", title: "Local storage", order: 25, Component: StorageSection });
registerSettingsSection({ id: "updates", title: "App updates", order: 30, Component: UpdatesSection });
registerSettingsSection({ id: "privacy", title: "Privacy & diagnostics", order: 80, Component: PrivacySection });
registerSettingsSection({ id: "about", title: "About", order: 90, Component: AboutSection });
