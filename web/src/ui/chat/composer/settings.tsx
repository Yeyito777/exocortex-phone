/**
 * Settings → "New chats": the daemon's defaults for new conversations,
 * read-only here (change them from a chat's model inspector or
 * /default-model), PAR-278.
 */
import { formatDefaults } from "../../../state/generation";
import { useApp } from "../../context";
import { Field, registerSettingsSection } from "../../settings/sections";

function NewChatDefaults() {
  const app = useApp();
  const snapshot = app.daemon.defaults.value;
  return <Field label="Daemon default" value={snapshot ? formatDefaults(snapshot) : "Waiting for defaults from the connected daemon."} mono />;
}

registerSettingsSection({ id: "new-chats", title: "New chats", order: 14, Component: NewChatDefaults });
