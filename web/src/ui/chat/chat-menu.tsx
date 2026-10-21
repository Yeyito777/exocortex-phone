/**
 * Transcript entries of the conversation menu (header ⋯): Find in chat,
 * Export loaded transcript, Copy conversation link (PAR-331, PAR-333, PAR-334).
 * Find in chat (./search.tsx) is a lazy chunk.
 */
import type { App } from "../../state/app";
import type { SheetAction } from "../overlay/overlay";
import { IconChecklist, IconCopy, IconExport, IconSearch } from "../icons";
import { openReader } from "../reader";
import { isHiddenMsg } from "./messages";
import { exportTranscript } from "./plaintext";
import { lazy, openLazy } from "../lazy";

const findInChat = lazy(() => import("./search"));

export function findInChatAction(app: App, convId: string): SheetAction[] {
  const store = app.transcripts.peek(convId);
  return store ? [{ label: "Find in chat", icon: <IconSearch />, run: () => openLazy(findInChat, (m) => m.openFindInChat(app, store)) }] : [];
}

export function transcriptMenuActions(app: App, convId: string): SheetAction[] {
  const store = app.transcripts.peek(convId);
  const draft = convId.startsWith("pending:");
  return [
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
    {
      label: app.settings.value.peek().showTurnWork ? "Fold finished work" : "Show all work",
      detail: app.settings.value.peek().showTurnWork ? "Replies only; tap a row to open one" : "Every tool call and notification",
      icon: <IconChecklist />,
      run: () => app.settings.update({ showTurnWork: !app.settings.value.peek().showTurnWork }),
    },
    { label: "Copy conversation link", detail: "exocortex://conversation/…", icon: <IconCopy />, disabled: draft, run: () => app.copy(`exocortex://conversation/${convId}`) },
  ];
}
