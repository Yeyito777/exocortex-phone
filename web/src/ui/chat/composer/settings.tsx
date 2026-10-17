/**
 * Settings → "New chats & drafts": the daemon's new-chat defaults (read-only
 * here; change them from a chat's model inspector) and the protected draft
 * storage status with Retry (PAR-188, 278).
 */
import { formatDefaults } from "../../../state/generation";
import { useApp } from "../../context";
import { registerSettingsSection } from "../../settings/sections";

function ComposerSettings() {
  const app = useApp();
  const snapshot = app.daemon.defaults.value;
  const error = app.drafts.loadError.value;
  return (
    <>
      <div class="field">
        <div class="field-label eyebrow">Daemon default for new chats</div>
        <div class="field-value mono selectable"><span style={{ whiteSpace: "pre-wrap" }}>{snapshot ? formatDefaults(snapshot) : "Waiting for defaults from the connected daemon."}</span></div>
      </div>
      <div class="field">
        <div class="field-label eyebrow">Drafts</div>
        <div class="field-value selectable"><span>{error ?? "Saved on this iPhone; unsent text survives restarts and updates."}</span></div>
      </div>
      {error && (
        <div class="button-row">
          <button class="text-btn" onClick={() => { app.haptic("light"); void app.drafts.load(); }}>Retry</button>
        </div>
      )}
    </>
  );
}

registerSettingsSection({ id: "composer", title: "New chats & drafts", order: 25, Component: ComposerSettings });
