/**
 * Composer (§9/§10): the island (PAR-179/180), the editor (composer/Editor),
 * the command/macro/path picker (composer/Picker), the single error label
 * (PAR-186) and Send / Run / Queue / Stop (PAR-183/184/187).
 *
 * Feature modules add controls through composer/slots.ts (leading "+",
 * idle-trailing mic, tray, above-island bars, row replacement while
 * recording) instead of editing this file. The editor is never unmounted.
 */
import { useComputed } from "@preact/signals";
import type { QueueTiming } from "../../daemon/types";
import { ATTACH_ERRORS, textOverBudget } from "../../state/attachments";
import { queueTimingOptions } from "../../state/queue-ops";
import { QUEUE_CHOICES } from "./queue-labels";
import { plainExcerpt } from "../../state/chat-reply";
import { transcriptControl } from "./control";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { slashEnvSignal } from "../../commands/env";
import { INLINE_COMMANDS } from "../../commands/inline";
import type { CompletionItem } from "../../commands/macros";
import { getCommand } from "../../commands/registry";
import { completionInsertText, type SlashCompletion } from "../../commands/slashsearch";
import { completionContext, completionHeading, highlightSpans, invocation, isCommandSuggestion, suggestionsFor, type CompletionContext, type SlashEnv } from "../../commands/syntax";
import { useApp } from "../context";
import { IconArrowUp, IconBolt, IconClock, IconClose, IconQueue, IconStop, IconWarning } from "../icons";
import { hasActiveSheet, openActionSheet } from "../overlay/overlay";
import { Editor, type EditorHandle, type EditorState } from "./composer/Editor";
import { Picker } from "./composer/Picker";
import { DraftNotices } from "./composer/DraftNotices";
import { clearComposerError, composerError, composerExtensions, extensionBusy, extensionContentCount, extensionReplacingRow, registerComposerExtension, type ComposerSlotProps } from "./composer/slots";
import { MEDIA_COMPOSER_EXTENSION } from "../media/extension";
import { useTextScale } from "../a11y/textsize";
import "./composer/composer.css";

const ROW_H = 56;
const HEAD_H = 44;
const MAX_PICKER_H = 240;
const MIN_PICKER_H = 88;
const INLINE_NAMES = new Set(INLINE_COMMANDS.map((c) => c.name));

function composerAction(text: string, env: SlashEnv | null) {
  const inv = env && invocation(text, env.macros);
  const command = inv ? getCommand(inv.name) : undefined;
  const isCommand = !!inv && !command?.isModifier?.(text) && !(INLINE_NAMES.has(inv.name) && !command);
  return {
    inv, command, isCommand,
    // Only plain Chat sends wait under their bubble while offline (F9).
    available(ready: boolean, chat: boolean, files: number) {
      return isCommand ? ready && (!files || command?.name === "queue") : ready || chat;
    },
  };
}

// Attachments + voice (src/ui/media): "+", mic, tray, recording strip, paste, errors.
registerComposerExtension(MEDIA_COMPOSER_EXTENSION);

