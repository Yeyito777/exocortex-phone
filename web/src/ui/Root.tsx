import { useApp } from "./context";
import { Pager } from "./Pager";
import { Sidebar } from "./sidebar/Sidebar";
import { ChatScreen } from "./chat/ChatScreen";
import { SettingsPage } from "./settings/Settings";
import { OverlayHost } from "./overlay/overlay";
import { Snackbar } from "./sidebar/Snackbar";
import { ImageViewerHost } from "./media/ImageViewer";
import { IconDownload } from "./icons";
import "./ops";
import { TextSizeController } from "./a11y/textsize";
import "./root.css";

export function Root() {
  return (
    <>
      <TextSizeController />
      <Pager>
        {[<SettingsPage />, <Sidebar />, <ChatScreen />]}
      </Pager>
      <UpdateChip />
      <Toasts />
      <Snackbar />
      <OverlayHost />
      <ImageViewerHost />
    </>
  );
}

function UpdateChip() {
  const app = useApp();
  if (!app.updates.chipVisible.value) return null;
  const staged = app.updates.staged.value!;
  return (
    <button class="update-chip" onClick={() => { app.haptic("light"); void app.updates.apply(); }} aria-label={`Update ready: ${staged.version}. Tap to apply.`}>
      <IconDownload />
      <span>Update ready</span>
    </button>
  );
}

function Toasts() {
  const app = useApp();
  const toasts = app.ui.toasts.value;
  return (
    <div class="toasts" aria-live="polite">
      {toasts.map((t) => <div key={t.id} class={`toast ${t.level}`}>{t.text}</div>)}
    </div>
  );
}
