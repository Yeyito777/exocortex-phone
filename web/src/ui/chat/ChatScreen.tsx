/** Chat page: header (title, model/effort, live status), transcript, composer. */
import { newDraftId } from "../../state/drafts";
import { useApp } from "../context";
import { TopBar } from "../common/TopBar";
import { formatTokens } from "../format";
import { IconChevronLeft, IconCopy, IconMore, IconRefresh, IconStop } from "../icons";
import { openActionSheet } from "../overlay/overlay";
import { Composer } from "./Composer";
import { Transcript } from "./Transcript";
import { openEditPicker } from "../turns/RewindSheet";
import { IconBackground, IconPencil } from "../media/icons";
import "./chat.css";

export function ChatScreen() {
  const app = useApp();
  const convId = app.ui.openConvId.value;
  const folderId = app.ui.newChatFolderId.value;
  const draftId = convId ?? newDraftId(folderId);
  return (
    <div class="chat-page">
      <ChatHeader convId={convId} />
      {convId ? <Transcript key={convId} store={app.transcripts.get(convId)} /> : <NewChatEmpty folderId={folderId} />}
      <Composer key={draftId} draftId={draftId} convId={convId} />
    </div>
  );
}

function NewChatEmpty({ folderId }: { folderId: string | null }) {
  const app = useApp();
  const folder = folderId ? app.sidebar.folders.value.get(folderId) : null;
  const pick = app.ui.newChatModel.value;
  const d = pick ? { fastMode: false, effort: "default", ...pick } : app.daemon.defaults.value?.defaults;
  return (
    <div class="transcript-wrap">
      <div class="new-chat">
        <div class="eyebrow new-chat-eyebrow">New chat{folder ? ` · ${folder.name}` : ""}</div>
        <div class="new-chat-model">{d ? `${app.daemon.modelLabel(d.provider, d.model)} · ${d.effort}${d.fastMode ? " · fast" : ""}` : "Daemon default model"}</div>
      </div>
    </div>
  );
}

function ChatHeader({ convId }: { convId: string | null }) {
  const app = useApp();
  const summary = convId ? app.sidebar.conversations.value.get(convId) : undefined;
  const store = convId ? app.transcripts.peek(convId) : undefined;
  const state = store?.state.value;
  const status = app.client.status.value;
  const streaming = app.isStreaming(convId);
  const d = app.ui.newChatModel.value ?? app.daemon.defaults.value?.defaults;
  const provider = summary?.provider ?? state?.provider ?? d?.provider;
  const model = summary?.model ?? state?.model ?? d?.model;
  const effort = summary?.effort ?? state?.effort ?? d?.effort;
  const label = app.daemon.modelLabel(provider, model);
  const title = convId ? (summary?.title?.trim() || (streaming ? "New chat…" : "Untitled")) : "New chat";

  let subtitle = `${label}${effort ? ` · ${effort}` : ""}`;
  let dot: "accent" | "warning" | "error" | null = null;
  if (status !== "ready") { subtitle = status === "handshaking" ? "Syncing…" : "Connecting…"; dot = "warning"; }
  else if (store?.loadError.value) { subtitle = "Couldn't load · Retry in menu"; dot = "error"; }
  else if (state?.retry) { subtitle = `Retrying · ${label}`; dot = "warning"; }
  else if (summary?.providerWaiting || state?.connectionWait) { subtitle = `Waiting · ${label}`; dot = "warning"; }
  else if (streaming) { subtitle = `Working · ${label}${effort ? ` · ${effort}` : ""}`; dot = "accent"; }
  else if (store?.loading.value && !state?.loaded) { subtitle = "Syncing…"; dot = "accent"; }
  const ctx = state?.contextTokens;
  const goal = state?.goal ?? summary?.goal ?? null;
  if (goal && goal.status !== "complete" && dot !== "error" && status === "ready") subtitle += ` · goal ${goal.status}`;

  const menu = () => {
    if (!convId) return;
    openActionSheet({
      title: summary?.title || "Conversation",
      message: [`${label}${effort ? ` · ${effort}` : ""}`, ctx != null ? `${ctx.toLocaleString("en-US")} context tokens` : null].filter(Boolean).join(" · "),
      actions: [
        ...(streaming ? [{ label: "Stop", icon: <IconStop />, run: () => app.abort(convId) }] : []),
        ...(streaming && app.turns.toolRunning(convId) ? [{ label: "Move tool to background", icon: <IconBackground />, run: () => app.turns.backgroundTool(convId) }] : []),
        { label: "Edit…", detail: "Rewind a sent message or edit the queue", icon: <IconPencil />, run: () => openEditPicker(app, convId) },
        { label: "Reload conversation", icon: <IconRefresh />, run: () => app.requestLoad(convId) },
        { label: "Copy conversation link", icon: <IconCopy />, run: () => app.copy(`exocortex://conversation/${convId}`) },
        { label: "Copy conversation id", icon: <IconCopy />, run: () => app.copy(convId) },
      ],
    });
  };

  return (
    <TopBar
      page={2}
      left={<button class="icon-btn" aria-label="Back to chats" onClick={() => app.setPage("sidebar")}><IconChevronLeft /></button>}
      center={
        <button class="chat-title" onClick={menu}>
          <span class="chat-title-text">{title}</span>
          <span class="chat-subtitle">
            {dot && <span class={`sub-dot ${dot}`} />}
            <span class="chat-subtitle-text">{subtitle}</span>
            {ctx != null && status === "ready" && !streaming && <span class="chat-ctx">· {formatTokens(ctx)} ctx</span>}
          </span>
        </button>
      }
      right={convId ? <button class="icon-btn" aria-label="Conversation menu" onClick={menu}><IconMore /></button> : <span style={{ width: "44px" }} />}
    />
  );
}
