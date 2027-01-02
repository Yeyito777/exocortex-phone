/**
 * Chat page: header, transcript, composer. A chat's header is its name, and a
 * second line only for trouble that lasts; the other views keep model, live
 * status and context size there.
 */
import { useComputed } from "@preact/signals";
import { useEffect, useLayoutEffect, useState } from "preact/hooks";
import { newDraftId } from "../../state/drafts";
import { useApp } from "../context";
import { TopBar } from "../common/TopBar";
import { formatTokens } from "../format";
import { IconChevronLeft, IconCopy, IconMore, IconNote, IconRefresh, IconStop } from "../icons";
import { closeImageViewer } from "../media/ImageViewer";
import { closeActionSheets, openActionSheet } from "../overlay/overlay";
import { Composer } from "./Composer";
import { discardDraftAction, generationLabel, modelMenuAction, openGenerationSheet } from "./generation";
import { chatMenuActions } from "./menu";
import { ChatOverlays } from "../ops/chat/ChatOverlays";
import { useScratchpadLines } from "../ops/chat/Scratchpad";
import { Transcript } from "./Transcript";
import { FailedSendRow } from "./sent";
import { findInChatAction, transcriptMenuActions } from "./chat-menu";
import { Snackbar } from "../sidebar/Snackbar";
import "./chat.css";

export function ChatScreen() {
  const app = useApp();
  const convId = app.ui.openConvId.value;
  const folderId = app.ui.newChatFolderId.value;
  const draftId = convId ?? newDraftId(folderId);
  // A notification can replace the chat underneath its menu or photo.
  useLayoutEffect(() => () => {
    closeActionSheets();
    closeImageViewer();
  }, [draftId]);
  return (
    <div class="chat-page">
      <ChatHeader key={draftId} convId={convId} />
      <div class="chat-body">
        <ChatOverlays convId={convId} />
        {convId ? <Transcript key={convId} store={app.transcripts.get(convId)} /> : <NewChatEmpty folderId={folderId} />}
        <Snackbar inChat />
      </div>
      <Composer key={draftId} draftId={draftId} convId={convId} />
    </div>
  );
}

function NewChatEmpty({ folderId }: { folderId: string | null }) {
  const app = useApp();
  const folder = folderId ? app.sidebar.folders.value.get(folderId) : null;
  const draftId = newDraftId(folderId);
  const g = app.generation.forDraft(draftId);
  const kept = app.chatRecovery.rows.value.filter(row => row.creation?.draftId === draftId);
  const heading = (
    <div class="new-chat">
      <div class="eyebrow new-chat-eyebrow">New chat{folder ? ` · ${folder.name}` : ""}</div>
      <button class="new-chat-model" onClick={() => openGenerationSheet(app, null, draftId)}>
        {g.unknown ? "Daemon default model" : generationLabel(app, g)}{g.inherited ? "" : " · custom"}
      </button>
    </div>
  );
  return (
    <div class="transcript-wrap">
      {kept.length ? <div class="transcript placed">
        <div class="transcript-content">
          {heading}
          {kept.map(row => <FailedSendRow key={row.id} failed={row} />)}
        </div>
      </div> : heading}
    </div>
  );
}

/** A reconnect this short is nobody's business. */
const TROUBLE_AFTER_MS = 2500;

/** True once `on` has held for `ms`. */
function useLasting(on: boolean, ms: number): boolean {
  const [lasted, setLasted] = useState(false);
  useEffect(() => {
    if (!on) { setLasted(false); return; }
    const timer = setTimeout(() => setLasted(true), ms);
    return () => clearTimeout(timer);
  }, [on, ms]);
  return on && lasted;
}

function ScratchpadButton({ convId }: { convId: string }) {
  const app = useApp();
  if (!useScratchpadLines(convId).length) return null;
  const open = app.scratchpads.isOpen(convId);
  return (
    <button class="icon-btn scratch-btn" data-open={open ? "" : undefined} aria-expanded={open} aria-label="Scratchpad"
      onClick={() => { app.haptic("selection"); app.scratchpads.setOpen(convId, !open); }}><IconNote /></button>
  );
}

