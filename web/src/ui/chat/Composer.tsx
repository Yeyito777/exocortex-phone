/**
 * Composer: auto-growing textarea (1–6 lines, then scrolls), send / queue /
 * stop. The textarea is uncontrolled: its value is never echoed back while
 * typing (keeps IME composition, caret and undo); programmatic changes (clear
 * after send, restore after failure) are written only when they differ.
 */
import { useEffect, useRef, useState } from "preact/hooks";
import { listCommands, suggestCommands, type SlashCommand } from "../../commands/registry";
import { useApp } from "../context";
import { IconArrowUp, IconBolt, IconClock, IconQueue, IconStop } from "../icons";
import { openActionSheet } from "../overlay/overlay";
import { AttachButton, AttachmentTray, ComposerNotice, MicButton, onComposerPaste, useTranscriptFocus, VoiceStrip } from "../media/ComposerMedia";

export function Composer({ draftId, convId }: { draftId: string; convId: string | null }) {
  const app = useApp();
  const ta = useRef<HTMLTextAreaElement>(null);
  const grow = useRef<HTMLDivElement>(null);
  const draft = app.drafts.signalFor(draftId);
  const [hasText, setHasText] = useState(() => draft.peek().trim().length > 0);
  const [slash, setSlash] = useState(() => draft.peek().startsWith("/"));
  const [suggestions, setSuggestions] = useState<SlashCommand[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const inFlight = useRef(false);
  const streaming = app.isStreaming(convId);
  const pending = convId ? app.transcripts.peek(convId)?.pending.value : null;
  const ready = app.client.status.value === "ready";
  // Attachments + voice slots (ui/media/ComposerMedia.tsx).
  const attachmentCount = app.attachments.signalFor(draftId).value.length;
  const importing = app.attachments.importingFor(draftId).value > 0;
  const voiceActive = app.voice.phaseFor(draftId) !== "idle";
  const stopping = !!convId && app.turns.stopping.value === convId;
  const hasContent = hasText || attachmentCount > 0;
  useTranscriptFocus(draftId, () => ta.current?.focus({ preventScroll: true }));

  const syncDom = (v: string) => {
    const el = ta.current;
    if (!el) return;
    if (el.value !== v) el.value = v;
    if (grow.current) grow.current.dataset.value = `${v} `;
    setHasText(v.trim().length > 0);
    setSlash(v.startsWith("/"));
    setSuggestions(suggestCommands(v, !!convId));
  };

  // Draft (re)binding and programmatic changes.
  useEffect(() => {
    syncDom(draft.peek());
    return draft.subscribe((v) => syncDom(v));
  }, [draftId]);

  // New chat: focus the composer.
  const rev = app.ui.newChatRevision.value;
  useEffect(() => {
    if (!convId && rev > 0 && app.ui.page.peek() === "chat") setTimeout(() => ta.current?.focus({ preventScroll: true }), 350);
  }, [rev]);

  const onInput = () => {
    const el = ta.current;
    if (!el) return;
    app.lastTypedAt = Date.now();
    if (grow.current) grow.current.dataset.value = `${el.value} `;
    app.drafts.set(draftId, el.value);
    // Pinned to the end while typing at the end, so the caret is never hidden (PAR-181).
    if (el.selectionEnd === el.value.length && el.scrollHeight > el.clientHeight) el.scrollTop = el.scrollHeight;
  };

  const submit = async (timing?: "next-turn" | "message-end") => {
    const text = ta.current?.value ?? "";
    if ((!text.trim() && !app.attachments.get(draftId).length) || inFlight.current || importing) return;
    if (streaming && !timing && !text.trim().startsWith("/")) {
      openActionSheet({
        title: "Deliver message",
        actions: [
          { label: "Next turn", detail: "Before the next tool round", icon: <IconBolt />, run: () => void submit("next-turn") },
          { label: "Message end", detail: "After this response finishes", icon: <IconClock />, run: () => void submit("message-end") },
        ],
      });
      return;
    }
    inFlight.current = true;
    setSubmitting(true);
    try {
      await app.submit(text, timing ? { timing } : {});
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    // Hardware keyboards (dev, iPad): ⌘/Ctrl+Enter sends.
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void submit();
    }
  };

  const applySuggestion = (c: SlashCommand) => {
    const v = `/${c.name}${c.args ? " " : ""}`;
    app.drafts.set(draftId, v);
    ta.current?.focus({ preventScroll: true });
    const el = ta.current;
    if (el) el.setSelectionRange(v.length, v.length);
  };

  const onChat = app.ui.page.value === "chat";
  const isCommand = hasText && /^\/\S/.test(draft.value.trim()) && listCommands().some((c) => draft.value.trim().split(/\s/)[0] === `/${c.name}`);

  return (
    <div class="composer-wrap">
      {onChat && suggestions.length > 0 && (
        <div class="suggestions" role="listbox">
          {suggestions.map((c) => (
            <button class="suggestion" onClick={() => applySuggestion(c)}>
              <span class="suggestion-name">/{c.name}{c.args ? <span class="muted"> {c.args}</span> : null}</span>
              <span class="suggestion-desc">{c.description}</span>
            </button>
          ))}
        </div>
      )}
      <ComposerNotice draftId={draftId} />
      <div class={`composer has-leading${attachmentCount || importing ? " has-tray" : ""}${voiceActive ? " voice-active" : ""}`}>
        <AttachmentTray draftId={draftId} />
        {voiceActive && <VoiceStrip draftId={draftId} />}
        <AttachButton draftId={draftId} />
        <div class="composer-grow" ref={grow}>
          <textarea
            ref={ta}
            rows={1}
            placeholder={streaming ? "Queue a message…" : "Message"}
            enterkeyhint="enter"
            autoCapitalize={slash ? "off" : "sentences"}
            autoCorrect={slash ? "off" : "on"}
            spellcheck={!slash}
            onInput={onInput}
            onKeyDown={onKeyDown}
            onPaste={(e) => onComposerPaste(app, draftId, e)}
            onFocus={() => { if (!app.ui.composerFocused.peek()) app.haptic("light", 0.8); app.ui.composerFocused.value = true; }}
            onBlur={() => { app.ui.composerFocused.value = false; }}
          />
        </div>
        <div class="composer-actions">
          {streaming && (
            <button class="cbtn stop" aria-label="Stop" onClick={() => convId && void app.abort(convId)} disabled={!pending && !streaming}>
              {stopping ? <span class="spinner" /> : <IconStop />}
            </button>
          )}
          {!hasContent && !submitting ? <MicButton draftId={draftId} /> : <button
            class={`cbtn send${streaming && !isCommand ? " queue" : ""}${isCommand ? " run" : ""}`}
            aria-label={isCommand ? "Run" : streaming ? "Queue" : "Send"}
            disabled={!hasContent || submitting || importing || (isCommand && attachmentCount > 0)}
            onPointerDown={(e) => e.preventDefault() /* keep keyboard up */}
            onClick={() => void submit()}
          >
            {submitting ? <span class="spinner" /> : isCommand ? <span class="cbtn-text">Run</span> : streaming ? <IconQueue /> : <IconArrowUp />}
          </button>}
        </div>
      </div>
    </div>
  );
}
