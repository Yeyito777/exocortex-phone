/**
 * Command results for a new chat, which has no transcript to hold them yet
 * (PAR-206): selectable cards above the composer; long ones open the reader.
 */
import { useApp } from "../../context";
import { IconClose, IconCopy } from "../../icons";
import { openReader } from "../../reader";

export function DraftNotices({ draftId }: { draftId: string }) {
  const app = useApp();
  const list = app.composer.notices.value.get(draftId);
  if (!list?.length) return null;
  return (
    <div class="draft-notices">
      {list.map((n) => (
        <div class={`draft-notice ${n.level}`} key={n.id}>
          <div class="draft-notice-text" onClick={() => { if (n.text.split("\n").length > 6) openReader({ title: "Result", text: n.text }); }}>{n.text}</div>
          <button aria-label="Copy" onClick={() => app.copy(n.text)}><IconCopy /></button>
          <button aria-label="Dismiss" onClick={() => app.composer.dismissNotice(draftId, n.id)}><IconClose /></button>
        </div>
      ))}
    </div>
  );
}
