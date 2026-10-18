/**
 * Row press surface (OA:SidebarConversationPressSurface.swift): a stationary
 * touch lifts the row after 0.15 s and is recognised as a long press at 0.6 s
 * (medium haptic, 0.9). Moving more than 14 px first cancels it, and so does
 * any list scroll or page swipe that starts, so vertical scrolling and paging
 * always win. After recognition the finger owns the gesture: moving ≥16 px
 * turns the action menu into a drag (see drag.ts); scrolling is blocked.
 *
 * Listeners for the rest of the gesture are attached natively to the touched
 * element (non-passive), so a virtualised row that unmounts mid-drag keeps
 * delivering its touch stream.
 */
import { useRef } from "preact/hooks";

export const HIGHLIGHT_DELAY_MS = 90;
export const LIFT_DELAY_MS = 150;
export const RECOGNIZE_MS = 600;
export const CANCEL_MOVE_PX = 14;
export const DRAG_START_PX = 16;

export interface PressHandlers {
  onTap(): void;
  /** Recognised long press at (x, y); return false to decline (the touch then does nothing). */
  onLongPress(el: HTMLElement, x: number, y: number): boolean | void;
  /** Finger moved after recognition (client coords, distance from the recognition point). */
  onHoldMove?(x: number, y: number, distance: number): void;
  /** Finger lifted after recognition. */
  onHoldEnd?(x: number, y: number): void;
  /** The system cancelled the gesture after recognition. */
  onHoldCancel?(): void;
  /** Tap only (e.g. while multi-selecting). */
  noLongPress?: boolean;
}

type Outcome = "pending" | "tap" | "held" | "cancelled";

interface Press {
  el: HTMLElement;
  x0: number;
  y0: number;
  outcome: Outcome;
  timers: ReturnType<typeof setTimeout>[];
  detach(): void;
}

export function usePress(handlers: PressHandlers) {
  const h = useRef(handlers);
  h.current = handlers;
  const press = useRef<Press | null>(null);
  const lastTouchAt = useRef(0);
  /** A click right after a long press / cancelled press is not a tap. */
  const suppressUntil = useRef(0);

  const finish = (p: Press, outcome: Outcome) => {
    const wasHeld = p.outcome === "held";
    if (p.outcome === "pending" || p.outcome === "held") p.outcome = outcome;
    for (const t of p.timers) clearTimeout(t);
    p.timers = [];
    p.el.classList.remove("pressed", "pressing");
    p.detach();
    if (p.outcome !== "tap") suppressUntil.current = Date.now() + 1000;
    return wasHeld;
  };

  const onTouchStart = (e: TouchEvent) => {
    lastTouchAt.current = Date.now();
    const t = e.touches[0];
    if (press.current?.outcome === "pending" || press.current?.outcome === "held") {
      const p = press.current;
      if (finish(p, "cancelled")) h.current.onHoldCancel?.();
    }
    if (!t || e.touches.length > 1) return;
    const el = e.currentTarget as HTMLElement;
    const p: Press = { el, x0: t.clientX, y0: t.clientY, outcome: "pending", timers: [], detach: () => {} };
    press.current = p;

    const move = (ev: TouchEvent) => {
      const m = ev.touches[0];
      if (!m) return;
      if (p.outcome === "pending") {
        if (Math.hypot(m.clientX - p.x0, m.clientY - p.y0) > CANCEL_MOVE_PX) finish(p, "cancelled");
        return;
      }
      if (p.outcome !== "held") return;
      // The long press owns the finger: no list scroll, no page swipe.
      if (ev.cancelable) ev.preventDefault();
      h.current.onHoldMove?.(m.clientX, m.clientY, Math.hypot(m.clientX - p.x0, m.clientY - p.y0));
    };
    const end = (ev: TouchEvent) => {
      const c = ev.changedTouches[0];
      if (p.outcome === "held") {
        if (ev.cancelable) ev.preventDefault(); // no click after a long press
        finish(p, "held");
        h.current.onHoldEnd?.(c?.clientX ?? p.x0, c?.clientY ?? p.y0);
      } else if (p.outcome === "pending") {
        finish(p, "tap");
      }
    };
    const cancelled = () => {
      if (finish(p, "cancelled")) h.current.onHoldCancel?.();
    };
    // A scroll that moves the pressed row (the list, the pager) wins over a pending long press.
    // Unrelated scrollers (a streaming transcript following its tail on the chat page) do not.
    const scrolled = (ev: Event) => {
      const t = ev.target;
      if (p.outcome === "pending" && (t === document || (t instanceof Node && t.contains(el)))) finish(p, "cancelled");
    };
    el.addEventListener("touchmove", move, { passive: false });
    el.addEventListener("touchend", end);
    el.addEventListener("touchcancel", cancelled);
    document.addEventListener("scroll", scrolled, { capture: true, passive: true });
    p.detach = () => {
      el.removeEventListener("touchmove", move);
      el.removeEventListener("touchend", end);
      el.removeEventListener("touchcancel", cancelled);
      document.removeEventListener("scroll", scrolled, { capture: true });
    };

    p.timers.push(setTimeout(() => { if (p.outcome === "pending") el.classList.add("pressed"); }, HIGHLIGHT_DELAY_MS));
    if (h.current.noLongPress) return;
    p.timers.push(setTimeout(() => { if (p.outcome === "pending") el.classList.add("pressing"); }, LIFT_DELAY_MS));
    p.timers.push(setTimeout(() => {
      if (p.outcome !== "pending") return;
      el.classList.remove("pressed", "pressing");
      if (h.current.onLongPress(el, p.x0, p.y0) === false) { finish(p, "cancelled"); return; }
      p.outcome = "held";
    }, RECOGNIZE_MS));
  };

  const onClick = (e: MouseEvent) => {
    const p = press.current;
    press.current = null;
    // Mouse / VoiceOver activation has no fresh touch record: a plain tap.
    if (p && p.outcome !== "tap" && Date.now() < suppressUntil.current) {
      e.preventDefault();
      return;
    }
    h.current.onTap();
  };

  return {
    onTouchStart,
    onClick,
    // Desktop development: right click = long press (no drag).
    onContextMenu: (e: MouseEvent) => {
      e.preventDefault();
      // Touch long presses are ours; only a mouse right click opens the menu here.
      if (h.current.noLongPress || Date.now() - lastTouchAt.current < 1500) return;
      h.current.onLongPress(e.currentTarget as HTMLElement, e.clientX, e.clientY);
    },
  };
}
