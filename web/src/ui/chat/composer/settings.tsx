/**
 * Settings → "New chats": the daemon's defaults for new conversations,
 * read-only here (change them from a chat's model inspector or
 * /default-model), PAR-278.
 */
import { formatDefaults } from "../../../state/generation";
import { useApp } from "../../context";
import { registerSettingsSection } from "../../settings/sections";

function NewChatDefaults() {
  const app = useApp();
  const snapshot = app.daemon.defaults.value;
  return (
    <div class="field">
      <div class="field-label eyebrow">Daemon default</div>
      <div class="field-value mono selectable">
        <span style={{ whiteSpace: "pre-wrap" }}>{snapshot ? formatDefaults(snapshot) : "Waiting for defaults from the connected daemon."}</span>
      </div>
    </div>
  );
}

registerSettingsSection({ id: "new-chats", title: "New chats", order: 24, Component: NewChatDefaults });
