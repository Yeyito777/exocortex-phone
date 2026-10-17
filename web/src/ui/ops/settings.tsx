/**
 * Settings sections owned by the ops features: usage limits (5), notifications
 * (15), connection card + SSH + security (20, replaces the built-in), local
 * storage + draft state (25, replaces "drafts"), app updates (30, replaces), privacy & diagnostics (80) and
 * about (90, replaces).
 */
import { DENIED_MESSAGE } from "../../state/ops/notify";
import { useApp } from "../context";
import { IconCopy } from "../icons";
import { confirmAction } from "../overlay/overlay";
import { Field, registerSettingsSection } from "../settings/sections";
import { ago, NavRow, SwitchRow, useTicker } from "./common";
import { openDiagnostics } from "./diagnostics/Diagnostics";
import { confirmRollback, openUpdateHistory } from "./updates/UpdateHistory";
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

function connectionLabel(app: ReturnType<typeof useApp>): { connected: boolean; label: string } {
  const status = app.client.status.value;
  const ssh = app.ssh.value;
  if (status === "ready") return { connected: true, label: "Connected" };
  if (status === "handshaking") return { connected: false, label: "Syncing" };
  if (ssh?.state === "connected" || status === "connecting") return { connected: false, label: "Connecting" };
  if (ssh?.state === "waiting") return { connected: false, label: "Waiting to reconnect" };
  if (ssh?.state === "failed") return { connected: false, label: "Connection failed" };
  if (ssh?.state === "connecting") return { connected: false, label: "Connecting" };
  return { connected: false, label: "Offline" };
}

function ConnectionSection() {
  const app = useApp();
  useTicker(5_000);
  const ssh = app.ssh.value;
  const { connected, label } = connectionLabel(app);
  const err = connected ? null : app.client.lastError.value ?? ssh?.error ?? null;
  const host = ssh?.host && ssh.host !== "fake" ? ssh.host.replace(/:\d+$/, "") : "yeyito.dev";
  const latency = app.client.latencyMs.value;
  const id = app.identity.value;
  const reconnect = () => {
    app.haptic("light");
    void app.bridge.call("ssh.connect").catch(() => {});
    app.client.reconnect("reconnect requested");
  };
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
      {!connected && <button class="ops-row-btn" onClick={reconnect}>Reconnect</button>}
      {ssh?.connectedAt && connected && <Field label="SSH session" value={`up since ${new Date(ssh.connectedAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })} (${ago(ssh.connectedAt)})`} />}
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
          <button class="ops-row-btn" onClick={() => { app.bridge.send("clipboard.writeText", { text: id.publicKey }); app.haptic("selection"); app.ui.toast("Public key copied"); }}>
            <IconCopy /> Copy this iPhone’s public key
          </button>
          <button class="ops-row-btn" onClick={() => void app.bridge.call("share.present", { text: id.publicKey }).catch(() => {})}>Share public key</button>
        </>
      )}
      <div class="meta ops-settings-note">Exocortex is reachable only through the authenticated SSH tunnel. The forwarded bridge remains bound to loopback on the computer.</div>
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
      await app.bridge.call("storage.removePrefix", { prefix: "cache/conv/" }).catch(() => {});
      await app.persist.remove("cache/convIndex");
      app.haptic("light");
      app.ui.toast("Cached chats cleared");
    },
  });
  const drafts = app.drafts.loadState.value;
  return (
    <>
      <div class="ops-settings-note">Drafts and failed recordings are protected on this iPhone. Clearing chat snapshots does not erase them.</div>
      {drafts === "loading" && <div class="meta ops-settings-note">Reading saved drafts…</div>}
      {drafts === "failed" && (
        <>
          <div class="meta error-text ops-settings-note">Saved drafts could not be read. They are left untouched; new typing is kept in memory until they load. Retry when this iPhone is unlocked.</div>
          <button class="ops-row-btn" onClick={() => void app.drafts.load()}>Retry protected draft storage</button>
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
  useTicker(30_000);
  return (
    <>
      <Field label="Bundle" value={`${st?.current.version ?? hello.bundle.version} (${st?.current.source ?? hello.bundle.source})`} mono />
      <Field label="Update state" value={`${st?.state ?? "unknown"}${st?.lastCheckAt ? ` · checked ${ago(st.lastCheckAt)}` : ""}`} />
      {staged && <Field label="Ready to apply" value={`${staged.version}${staged.notes ? ` — ${staged.notes}` : ""}`} mono />}
      {err && <div class="meta error-text">{err}</div>}
      <div class="button-row">
        <button class="text-btn" disabled={!has("updates.check") || !!busy} onClick={() => { app.haptic("light"); void app.updates.check(); }}>{busy === "checking" ? "Checking…" : "Check now"}</button>
        <button class="text-btn" disabled={!staged || !!busy} onClick={() => void app.updates.apply()}>{busy === "applying" ? "Applying…" : "Apply"}</button>
        <button class="text-btn danger" disabled={!has("updates.rollback") || !!busy} onClick={() => confirmRollback(app)}>Rollback</button>
      </div>
      <NavRow label="Update history" detail="Bundles, boots and release notes" onClick={openUpdateHistory} />
    </>
  );
}

function PrivacySection() {
  const app = useApp();
  const s = app.settings.value.value;
  const errors = app.ops.diagnostics.log.value.filter((l) => l.level === "error").length;
  return (
    <>
      <SwitchRow label="Hide sensitive info" detail="Censor emails in Accounts and usage" on={s.hideSensitiveInfo} onToggle={() => { app.haptic("selection"); app.settings.update({ hideSensitiveInfo: !s.hideSensitiveInfo }); }} />
      <NavRow label="Diagnostics" detail="Connection, recent errors, update-server reports" badge={errors ? <span class="ops-badge">{errors > 99 ? "99+" : errors}</span> : undefined} onClick={openDiagnostics} />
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
registerSettingsSection({ id: "notifications", title: "Notifications", order: 15, Component: NotificationsSection });
registerSettingsSection({ id: "connection", title: "Connection", order: 20, Component: ConnectionSection });
// Replaces the built-in "drafts" section (its draft-storage state is shown here, PAR-326).
registerSettingsSection({ id: "drafts", title: "Local storage", order: 25, Component: StorageSection });
registerSettingsSection({ id: "updates", title: "App updates", order: 30, Component: UpdatesSection });
registerSettingsSection({ id: "privacy", title: "Privacy & diagnostics", order: 80, Component: PrivacySection });
registerSettingsSection({ id: "about", title: "About", order: 90, Component: AboutSection });
