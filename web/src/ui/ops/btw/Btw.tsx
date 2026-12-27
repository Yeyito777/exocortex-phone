/**
 * BTW side conversation sheet (PAR-305/306): the full question/answer history
 * of the open conversation's aside, rendered with the normal block renderer,
 * a status line while answering, and an input that asks (or follows up).
 * Dismissing the sheet keeps the aside (the header chip reopens it); "End
 * aside" sends btw_close.
 */
import { useSignal } from "@preact/signals";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import type { ToolResultBlock } from "../../../daemon/types";
import type { App } from "../../../state/app";
import { BTW_BUSY, BTW_EMPTY, btwBusy, turnHasAnswer, type BtwTurn } from "../../../state/ops/btw";
import { BlockView, type BlockContext } from "../../chat/blocks";
import { useApp } from "../../context";
import { IconArrowUp } from "../../icons";
import { confirmAction, openSheet } from "../../overlay/overlay";

function TurnView({ turn, convId, sessionId, last }: { turn: BtwTurn; convId: string; sessionId: string; last: boolean }) {
  const app = useApp();
  const store = app.transcripts.get(convId);
  const results = new Map<string, ToolResultBlock>();
  const calls = new Set<string>();
  for (const b of turn.blocks) {
    if (b.type === "tool_result") results.set(b.toolCallId, b);
    if (b.type === "tool_call") calls.add(b.toolCallId);
  }
  const running = turn.phase === "running";
  const answered = turnHasAnswer(turn);
  return (
    <div class="btw-turn">
      <div class="btw-query selectable">{turn.query}</div>
      <div class="btw-answer">
        {turn.blocks.map((block, i) => {
          const ctx: BlockContext = {
            app, store, convId: `btw:${sessionId}`, key: `${turn.id}:${i}`,
            live: running, growing: running && last && i === turn.blocks.length - 1, results, calls,
          };
          return <BlockView key={i} block={block} ctx={ctx} />;
        })}
        {running && <div class="btw-status meta"><span class="spinner" /> {turn.status || "Thinking…"}</div>}
        {turn.phase === "error" && <div class="btw-error error-text">{turn.status || BTW_EMPTY}</div>}
        {turn.phase === "complete" && !answered && <div class="btw-error meta">{BTW_EMPTY}</div>}
      </div>
    </div>
  );
}

function BtwView({ convId, close }: { convId: string; close(): void }) {
  const app = useApp();
  const panel = app.ops.btw.panel(convId).value;
  const draft = app.ops.btw.draft(convId);
  const marked = useSignal<string | null>(null);
  const text = marked.value ?? draft.value;
  const [error, setError] = useState<string | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const busy = btwBusy(panel);
  const connected = app.client.status.value === "ready";

  // Follow the growing answer while the reader is at the bottom.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  });

  const edit = (el: HTMLTextAreaElement, commit = false) => {
    // The store prepends refused questions immediately. Leave the keyboard
    // in charge of its marked range until commit, keeping both texts in
    // the private draft even if he dismisses the sheet in the meantime.
    const before = marked.peek();
    const saved = draft.peek();
    const prefix = before !== null && saved.endsWith(before) ? saved.slice(0, saved.length - before.length) : "";
    if (commit && prefix) el.setRangeText(prefix, 0, 0, "preserve");
    if (before !== null) marked.value = commit ? null : el.value;
    draft.value = commit ? el.value : prefix + el.value;
    if (error) setError(null);
  };
  const ask = () => {
    if (marked.peek() !== null || draft.peek() !== text) return;
    const q = text.trim();
    if (!q || busy || !connected) return;
    const err = app.ops.btw.ask(convId, q);
    if (err) { setError(err); return; }
    app.haptic("light");
    stick.current = true;
    draft.value = "";
    setError(null);
  };
  const end = () => confirmAction({
    title: "End this aside?", message: "Its questions and answers are discarded.", confirm: "End aside",
    run: () => {
      if (app.ops.btw.close(convId, panel)) close();
      else app.ui.toast("This aside changed. Review it before ending it.", "warning");
    },
  });
  const title = app.sidebar.conversations.value.get(convId)?.title?.trim();

  return (
    <div class="ops-sheet btw-sheet">
      <div class="btw-bar">
        <span class="meta btw-bar-text">{panel ? `${app.daemon.modelLabel(panel.provider, panel.model)} · read-only aside` : `Ask without touching${title ? ` “${title}”` : " this chat"}`}</span>
        {panel && <button class="btn plain destructive" onClick={end}>End aside</button>}
      </div>
      <div class="ops-scroll btw-scroll" ref={scroller} onScroll={(e) => { const el = e.currentTarget as HTMLDivElement; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60; }}>
        {!panel && <div class="ops-empty">A side question answered from this conversation's context. It never enters the transcript.</div>}
        {panel?.turns.map((t, i) => <TurnView key={t.id} turn={t} convId={convId} sessionId={panel.sessionId} last={i === panel.turns.length - 1} />)}
      </div>
      <div class="btw-asking">
        {(error || busy) && <div class={`meta btw-guard${error && error !== BTW_BUSY ? " error-text" : ""}`}>{error ?? BTW_BUSY}</div>}
        <form class="btw-input" onSubmit={(e) => { e.preventDefault(); ask(); }}>
          <textarea
            class="ops-input"
            rows={Math.min(3, text.split("\n", 3).length)}
            placeholder={panel ? "Follow up…" : "Ask aside…"}
            value={text}
            enterkeyhint="send"
            onCompositionStart={e => { marked.value = e.currentTarget.value; }}
            onCompositionEnd={e => edit(e.currentTarget, true)}
            onInput={e => edit(e.currentTarget)}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || e.shiftKey || e.isComposing || e.keyCode === 229) return;
              e.preventDefault();
              if (!e.repeat) ask();
            }}
            aria-label="Ask aside"
          />
          <button type="submit" class="btw-send" disabled={marked.value !== null || !text.trim() || busy || !connected} aria-label="Ask"><IconArrowUp /></button>
        </form>
      </div>
    </div>
  );
}

export function openBtw(app: App, convId: string): void {
  openSheet((close) => <BtwView convId={convId} close={close} />, { title: "BTW", tall: true });
}
