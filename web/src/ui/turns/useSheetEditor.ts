import { useLayoutEffect, useRef } from "preact/hooks";

/** Rotation need not move the selection or scroll the field. Measure
 * only on focus and resize, without touching the live text or IME. */
function revealCaret(el: HTMLTextAreaElement) {
  if (el.selectionStart !== el.selectionEnd || el.scrollHeight <= el.clientHeight) return;
  const at = el.selectionEnd;
  if (at === el.value.length) {
    el.scrollTop = el.scrollHeight;
    return;
  }
  if (!at) {
    el.scrollTop = 0;
    return;
  }
  // Measure wrapped lines up to the caret with the same textarea metrics.
  const copy = el.cloneNode() as HTMLTextAreaElement;
  copy.style.cssText += `;position: absolute; visibility: hidden; height: 0; min-height: 0; width: ${el.getBoundingClientRect().width}px`;
  copy.value = el.value.slice(0, at) + "\u200b";
  el.after(copy);
  const style = getComputedStyle(el);
  const bottom = copy.scrollHeight - parseFloat(style.paddingBottom);
  const top = bottom - parseFloat(style.lineHeight);
  copy.remove();
  if (top < el.scrollTop) el.scrollTop = top;
  else if (bottom > el.scrollTop + el.clientHeight) el.scrollTop = bottom - el.clientHeight;
}

/** The sheet scrolls to its actions. The editor has its own scroll and
 * must fit entirely between the grabber and the keyboard. */
export function useSheetEditor() {
  const field = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = field.current;
    const body = el?.closest<HTMLElement>(".sheet-body");
    if (!el || !body) return;
    const layout = () => {
      el.style.setProperty("--editor-room", Math.max(44, body.clientHeight) + "px");
      if (el !== document.activeElement) return;
      const view = body.getBoundingClientRect();
      const r = el.getBoundingClientRect();
      if (r.top < view.top) body.scrollTop += r.top - view.top;
      else if (r.bottom > view.bottom) body.scrollTop += r.bottom - view.bottom;
      revealCaret(el);
    };
    // WebKit can apply its own focus scroll after the observer fires.
    // Defer size writes to the next frame, outside the resize delivery.
    let frame = 0;
    const fit = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(layout);
    };
    const observer = new ResizeObserver(fit);
    observer.observe(body);
    observer.observe(el);
    el.addEventListener("focus", fit);
    const timer = setTimeout(() => el.focus({ preventScroll: true }), 320);
    return () => {
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      observer.disconnect();
      el.removeEventListener("focus", fit);
    };
  }, []);
  return field;
}