export function Composer({ draftId, convId }: { draftId: string; convId: string | null }) {
  const app = useApp();
  const editor = useRef<EditorHandle | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const anchor = useRef<HTMLDivElement>(null);
  const draft = app.drafts.signalFor(draftId);
  const scale = useTextScale();
  const [edit, setEdit] = useState<EditorState>(() => ({ text: draft.peek(), caret: draft.peek().length, selectionEnd: draft.peek().length, composing: false, focused: false }));
  const [dismissedFor, setDismissedFor] = useState<string | null>(null);
  const [showMacros, setShowMacros] = useState(false);
  const [avail, setAvail] = useState(MAX_PICKER_H);
  const stopping = !!convId && app.turns.stopping.value.has(convId);
  const inFlight = useRef(false);

  // A running turn changes the transcript on every chunk. Plain text only
  // needs its streaming flag, not the full command / model catalog.
  const catalog = slashEnvSignal(app, { convId, draftId });
  const env = edit.text.includes("/") ? catalog.value : null;
  const streaming = useComputed(() => app.isStreaming(convId)).value;
  const chatView = useComputed(() => !!convId && app.viewOf(convId) === "chat").value;
  const asksTiming = useComputed(() => !!convId && app.queueOps.asksTiming(convId)).value;
  const ready = app.client.status.value === "ready";
  const submitting = app.composer.submitting.value.has(draftId);
  const error = composerError(app, draftId);
  const extCount = extensionContentCount(app, draftId);
  const busy = extensionBusy(app, draftId);
  const replacing = extensionReplacingRow(app, draftId);
  const exts = composerExtensions();
  const pageVisible = app.ui.page.value === "chat";
  void app.ui.keyboard.value; // re-measure the picker when the keyboard moves

  const text = edit.text;
  const hasText = text.trim().length > 0;
  const hasContent = hasText || extCount > 0;

  // ── command state ───────────────────────────────────────────────
  const action = useMemo(() => composerAction(text, env), [text, env]);
  const { inv, command, isCommand } = action;
  const unknownCommand = !!inv && !command && !INLINE_NAMES.has(inv.name);

  // ── completion ──────────────────────────────────────────────────
  const canSuggest = edit.focused && pageVisible && !replacing && !edit.composing
    && edit.caret === edit.selectionEnd && dismissedFor !== text;
  const ctx: CompletionContext | null = canSuggest ? completionContext(text, edit.caret, edit.selectionEnd) : null;
  const slashItems = useMemo<SlashCompletion[]>(() => (env && ctx?.kind === "slash" ? suggestionsFor(env, ctx) : []), [env, ctx?.kind, ctx?.query, ctx?.leading]);
  const path = ctx?.kind === "path" ? ctx.query : null;
  const pathItems = useMemo(() => path ? app.paths.matches(path) : null, [path, ready, path && app.paths.version.value]);
  const items: readonly CompletionItem[] = ctx?.kind === "path" ? pathItems ?? [] : slashItems;
  const split = useMemo(() => {
    if (!env || ctx?.kind !== "slash") return { commands: [] as CompletionItem[], macros: [] as CompletionItem[] };
    const commands: CompletionItem[] = [];
    const macros: CompletionItem[] = [];
    for (const it of slashItems) (isCommandSuggestion(env, it) ? commands : macros).push(it);
    return { commands, macros };
  }, [slashItems, env]);
  const heading = ctx ? completionHeading(env ?? catalog.peek(), ctx, { commands: split.commands.length, macros: split.macros.length }) : { title: "Commands", prefix: "" };

  const hint = useMemo(() => {
    if (error || !inv || !isCommand) return null;
    if (extCount > 0 && command?.name !== "queue") return { text: "Remove attachments to run a command.", warning: true };
    if (items.length) return null;
    if (unknownCommand) return { text: "Unknown command. Use /help, or start with // to send a literal slash.", warning: true };
    if (!command) return null;
    return { text: `${command.usage ?? `/${command.name}${command.args ? ` ${command.args}` : ""}`}\n${command.description}`, warning: false };
  }, [error, inv, isCommand, extCount, items.length, unknownCommand, command]);

  // Picker rows grow with the text size.
  const rowH = Math.round(ROW_H * Math.max(1, scale));
  const headH = Math.max(HEAD_H, Math.ceil(12 * 1.5 * scale + 8));
  const desired = (items.length ? headH + Math.min(items.length, 3) * rowH : headH) + (hint ? hintHeight(hint.text, scale) : 0);
  const pickerHeight = Math.min(avail, MAX_PICKER_H * Math.max(1, Math.min(scale, 1.6)), desired);
  const pickerWanted = canSuggest && (items.length > 0 || !!hint || (path !== null && pathItems === null));
  const pickerOpen = pickerWanted && pickerHeight >= MIN_PICKER_H;

  // The keyboard commits its layout after the lift, often with no
  // further keystroke. Measure the laid-out space, ignoring the temporary
  // translation of the composer during the animation.
  useLayoutEffect(() => {
    if (!pickerWanted) return;
    const island = anchor.current;
    const composer = wrap.current;
    const page = composer?.closest(".chat-page");
    const header = page?.querySelector<HTMLElement>(".topbar");
    if (!island || !composer || !page || !header) return;
    const measure = () => {
      const space = composer.offsetTop + island.offsetTop - header.offsetTop - header.offsetHeight - 12 - 6;
      setAvail(prev => Math.abs(space - prev) > 1 ? space : prev);
    };
    measure();
    const size = new ResizeObserver(measure);
    for (const el of [page, header, composer, island]) size.observe(el);
    return () => size.disconnect();
  }, [pickerWanted]);

  useEffect(() => { if (!pickerOpen) setShowMacros(false); }, [pickerOpen]);
  useEffect(() => { if (env) editor.current?.repaint(); }, [env]);

  // Replacing the focused editor on navigation can skip blur. An IME
  // selection also stays active through pauses in typing, until commit.
  useLayoutEffect(() => () => { app.ui.composerFocused.value = false; }, [app]);
  useLayoutEffect(() => {
    if (!edit.composing) return;
    app.ui.composerComposing.value = true;
    return () => { app.ui.composerComposing.value = false; };
  }, [app, edit.composing]);

  // Picking a message to reply to puts him in the composer.
  const replyId = convId ? app.chatReplies.value.get(convId)?.id ?? null : null;
  const lastReply = useRef(replyId);
  useEffect(() => {
    if (replyId && replyId !== lastReply.current && app.ui.page.peek() === "chat") editor.current?.focus();
    lastReply.current = replyId;
  }, [replyId]);

  // New chat: focus the composer.
  const rev = app.ui.newChatRevision.value;
  useEffect(() => {
    if (convId || !rev || app.ui.page.peek() !== "chat") return;
    const navigation = app.ui.navigationRevision;
    const timer = setTimeout(() => {
      if (app.ui.navigationRevision === navigation && app.ui.page.peek() === "chat") editor.current?.focus();
    }, 350);
    return () => clearTimeout(timer);
  }, [rev]);

  const focusEditor = () => editor.current?.focus();
  const slotProps: ComposerSlotProps = { draftId, convId, focusEditor };

  const prewarm = () => {
    const g = app.generation.resolve(convId, draftId);
    app.prewarm.observe({
      convId, draftId, provider: g.provider, model: g.model, effort: g.effort, fastMode: g.fastMode,
      eligible: app.client.status.peek() === "ready" && !app.isStreaming(convId),
    });
  };

  const onText = (v: string) => {
    app.lastTypedAt = Date.now();
    app.presence?.input();
    if (!app.drafts.set(draftId, v)) {
      app.composer.setError(draftId, "Draft is full. Shorten it before adding more text.");
      return false;
    }
    if (app.composer.error(draftId)) app.composer.setError(draftId, null);
    if (v.trim()) prewarm();
    return true;
  };

  const onState = (s: EditorState) => {
    setEdit((prev) => (prev.text === s.text && prev.caret === s.caret && prev.selectionEnd === s.selectionEnd && prev.composing === s.composing && prev.focused === s.focused ? prev : s));
  };

  const onFocusChange = (focused: boolean) => {
    if (focused) {
      if (!app.ui.composerFocused.peek()) app.haptic("light", 0.8);
      setDismissedFor(null);
    }
    app.ui.composerFocused.value = focused;
  };

  const select = (item: CompletionItem) => {
    const e = editor.current;
    const c = ctx;
    if (!e || !c) return;
    const cur = e.state();
    if (cur.text !== text || cur.composing) return;
    const isDir = c.kind === "path" && item.name.endsWith("/");
    const insert = completionInsertText(item);
    const tail = cur.text.slice(c.end);
    const hasSpace = tail.startsWith(" ") || tail.startsWith("\t");
    const insertion = isDir || hasSpace ? insert : `${insert} `;
    if (!e.replaceRange(c.start, c.end, insertion, hasSpace && !isDir ? 1 : 0)) return;
    app.haptic("selection");
    app.composer.setError(draftId, null);
    // Leave argument choices open; a finished command/macro needs no exact-match menu.
    const next = e.state();
    const nc = completionContext(next.text, next.caret, next.selectionEnd);
    const more = nc ? (nc.kind === "path" ? app.paths.matches(nc.query) ?? [{ name: "", desc: "" }] : suggestionsFor(catalog.peek(), nc)) : [];
    setDismissedFor(more.length ? null : next.text);
  };

  const submit = async (timing?: QueueTiming) => {
    // submit() resolves the destination from navigation, which can already
    // have moved on while the old editor or delivery sheet is still mounted.
    if (app.ui.page.peek() !== "chat" || app.currentDraftId() !== draftId) return;
    // A fresh editor can be mounted while this draft's first send waits.
    if (inFlight.current || app.composer.submitting.peek().has(draftId)) return;
    // A shortcut can arrive before the button rerenders. Marked text is
    // provisional, and the editor cannot clear it until composition ends.
    const state = editor.current?.state();
    if (state?.composing || extensionBusy(app, draftId)) return;
    const cur = state?.text ?? text;
    const count = extensionContentCount(app, draftId);
    if (!cur.trim() && !count) return;
    const current = composerAction(cur, cur.includes("/") ? catalog.peek() : null);
    const chat = !!convId && app.viewOf(convId) === "chat";
    if (!current.available(app.client.status.peek() === "ready", chat, count)) return;
    // Textareas normalize line endings even when a recovered draft used CRLF.
    const matchesDraft = () => {
      const saved = draft.peek();
      return cur === saved || (saved.includes("\r") && cur === saved.replace(/\r\n?/g, "\n"));
    };
    if (!matchesDraft()) {
      app.ui.toast("Draft changed. Review it before sending.", "warning");
      return;
    }
    if (textOverBudget(cur)) {
      app.composer.setError(draftId, ATTACH_ERRORS.budget);
      return;
    }
    const nowStreaming = app.isStreaming(convId);
    // Chat and long Chrono sleeps use the first option automatically.
    if (nowStreaming && convId && !timing && !current.isCommand && app.queueOps.asksTiming(convId)) {
      const options = queueTimingOptions(app.generation.forConversation(convId).provider);
      const files = app.attachments.signalFor(draftId).peek();
      const target = app.chatReplies.peek().get(convId);
      const confirmQueue = (choice: QueueTiming) => {
        if (app.currentDraftId() !== draftId) return;
        // A late pullback or refusal can change the prompt under the menu.
        // A timing choice only applies to what he tapped Send on.
        if (editor.current?.state().text !== cur || !matchesDraft()
          || app.attachments.get(draftId) !== files || app.chatReplies.peek().get(convId) !== target) {
          app.ui.toast("Draft changed. Review it before sending.", "warning");
          return;
        }
        void submit(app.isStreaming(convId) ? choice : undefined);
      };
      openActionSheet({
        title: "Deliver message",
        actions: options.map((t) => ({
          ...QUEUE_CHOICES[t],
          icon: t === "steer" ? <IconBolt /> : t === "next-turn" ? <IconQueue /> : <IconClock />,
          run: () => confirmQueue(t),
        })),
      });
      return;
    }
    // A send in the chat view goes to the bottom, where his bubble lands (F1).
    if (!current.isCommand && convId && chat) transcriptControl(convId)?.toLatest();
    inFlight.current = true;
    app.composer.setSubmitting(draftId, true);
    try {
      await app.submit(cur, timing ? { timing } : {});
    } finally {
      inFlight.current = false;
      app.composer.setSubmitting(draftId, false);
    }
  };

  const stop = () => { if (convId && !stopping) void app.abort(convId); };

  // The chat view sends at once even mid-turn (no queue choice), so its button stays a plain send.
  const queues = streaming && !isCommand && asksTiming;
  // Chat view mid-turn: one button. Stop while the prompt line is empty; once he types, send takes its place.
  const sendTakesStop = streaming && chatView && (hasContent || submitting);
  // His reply (Exocortex docs/owner-chat.md "His replies"): one row above the composer, kept with its conversation.
  const reply = convId ? app.chatReplies.value.get(convId) ?? null : null;
  const agentName = (reply && convId ? app.sidebar.conversations.value.get(convId)?.title?.split("\n")[0] : null) || "agent";
  const replyExcerpt = reply ? plainExcerpt(reply.excerpt) || "(earlier message)" : "";
  const canSubmit = hasContent && !edit.composing && !submitting && !busy && action.available(ready, chatView, extCount);
  const idleTrailing = exts.filter((x) => x.IdleTrailing);
  const showSend = hasContent || submitting || (idleTrailing.length === 0 && !(streaming && chatView));

  return (
    <div class="composer-wrap" ref={wrap}>
      {!convId && <DraftNotices draftId={draftId} />}
      {exts.map((x) => (x.Above ? <x.Above key={x.id} {...slotProps} /> : null))}
      <div class="composer-anchor" ref={anchor}>
      {pickerOpen && (
        <Picker
          items={items}
          commands={split.commands}
          macros={split.macros}
          showMacros={showMacros || split.commands.length === 0}
          onTab={(m) => { app.haptic("selection"); setShowMacros(m); }}
          title={heading.title}
          prefix={heading.prefix}
          loading={ctx?.kind === "path" && pathItems === null}
          hint={hint}
          height={Math.max(MIN_PICKER_H, pickerHeight)}
          onSelect={select}
          onDismiss={() => { app.haptic("selection"); setDismissedFor(text); }}
        />
      )}
      {reply && convId && (
        <div class="reply-bar" role="status" aria-label={`Replying to ${reply.author === "owner" ? "your message" : agentName}: ${replyExcerpt}`}>
          <span class="reply-bar-text">↩ Replying: {reply.author === "owner" ? "you" : agentName}: {replyExcerpt}</span>
          <button class="reply-bar-close" aria-label="Cancel reply" onPointerDown={(e) => e.preventDefault()} onClick={() => { app.haptic("selection"); app.clearReply(convId); }}><IconClose /></button>
        </div>
      )}
      {error && (
        <div class="composer-error" role="alert">
          <IconWarning />
          <span class="composer-error-text">{error}</span>
          <button class="composer-error-close" aria-label="Dismiss" onPointerDown={(e) => e.preventDefault()} onClick={() => { app.haptic("selection"); clearComposerError(app, draftId); }}><IconClose /></button>
        </div>
      )}
      <div class={`composer${replacing ? " replacing" : ""}`}>
        {exts.map((x) => (x.Tray ? <x.Tray key={x.id} {...slotProps} /> : null))}
        {replacing?.ReplaceRow && <replacing.ReplaceRow {...slotProps} />}
        <div class={`composer-row${replacing ? " hidden" : ""}`}>
          {exts.map((x) => (x.Leading ? <x.Leading key={x.id} {...slotProps} /> : null))}
          <Editor
            api={editor}
            draft={draft}
            placeholder="Message"
            highlight={(t) => highlightSpans(catalog.peek(), t)}
            onText={onText}
            onState={onState}
            onFocusChange={onFocusChange}
            onPaste={(e) => { for (const x of exts) x.onPaste?.(app, draftId, e); }}
            onSubmitShortcut={() => {
              // Opening the timing menu keeps focus in this textarea.
              if (!hasActiveSheet() && !app.ui.viewerOpen.peek()) void submit();
            }}
          />
          <div class="composer-actions">
            {showSend ? (
              <button
                class={`cbtn send${queues ? " queue" : ""}${isCommand ? " run" : ""}`}
                aria-label={isCommand ? "Run command" : queues ? "Choose when to queue message" : "Send message"}
                disabled={!canSubmit}
                onPointerDown={(e) => e.preventDefault() /* keep keyboard up */}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => void submit()}
              >
                <span class="cbtn-face">{submitting ? <span class="spinner" /> : isCommand ? <span class="cbtn-text">Run</span> : queues ? <IconQueue /> : <IconArrowUp />}</span>
              </button>
            ) : idleTrailing.map((x) => (x.IdleTrailing ? <x.IdleTrailing key={x.id} {...slotProps} /> : null))}
            {streaming && !sendTakesStop && (
              <button class="cbtn stop" aria-label="Stop generation" disabled={stopping} onPointerDown={(e) => e.preventDefault()} onClick={stop}>
                <span class="cbtn-face">{stopping ? <span class="spinner" /> : <IconStop />}</span>
              </button>
            )}
          </div>
        </div>
      </div>
      </div>
    </div>
  );
}

/** Height of the hint footer: ~44 monospace chars per 12px line on a 390pt phone. */
function hintHeight(text: string, scale: number): number {
  const perLine = Math.max(12, Math.floor(44 / scale));
  const lines = text.split("\n").reduce((n, l) => n + Math.max(1, Math.ceil(l.length / perLine)), 0);
  return 20 + lines * Math.ceil(17 * scale);
}
