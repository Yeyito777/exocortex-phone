/** "Moved to trash · Undo" snackbar (PAR-079), above the bottom safe area on every page. */
import { useApp } from "../context";
import "./snackbar.css";

export function Snackbar() {
  const app = useApp();
  const s = app.sidebarActions.snackbar.value;
  if (!s) return null;
  return (
    <div class="snackbar" key={s.id} role="status" aria-live="polite">
      <span class="snackbar-text">{s.text}</span>
      {s.action && (
        <button
          class="snackbar-action"
          onClick={() => { const a = s.action!; app.sidebarActions.dismissSnackbar(); app.haptic("light"); a.run(); }}
        >
          {s.action.label}
        </button>
      )}
    </div>
  );
}
