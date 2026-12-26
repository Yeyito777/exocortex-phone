/**
 * Swipe left on a chat bubble to reply to it (Exocortex docs/owner-chat.md
 * "His replies"); a swipe right goes back to the conversations, wherever it
 * starts (owner Dec 23). The row follows the finger, a ↩ mark comes in on its
 * right, and letting go past the threshold replies.
 *
 * Native scrolling, not script, and the pager's own: it can scroll a little
 * past the chat (root.css .page-cell) while the page stays put, and the row
 * under the finger, `.swipe-pulling`, moves with that scroll by a scroll-driven
 * animation (transcript.css "Swipe to reply"). So Low Power Mode's 30 fps page
 * cap (WebKit throttles the page's own frames, script and layout animations)
 * doesn't slow it. Only which row moves, the arm haptic and the reply itself
 * come from here.
 *
 * A row must never be a horizontal scroller itself: iOS doesn't hand a drag it
 * can't use to the pager (it rubber-bands the row instead, whatever
 * overscroll-behavior or scroll snap say), so a swipe right on a message
 * wouldn't leave the chat. Chromium does hand it over: its tests can't see this.
 */
import { useEffect } from "preact/hooks";
import type { RefObject } from "preact";
import { probeGesture, type GestureProbe } from "../frame-probe";
import { replyPull } from "../Pager";

/** How far the row moves before letting go replies (its room is wider: root.css --reply-room). */
export const SWIPE_THRESHOLD = 60;
export const SWIPE_ROWS = ".row-user[data-key], .row-sent[data-key]";

interface Drag { row: HTMLElement; key: string; armed: boolean; probe?: GestureProbe }

export function useSwipeReply(scroller: RefObject<HTMLElement | null>, enabled: boolean, onReply: (key: string) => void, onArm: () => void): void {
  useEffect(() => {
    const el = scroller.current;
    const pager = el?.closest<HTMLElement>(".pager");
    if (!el || !pager || !enabled) return;
    /** The finger's row, and the row that moves with the pager (still coming back after he lets go). */
    let drag: Drag | null = null;
    let pulled: HTMLElement | null = null;
    const rest = () => { pulled?.classList.remove("swipe-pulling", "swipe-armed"); pulled = null; };
    const rowOf = (target: EventTarget | null): HTMLElement | null => {
      const row = target instanceof Element ? target.closest<HTMLElement>(SWIPE_ROWS) : null;
      return row && el.contains(row) ? row : null;
    };
    const start = (e: TouchEvent) => {
      drag?.probe?.end();
      drag = null;
      rest();
      if (e.touches.length !== 1) return;
      const row = rowOf(e.target);
      if (!row) return;
      drag = { row, key: row.dataset.key!, armed: false };
      pulled = row;
      row.classList.add("swipe-pulling");
    };
    const scrolled = () => {
      if (!pulled) return;
      const pull = replyPull(pager);
      const armed = pull >= SWIPE_THRESHOLD;
      pulled.classList.toggle("swipe-armed", armed);
      const d = drag;
      if (!d) { if (pull === 0) rest(); return; }
      if (pull > 0 && !d.probe) d.probe = probeGesture("swipe-reply", () => pager.scrollLeft);
      d.probe?.input();
      if (armed && !d.armed) onArm();
      d.armed = armed;
    };
    const release = (e: TouchEvent) => {
      const d = drag;
      drag = null;
      if (!d) return;
      if (replyPull(pager) === 0) rest();
      // The way back runs on: the probe keeps counting it.
      if (d.probe) setTimeout(() => d.probe!.end(), 350);
      if (e.type === "touchend" && d.armed) onReply(d.key);
    };
    el.addEventListener("touchstart", start, { passive: true });
    pager.addEventListener("scroll", scrolled, { passive: true });
    el.addEventListener("touchend", release, { passive: true });
    el.addEventListener("touchcancel", release, { passive: true });
    return () => {
      drag?.probe?.end();
      drag = null;
      rest();
      el.removeEventListener("touchstart", start);
      pager.removeEventListener("scroll", scrolled);
      el.removeEventListener("touchend", release);
      el.removeEventListener("touchcancel", release);
    };
  }, [enabled, scroller.current]);
}
