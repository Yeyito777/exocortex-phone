/**
 * Swipe right on a chat bubble to reply to it, as in iMessage and WhatsApp
 * (Exocortex docs/owner-chat.md "His replies"). The row follows the finger,
 * a ↩ mark comes in on its left, and letting go past the threshold replies.
 *
 * Native scrolling, not script: in a conversation that takes replies
 * (`.transcript.swipe-reply`), every message row that takes one is its own
 * small horizontal scroller (transcript.css "Swipe to reply"). It is laid out
 * right to left, so it starts at its own content with the ↩ mark just off its
 * left side as scrollable overflow; one snap point brings it back when he lets
 * go. iOS moves it on the compositor at the display's rate, as it does the
 * pager, so Low Power Mode's 30 fps page cap (WebKit throttles the page's own
 * frames, script and layout animations) never touches the drag. Only the arm
 * haptic and the reply itself come from here, off the row's scroll events.
 *
 * What stays the pager's: his row is a scroller only where its bubble, quote
 * and labels are (the rest of the row lets touches through), and an invisible
 * strip down the screen's left edge (`.swipe-edge`) sits over the agent's
 * messages, so a drag from the edge, or from beside his bubble, still pages
 * back. A vertical drag scrolls the transcript; the row only scrolls sideways.
 */
import { useEffect } from "preact/hooks";
import type { RefObject } from "preact";
import { probeGesture, type GestureProbe } from "../frame-probe";

/** How far the row moves before letting go replies (the scroller's ↩ room is wider: transcript.css). */
export const SWIPE_THRESHOLD = 60;
export const SWIPE_ROWS = ".row-user[data-key], .row-sent[data-key]";

interface Drag { row: HTMLElement; key: string; armed: boolean; probe?: GestureProbe }

/** How far a row has been pulled right: a right-to-left scroller's position runs negative from 0. */
export function swipePull(row: HTMLElement): number {
  return Math.max(0, -row.scrollLeft);
}

export function useSwipeReply(scroller: RefObject<HTMLElement | null>, enabled: boolean, onReply: (key: string) => void, onArm: () => void): void {
  useEffect(() => {
    const el = scroller.current;
    if (!el || !enabled) return;
    let drag: Drag | null = null;
    const rowOf = (target: EventTarget | null): HTMLElement | null => {
      const row = target instanceof Element ? target.closest<HTMLElement>(SWIPE_ROWS) : null;
      return row && el.contains(row) ? row : null;
    };
    const start = (e: TouchEvent) => {
      drag?.probe?.end();
      drag = null;
      if (e.touches.length !== 1) return;
      const row = rowOf(e.target);
      if (row) drag = { row, key: row.dataset.key!, armed: false };
    };
    // Scroll events don't bubble: listen in the capture phase for the rows'.
    const scrolled = (e: Event) => {
      const row = e.target;
      if (!(row instanceof HTMLElement) || row === el) return;
      const pull = swipePull(row);
      const armed = pull >= SWIPE_THRESHOLD;
      row.classList.toggle("swipe-armed", armed);
      const d = drag;
      if (!d || d.row !== row) return;
      if (pull > 0 && !d.probe) d.probe = probeGesture("swipe-reply", () => row.scrollLeft);
      d.probe?.input();
      if (armed && !d.armed) onArm();
      d.armed = armed;
    };
    const release = () => {
      const d = drag;
      drag = null;
      if (!d) return;
      // The snap back runs on: the probe keeps counting it.
      if (d.probe) setTimeout(() => d.probe!.end(), 350);
      if (d.armed) onReply(d.key);
    };
    el.addEventListener("touchstart", start, { passive: true });
    el.addEventListener("scroll", scrolled, { capture: true, passive: true });
    el.addEventListener("touchend", release, { passive: true });
    el.addEventListener("touchcancel", release, { passive: true });
    return () => {
      drag?.probe?.end();
      drag = null;
      el.removeEventListener("touchstart", start);
      el.removeEventListener("scroll", scrolled, { capture: true });
      el.removeEventListener("touchend", release);
      el.removeEventListener("touchcancel", release);
    };
  }, [enabled, scroller.current]);
}
