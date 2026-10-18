/**
 * "Moved to trash · Undo" snackbar (PAR-079) on every page: above the bottom
 * safe area (Root), or above the composer in a chat (ChatScreen), never over it.
 */
import { useApp } from "../context";
import "./snackbar.css";

export function Snackbar({ inChat = false }: { inChat?: boolean }) {
  const app = useApp();
  const s = app.sidebarActions.snackbar.value;
  if (!s || (app.ui.page.value === "chat") !== inChat) return null;
  return (
    <div class={`snackbar${inChat ? " in-chat" : ""}`} key={s.id} role="status" aria-live="polite">
      <span class="snackbar-text">{s.text}</span>
      {s.action && (
        <button
          class="btn plain snackbar-action"
          onClick={() => { const a = s.action!; app.sidebarActions.dismissSnackbar(); app.haptic("light"); a.run(); }}
        >
          {s.action.label}
        </button>
      )}
    </div>
  );
}
