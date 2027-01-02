/**
 * Event delegation for transcript content rendered as HTML (links, code-block
 * actions, math, oversized previews) and the copy handler that turns rendered
 * math back into its LaTeX source (PAR-139).
 */
import type { App } from "../../state/app";
import type { TranscriptStore } from "../../state/transcripts";
import { fullSource } from "./Markdown";
import { openReader } from "../reader";
import { openFileLink } from "./filelinks";
import { msgPlainText } from "./plaintext";

export function onTranscriptClick(e: MouseEvent, app: App, store: TranscriptStore): void {
  const target = e.target as HTMLElement;
  const link = target.closest<HTMLElement>("[data-href]");
  if (link) {
    e.preventDefault();
    app.openExternal(link.dataset.href!);
    return;
  }
  const file = target.closest<HTMLElement>("[data-file]");
  if (file) {
    e.preventDefault();
    openFileLink(app, store.convId, file.dataset.file!);
    return;
  }
  const code = target.closest<HTMLElement>("[data-code-action]");
  if (code) {
    const blockEl = code.closest<HTMLElement>(".code-block");
    const src = (blockEl && fullSource(blockEl)) ?? blockEl?.querySelector("pre")?.textContent ?? "";
    const action = code.dataset.codeAction;
    if (action === "copy") app.copy(src);
    else if (action === "open") openReader({ title: `${(blockEl?.dataset.lang ?? "code").toUpperCase()} code`, text: src });
    else if (action === "wrap" && blockEl) {
      const on = !blockEl.classList.contains("wrap");
      blockEl.classList.toggle("wrap", on);
      code.textContent = on ? "No wrap" : "Wrap";
      code.setAttribute("aria-pressed", String(on));
      app.haptic("selection");
    }
    return;
  }
  const math = target.closest<HTMLElement>("[data-math-action]");
  if (math) {
    app.copy(math.dataset.tex ?? "");
    return;
  }
  const md = target.closest<HTMLElement>("[data-md-action]");
  if (md) {
    if (md.dataset.mdAction === "full-piece") {
      const text = fullSource(md);
      if (text) openReader({ title: "Paragraph", text });
      return;
    }
    const key = md.closest<HTMLElement>("[data-key]")?.dataset.key;
    const msg = key ? store.current.messages.find((m) => m.key === key) ?? (store.current.pending?.key === key ? { kind: "assistant" as const, key, blocks: store.current.pending.blocks, metadata: store.current.pending.metadata } : undefined) : undefined;
    if (msg) openReader({ title: "Response", text: msgPlainText(msg, { tools: app.daemon.tools.peek(), styles: app.daemon.externalStyles.peek(), outputs: store.toolOutputs.peek(), withOutputs: true }) });
    return;
  }
  // Tapping the transcript background dismisses the keyboard.
  if (!target.closest("button, a, input, textarea, .selectable") && document.activeElement instanceof HTMLTextAreaElement) {
    document.activeElement.blur();
  }
}

/** With the keyboard up, a tap on a message puts the keyboard away instead of opening the message's actions. */
export function onlyDismisses(target: HTMLElement): boolean {
  const message = target.closest(".bubble, .meta-line");
  if (!message) return false;
  const control = target.closest("a, button, [data-href], [data-file], .thumb");
  if (control && control !== message) return false;
  if (document.activeElement instanceof HTMLTextAreaElement) document.activeElement.blur();
  return true;
}

/** Copying a selection that contains rendered math yields the LaTeX source. */
export function onTranscriptCopy(e: ClipboardEvent): void {
  const sel = getSelection();
  if (!sel || sel.isCollapsed || !e.clipboardData) return;
  const range = sel.getRangeAt(0);
  const frag = range.cloneContents();
  const hasMath = frag.querySelector?.("[data-tex]") || (range.commonAncestorContainer instanceof Element ? range.commonAncestorContainer.closest("[data-tex]") : range.commonAncestorContainer.parentElement?.closest("[data-tex]"));
  if (!hasMath) return;
  const whole = range.commonAncestorContainer instanceof Element ? range.commonAncestorContainer.closest<HTMLElement>("[data-tex]") : range.commonAncestorContainer.parentElement?.closest<HTMLElement>("[data-tex]");
  let text: string;
  if (whole) text = mathSource(whole);
  else {
    for (const el of frag.querySelectorAll<HTMLElement>("[data-tex]")) {
      if (el.parentElement?.closest("[data-tex]")) continue;
      el.replaceWith(document.createTextNode(mathSource(el)));
    }
    for (const el of frag.querySelectorAll(".math-copy, .code-head")) el.remove();
    const holder = document.createElement("div");
    holder.style.cssText = "position:fixed;left:-10000px;top:0;white-space:pre-wrap;";
    holder.appendChild(frag);
    document.body.appendChild(holder);
    text = holder.innerText;
    holder.remove();
  }
  e.clipboardData.setData("text/plain", text);
  e.preventDefault();
}

function mathSource(el: HTMLElement): string {
  const tex = el.dataset.tex ?? "";
  return el.dataset.display ? `$$${tex}$$` : `$${tex}$`;
}
