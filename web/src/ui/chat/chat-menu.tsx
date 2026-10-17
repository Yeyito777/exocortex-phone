/**
 * Transcript entries of the conversation menu (header ⋯): Find in chat,
 * Export loaded transcript, Copy conversation link (PAR-331, PAR-333, PAR-334).
 */
import type { App } from "../../state/app";
import type { SheetAction } from "../overlay/overlay";
import { IconCopy, IconSearch } from "../icons";
import { openReader } from "../reader/Reader";
import { IconExport } from "../reader/icons";
import { isHiddenMsg } from "./messages";
import { exportTranscript } from "./plaintext";
import { openFindInChat } from "./search";

export function transcriptMenuActions(app: App, convId: string): SheetAction[] {
  const store = app.transcripts.peek(convId);
  const draft = convId.startsWith("pending:");
  return [
    ...(store ? [{ label: "Find in chat", icon: <IconSearch />, run: () => openFindInChat(app, store) }] : []),
    ...(store ? [{
      label: "Export loaded transcript", icon: <IconExport />, run: () => {
        // Built after the menu closes (one idle slice), then opened in the shareable reader.
        setTimeout(() => {
          const s = store.current;
          const text = exportTranscript([...s.messages, ...s.tail].filter((m) => !isHiddenMsg(m)), {
            tools: app.daemon.tools.peek(), styles: app.daemon.externalStyles.peek(), outputs: store.toolOutputs.peek(), withOutputs: true,
          });
          openReader({ title: "Loaded transcript", text: text || "(nothing loaded)" });
        }, 250);
      },
    }] : []),
    { label: "Copy conversation link", icon: <IconCopy />, disabled: draft, run: () => app.copy(`exocortex://conversation/${convId}`) },
  ];
}