function ChatHeader({ convId }: { convId: string | null }) {
  const app = useApp();
  const summary = useComputed(() => convId ? app.sidebar.conversations.value.get(convId) : undefined).value;
  const store = convId ? app.transcripts.peek(convId) : undefined;
  const retrying = useComputed(() => !!store?.current.retry).value;
  const waiting = useComputed(() => !!store?.current.connectionWait).value;
  const ctx = useComputed(() => store?.current.contextTokens).value;
  const goal = useComputed(() => store?.current.goal).value ?? summary?.goal ?? null;
  const conn = app.connection.value;
  const streaming = useComputed(() => app.isStreaming(convId)).value;
  const draftId = convId ?? newDraftId(app.ui.newChatFolderId.value);
  const g = app.generation.resolve(convId, draftId);
  const effort = g.effort;
  const label = generationLabel(app, g, { effort: false });
  // "pending" is the daemon's placeholder while it generates a new chat's title: it shows until the real one lands (TUI c0e3d87f).
  const named = summary?.title?.trim();
  const title = convId ? (named || (streaming || summary?.title === "" ? "" : "Untitled")) : "New chat";

  const chat = useComputed(() => !!convId && app.viewOf(convId) === "chat").value;
  const offline = useLasting(!conn.connected, TROUBLE_AFTER_MS);
  const elsewhere = useComputed(() => {
    const own = convId ? app.sidebar.conversations.value.get(convId) : undefined;
    return app.sidebar.totals.value.messages - (own?.unread && !own.notificationsMuted ? Math.max(1, own.unreadCount ?? 1) : 0) > 0;
  }).value;
  let subtitle = chat ? "" : generationLabel(app, g);
  let dot: "accent" | "warning" | "error" | null = null;
  if (!conn.connected && (!chat || offline)) { subtitle = conn.label; dot = conn.phase === "failed" ? "error" : "warning"; }
  else if (store?.loadError.value) { subtitle = "Couldn't load · Retry in menu"; dot = "error"; }
  else if (chat) { if (summary?.providerWaiting || waiting) { subtitle = "Waiting for the network"; dot = "warning"; } }
  else if (retrying) { subtitle = `Retrying · ${label}`; dot = "warning"; }
  else if (summary?.providerWaiting || waiting) { subtitle = `Waiting · ${label}`; dot = "warning"; }
  else if (streaming) { subtitle = `Working · ${label}`; dot = "accent"; }
  else if (store?.loading.value) { subtitle = "Syncing…"; dot = "accent"; }
  if (!chat && goal && goal.status !== "complete" && dot !== "error" && conn.connected) subtitle += ` · goal ${goal.status}`;

  const menu = () => {
    if (!convId) {
      openActionSheet({ title: "New chat", actions: [modelMenuAction(app, null, draftId), discardDraftAction(app, draftId)] });
      return;
    }
    openActionSheet({
      title: summary?.title || "Conversation",
      message: [`${label}${effort ? ` · ${effort}` : ""}`, ctx != null ? `${ctx.toLocaleString("en-US")} context tokens` : null].filter(Boolean).join(" · "),
      actions: [
        // Frequent first: stop, model, find, the feature panels; then reload, export, copy, discard.
        ...(streaming ? [{ label: "Stop", icon: <IconStop />, run: app.turns.stopFromMenu(convId) }] : []),
        modelMenuAction(app, convId, draftId),
        ...findInChatAction(app, convId),
        ...chatMenuActions(app, convId),
        { label: "Reload conversation", icon: <IconRefresh />, run: () => void app.requestLoad(convId) },
        ...transcriptMenuActions(app, convId),
        { label: "Copy conversation id", detail: convId, icon: <IconCopy />, run: () => app.copy(convId) },
        discardDraftAction(app, draftId),
      ],
    });
  };

  return (
    <TopBar
      left={<button class="icon-btn" aria-label={elsewhere ? "Back to chats, unread messages there" : "Back to chats"} onClick={() => app.setPage("sidebar")}><IconChevronLeft />{elsewhere && <span class="back-dot" />}</button>}
      center={
        <button class="chat-title" aria-label={[title, subtitle].filter(Boolean).join(", ")} onClick={() => openGenerationSheet(app, convId, draftId)}>
          <span class="chat-title-text">{title}</span>
          {subtitle && <span class="chat-subtitle">
            {dot && <span class={`sub-dot ${dot}`} />}
            <span class="chat-subtitle-text">{subtitle}</span>
            {!chat && ctx != null && conn.connected && !streaming && <span class="chat-ctx">· {formatTokens(ctx)} ctx</span>}
          </span>}
        </button>
      }
      right={<>{chat && <ScratchpadButton convId={convId!} />}<button class="icon-btn" aria-label="Conversation menu" onClick={menu}><IconMore /></button></>}
    />
  );
}
