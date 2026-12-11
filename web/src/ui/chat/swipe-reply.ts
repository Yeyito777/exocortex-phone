/**
 * Swipe right on a chat bubble to reply to it, as in iMessage and WhatsApp
 * (Exocortex docs/owner-chat.md "His replies"). The row follows the finger,
 * a ↩ mark fades in on its left, and letting go past the threshold replies.
 * A drag that starts rightward on a bubble is the reply's, not the pager's;
 * one that starts at the screen's left edge, or any other way, is left alone.
 *
 * Compositor only: the row is its own layer while it moves (`.swiping`,
 * will-change) and the ↩ mark another, so a move changes two layers'
 * transform/opacity and repaints nothing; the newest touch is applied once a
 * frame. (Moving an unlayered row and restyling its ::before through a custom
 * property on every touchmove repainted it each time: ~20 fps on his phone.)
 */
import { useEffect } from "preact/hooks";
import type { RefObject } from "preact";
import { probeGesture, type GestureProbe } from "../frame-probe";

/** How far the row moves before letting go replies. */
const THRESHOLD = 60;
/** Past the threshold the row follows the finger at this fraction, up to MAX. */
const MAX = 92;
/** Drags from this close to the screen's left edge stay the pager's. */
const EDGE = 24;
const ROWS = ".row-user[data-key], .row-sent[data-key]";

interface Drag { row: HTMLElement; key: string; x: number; y: number; decided: boolean; captured: boolean; armed: boolean; probe?: GestureProbe; mark?: HTMLElement; dx: number; frame: number }

export function useSwipeReply(scroller: RefObject<HTMLElement | null>, enabled: boolean, onReply: (key: string) => void, onArm: () => void): void {
  useEffect(() => {
    const el = scroller.current;
    if (!el || !enabled) return;
    let drag: Drag | null = null;
    const offset = (dx: number) => (dx <= THRESHOLD ? Math.max(0, dx) : Math.min(MAX, THRESHOLD + (dx - THRESHOLD) * 0.3));
    const release = (reply: boolean) => {
      const d = drag;
      drag = null;
      if (!d?.captured) return;
      if (d.frame) cancelAnimationFrame(d.frame);
      d.probe?.end();
      d.row.style.transition = "transform 0.22s var(--ease-out, ease-out)";
      d.row.style.transform = "";
      if (d.mark) { d.mark.style.transition = "opacity 0.18s ease-out"; d.mark.style.opacity = "0"; }
      setTimeout(() => { d.row.classList.remove("swiping"); d.row.style.transition = ""; d.mark?.remove(); }, 240);
      if (reply && d.armed) onReply(d.key);
    };
    const start = (e: TouchEvent) => {
      drag = null;
      const t = e.touches[0];
      if (!t || e.touches.length !== 1 || t.clientX < EDGE) return;
      const target = e.target as HTMLElement;
      const row = target.closest<HTMLElement>(ROWS);
      if (!row || !el.contains(row) || !(target.closest(".bubble, .row-sent"))) return;
      if (getSelection()?.isCollapsed === false) return;
      drag = { row, key: row.dataset.key!, x: t.clientX, y: t.clientY, decided: false, captured: false, armed: false, dx: 0, frame: 0 };
    };
    const move = (e: TouchEvent) => {
      const d = drag;
      const t = e.touches[0];
      if (!d || !t) return;
      const dx = t.clientX - d.x;
      const dy = t.clientY - d.y;
      if (!d.decided) {
        if (Math.abs(dx) < 2 && Math.abs(dy) < 2) return;
        d.decided = true;
        // Rightward first: the reply's. Anything else scrolls or pages as usual.
        if (!(dx > 0 && dx > Math.abs(dy) * 1.2)) { drag = null; return; }
        d.captured = true;
        d.row.classList.add("swiping");
        d.row.style.transition = "";
        const mark = document.createElement("span");
        mark.className = "swipe-mark";
        mark.setAttribute("aria-hidden", "true");
        mark.textContent = "↩";
        d.row.prepend(mark);
        d.mark = mark;
        const row = d.row;
        d.probe = probeGesture("swipe-reply", () => row.style.transform);
      }
      d.probe?.input();
      if (!d.captured) return;
      e.preventDefault();
      e.stopPropagation();
      d.dx = dx;
      // Touches can come faster than frames: the newest one is drawn, once a frame.
      if (!d.frame) d.frame = requestAnimationFrame(() => {
        d.frame = 0;
        if (drag !== d) return;
        const off = offset(d.dx);
        const p = Math.min(1, off / THRESHOLD);
        d.row.style.transform = `translate3d(${off}px, 0, 0)`;
        if (d.mark) { d.mark.style.opacity = String(p); d.mark.style.transform = `translate3d(0, -50%, 0) scale(${0.7 + 0.3 * p})`; }
      });
      const armed = offset(dx) >= THRESHOLD;
      if (armed && !d.armed) onArm();
      d.armed = armed;
    };
    const end = () => release(true);
    const cancel = () => release(false);
    el.addEventListener("touchstart", start, { passive: true });
    el.addEventListener("touchmove", move, { passive: false });
    el.addEventListener("touchend", end);
    el.addEventListener("touchcancel", cancel);
    return () => {
      release(false);
      el.removeEventListener("touchstart", start);
      el.removeEventListener("touchmove", move);
      el.removeEventListener("touchend", end);
      el.removeEventListener("touchcancel", cancel);
    };
  }, [enabled, scroller.current]);
}
